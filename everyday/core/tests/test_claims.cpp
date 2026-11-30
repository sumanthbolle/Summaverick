// The recording's decision map: parse, check against the passages, supersede on a correction, draw, and feed Ask.
#include "check.h"
#include "sve_brainmap.h"
#include "sve_store.h"

using namespace sve;

namespace {

// The handover's reference recording.
json budget_pieces() {
    return json::array({{{"start_sec", 12}, {"text", "Priya will review the budget on Friday."}},
                        {{"start_sec", 32}, {"text", "Approval is still pending. If finance approves, Ravi will place the order."}},
                        {{"start_sec", 50}, {"text", "If finance declines, we'll revise the estimate."}},
                        {{"start_sec", 70}, {"text", "Correction, Priya will review it on Thursday."}}});
}

// What the model proposes for it (the shape claims_prompt asks for).
json budget_model() {
    return json::parse(R"J({"items":[
      {"id":"i1","kind":"topic","label":"Budget","quote":"Priya will review the budget on Friday.","at":"00:12"},
      {"id":"i2","kind":"action","label":"Priya reviews the budget","owner":"Priya","date":"Friday","quote":"Priya will review the budget on Friday.","at":"00:12"},
      {"id":"i3","kind":"decision","label":"Finance approval","status":"pending","quote":"Approval is still pending.","at":"00:32"},
      {"id":"i4","kind":"action","label":"Ravi places the order","owner":"Ravi","condition":"finance approves","modality":"conditional","quote":"If finance approves, Ravi will place the order.","at":"00:32"},
      {"id":"i5","kind":"action","label":"Revise the estimate","condition":"finance declines","quote":"If finance declines, we'll revise the estimate.","at":"00:50"},
      {"id":"i6","kind":"action","label":"Priya reviews the budget","owner":"Priya","date":"Thursday","replaces":"i2","quote":"Correction, Priya will review it on Thursday.","at":"01:10"}],
     "links":[
      {"from":"i1","to":"i2","relation":"assigned_to","verb":"review assigned to","quote":"Priya will review the budget on Friday.","at":"00:12"},
      {"from":"i1","to":"i3","relation":"requires","quote":"Approval is still pending. If finance approves, Ravi will place the order.","at":"00:32"},
      {"from":"i3","to":"i4","relation":"if_yes","verb":"if approved","quote":"If finance approves, Ravi will place the order.","at":"00:32"},
      {"from":"i3","to":"i5","relation":"if_no","verb":"if declined","quote":"If finance declines, we'll revise the estimate.","at":"00:50"}]})J");
}

ModelFn answer(const std::string &reply, int *calls = nullptr) {
    return [reply, calls](const std::string &, const std::string &, const std::string &, int, std::string &out) {
        if (calls) ++*calls;
        out = reply;
        return true;
    };
}
const ModelFn kFails = [](const std::string &, const std::string &, const std::string &, int, std::string &) { return false; };

const json *find_node(const json &view, const std::string &label, const std::string &date = "") {
    for (const auto &n : view["nodes"])
        if (n["label"] == label && (date.empty() || n["date"] == date)) return &n;
    return nullptr;
}
const json *find_edge(const json &view, const std::string &relation) {
    for (const auto &e : view["edges"]) if (e["relation"] == relation) return &e;
    return nullptr;
}

json budget_view(const ModelFn &judge, ClaimCheckStats *out_stats = nullptr) {
    ClaimGraph g = parse_claims(budget_model());
    ClaimCheckStats st;
    check_claims(g, budget_pieces(), judge, st);
    if (out_stats) *out_stats = st;
    return claims_view(claims_to_json(g));
}

}  // namespace

