#include "sve_brainmap.h"
#include <algorithm>
#include <map>
#include <set>
#include <string>
#include <vector>
#include "sve_memory.h"  // memory_on_map, memory_waiting

namespace sve {
namespace {

struct Item {
    std::string ref, label;
    double importance = 0;
    bool is_new = false, low = false, done = false;
    // Waiting to be checked: a memory in the review queue, or a person/topic whose memories all are.
    bool waiting = false;
    int count = 0;
    bool counted = false;
    bool question = false;  // an open question shows as open until done
};

bool has_source(const json &m, int64_t note_id) {
    if (!m.contains("sources") || !m["sources"].is_array()) return false;
    for (const auto &s : m["sources"])
        if (s.is_object() && s.value("note_id", (int64_t)-1) == note_id) return true;
    return false;
}

bool shown_on_map(const json &m) { return memory_on_map(m); }

json item_json(const Item &it) {
    json j = {{"ref", it.ref}, {"label", it.label}, {"importance", it.importance}, {"new", it.is_new},
              {"low_confidence", it.low}, {"done", it.done}, {"count", it.count}, {"waiting", it.waiting}};
    if (it.question) j["open"] = !it.done;
    return j;
}

std::string name_of(const json &list, int64_t id) {
    if (list.is_array())
        for (const auto &e : list)
            if (e.is_object() && e.value("id", (int64_t)-1) == id) return e.value("name", std::string());
    return "";
}

void add_branch(json &out, const std::string &kind, std::vector<Item> items, int per_branch, bool open_first) {
    if (items.empty()) return;
    std::stable_sort(items.begin(), items.end(), [&](const Item &a, const Item &b) {
        if (open_first && a.done != b.done) return !a.done;
        if (a.importance != b.importance) return a.importance > b.importance;
        return !a.waiting && b.waiting;  // kept before waiting at equal importance
    });
    const int cap = std::max(per_branch, 0);
    json arr = json::array();
    for (size_t i = 0; i < items.size() && (int)i < cap; i++) arr.push_back(item_json(items[i]));
    out.push_back({{"kind", kind}, {"items", arr}, {"more", (int)items.size() - (int)arr.size()}});
}

}  // namespace

json build_brain_map(const json &memories, const json &people, const json &topics, const json &meaning_pairs,
                     int64_t note_id, int per_branch, const json &relations, const json &note_links) {
    std::vector<const json *> mems;
    if (memories.is_array())
        for (const auto &m : memories)
            if (m.is_object() && shown_on_map(m) && (note_id <= 0 || has_source(m, note_id))) mems.push_back(&m);

    std::map<int64_t, Item> person_items, topic_items;
    std::vector<Item> promises, decisions, questions;
    std::map<int64_t, std::set<int64_t>> by_person, by_topic;  // entity id -> memory ids
    std::map<int64_t, Item> shown;                             // memory id -> item (promise/decision/question)

    auto touch = [&](std::map<int64_t, Item> &into, const json &list, const char *prefix, int64_t tid, const json &m,
                     const Item &mi) {
        Item &it = into[tid];
        if (it.ref.empty()) {
            it.ref = prefix + std::to_string(tid);
            it.label = name_of(list, tid);
            it.waiting = true;
        }
        it.waiting = it.waiting && mi.waiting;
        it.count++;
        it.importance = std::max(it.importance, mi.importance);
        it.is_new = it.is_new || mi.is_new;
        it.low = it.low || mi.low;
        (void)m;
    };

    for (const json *mp : mems) {
        const json &m = *mp;
        const int64_t id = m.value("id", (int64_t)0);
        Item mi;
        mi.ref = "m" + std::to_string(id);
        mi.label = m.value("text", std::string());
        mi.importance = m.value("importance", 0.0);
        mi.waiting = memory_waiting(m);
        mi.is_new = m.value("review", std::string()) == "new" && !mi.waiting;
        mi.low = m.value("confidence", std::string()) == "low";
        mi.done = m.value("done", 0) != 0;
        const std::string type = m.value("type", std::string());
        if (type == "promise") promises.push_back(mi);
        else if (type == "decision") decisions.push_back(mi);
        else if (type == "question") { mi.question = true; questions.push_back(mi); }
        if (type == "promise" || type == "decision" || type == "question") shown[id] = mi;
        std::set<int64_t> seen;
        if (m.contains("people") && m["people"].is_array())
            for (const auto &p : m["people"]) {
                const int64_t pid = p.value("id", (int64_t)0);
                if (pid <= 0 || !seen.insert(pid).second) continue;
                touch(person_items, people, "t", pid, m, mi);
                by_person[pid].insert(id);
            }
        seen.clear();
        if (m.contains("topics") && m["topics"].is_array())
            for (const auto &t : m["topics"]) {
                const int64_t tid = t.value("id", (int64_t)0);
                if (tid <= 0 || !seen.insert(tid).second) continue;
                touch(topic_items, topics, "t", tid, m, mi);
                by_topic[tid].insert(id);
            }
    }

    // The whole map: people and topics of recordings, with or without memories, counted by their recordings.
    if (note_id <= 0) {
        auto from_notes = [&](std::map<int64_t, Item> &into, const json &list) {
            if (!list.is_array()) return;
            for (const auto &e : list) {
                if (!e.is_object()) continue;
                const int64_t tid = e.value("id", (int64_t)0);
                const int notes = (int)e.value("note_count", (int64_t)0);
                if (tid <= 0 || notes <= 0) continue;
                Item &it = into[tid];
                if (it.ref.empty()) {
                    it.ref = "t" + std::to_string(tid);
                    it.label = e.value("name", std::string());
                }
                it.waiting = false;  // a recording's topic is not waiting for a check
                it.count = std::max(it.count, notes);
                it.importance = std::max(it.importance, std::min(2.0, 0.5 + 0.5 * notes));
            }
        };
        from_notes(person_items, people);
        from_notes(topic_items, topics);
    }

    // A promise's open/closed state is not a topic's: topics and people are never "done".
    std::vector<Item> ppl, tps;
    for (auto &kv : person_items) ppl.push_back(kv.second);
    for (auto &kv : topic_items) tps.push_back(kv.second);

    json out = {{"center", {{"kind", note_id > 0 ? "recording" : "you"}, {"note_id", note_id > 0 ? note_id : 0}}},
                {"branches", json::array()}, {"links", json::array()}};
    json &br = out["branches"];
    add_branch(br, "people", ppl, per_branch, false);
    add_branch(br, "topics", tps, per_branch, false);
    add_branch(br, "promises", promises, per_branch, true);
    add_branch(br, "decisions", decisions, per_branch, true);
    add_branch(br, "questions", questions, per_branch, true);

    int total = 0;
    std::set<std::string> shown_refs;
    for (const auto &b : br) {
        total += b["more"].get<int>();  // items beyond the cap still count toward "few"
        for (const auto &it : b["items"]) { total++; shown_refs.insert(it["ref"].get<std::string>()); }
    }
    out["list"] = total < 8;

    // Links among memories that are drawn: a shared person or topic, then meaning.
    json &links = out["links"];
    auto on_map = [&](int64_t id) { return shown_refs.count("m" + std::to_string(id)) > 0; };
    auto share = [&](const std::map<int64_t, std::set<int64_t>> &groups, const char *kind) {
        std::set<std::pair<int64_t, int64_t>> done;
        for (const auto &g : groups) {
            std::vector<int64_t> ids;
            for (int64_t id : g.second) if (on_map(id)) ids.push_back(id);
            for (size_t i = 0; i < ids.size(); i++)
                for (size_t j = i + 1; j < ids.size(); j++)
                    if (done.insert({ids[i], ids[j]}).second)
                        links.push_back({{"a", "m" + std::to_string(ids[i])}, {"b", "m" + std::to_string(ids[j])}, {"kind", kind}});
        }
    };
    share(by_person, "person");
    share(by_topic, "topic");

    // People and topics on the same recording (whole map only), both drawn.
    if (note_id <= 0 && note_links.is_array()) {
        std::map<int64_t, std::vector<std::string>> by_note;
        for (const auto &l : note_links) {
            if (!l.is_object()) continue;
            const int64_t n = l.value("note_id", (int64_t)0), t = l.value("topic_id", (int64_t)0);
            const std::string ref = "t" + std::to_string(t);
            if (n > 0 && t > 0 && shown_refs.count(ref)) by_note[n].push_back(ref);
        }
        std::set<std::pair<std::string, std::string>> done;
        for (const auto &kv : by_note) {
            const auto &refs = kv.second;
            for (size_t i = 0; i < refs.size(); i++)
                for (size_t j = i + 1; j < refs.size(); j++) {
                    auto key = std::minmax(refs[i], refs[j]);
                    if (refs[i] == refs[j] || !done.insert({key.first, key.second}).second) continue;
                    links.push_back({{"a", key.first}, {"b", key.second}, {"kind", "together"}});
                }
        }
    }

    // Accepted relations: a person to what they decided or asked, and a person to the person they told or asked.
    if (relations.is_array()) {
        std::set<std::string> drawn;
        for (const auto &r : relations) {
            if (!r.is_object() || r.value("status", std::string("accepted")) != "accepted") continue;
            const std::string rel = r.value("relation", std::string()), to_kind = r.value("to_kind", std::string());
            if (rel != "decided" && rel != "asked" && rel != "told") continue;
            const json ft = r.contains("from_topic") ? r["from_topic"] : json(nullptr);
            if (r.value("from_kind", std::string()) != "person" || !ft.is_number_integer()) continue;
            const std::string a = "t" + std::to_string(ft.get<int64_t>());
            std::string b;
            if (to_kind == "decision" || to_kind == "question") {
                const json mid = r.contains("memory_id") ? r["memory_id"] : json(nullptr);
                if (mid.is_number_integer()) b = "m" + std::to_string(mid.get<int64_t>());
            } else if (to_kind == "person") {
                const json tt = r.contains("to_topic") ? r["to_topic"] : json(nullptr);
                if (tt.is_number_integer()) b = "t" + std::to_string(tt.get<int64_t>());
            }
            if (b.empty() || a == b || !shown_refs.count(a) || !shown_refs.count(b)) continue;
            if (!drawn.insert(a + ">" + b + ":" + rel).second) continue;
            links.push_back({{"a", a}, {"b", b}, {"kind", "relation"}, {"label", rel}});
        }
    }

    // Meaning: cosine >= 0.8, strongest first, at most 2 per memory, both memories eligible.
    struct Pair { int64_t a, b; double cos; };
    std::vector<Pair> pairs;
    if (meaning_pairs.is_array())
        for (const auto &p : meaning_pairs) {
            if (!p.is_object() || !p.contains("a") || !p.contains("b") || !p.contains("cos")) continue;
            if (!p["a"].is_number_integer() || !p["b"].is_number_integer() || !p["cos"].is_number()) continue;
            const int64_t a = p["a"].get<int64_t>(), b = p["b"].get<int64_t>();
            const double c = p["cos"].get<double>();
            if (a != b && c >= 0.8 && shown.count(a) && shown.count(b)) pairs.push_back({a, b, c});
        }
    std::stable_sort(pairs.begin(), pairs.end(), [](const Pair &x, const Pair &y) { return x.cos > y.cos; });
    std::map<int64_t, int> used;
    std::set<std::pair<int64_t, int64_t>> seen;
    for (const auto &p : pairs) {
        auto key = std::make_pair(std::min(p.a, p.b), std::max(p.a, p.b));
        if (used[p.a] >= 2 || used[p.b] >= 2 || !on_map(p.a) || !on_map(p.b) || !seen.insert(key).second) continue;
        used[p.a]++;
        used[p.b]++;
        links.push_back({{"a", "m" + std::to_string(p.a)}, {"b", "m" + std::to_string(p.b)}, {"kind", "meaning"}});
    }
    return out;
}

}  // namespace sve