TEST(claims_reference_recording_draws_conditional_branches) {
    const json v = budget_view(answer("yes"));
    // Thursday replaced Friday: one review card, Friday in its history.
    const json *review = find_node(v, "Priya reviews the budget");
    CHECK(review != nullptr);
    if (review) {
        CHECK_EQ((*review)["date"], "Thursday");
        CHECK_EQ((*review)["history"].size(), (size_t)1);
        if (!(*review)["history"].empty()) {
            CHECK_EQ((*review)["history"][0]["date"], "Friday");
            CHECK_EQ((*review)["history"][0]["evidence"][0]["start_sec"], 12);
        }
        CHECK_EQ((*review)["evidence"][0]["start_sec"], 70);
    }
    CHECK(find_node(v, "Priya reviews the budget", "Friday") == nullptr);
    // The decision is pending, its two outcomes conditional and drawn dashed with their condition.
    const json *d = find_node(v, "Finance approval");
    CHECK(d != nullptr);
    if (d) { CHECK_EQ((*d)["status"], "pending"); CHECK_EQ((*d)["status_text"], "Pending"); }
    CHECK_EQ(v["root"], (d ? (*d)["key"] : json()));
    const json *order = find_node(v, "Ravi places the order");
    CHECK(order != nullptr);
    if (order) { CHECK_EQ((*order)["modality"], "conditional"); CHECK_EQ((*order)["status_text"], "If finance approves"); }
    const json *revise = find_node(v, "Revise the estimate");
    CHECK(revise != nullptr);
    if (revise) CHECK_EQ((*revise)["modality"], "conditional");
    const json *yes = find_edge(v, "if_yes"), *no = find_edge(v, "if_no");
    CHECK(yes && no);
    if (yes) { CHECK((*yes)["dashed"].get<bool>()); CHECK_EQ((*yes)["label"], "if approved"); CHECK_EQ((*yes)["evidence"][0]["start_sec"], 32); }
    if (no) CHECK_EQ((*no)["evidence"][0]["start_sec"], 50);
    // The review link moved to Thursday's card.
    const json *assigned = find_edge(v, "assigned_to");
    CHECK(assigned && review && (*assigned)["to"] == (*review)["key"]);
    CHECK(find_edge(v, "requires") != nullptr);
    CHECK_EQ(v["unchecked"], 0);
}

TEST(claims_failed_judge_leaves_unchecked_never_supported) {
    ClaimCheckStats st;
    const json v = budget_view(kFails, &st);
    CHECK(st.unjudged > 0);
    CHECK(v["unchecked"].get<int>() > 0);
    // What code alone settles stays supported; the conditional branches are still drawn.
    CHECK(find_edge(v, "if_yes") != nullptr);
    // No judge at all: the same.
    const json n = budget_view(nullptr);
    CHECK(n["unchecked"].get<int>() > 0);
    bool any_unchecked = false;
    for (const auto &x : n["nodes"]) any_unchecked = any_unchecked || x["verify"] == "unchecked";
    CHECK(any_unchecked);
}

TEST(claims_check_is_idempotent) {
    ClaimGraph g = parse_claims(budget_model());
    ClaimCheckStats st;
    check_claims(g, budget_pieces(), answer("yes"), st);
    const json once = claims_to_json(g);
    int calls = 0;
    ClaimGraph again = claims_from_json(once);
    ClaimCheckStats st2;
    check_claims(again, budget_pieces(), answer("yes", &calls), st2);
    CHECK_EQ(claims_to_json(again), once);
    CHECK_EQ(calls, 0);   // nothing asked again
}

TEST(claims_negative_cases) {
    // Monday belongs to another speaker: the owner and date are not said together.
    const json pieces = json::array({{{"start_sec", 0}, {"text", "Priya: I will fix the login bug."}},
                                     {{"start_sec", 9}, {"text", "Ravi: Monday works for my demo."}},
                                     {{"start_sec", 20}, {"text", "Finance could approve the budget next week."}},
                                     {{"start_sec", 31}, {"text", "Let's schedule the planning meeting for Tuesday."}}});
    const json mj = json::parse(R"J({"items":[
      {"id":"a","kind":"action","label":"Fix the login bug","owner":"Priya","date":"Monday","quote":"Priya: I will fix the login bug. Ravi: Monday works for my demo.","at":"00:00"},
      {"id":"b","kind":"decision","label":"Finance approves the budget","status":"decided","quote":"Finance could approve the budget next week.","at":"00:20"},
      {"id":"c","kind":"action","label":"Buy an office in London","quote":"Let's schedule the planning meeting for Tuesday.","at":"00:31"},
      {"id":"d","kind":"action","label":"Schedule the planning meeting","date":"Tuesday","quote":"Let's schedule the planning meeting for Tuesday.","at":"00:31"},
      {"id":"e","kind":"idea","label":"Hire a designer","quote":"We hired a designer yesterday.","at":"00:40"}],
     "links":[{"from":"d","to":"c","relation":"leads_to","quote":"Let's schedule the planning meeting for Tuesday.","at":"00:31"}]})J");
    ClaimGraph g = parse_claims(mj);
    ClaimCheckStats st;
    check_claims(g, pieces, answer("yes"), st);
    const json v = claims_view(claims_to_json(g));
    CHECK(find_node(v, "Fix the login bug") == nullptr);           // Monday is Ravi's
    const json *b = find_node(v, "Finance approves the budget");
    CHECK(b != nullptr);
    if (b) { CHECK_EQ((*b)["modality"], "tentative"); CHECK((*b)["status"] != "decided"); }   // "could" kept
    CHECK(find_node(v, "Buy an office in London") == nullptr);     // a real quote, an invented claim
    CHECK(find_node(v, "Hire a designer") == nullptr);             // never said
    CHECK(find_node(v, "Schedule the planning meeting") != nullptr);
    CHECK(find_edge(v, "leads_to") == nullptr);
}