// ---- A recording's decision map ------------------------------------------------------------------------------
#include <cctype>
#include <cstdio>
#include <cstring>
#include <functional>
#include "sve_textmatch.h"   // match_tokens, canonical_facts, name_in
#include "sve_verify.h"      // undecided, negated, binding_conflict, quote_supports, said_check
#include "sve_memory.h"      // said_in_telugu, parse_yes_no

namespace sve {
namespace {

const std::set<std::string> kNodeKinds = {"topic", "person", "decision", "action", "concept",
                                          "example", "exception", "question", "idea"};
const std::set<std::string> kRelations = {"assigned_to", "requires", "if_yes", "if_no", "leads_to", "explains",
                                          "example_of", "exception_to", "depends_on", "about", "part_of", "disputed"};
const std::set<std::string> kModalities = {"stated", "conditional", "tentative", "question"};
const std::set<std::string> kStatuses = {"pending", "open", "decided", "done"};

std::string str_of(const json &o, const char *k) {
    if (!o.is_object() || !o.contains(k) || !o[k].is_string()) return "";
    std::string s = o[k].get<std::string>();
    size_t a = s.find_first_not_of(" \t\n\r"), b = s.find_last_not_of(" \t\n\r");
    return a == std::string::npos ? "" : s.substr(a, b - a + 1);
}

std::string lower_ascii(std::string s) {
    for (auto &c : s) if ((unsigned char)c < 0x80) c = (char)std::tolower((unsigned char)c);
    return s;
}

// A field the model filled with a word for "nothing" ("empty", "none", "n/a", "-"): nothing.
std::string field_of(const json &o, const char *k) {
    std::string s;
    if (o.is_object() && o.contains(k) && o[k].is_string()) {
        s = o[k].get<std::string>();
        size_t a = s.find_first_not_of(" \t\n\r"), b = s.find_last_not_of(" \t\n\r");
        s = a == std::string::npos ? "" : s.substr(a, b - a + 1);
    }
    std::string low;
    for (char c : s) low += (unsigned char)c < 0x80 ? (char)std::tolower((unsigned char)c) : c;
    if (low == "empty" || low == "none" || low == "n/a" || low == "na" || low == "-" || low == "null" || low == "unknown" ||
        low == "nobody" || low == "not specified" || low == "not mentioned")
        return "";
    return s;
}

bool has_any(const std::string &text, const std::vector<const char *> &marks) {
    const std::string low = " " + lower_ascii(text) + " ";
    for (const char *m : marks) if (low.find(m) != std::string::npos) return true;
    return false;
}

// "if", "unless", "once", "provided", "in case", "only when", Telugu "అయితే"/"ఐతే"/"తే ".
bool conditional_words(const std::string &t) {
    return has_any(t, {" if ", " if,", " unless ", " once ", " provided ", " in case ", " only when ", " depending on ",
                       " depends on ", " only after ", " after ", " as soon as ", "అయితే", "ఐతే", "ఒకవేళ", "తర్వాతే",
                       "తర్వాత", "తరువాత"});
}
bool tentative_words(const std::string &t) {
    return has_any(t, {" could ", " might ", " may ", " maybe ", " perhaps ", " possibly ", " thinking of ",
                       " not sure ", "కావచ్చు", "ఏమో", "చేయొచ్చు", "చేయవచ్చు"});
}
// Said as still open: what "pending" in the map may rest on.
bool pending_words(const std::string &t) {
    return has_any(t, {"pending", "not yet", "still open", "awaiting", "waiting for", "on hold", "not decided",
                       "undecided", "to be decided", " tbd", "పెండింగ్", "ఇంకా", "నిర్ణయించలేదు"});
}
// An explicit correction of something said earlier.
bool correction_words(const std::string &t) {
    return has_any(t, {"correction", "actually", "instead", " rather ", "changed to", "moved to", "sorry,", " i mean",
                       "scratch that", "not friday", "update:", "సవరణ", "కాదు,", "మార్చ"});
}
bool dependency_words(const std::string &t) {
    return conditional_words(t) || has_any(t, {" require", " needs ", " need ", " depend", " after ", " until ",
                                               " before ", " waiting", " approval", " blocked", " blocks "});
}

// Sentences of a quote: split at . ! ? and the Telugu full stop.
std::vector<std::string> sentences_of(const std::string &q) {
    std::vector<std::string> out;
    std::string cur;
    for (size_t i = 0; i < q.size(); ++i) {
        cur += q[i];
        if (q[i] == '.' || q[i] == '!' || q[i] == '?' || q.compare(i, 3, "\xE0\xA5\xA4") == 0) {
            if (cur.find_first_not_of(" .!?") != std::string::npos) out.push_back(cur);
            cur.clear();
        }
    }
    if (cur.find_first_not_of(" .!?") != std::string::npos) out.push_back(cur);
    return out;
}

bool facts_in(const std::string &words, const std::string &text) {
    const auto need = canonical_facts(words);
    if (need.empty()) {   // a date said without a weekday or number: its words, whole
        const auto w = match_tokens(words), t = match_tokens(text);
        for (const auto &x : w) if (std::find(t.begin(), t.end(), x) == t.end()) return false;
        return !w.empty();
    }
    const auto have = canonical_facts(text);
    for (const auto &f : need) if (std::find(have.begin(), have.end(), f) == have.end()) return false;
    return true;
}

std::string slug(const std::string &s) {
    std::string out;
    for (const auto &t : match_tokens(s)) {
        if (out.size() > 40) break;
        if (!out.empty()) out += "-";
        out += t;
    }
    return out.empty() ? "item" : out;
}

int64_t parse_mmss(const json &v) {
    if (v.is_number_integer()) return std::max<int64_t>(0, v.get<int64_t>());
    if (!v.is_string()) return -1;
    const std::string s = v.get<std::string>();
    int a = 0, b = 0, c = 0;
    if (sscanf(s.c_str(), "%d:%d:%d", &a, &b, &c) == 3) return a * 3600 + b * 60 + c;
    if (sscanf(s.c_str(), "%d:%d", &a, &b) == 2) return a * 60 + b;
    return -1;
}

std::string mmss(int64_t sec) {
    char b[16];
    snprintf(b, sizeof b, "%02d:%02d", (int)(sec / 60), (int)(sec % 60));
    return b;
}

// The index of the piece that starts at sec (else the last one before it), -1 for none.
int piece_index(const json &pieces, int64_t sec) {
    int best = -1;
    if (!pieces.is_array() || sec < 0) return -1;
    for (size_t i = 0; i < pieces.size(); ++i)
        if (jint(pieces[i], "start_sec", 0) <= sec) best = (int)i;
    return best;
}

bool near_evidence(const json &pieces, const std::vector<ClaimSpan> &a, const std::vector<ClaimSpan> &b, int within) {
    for (const auto &x : a)
        for (const auto &y : b) {
            const int i = piece_index(pieces, x.start_sec), j = piece_index(pieces, y.start_sec);
            if (i >= 0 && j >= 0 && std::abs(i - j) <= within) return true;
        }
    return false;
}

std::string all_quotes(const std::vector<ClaimSpan> &ev) {
    std::string s;
    for (const auto &e : ev) s += e.quote + " ";
    return s;
}

// "Priya: I will ..." -> "Priya": who said a passage, when the transcript names them.
std::string speaker_prefix(const std::string &text) {
    const size_t colon = text.find(':');
    if (colon == std::string::npos || colon == 0 || colon > 40) return "";
    std::string who = text.substr(0, colon);
    if (who.find_first_of(".!?") != std::string::npos) return "";
    size_t a = who.find_first_not_of(' ');
    return a == std::string::npos ? "" : who.substr(a);
}

bool second_person(const std::string &sentence) {
    return has_any(sentence, {" you ", " you,", " your ", " you'll ", " you will ", "మీరు", "నువ్వు", "మీ ", "నీ "});
}

// The owner is said in this sentence (in English or Telugu letters), or is who said the passage it sits in, or is the
// person the speaker tells to do it ("you ... on Saturday", said to the owner by someone else).
bool owner_said(const std::string &owner, const std::string &sentence, const std::string &speaker) {
    if (owner.empty()) return true;
    if (!speaker.empty() && lower_ascii(speaker) != lower_ascii(owner) && second_person(" " + sentence + " ")) return true;
    if (name_in(owner, sentence) || lower_ascii(sentence).find(lower_ascii(owner)) != std::string::npos) return true;
    if (!speaker.empty() && (lower_ascii(speaker) == lower_ascii(owner) || name_in(owner, speaker))) return true;
    return said_in_telugu(owner, sentence);
}

// The whole passages an item's quotes sit in (a model copy may leave out "Correction," at the start).
std::string passages_of(const std::vector<ClaimSpan> &ev, const json &pieces) {
    std::string s;
    if (pieces.is_array())
        for (const auto &e : ev)
            for (const auto &p : pieces)
                if (jint(p, "start_sec", -2) == e.start_sec) { s += jstr(p, "text") + " "; break; }
    return s + all_quotes(ev);
}

// Locates each span's quote in the passages: its start_sec becomes the piece's. False when none is said.
bool locate_spans(std::vector<ClaimSpan> &ev, const json &pieces) {
    std::vector<ClaimSpan> kept;
    for (auto e : ev) {
        const QuoteHit h = locate_quote(pieces, e.quote, e.start_sec);
        if (!h.found) continue;
        e.start_sec = h.start_sec;
        if (std::none_of(kept.begin(), kept.end(), [&](const ClaimSpan &k) { return k.start_sec == e.start_sec && k.quote == e.quote; }))
            kept.push_back(e);
    }
    ev = kept;
    return !ev.empty();
}

std::string default_verb(const std::string &rel) {
    static const std::map<std::string, std::string> v = {
        {"assigned_to", "assigned to"}, {"requires", "requires"}, {"if_yes", "if yes"}, {"if_no", "if no"},
        {"leads_to", "leads to"}, {"explains", "explains"}, {"example_of", "example of"}, {"exception_to", "exception to"},
        {"depends_on", "depends on"}, {"about", "about"}, {"part_of", "part of"}, {"disputed", "disagree"}};
    auto it = v.find(rel);
    return it == v.end() ? rel : it->second;
}

// The sentence a node says, for the yes/no check: "Ravi places the order (Ravi, Friday, only if finance approves)".
std::string node_sentence(const ClaimNode &n) {
    std::string s = n.label;
    std::vector<std::string> extra;
    if (!n.owner.empty() && lower_ascii(n.label).find(lower_ascii(n.owner)) == std::string::npos) extra.push_back("by " + n.owner);
    if (!n.date.empty()) extra.push_back(n.date);
    if (!n.condition.empty()) extra.push_back("only if " + n.condition);
    if (n.status == "pending") extra.push_back("still pending");
    if (!extra.empty()) {
        s += " (";
        for (size_t i = 0; i < extra.size(); ++i) s += (i ? ", " : "") + extra[i];
        s += ")";
    }
    return s;
}

// One yes/no question: 1 yes, 0 no, -1 unknown (no judge, a failed call, an unclear answer, or no budget left).
int ask_judge(const ModelFn &judge, ClaimCheckStats &st, int max_judge, const std::string &passage, const std::string &claim,
              const json &pieces = json()) {
    if (!judge || st.judge_calls >= max_judge) { st.unjudged++; return -1; }
    st.judge_calls++;
    const std::string sys = "You check a map of a recording against what was said. Answer with one word: yes or no.";
    // The transcript around it, as the notes check reads it ("it" in a passage may name what an earlier one said).
    const std::string around = pieces.is_array() && !pieces.empty() ? judge_context(claim + " " + passage, pieces, 3000) : "";
    const std::string prompt = (around.empty() ? "" : "The recording:\n" + around + "\n\n") +
                               "The map item rests on these words:\n\"" + passage + "\"\n\n"
                               "Map item: " + claim + "\n\nIs the map item what the recording says? A plan counts as a plan "
                               "(\"will review\" supports \"reviews\"). Answer no if it is more certain, less conditional, "
                               "or about someone or something else. Answer yes or no.";
    std::string out;
    if (!judge("claims_check", sys, prompt, 4, out)) { st.unjudged++; return -1; }
    const int v = parse_yes_no(out);
    if (v < 0) st.unjudged++;
    return v;
}

// context: the passages of the item this one corrects ("Correction, Priya will review it on Thursday" says "it" for
// the budget): they may show what the item is about, never its owner, date or condition.
void check_node(ClaimNode &n, const json &pieces, const ModelFn &judge, ClaimCheckStats &st, int max_judge,
                const std::string &context = "") {
    if (n.verify == "contradicted") return;
    if (n.verify == "supported") return;   // checked already (a corrected word sets it back to unchecked)
    n.why.clear();
    // Done, pending and open are said of decisions, actions and questions; a concept or topic has no such status.
    if (n.kind != "decision" && n.kind != "action" && n.kind != "question") n.status = "";
    if (!locate_spans(n.evidence, pieces)) { n.verify = "contradicted"; n.why = "quote_not_found"; return; }
    const std::string q = all_quotes(n.evidence);
    if (!quote_supports(n.label, q) && (context.empty() || !quote_supports(n.label, context))) {
        n.verify = "contradicted";
        n.why = "unrelated_quote";
        return;
    }
    if (n.kind == "person" || n.kind == "topic" || n.kind == "concept") { n.verify = "supported"; return; }
    // The owner and the date said with the action: in one sentence of the passage, or by the speaker named.
    // "I"/"నేను" as the owner is whoever said it; another pronoun names nobody.
    if (!n.owner.empty() && is_pronoun(n.owner)) {
        std::string sp;
        for (const auto &p : pieces)
            if (!n.evidence.empty() && jint(p, "start_sec", -2) == n.evidence[0].start_sec) { sp = speaker_prefix(jstr(p, "text")); break; }
        const std::string low = lower_ascii(n.owner);
        n.owner = (low == "i" || low == "me" || n.owner == "నేను") ? sp : "";
    }
    if (!n.owner.empty() || !n.date.empty()) {
        if (!n.date.empty() && !facts_in(n.date, q)) { n.verify = "contradicted"; n.why = "date_not_said"; return; }
        bool together = false;
        for (const auto &e : n.evidence) {
            std::string speaker;
            for (const auto &p : pieces)
                if (jint(p, "start_sec", -2) == e.start_sec) { speaker = speaker_prefix(jstr(p, "text")); break; }
            for (const auto &snt : sentences_of(e.quote)) {
                const std::string named = speaker_prefix(snt);   // "Ravi: Monday works" is Ravi's, not the passage's
                if (!named.empty()) speaker = named;
                if (owner_said(n.owner, snt, speaker) && (n.date.empty() || facts_in(n.date, snt))) together = true;
            }
        }
        if (!together) {
            const std::string line = n.label + (n.owner.empty() ? "" : " — " + n.owner) + (n.date.empty() ? "" : " — " + n.date);
            // A date must be said in a sentence its owner says or is named in (Monday said by another speaker, in the
            // next passage, is theirs). An owner with no date: the transcript's own window rule (binding_conflict).
            const std::string miss = n.date.empty() ? binding_conflict(line, pieces) : "date";
            if (!miss.empty()) { n.verify = "contradicted"; n.why = "owner_or_date_not_with_action"; return; }
        }
    }
    // A condition must be said as one, and what is said as conditional or tentative stays so.
    if (!n.condition.empty() && !conditional_words(q)) { n.verify = "contradicted"; n.why = "condition_not_said"; return; }
    if (!n.condition.empty()) n.modality = "conditional";
    else if (conditional_words(q) && (n.kind == "action" || n.kind == "decision") && n.modality == "stated") n.modality = "conditional";
    if (n.modality != "conditional" && tentative_words(q) && n.modality != "question") n.modality = "tentative";
    if (n.kind == "question") { n.modality = "question"; if (n.status.empty()) n.status = "open"; }
    if (n.status == "pending" && !pending_words(q) && !undecided(q)) n.status = "";
    if ((n.kind == "decision") && pending_words(q) && n.status != "pending") n.status = "pending";
    if (n.status == "decided" && undecided(q)) n.status = "pending";
    // Code says it; a weak match, or a label the passage negates, goes to the yes/no check.
    const json ev_pieces = [&] {
        json a = json::array();
        for (const auto &e : n.evidence) a.push_back({{"start_sec", e.start_sec}, {"text", e.quote}});
        // A said correction's words are read with what it corrects: its owner and date were found in its own
        // sentence above; what it is about may only be said in the earlier passage.
        if (!context.empty()) a.push_back({{"start_sec", 0}, {"text", context}});
        return a;
    }();
    const int said = said_check(n.label, ev_pieces);
    if (said == 1) { n.verify = "supported"; return; }
    if (said == -1 && !n.corrected) { n.verify = "contradicted"; n.why = "number_not_said"; return; }
    const int v = ask_judge(judge, st, max_judge,
                            context.empty() ? q : "Said first: " + context + "\nThen corrected: " + q, node_sentence(n), pieces);
    if (v == 1) n.verify = "supported";
    // The person corrected a word here: a "no" never hides their correction; it stays drawn, marked not checked.
    else if (v == 0 && n.corrected) { n.verify = "unchecked"; n.why = "judge_no_after_correction"; }
    else if (v == 0) { n.verify = "contradicted"; n.why = "judge_no"; }
    else { n.verify = "unchecked"; n.why = n.corrected ? "corrected" : "not_judged"; }
}

void check_edge(ClaimEdge &e, std::map<std::string, ClaimNode *> &by_key, const json &pieces, const ModelFn &judge,
                ClaimCheckStats &st, int max_judge) {
    if (e.verify == "contradicted") return;
    auto a = by_key.find(e.from), b = by_key.find(e.to);
    if (a == by_key.end() || b == by_key.end() || a->second->verify == "contradicted" || b->second->verify == "contradicted") {
        e.verify = "contradicted";
        e.why = "endpoint";
        return;
    }
    if (e.relation == "disputed") { e.verify = "unchecked"; e.why = "disputed"; return; }
    if (e.verify == "supported") return;
    if (!locate_spans(e.evidence, pieces)) {
        // A link with no passage of its own leans on its ends' when they sit together.
        if (near_evidence(pieces, a->second->evidence, b->second->evidence, 1)) e.evidence = b->second->evidence;
        else { e.verify = "contradicted"; e.why = "quote_not_found"; return; }
    }
    const std::string q = all_quotes(e.evidence);
    auto end_said = [&](const ClaimNode &n) {
        return quote_supports(n.label, q) || (!n.owner.empty() && name_in(n.owner, q)) ||
               near_evidence(pieces, n.evidence, e.evidence, 1);
    };
    if (!end_said(*a->second) || !end_said(*b->second)) { e.verify = "contradicted"; e.why = "endpoint_not_in_passage"; return; }
    const std::string rel = e.relation;
    if ((rel == "if_yes" || rel == "if_no") && !conditional_words(q)) { e.verify = "contradicted"; e.why = "condition_not_said"; return; }
    if ((rel == "requires" || rel == "depends_on") && !dependency_words(q)) { e.verify = "contradicted"; e.why = "dependency_not_said"; return; }
    // Structure code can see: who does it, a dependency or a branch said as one. Everything else (about, part of,
    // cause, explanation, example, exception) is a claim about meaning: the yes/no check decides.
    if (rel == "assigned_to" || rel == "requires" || rel == "if_yes" || rel == "if_no") {
        e.verify = "supported";
        return;
    }
    // A teacher's own words for it: "for example" / "ఉదాహరణ", "exception" / "except" / "మినహాయింపు".
    const std::string around = passages_of(e.evidence, pieces) + " " + passages_of(b->second->evidence, pieces);
    if (rel == "example_of" && has_any(around, {"example", "for instance", "such as", "ఉదాహరణ", "ఉదా."})) { e.verify = "supported"; return; }
    if (rel == "exception_to" && has_any(around, {"exception", "except", "unlike", "మినహాయింపు", "తప్ప"})) { e.verify = "supported"; return; }
    const int v = ask_judge(judge, st, max_judge, q,
                            "\"" + a->second->label + "\" " + (e.verb.empty() ? default_verb(rel) : e.verb) + " \"" + b->second->label + "\"",
                            pieces);
    if (v == 1) e.verify = "supported";
    else if (v == 0) { e.verify = "contradicted"; e.why = "judge_no"; }
    else { e.verify = "unchecked"; e.why = "not_judged"; }
}

double overlap(const std::string &a, const std::string &b) {
    auto ta = match_tokens(a), tb = match_tokens(b);
    std::set<std::string> sa(ta.begin(), ta.end()), sb(tb.begin(), tb.end());
    if (sa.empty() || sb.empty()) return 0;
    int common = 0;
    for (const auto &x : sa) common += sb.count(x) ? 1 : 0;
    return (double)common / (double)std::min(sa.size(), sb.size());
}

}  // namespace

std::string claims_prompt(const json &pieces, const json &seed, const std::string &lang_name) {
    std::string lines;
    if (pieces.is_array())
        for (const auto &p : pieces) lines += "[" + mmss(jint(p, "start_sec", 0)) + "] " + jstr(p, "text") + "\n";
    std::string found;
    if (seed.is_array())
        for (const auto &m : seed) {
            const std::string t = jstr(m, "type");
            if (t == "decision" || t == "promise" || t == "question") found += "- " + t + ": " + jstr(m, "text") + "\n";
        }
    return "Below is a recording, one line per passage: [mm:ss] what was said.\n\n" + lines +
           (found.empty() ? "" : "\nAlready found in it (a starting point; check it against the passages):\n" + found) +
           "\nDraw the recording's map: its topics, decisions, actions and open questions (for a lesson: concepts, "
           "explanations, examples and exceptions), and how they connect. Write labels in " + lang_name + ".\n"
           "Return exactly one compact JSON object and nothing else; leave out every key that would be empty:\n"
           "{\"items\":[{\"id\":\"i1\",\"kind\":\"topic|person|decision|action|concept|example|exception|question|idea\","
           "\"label\":\"2-6 words\",\"owner\":\"who does it, as said, or empty\",\"date\":\"the day or date as said, or empty\","
           "\"condition\":\"what it depends on, as said, or empty\",\"modality\":\"stated|conditional|tentative|question\","
           "\"status\":\"pending|open|decided|done, or empty\",\"replaces\":\"the id of an earlier item this explicitly "
           "corrects, or empty\",\"quote\":\"the exact words said\",\"at\":\"mm:ss\"}],\n"
           " \"links\":[{\"from\":\"i1\",\"to\":\"i2\",\"relation\":\"assigned_to|requires|if_yes|if_no|leads_to|explains|"
           "example_of|exception_to|depends_on|about|part_of\",\"verb\":\"2-4 words\",\"condition\":\"\",\"quote\":\"the exact "
           "words said\",\"at\":\"mm:ss\"}]}\n"
           "Rules:\n- Copy every quote word for word from one or two passages.\n"
           "- A label names the thing itself (\"Priya reviews the budget\", \"Finance approval\"), never \"it\" or \"this\", "
           "and is not a copy of the quote.\n"
           "- Something that depends on another thing (\"if finance approves\") is conditional: it has not happened. Use "
           "if_yes and if_no links from the decision to each branch.\n"
           "- Keep \"pending\", \"could\" and \"might\" as said. Never state as done what was only planned.\n"
           "- When the speaker corrects something said earlier (\"correction\", \"actually\", \"instead\"), write the new "
           "item and put the earlier item's id in \"replaces\".\n"
           "- Only links the recording itself says. At most " + std::to_string(kMaxClaimNodes) + " items and " +
           std::to_string(kMaxClaimEdges) + " links.";
}

json claims_reply_json(const std::string &reply) {
    json out = {{"items", json::array()}, {"links", json::array()}};
    // The complete object, from its first "{" to the matching "}".
    const size_t first = reply.find('{');
    if (first != std::string::npos) {
        const size_t last = reply.rfind('}');
        if (last != std::string::npos && last > first) {
            json whole = json::parse(reply.substr(first, last - first + 1), nullptr, false);
            if (whole.is_object() && whole.contains("items") && whole["items"].is_array()) return whole;
        }
    }
    // Cut off: each complete {...} inside the "items" and "links" arrays.
    auto objects_after = [&](const char *key) {
        json arr = json::array();
        const size_t k = reply.find(std::string("\"") + key + "\"");
        if (k == std::string::npos) return arr;
        size_t i = reply.find('[', k);
        if (i == std::string::npos) return arr;
        int depth = 0;
        bool in_str = false, esc = false;
        size_t start = std::string::npos;
        for (++i; i < reply.size(); ++i) {
            const char c = reply[i];
            if (in_str) {
                if (esc) esc = false;
                else if (c == '\\') esc = true;
                else if (c == '"') in_str = false;
                continue;
            }
            if (c == '"') { in_str = true; continue; }
            if (c == '{') { if (depth++ == 0) start = i; }
            else if (c == '}') {
                if (--depth == 0 && start != std::string::npos) {
                    json o = json::parse(reply.substr(start, i - start + 1), nullptr, false);
                    if (o.is_object()) arr.push_back(o);
                    start = std::string::npos;
                }
                if (depth < 0) break;
            } else if (c == ']' && depth == 0) break;
        }
        return arr;
    };
    out["items"] = objects_after("items");
    out["links"] = objects_after("links");
    return out;
}

ClaimGraph parse_claims(const json &mj) {
    ClaimGraph g;
    if (!mj.is_object()) return g;
    std::map<std::string, std::string> key_of;   // the model's id -> stable key
    std::set<std::string> used;
    if (mj.contains("items") && mj["items"].is_array())
        for (const auto &it : mj["items"]) {
            if ((int)g.nodes.size() >= kMaxClaimNodes) break;
            ClaimNode n;
            n.kind = lower_ascii(str_of(it, "kind"));
            if (n.kind == "promise" || n.kind == "task") n.kind = "action";
            n.label = str_of(it, "label");
            if (!kNodeKinds.count(n.kind) || n.label.empty() || n.label.size() > 200) continue;
            n.owner = field_of(it, "owner");
            n.date = field_of(it, "date");
            n.condition = field_of(it, "condition");
            for (const char *lead : {"only if ", "if ", "If ", "Only if "})
                if (n.condition.rfind(lead, 0) == 0) { n.condition = n.condition.substr(strlen(lead)); break; }
            n.modality = lower_ascii(str_of(it, "modality"));
            if (!kModalities.count(n.modality)) n.modality = n.condition.empty() ? "stated" : "conditional";
            n.status = lower_ascii(str_of(it, "status"));
            if (!kStatuses.count(n.status)) n.status = "";
            const std::string quote = str_of(it, "quote");
            if (!quote.empty()) n.evidence.push_back({parse_mmss(it.contains("at") ? it["at"] : json()), quote});
            std::string key = n.kind + ":" + slug(n.label + (n.date.empty() ? "" : " " + n.date));
            for (int i = 2; used.count(key); ++i) key = n.kind + ":" + slug(n.label) + "-" + std::to_string(i);
            used.insert(key);
            n.key = key;
            const std::string id = str_of(it, "id");
            if (!id.empty()) key_of[id] = key;
            n.replaces = field_of(it, "replaces");   // a model id; resolved below
            g.nodes.push_back(n);
        }
    for (auto &n : g.nodes) {
        auto r = key_of.find(n.replaces);
        n.replaces = (r == key_of.end() || r->second == n.key) ? "" : r->second;
    }
    if (mj.contains("links") && mj["links"].is_array())
        for (const auto &l : mj["links"]) {
            if ((int)g.edges.size() >= kMaxClaimEdges) break;
            auto a = key_of.find(str_of(l, "from")), b = key_of.find(str_of(l, "to"));
            ClaimEdge e;
            e.relation = lower_ascii(str_of(l, "relation"));
            if (a == key_of.end() || b == key_of.end() || a->second == b->second || !kRelations.count(e.relation) ||
                e.relation == "disputed")
                continue;
            e.from = a->second;
            e.to = b->second;
            e.verb = field_of(l, "verb");
            // A verb that is a relation's name ("if_yes") or too long is no label: the view writes one.
            if (e.verb.size() > 40 || e.verb.find('_') != std::string::npos || kRelations.count(lower_ascii(e.verb))) e.verb.clear();
            e.condition = field_of(l, "condition");
            const std::string quote = str_of(l, "quote");
            if (!quote.empty()) e.evidence.push_back({parse_mmss(l.contains("at") ? l["at"] : json()), quote});
            g.edges.push_back(e);
        }
    return g;
}

void check_claims(ClaimGraph &g, const json &pieces, const ModelFn &judge, ClaimCheckStats &st, int max_judge) {
    // The same thing said twice: one node with both passages.
    for (size_t i = 0; i < g.nodes.size(); ++i)
        for (size_t j = i + 1; j < g.nodes.size(); ++j) {
            ClaimNode &a = g.nodes[i], &b = g.nodes[j];
            if (a.kind != b.kind || lower_ascii(a.label) != lower_ascii(b.label) || lower_ascii(a.owner) != lower_ascii(b.owner) ||
                lower_ascii(a.date) != lower_ascii(b.date) || b.key.empty())
                continue;
            for (const auto &e : b.evidence) a.evidence.push_back(e);
            for (auto &e : g.edges) {
                if (e.from == b.key) e.from = a.key;
                if (e.to == b.key) e.to = a.key;
            }
            for (auto &n : g.nodes) if (n.replaces == b.key) n.replaces = a.key;
            b.key.clear();
        }
    g.nodes.erase(std::remove_if(g.nodes.begin(), g.nodes.end(), [](const ClaimNode &n) { return n.key.empty(); }), g.nodes.end());

    // Where each passage is (a quote not said keeps its place for check_node to fail), so order can be compared.
    for (auto &n : g.nodes) {
        std::vector<ClaimSpan> ev = n.evidence;
        if (locate_spans(ev, pieces)) n.evidence = ev;
    }
    // A later action by the same person, about the same thing, on another day, that says it corrects: it replaces the
    // earlier one even when the model did not say so.
    for (size_t i = 0; i < g.nodes.size(); ++i)
        for (size_t j = 0; j < g.nodes.size(); ++j) {
            ClaimNode &old = g.nodes[i], &nu = g.nodes[j];
            if (i == j || !nu.replaces.empty() || old.kind != nu.kind || old.kind != "action" || old.owner.empty() ||
                lower_ascii(old.owner) != lower_ascii(nu.owner) || lower_ascii(old.date) == lower_ascii(nu.date) ||
                old.evidence.empty() || nu.evidence.empty() || nu.evidence[0].start_sec <= old.evidence[0].start_sec ||
                overlap(old.label, nu.label) < 0.6 || !correction_words(passages_of(nu.evidence, pieces)))
                continue;
            nu.replaces = old.key;
        }
    {
        std::map<std::string, std::string> quotes_of;
        for (const auto &n : g.nodes) quotes_of[n.key] = all_quotes(n.evidence);
        for (auto &n : g.nodes) {
            // Only a said correction leans on what it corrects.
            const bool corrects = !n.replaces.empty() && quotes_of.count(n.replaces) && correction_words(passages_of(n.evidence, pieces));
            check_node(n, pieces, judge, st, max_judge, corrects ? quotes_of[n.replaces] : "");
        }
    }
    std::map<std::string, ClaimNode *> by_key;
    for (auto &n : g.nodes) by_key[n.key] = &n;

    // Supersession: an explicit correction replaces; anything else that disagrees is kept, as a dispute.
    for (auto &nu : g.nodes) {
        if (nu.replaces.empty() || nu.verify == "contradicted") continue;
        auto it = by_key.find(nu.replaces);
        if (it == by_key.end() || it->second->verify == "contradicted") { nu.replaces.clear(); continue; }
        ClaimNode &old = *it->second;
        if (correction_words(passages_of(nu.evidence, pieces))) {
            old.superseded_by = nu.key;
            for (auto &e : g.edges) {   // the earlier item's links move to the new one, with their passages
                if (e.to == old.key && std::none_of(g.edges.begin(), g.edges.end(), [&](const ClaimEdge &x) {
                        return x.from == e.from && x.to == nu.key && x.relation == e.relation; }))
                    e.to = nu.key;
                if (e.from == old.key && std::none_of(g.edges.begin(), g.edges.end(), [&](const ClaimEdge &x) {
                        return x.from == nu.key && x.to == e.to && x.relation == e.relation; }))
                    e.from = nu.key;
            }
        } else {
            nu.replaces.clear();
            ClaimEdge d;
            d.from = old.key;
            d.to = nu.key;
            d.relation = "disputed";
            d.verb = default_verb("disputed");
            if (std::none_of(g.edges.begin(), g.edges.end(), [&](const ClaimEdge &x) {
                    return x.relation == "disputed" && x.from == d.from && x.to == d.to; }))
                g.edges.push_back(d);
        }
    }
    // A link between an item and itself (the earlier item linked to its correction, both now the new one): gone.
    g.edges.erase(std::remove_if(g.edges.begin(), g.edges.end(), [](const ClaimEdge &e) { return e.from == e.to; }), g.edges.end());
    // A link the earlier item still carries but the new one inherited: one link. Then each link is checked.
    for (auto &e : g.edges) {
        auto a = by_key.find(e.from), b = by_key.find(e.to);
        if ((a != by_key.end() && !a->second->superseded_by.empty()) || (b != by_key.end() && !b->second->superseded_by.empty()))
            if (e.relation != "disputed") { e.verify = "contradicted"; e.why = "superseded"; continue; }
        check_edge(e, by_key, pieces, judge, st, max_judge);
    }
    // Links to the same pair with the same relation: one, with every passage.
    for (size_t i = 0; i < g.edges.size(); ++i)
        for (size_t j = i + 1; j < g.edges.size(); ++j) {
            ClaimEdge &a = g.edges[i], &b = g.edges[j];
            if (a.from != b.from || a.to != b.to || a.relation != b.relation || b.from.empty()) continue;
            for (const auto &e : b.evidence) a.evidence.push_back(e);
            if (a.verify != "supported" && b.verify == "supported") a.verify = "supported";
            b.from.clear();
        }
    g.edges.erase(std::remove_if(g.edges.begin(), g.edges.end(), [](const ClaimEdge &e) { return e.from.empty(); }), g.edges.end());
}

json claims_to_json(const ClaimGraph &g) {
    auto spans = [](const std::vector<ClaimSpan> &ev) {
        json a = json::array();
        for (const auto &e : ev) a.push_back({{"start_sec", e.start_sec}, {"quote", e.quote}});
        return a;
    };
    json nodes = json::array(), edges = json::array();
    for (const auto &n : g.nodes)
        nodes.push_back({{"key", n.key}, {"kind", n.kind}, {"label", n.label}, {"owner", n.owner}, {"date", n.date},
                         {"condition", n.condition}, {"modality", n.modality}, {"status", n.status}, {"verify", n.verify},
                         {"why", n.why}, {"superseded_by", n.superseded_by}, {"replaces", n.replaces},
                         {"corrected", n.corrected}, {"evidence", spans(n.evidence)}});
    for (const auto &e : g.edges)
        edges.push_back({{"from", e.from}, {"to", e.to}, {"relation", e.relation}, {"verb", e.verb},
                         {"condition", e.condition}, {"verify", e.verify}, {"why", e.why}, {"evidence", spans(e.evidence)}});
    return {{"nodes", nodes}, {"edges", edges}};
}

ClaimGraph claims_from_json(const json &j) {
    ClaimGraph g;
    auto spans = [](const json &o) {
        std::vector<ClaimSpan> v;
        if (o.is_object() && o.contains("evidence") && o["evidence"].is_array())
            for (const auto &e : o["evidence"]) v.push_back({jint(e, "start_sec", -1), jstr(e, "quote")});
        return v;
    };
    if (j.is_object() && j.contains("nodes") && j["nodes"].is_array())
        for (const auto &o : j["nodes"]) {
            ClaimNode n;
            n.key = jstr(o, "key"); n.kind = jstr(o, "kind"); n.label = jstr(o, "label"); n.owner = jstr(o, "owner");
            n.date = jstr(o, "date"); n.condition = jstr(o, "condition"); n.modality = jstr(o, "modality");
            n.status = jstr(o, "status"); n.verify = jstr(o, "verify"); n.why = jstr(o, "why");
            n.superseded_by = jstr(o, "superseded_by"); n.replaces = jstr(o, "replaces");
            n.corrected = o.contains("corrected") && ((o["corrected"].is_boolean() && o["corrected"].get<bool>()) ||
                                                      (o["corrected"].is_number_integer() && o["corrected"].get<int64_t>() != 0));
            n.evidence = spans(o);
            if (n.modality.empty()) n.modality = "stated";
            if (n.verify.empty()) n.verify = "unchecked";
            if (!n.key.empty()) g.nodes.push_back(n);
        }
    if (j.is_object() && j.contains("edges") && j["edges"].is_array())
        for (const auto &o : j["edges"]) {
            ClaimEdge e;
            e.from = jstr(o, "from"); e.to = jstr(o, "to"); e.relation = jstr(o, "relation"); e.verb = jstr(o, "verb");
            e.condition = jstr(o, "condition"); e.verify = jstr(o, "verify"); e.why = jstr(o, "why");
            e.evidence = spans(o);
            if (e.verify.empty()) e.verify = "unchecked";
            if (!e.from.empty() && !e.to.empty()) g.edges.push_back(e);
        }
    return g;
}

json claims_view(const json &stored) {
    const ClaimGraph g = claims_from_json(stored);
    std::map<std::string, const ClaimNode *> by_key;
    for (const auto &n : g.nodes) by_key[n.key] = &n;
    auto shown = [&](const ClaimNode &n) { return n.verify != "contradicted" && n.superseded_by.empty(); };
    auto spans = [](const std::vector<ClaimSpan> &ev) {
        json a = json::array();
        for (const auto &e : ev) a.push_back({{"start_sec", e.start_sec}, {"quote", e.quote}});
        return a;
    };
    json nodes = json::array(), edges = json::array();
    int unchecked = 0;
    std::map<std::string, int> degree;
    std::set<std::string> drawn;
    for (const auto &n : g.nodes) if (shown(n)) drawn.insert(n.key);
    for (const auto &e : g.edges) {
        if (e.verify == "contradicted" || !drawn.count(e.from) || !drawn.count(e.to)) continue;
        const ClaimNode &to = *by_key[e.to];
        const bool conditional = e.relation == "if_yes" || e.relation == "if_no" || to.modality == "conditional";
        std::string label = e.verb.empty() ? default_verb(e.relation) : e.verb;
        if ((e.relation == "if_yes" || e.relation == "if_no") && e.verb.empty() && !e.condition.empty()) label = e.condition;
        // A concept pointing at its example or exception reads "for example" / "except" (the model's "is exception to"
        // reads backwards from that side).
        if ((e.relation == "example_of" || e.relation == "exception_to") && (to.kind == "example" || to.kind == "exception"))
            label = e.relation == "example_of" ? "for example" : "except";
        // A conditional link whose verb does not say the condition ("leads to") says it instead ("if finance approves").
        const std::string cond = !e.condition.empty() ? e.condition : to.condition;
        if (conditional && !cond.empty() && e.relation != "disputed" && lower_ascii(label).rfind("if", 0) != 0)
            label = "if " + cond;
        edges.push_back({{"from", e.from}, {"to", e.to}, {"relation", e.relation}, {"label", label}, {"dashed", conditional},
                         {"condition", e.condition}, {"verify", e.verify}, {"disputed", e.relation == "disputed"},
                         {"evidence", spans(e.evidence)}});
        degree[e.from]++;
        degree[e.to]++;
        if (e.verify == "unchecked") unchecked++;
    }
    std::string root, first_decision;
    int best = -1;
    for (const auto &n : g.nodes) {
        if (!shown(n)) continue;
        // What this node replaced, oldest first.
        json history = json::array();
        std::vector<const ClaimNode *> chain;
        std::string cur = n.key;
        for (int guard = 0; guard < 8; ++guard) {
            const ClaimNode *prev = nullptr;
            for (const auto &o : g.nodes) if (o.superseded_by == cur && o.verify != "contradicted") { prev = &o; break; }
            if (!prev) break;
            chain.push_back(prev);
            cur = prev->key;
        }
        for (auto it = chain.rbegin(); it != chain.rend(); ++it)
            history.push_back({{"label", (*it)->label}, {"date", (*it)->date}, {"owner", (*it)->owner}, {"evidence", spans((*it)->evidence)}});
        std::string status_text;
        if (n.status == "pending") status_text = "Pending";
        else if (n.status == "open") status_text = "Open";
        else if (n.status == "done") status_text = "Done";
        else if (n.status == "decided") status_text = "Decided";
        if (n.modality == "conditional") status_text = n.condition.empty() ? "Conditional" : "If " + n.condition;
        else if (n.modality == "tentative") status_text = "Tentative";
        if (n.verify == "unchecked") status_text += std::string(status_text.empty() ? "" : " · ") + "Not checked";
        if (n.corrected) status_text += std::string(status_text.empty() ? "" : " · ") + "You corrected this";
        nodes.push_back({{"key", n.key}, {"kind", n.kind}, {"label", n.label}, {"owner", n.owner}, {"date", n.date},
                         {"condition", n.condition}, {"modality", n.modality}, {"status", n.status}, {"verify", n.verify},
                         {"corrected", n.corrected}, {"status_text", status_text}, {"evidence", spans(n.evidence)},
                         {"history", history}});
        if (n.verify == "unchecked") unchecked++;
        if (first_decision.empty() && n.kind == "decision") first_decision = n.key;
        if (degree[n.key] > best) { best = degree[n.key]; root = n.key; }
    }
    if (!first_decision.empty()) root = first_decision;
    return {{"nodes", nodes}, {"edges", edges}, {"root", root}, {"unchecked", unchecked}};
}

json claims_material(const json &maps, const std::string &question, size_t max_lines) {
    json out = json::array();
    std::set<std::string> qw;
    for (const auto &t : match_tokens(question)) if (t.size() >= 3) qw.insert(t);
    if (!maps.is_array() || qw.empty()) return out;
    for (const auto &m : maps) {
        const json view = m.contains("view") ? m["view"] : json::object();
        if (!view.contains("nodes") || !view["nodes"].is_array()) continue;
        std::map<std::string, json> node;
        for (const auto &n : view["nodes"]) node[jstr(n, "key")] = n;
        std::map<std::string, std::vector<json>> adj;
        for (const auto &e : view["edges"]) {
            adj[jstr(e, "from")].push_back(e);
            adj[jstr(e, "to")].push_back(e);
        }
        // Seeds: a word of the question in the node's label, owner or condition (prefix match for word forms).
        auto hits = [&](const json &n) {
            int h = 0;
            for (const auto &t : match_tokens(jstr(n, "label") + " " + jstr(n, "owner") + " " + jstr(n, "condition")))
                for (const auto &w : qw)
                    if (t == w || (t.size() >= 4 && w.size() >= 4 && (t.rfind(w.substr(0, 4), 0) == 0))) { ++h; break; }
            return h;
        };
        std::vector<std::pair<int, std::string>> seeds;
        for (const auto &kv : node) if (int h = hits(kv.second)) seeds.push_back({h, kv.first});
        std::stable_sort(seeds.begin(), seeds.end(), [](const auto &a, const auto &b) { return a.first > b.first; });
        // Breadth first, two links out, each node once (a cycle ends there).
        std::vector<std::string> order;
        std::map<std::string, int> depth;
        for (const auto &s : seeds) if (!depth.count(s.second)) { depth[s.second] = 0; order.push_back(s.second); }
        for (size_t i = 0; i < order.size() && order.size() < 24; ++i) {
            const std::string k = order[i];
            if (depth[k] >= 2) continue;
            for (const auto &e : adj[k]) {
                const std::string other = jstr(e, "from") == k ? jstr(e, "to") : jstr(e, "from");
                if (!node.count(other) || depth.count(other)) continue;
                depth[other] = depth[k] + 1;
                order.push_back(other);
            }
        }
        for (const auto &k : order) {
            if (out.size() >= max_lines) break;
            const json &n = node[k];
            std::string t = jstr(n, "label");
            if (!jstr(n, "owner").empty()) t += " (owner: " + jstr(n, "owner") + ")";
            if (!jstr(n, "date").empty()) t += " (date: " + jstr(n, "date") + ")";
            const std::string mod = jstr(n, "modality");
            if (mod == "conditional")
                t += ": a recorded plan that happens only if " + (jstr(n, "condition").empty() ? std::string("a condition is met") : jstr(n, "condition")) +
                     "; the recording does not say it happened";
            else if (mod == "tentative") t += ": said tentatively, not decided";
            if (jstr(n, "status") == "pending") t += ". Latest recorded status: pending";
            else if (jstr(n, "status") == "open") t += ". Still an open question in the recording";
            for (const auto &e : adj[k]) {
                const std::string other = jstr(e, "from") == k ? jstr(e, "to") : jstr(e, "from");
                if (!node.count(other)) continue;
                const json &o = node[other];
                const bool out_edge = jstr(e, "from") == k;
                const std::string rel = jstr(e, "relation");
                if (!out_edge && (rel == "if_yes" || rel == "if_no" || rel == "requires" || rel == "depends_on"))
                    t += ". Depends on: " + jstr(o, "label") + (jstr(o, "status") == "pending" ? " (latest recorded status: pending)" : "");
                if (rel == "disputed") t += ". Disagrees with: " + jstr(o, "label") + " (not resolved in the recording)";
            }
            const json hist = n.contains("history") ? n["history"] : json::array();
            for (const auto &h : hist)
                t += ". Earlier said: " + jstr(h, "label") + (jstr(h, "date").empty() ? "" : " (" + jstr(h, "date") + ")") + ", later corrected";
            if (n.value("corrected", false)) t += ". The person corrected a word here";
            if (jstr(n, "verify") == "unchecked") t += ". Not checked against the recording yet";
            int64_t sec = 0;
            std::string quote;
            if (n.contains("evidence") && n["evidence"].is_array() && !n["evidence"].empty()) {
                sec = jint(n["evidence"].back(), "start_sec", 0);
                quote = jstr(n["evidence"].back(), "quote");
            }
            if (!quote.empty()) t += ". Said: \"" + quote + "\"";
            out.push_back({{"note_id", jint(m, "note_id", 0)}, {"start_sec", sec}, {"title", jstr(m, "title")}, {"text", t}, {"key", k}});
        }
        if (out.size() >= max_lines) break;
    }
    return out;
}

}  // namespace sve