TEST(claims_conflict_without_correction_is_disputed) {
    const json pieces = json::array({{{"start_sec", 0}, {"text", "Priya will review the budget on Friday."}},
                                     {{"start_sec", 30}, {"text", "Priya will review the budget on Monday."}}});
    const json mj = json::parse(R"J({"items":[
      {"id":"a","kind":"action","label":"Priya reviews the budget","owner":"Priya","date":"Friday","quote":"Priya will review the budget on Friday.","at":"00:00"},
      {"id":"b","kind":"action","label":"Priya reviews the budget","owner":"Priya","date":"Monday","replaces":"a","quote":"Priya will review the budget on Monday.","at":"00:30"}]})J");
    ClaimGraph g = parse_claims(mj);
    ClaimCheckStats st;
    check_claims(g, pieces, answer("yes"), st);
    const json v = claims_view(claims_to_json(g));
    CHECK(find_node(v, "Priya reviews the budget", "Friday") != nullptr);
    CHECK(find_node(v, "Priya reviews the budget", "Monday") != nullptr);
    const json *d = find_edge(v, "disputed");
    CHECK(d != nullptr);
    if (d) CHECK((*d)["disputed"].get<bool>());
}

TEST(claims_cycle_traverses_in_bounded_time) {
    json nodes = json::array(), edges = json::array();
    for (int i = 0; i < 6; ++i)
        nodes.push_back({{"key", "n" + std::to_string(i)}, {"kind", "action"}, {"label", "step " + std::to_string(i) + " order"},
                         {"verify", "supported"}, {"evidence", json::array({{{"start_sec", i}, {"quote", "q"}}})}});
    for (int i = 0; i < 6; ++i)
        edges.push_back({{"from", "n" + std::to_string(i)}, {"to", "n" + std::to_string((i + 1) % 6)}, {"relation", "depends_on"},
                         {"verify", "supported"}});
    const json v = claims_view({{"nodes", nodes}, {"edges", edges}});
    CHECK_EQ(v["edges"].size(), (size_t)6);
    const json lines = claims_material(json::array({{{"note_id", 1}, {"title", "Loop"}, {"view", v}}}), "what blocks the order", 20);
    CHECK(lines.size() <= 6);   // each node once
    CHECK(!lines.empty());
}

TEST(claims_material_answers_can_ravi_order_now) {
    const json v = budget_view(answer("yes"));
    const json lines = claims_material(json::array({{{"note_id", 7}, {"title", "Budget sync"}, {"view", v}}}), "Can Ravi order now?");
    CHECK(!lines.empty());
    bool plan = false, pending = false;
    for (const auto &l : lines) {
        const std::string t = l["text"];
        if (t.find("Ravi places the order") == 0) {
            plan = t.find("only if finance approves") != std::string::npos && t.find("does not say it happened") != std::string::npos;
            pending = t.find("Depends on: Finance approval (latest recorded status: pending)") != std::string::npos;
            CHECK_EQ(l["start_sec"], 32);
            CHECK_EQ(l["note_id"], 7);
        }
    }
    CHECK(plan);
    CHECK(pending);
}

TEST(claims_corrected_word_is_rechecked_and_marked) {
    ClaimGraph g = parse_claims(budget_model());
    ClaimCheckStats st;
    check_claims(g, budget_pieces(), answer("yes"), st);
    // The person fixes Thursday to Wednesday: the passage and the node change, the node is checked again.
    json pieces = budget_pieces();
    pieces[3]["text"] = "Correction, Priya will review it on Wednesday.";
    for (auto &n : g.nodes)
        if (n.date == "Thursday") {
            n.date = "Wednesday";
            n.evidence[0].quote = "Correction, Priya will review it on Wednesday.";
            n.corrected = true;
            n.verify = "unchecked";   // as Store::replace_word sets it
        }
    ClaimCheckStats st2;
    check_claims(g, pieces, kFails, st2);   // the check cannot run: unchecked, and says so
    json v = claims_view(claims_to_json(g));
    const json *r = find_node(v, "Priya reviews the budget");
    CHECK(r != nullptr);
    if (r) {
        CHECK_EQ((*r)["date"], "Wednesday");
        CHECK((*r)["corrected"].get<bool>());
        CHECK((*r)["status_text"].get<std::string>().find("You corrected this") != std::string::npos);
    }
    ClaimCheckStats st3;
    check_claims(g, pieces, answer("yes"), st3);
    v = claims_view(claims_to_json(g));
    r = find_node(v, "Priya reviews the budget");
    CHECK(r && (*r)["verify"] == "supported");
    const json lines = claims_material(json::array({{{"note_id", 7}, {"title", "Budget sync"}, {"view", v}}}), "When does Priya review the budget?");
    bool wed = false;
    for (const auto &l : lines)
        if (l["text"].get<std::string>().find("Wednesday") != std::string::npos &&
            l["text"].get<std::string>().find("corrected a word") != std::string::npos) wed = true;
    CHECK(wed);
}

TEST(claims_parse_rejects_bad_shapes) {
    const json mj = json::parse(R"J({"items":[
      {"id":"x","kind":"spaceship","label":"No","quote":"q"},
      {"id":"y","kind":"action","label":"","quote":"q"},
      {"id":"z","kind":"promise","label":"Send the deck","quote":"I'll send the deck."}],
     "links":[{"from":"z","to":"nowhere","relation":"leads_to"},{"from":"z","to":"z","relation":"about"}]})J");
    ClaimGraph g = parse_claims(mj);
    CHECK_EQ(g.nodes.size(), (size_t)1);
    if (!g.nodes.empty()) CHECK_EQ(g.nodes[0].kind, "action");
    CHECK(g.edges.empty());
    CHECK(parse_claims(json::array()).nodes.empty());
}

TEST(claims_store_publish_stale_correct_and_delete) {
    Store s(":memory:");
    const int64_t id = s.create("Budget sync", "en", "/r/b.m4a", "Priya will review the budget on Friday.", 80);
    CHECK(s.set_pieces(id, budget_pieces()));
    const int64_t rev = s.note_revision(id);
    CHECK(rev >= 2);   // new pieces raised it
    json due = s.claims_due(10);
    CHECK_EQ(due.size(), (size_t)1);
    if (!due.empty()) CHECK_EQ(due[0]["mode"], "build");

    ClaimGraph g = parse_claims(budget_model());
    ClaimCheckStats st;
    check_claims(g, s.pieces(id), answer("yes"), st);
    const json graph = claims_to_json(g);
    CHECK(!s.claims_publish(id, rev - 1, graph));   // built from an older transcript: refused, nothing written
    CHECK(s.claims_stored(id)["nodes"].empty());
    CHECK(s.claims_publish(id, rev, graph));
    CHECK(s.claims_publish(id, rev, graph));        // the same revision again: replaced, not doubled
    json stored = s.claims_stored(id);
    CHECK_EQ(stored["nodes"].size(), graph["nodes"].size());
    CHECK_EQ(stored["edges"].size(), graph["edges"].size());
    CHECK_EQ(stored["state"]["status"], "published");
    CHECK(s.claims_due(10).empty());
    {
        const json v = claims_view(stored);
        const json *r = find_node(v, "Priya reviews the budget");
        CHECK(r && (*r)["date"] == "Thursday");
    }

    // Fix a word: Thursday becomes Wednesday everywhere, the map waits for its check, the correction is remembered.
    CHECK(s.replace_word(id, "Thursday", "Wednesday") > 0);
    CHECK_EQ(s.note_revision(id), rev + 1);
    due = s.claims_due(10);
    CHECK_EQ(due.size(), (size_t)1);
    if (!due.empty()) { CHECK_EQ(due[0]["mode"], "recheck"); CHECK_EQ(due[0]["revision"], rev + 1); }
    stored = s.claims_stored(id);
    json v = claims_view(stored);
    const json *r = find_node(v, "Priya reviews the budget");
    CHECK(r != nullptr);
    if (r) {
        CHECK_EQ((*r)["date"], "Wednesday");
        CHECK((*r)["corrected"].get<bool>());
        CHECK_EQ((*r)["verify"], "unchecked");
        CHECK_EQ((*r)["evidence"][0]["quote"], "Correction, Priya will review it on Wednesday.");
    }
    CHECK_EQ(s.note_corrections(id).size(), (size_t)1);
    // The recheck reads the corrected passages and publishes at the new revision: one current assertion.
    ClaimGraph again = claims_from_json(stored);
    ClaimCheckStats st2;
    check_claims(again, s.pieces(id), answer("yes"), st2);
    CHECK(s.claims_publish(id, rev + 1, claims_to_json(again)));
    v = claims_view(s.claims_stored(id));
    int reviews = 0;
    for (const auto &n : v["nodes"]) if (n["label"] == "Priya reviews the budget") ++reviews;
    CHECK_EQ(reviews, 1);
    r = find_node(v, "Priya reviews the budget");
    CHECK(r && (*r)["verify"] == "supported" && (*r)["corrected"].get<bool>());
    CHECK(s.claims_due(10).empty());
    CHECK_EQ(s.claims_maps(5).size(), (size_t)1);

    // Deleting the recording takes its map, its passages and its state.
    CHECK(s.remove(id));
    CHECK(s.claims_stored(id)["nodes"].empty());
    CHECK(s.claims_stored(id)["state"].is_null());
    CHECK(s.claims_maps(5).empty());
}

TEST(claims_correction_marker_read_from_the_whole_passage) {
    // The model's quote leaves out "Correction," and says "it": still the correction of Friday's review.
    json mj = budget_model();
    for (auto &it : mj["items"])
        if (it["id"] == "i6") { it["quote"] = "Priya will review it on Thursday."; it["label"] = "Priya reviews budget"; it.erase("replaces"); }
    for (auto &it : mj["items"]) if (it["id"] == "i2") it["label"] = "Priya reviews budget";
    ClaimGraph g = parse_claims(mj);
    ClaimCheckStats st;
    check_claims(g, budget_pieces(), answer("no"), st);   // a judge that says no to everything: code decides
    const json v = claims_view(claims_to_json(g));
    const json *r = find_node(v, "Priya reviews budget");
    CHECK(r != nullptr);
    if (r) { CHECK_EQ((*r)["date"], "Thursday"); CHECK_EQ((*r)["history"].size(), (size_t)1); }
    // "empty" from the model is nothing.
    json e = json::parse(R"J({"items":[{"id":"a","kind":"action","label":"Revise the estimate","owner":"empty","date":"none",
      "condition":"If finance declines","quote":"If finance declines, we'll revise the estimate.","at":"00:50"}]})J");
    ClaimGraph g2 = parse_claims(e);
    CHECK(!g2.nodes.empty() && g2.nodes[0].owner.empty() && g2.nodes[0].date.empty() && g2.nodes[0].condition == "finance declines");
}

TEST(claims_reply_salvaged_when_cut_off) {
    const std::string cut = "```json\n{\"items\":[{\"id\":\"i1\",\"kind\":\"action\",\"label\":\"Fix login bug\",\"quote\":\"q {x}\"},"
                            "{\"id\":\"i2\",\"kind\":\"action\",\"label\":\"Send the API doc\",\"quo";
    const json j = claims_reply_json(cut);
    CHECK_EQ(j["items"].size(), (size_t)1);
    if (!j["items"].empty()) CHECK_EQ(j["items"][0]["label"], "Fix login bug");
    CHECK(j["links"].empty());
    const json whole = claims_reply_json("Here: {\"items\":[{\"id\":\"a\"}],\"links\":[]} done");
    CHECK_EQ(whole["items"].size(), (size_t)1);
}

TEST(claims_owner_may_be_the_speaker_or_in_telugu_letters) {
    const json pieces = json::array({{{"start_sec", 0}, {"text", "Sumanth: నేను Friday proposal పంపిస్తాను."}},
                                     {{"start_sec", 60}, {"text", "Priya: I will write the migration plan by Thursday and share it with finance."}},
                                     {{"start_sec", 90}, {"text", "Anil: సుమంత్ Monday లోపు pricing పంపిస్తాడు."}}});
    const json mj = json::parse(R"J({"items":[
      {"id":"a","kind":"action","label":"Send the proposal","owner":"Sumanth","date":"Friday","quote":"నేను Friday proposal పంపిస్తాను.","at":"00:00"},
      {"id":"b","kind":"action","label":"Write the migration plan","owner":"Priya","date":"Thursday","quote":"I will write the migration plan by Thursday and share it with finance.","at":"01:00"},
      {"id":"c","kind":"action","label":"Send the pricing","owner":"Sumanth","date":"Monday","quote":"సుమంత్ Monday లోపు pricing పంపిస్తాడు.","at":"01:30"}]})J");
    ClaimGraph g = parse_claims(mj);
    ClaimCheckStats st;
    check_claims(g, pieces, answer("yes"), st);
    const json v = claims_view(claims_to_json(g));
    CHECK(find_node(v, "Send the proposal") != nullptr);          // Sumanth said it ("I")
    CHECK(find_node(v, "Write the migration plan") != nullptr);   // Priya said it
    CHECK(find_node(v, "Send the pricing") != nullptr);           // named in Telugu letters
}
