#include "sve_skills.h"
#include <cstdio>
// Personal assistant C API: extraction, suggestions, profile, medicines, Ask, topics, insights.
// The checks that keep medicine information safe live in sve_suggest.cpp (pure, unit-tested);
// this file wires them to the store and the model. Nothing here throws out of a C function.
#include "sve_core.h"
#include "sve_internal.h"
#include "sve_brainmap.h"
#include "sve_chat.h"
#include "sve_context.h"
#include "sve_extract.h"
#include "sve_health.h"
#include "sve_learn.h"
#include "sve_medcheck.h"
#include "sve_prompts.h"
#include "sve_suggest.h"

#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <functional>
#include <optional>

using sve::json;
using sve::jstr;
using sve::jint;
using sve::jarr;
using sve::jobj;

namespace {

std::string today_iso() {
    time_t t = time(nullptr);
    struct tm lt;
    localtime_r(&t, &lt);
    char b[16];
    strftime(b, sizeof b, "%Y-%m-%d", &lt);
    return b;
}

json profile_of(sve::Store &st) {
    auto p = st.setting_get("profile");
    json j = p ? json::parse(*p, nullptr, false) : json();
    return j.is_object() ? j : json::object();
}

std::string lang_of(sve::Store &st) { return jstr(profile_of(st), "lang") == "te" ? "te" : "en"; }

std::string lower(std::string s) {
    for (auto &c : s) if (c >= 'A' && c <= 'Z') c = (char)(c + 32);
    return s;
}

json payload_of(const json &s) {
    json p = s.is_object() && s.contains("payload") ? s["payload"] : json();
    return p.is_object() ? p : json::object();
}

json int_or_null(const json &o, const char *k) {
    int64_t v = jint(o, k, INT64_MIN);
    return v == INT64_MIN ? json(nullptr) : json(v);
}

}  // namespace

// Medicine names the person has (profile) or the model proposed from recordings, whatever the
// person answered on the card: a name stays a medicine after a No or a re-run, so the verbatim
// and medicine filters keep catching it. Names only; nothing else of those cards is used.
std::vector<std::string> sve::known_med_names(sve::Store &st) {
    std::vector<std::string> names;
    auto add = [&](const std::string &n) {
        if (!n.empty() && std::find(names.begin(), names.end(), n) == names.end()) names.push_back(n);
    };
    for (const auto &m : st.medicines()) add(jstr(m, "name"));
    for (const char *status : {"pending", "accepted", "rejected", "superseded"})
        for (const auto &s : st.suggestions(status)) add(jstr(jobj(payload_of(s), "medicine"), "name"));
    return names;
}

namespace {

using sve::known_med_names;

int64_t find_medicine(sve::Store &st, const std::string &name) {
    std::string n = sve::normalize_for_match(name);
    if (n.empty()) return 0;
    for (const auto &m : st.medicines())
        if (sve::normalize_for_match(jstr(m, "name")) == n) return jint(m, "id", 0);
    return 0;
}

const char *kSafety =
    "Rules: use only the recordings, profile and memory you are given. Never invent names, numbers, doses, "
    "times or dates. Never give medical advice; only repeat what was recorded or entered. If you are unsure "
    "or it is not there, say so.";

json medicine_row(sve::Store &st, int64_t id) {
    for (const auto &m : st.medicines()) if (jint(m, "id", 0) == id) return m;
    return nullptr;
}

// True for a pending card that would set a medicine's dose or times: a reminder, or a profile
// add/update card.
bool is_medicine_card(const json &s) {
    std::string kind = jstr(s, "kind");
    if (kind == "reminder") return true;
    std::string change = jstr(payload_of(s), "change");
    return kind == "profile" && (change == "add_medicine" || change == "update_medicine");
}

// Supersedes pending reminder and profile add/update cards for a medicine, matched by id or
// normalized name. except_id: the card being accepted right now, which is left alone.
void supersede_medicine_suggestions(sve::Store &st, int64_t med_id, const std::string &name, int64_t except_id = 0) {
    std::string n = sve::normalize_for_match(name);
    for (const auto &s : st.suggestions("pending"))
        if (jint(s, "id", 0) != except_id && is_medicine_card(s) &&
            ((med_id > 0 && jint(s, "medicine_id", -1) == med_id) ||
             (!n.empty() && sve::normalize_for_match(jstr(jobj(payload_of(s), "medicine"), "name")) == n)))
            st.set_suggestion_status(jint(s, "id", 0), "superseded");
}

// Turns off active reminders for a medicine: linked by id, or (recording-born, unlinked) naming it.
void deactivate_medicine_reminders(sve::Store &st, int64_t med_id, const std::string &name) {
    for (const auto &r : st.reminders(true)) {
        bool linked = med_id > 0 && jint(r, "medicine_id", -1) == med_id;
        bool named = !name.empty() && !sve::names_in_question(jstr(r, "text"), {name}).empty();
        if (linked || named) st.set_reminder_active(jint(r, "id", 0), false);
    }
}

// Pending reminder suggestion for a stored medicine (spec §7.8b). Older pending ones for the same
// medicine are superseded. Unless force, skipped when a reminder for this medicine was already
// proposed or accepted from the same note. No time from the routine -> "Please check" on times.
void propose_medicine_reminder(sve::Store &st, int64_t med_id, const std::string &quote, const json &note_id,
                               const json &start_sec, bool force) {
    json med;
    for (const auto &m : st.medicines()) if (jint(m, "id", 0) == med_id) med = m;
    if (!med.is_object()) return;
    std::string name = jstr(med, "name"), n = sve::normalize_for_match(name);
    if (!force && !note_id.is_null())
        for (const char *status : {"pending", "accepted"})
            for (const auto &s : st.suggestions(status))
                if (jstr(s, "kind") == "reminder" && jint(s, "note_id", -1) == note_id.get<int64_t>() &&
                    sve::normalize_for_match(jstr(jobj(payload_of(s), "medicine"), "name")) == n) return;
    for (const auto &s : st.suggestions("pending"))
        if (jstr(s, "kind") == "reminder" && (jint(s, "medicine_id", -1) == med_id ||
            (!note_id.is_null() && sve::normalize_for_match(jstr(jobj(payload_of(s), "medicine"), "name")) == n)))
            st.set_suggestion_status(jint(s, "id", 0), "superseded");
    std::string dose = jstr(med, "dose");
    json times = jarr(med, "times");
    json payload = {{"text", sve::reminder_text(name, dose, lang_of(st))}, {"when_text", jstr(med, "when_text")},
                    {"times", times}, {"repeat", med.contains("repeat") ? med["repeat"] : json(nullptr)},
                    {"until_date", med.contains("until_date") ? med["until_date"] : json(nullptr)},
                    {"medicine", {{"name", name}, {"dose", dose}, {"when_text", jstr(med, "when_text")},
                                  {"frequency", ""}, {"duration", ""}}}};
    // No time, or "twice a day" without exactly two times: the person must look at the times.
    bool bad_times = sve::valid_times(times).empty() || sve::twice_daily_mismatch(jstr(med, "repeat"), times);
    st.add_suggestion({{"kind", "reminder"}, {"payload", payload}, {"quote", quote}, {"note_id", note_id},
                       {"start_sec", start_sec}, {"medicine_id", med_id}, {"check_status", bad_times ? "check" : "ok"},
                       {"check_fields", bad_times ? json::array({"times"}) : json::array()}});
}

// Medicine row fields from a JSON object (person's input or an accepted payload). Times default to the
// routine times implied by when_text. Returns false on an invalid repeat or date.
bool medicine_fields(sve::Store &st, const json &in, json &m) {
    m = json::object();
    if (in.contains("name")) m["name"] = sve::trim_copy(jstr(in, "name"));
    if (in.contains("dose")) m["dose"] = jstr(in, "dose");
    std::string when = in.contains("when_text") ? jstr(in, "when_text") : jstr(in, "when");
    if (in.contains("when_text") || in.contains("when")) m["when_text"] = when;
    // Times given (even []) are kept exactly: a time the person removed must not come back. Only when
    // there is no "times" key are they resolved from "when" against the routine.
    if (in.contains("times")) m["times"] = sve::valid_times(jarr(in, "times"));
    else {
        std::vector<std::string> times = sve::resolve_times(when, jobj(profile_of(st), "routine"));
        if (!times.empty()) m["times"] = times;
    }
    std::string rep = jstr(in, "repeat");
    if (!rep.empty()) {
        if (sve::sanitize_repeat(rep).empty()) return false;
        m["repeat"] = rep;
    }
    if (in.contains("until_date")) {
        std::string u = jstr(in, "until_date");
        if (!u.empty() && !sve::valid_ymd(u)) return false;
        m["until_date"] = u.empty() ? json(nullptr) : json(u);
    }
    return true;
}

// Medicine fields of an accepted payload: medicine.{name,dose,when_text} plus payload times/repeat/until.
json medicine_input(const json &p) {
    json med = jobj(p, "medicine");
    json in = {{"name", jstr(med, "name")}};
    if (!jstr(med, "dose").empty()) in["dose"] = jstr(med, "dose");
    std::string when = jstr(med, "when_text");
    if (when.empty()) when = jstr(p, "when_text");
    if (!when.empty()) in["when_text"] = when;
    for (const char *k : {"times", "repeat", "until_date"})
        if (p.contains(k) && !p[k].is_null()) in[k] = p[k];
    if (!sve::sanitize_repeat(jstr(in, "repeat")).size()) in.erase("repeat");
    return in;
}

constexpr int64_t kStale = -2;  // stale suggestion re-flagged; refresh and ask again

bool has_check_field(const json &s, const char *f) {
    for (const auto &x : jarr(s, "check_fields")) if (x.is_string() && x.get<std::string>() == f) return true;
    return false;
}

// Whether the card's dose, applied on Yes, would change the saved medicine's dose. A card whose dose
// the person did not edit and that never warned about the dose is stale (the saved dose changed after
// it was proposed): kStale, and nothing is applied. Otherwise the saved row takes the card's values.
enum class DoseFit { same, stale, apply };
DoseFit dose_fit(const json &s, const json &row, const std::string &dose, bool dose_edited) {
    if (!row.is_object() || dose.empty() || sve::normalize_for_match(jstr(row, "dose")) == sve::normalize_for_match(dose))
        return DoseFit::same;
    return !dose_edited && !has_check_field(s, "dose") ? DoseFit::stale : DoseFit::apply;
}

int64_t accept_reminder(sve::Store &st, const json &s, const json &p, bool dose_edited) {
    // Never filled in on Yes: a reminder without a time is refused (the app opens Edit instead).
    // Checked before any medicine is created, updated or superseded.
    std::vector<std::string> times = sve::valid_times(jarr(p, "times"));
    if (times.empty()) return -1;
    json med = jobj(p, "medicine");
    const std::string name = jstr(med, "name");
    json med_id = int_or_null(s, "medicine_id");
    bool created = false;
    if (!name.empty() && med_id.is_null()) {
        // Link to the person's medicine; create it from the accepted payload (they tapped Yes on it).
        int64_t id = find_medicine(st, name);
        if (!id) {
            json m;
            if (!medicine_fields(st, medicine_input(p), m)) return -1;
            id = st.add_medicine(m);
            if (id <= 0) return -1;
            created = true;
        }
        med_id = id;
    }
    std::string shown = name;  // the saved medicine's spelling, once linked
    if (!name.empty() && !created) {
        json row = medicine_row(st, med_id.get<int64_t>());
        if (!jstr(row, "name").empty()) shown = jstr(row, "name");
        // The person confirmed this dose: a saved medicine with another dose takes the accepted values.
        DoseFit fit = dose_fit(s, row, jstr(med, "dose"), dose_edited);
        if (fit == DoseFit::stale) return kStale;
        if (fit == DoseFit::apply) {
            json m;
            if (!medicine_fields(st, medicine_input(p), m)) return -1;
            m.erase("name");  // keep the saved medicine's name
            if (!st.update_medicine(med_id.get<int64_t>(), m)) return -1;
            // Sibling cards for this medicine now carry an older dose.
            supersede_medicine_suggestions(st, med_id.get<int64_t>(), name, jint(s, "id", 0));
        }
    }
    std::string text = name.empty() ? jstr(p, "text") : sve::reminder_text(shown, jstr(med, "dose"), lang_of(st));
    if (text.empty()) return -1;
    std::string rep = sve::sanitize_repeat(jstr(p, "repeat"));
    if (rep.empty()) rep = !med_id.is_null() ? "daily" : "once";
    std::string start = jstr(p, "start_date"), until = jstr(p, "until_date");
    if (!sve::valid_ymd(start)) start = today_iso();
    if (!med_id.is_null()) deactivate_medicine_reminders(st, med_id.get<int64_t>(), name);  // the new one replaces them
    return st.add_reminder({{"text", text}, {"times", times}, {"repeat", rep}, {"start_date", start},
                            {"until_date", sve::valid_ymd(until) ? json(until) : json(nullptr)},
                            {"note_id", int_or_null(s, "note_id")}, {"start_sec", int_or_null(s, "start_sec")},
                            {"medicine_id", med_id}});
}

int64_t accept_profile(sve::Store &st, const json &s, const json &p, bool dose_edited) {
    std::string change = jstr(p, "change");
    json note = int_or_null(s, "note_id");
    if (change == "routine") {  // merged into profile.routine; returns 0 (no row)
        json r = sve::clean_routine(jobj(p, "routine"));
        if (r.empty()) return -1;
        json prof = profile_of(st);
        if (!prof.contains("routine") || !prof["routine"].is_object()) prof["routine"] = json::object();
        for (auto it = r.begin(); it != r.end(); ++it) prof["routine"][it.key()] = it.value();
        return st.setting_set("profile", prof.dump()) ? 0 : -1;
    }
    std::string name = jstr(jobj(p, "medicine"), "name");
    if (name.empty()) return -1;
    int64_t existing = find_medicine(st, name);
    if (change == "stop_medicine") {
        deactivate_medicine_reminders(st, existing, name);
        supersede_medicine_suggestions(st, existing, name);
        if (!existing) return 0;
        return st.delete_medicine(existing) ? existing : -1;
    }
    if (change != "add_medicine" && change != "update_medicine") return -1;
    const bool update = change == "update_medicine";
    json m;
    if (!medicine_fields(st, medicine_input(p), m)) return -1;
    int64_t id = existing;
    bool dose_changed = false;
    if (existing) {
        // Same stale check as a reminder: a card the person did not edit, that never warned about the
        // dose, must not overwrite a dose entered after it was proposed.
        DoseFit fit = dose_fit(s, medicine_row(st, existing), jstr(jobj(p, "medicine"), "dose"), dose_edited);
        if (fit == DoseFit::stale) return kStale;
        dose_changed = fit == DoseFit::apply;
        m.erase("name");  // keep the saved medicine's name
        if (update || dose_changed) deactivate_medicine_reminders(st, existing, name);  // the old dose's reminders are wrong now
        if (!st.update_medicine(existing, m)) return -1;
    } else {
        id = st.add_medicine(m);
    }
    if (id <= 0) return -1;
    supersede_medicine_suggestions(st, id, name, jint(s, "id", 0));  // older cards for it are out of date
    propose_medicine_reminder(st, id, jstr(s, "quote"), note, int_or_null(s, "start_sec"), update || dose_changed);
    return id;
}

int64_t accept_memory(sve::Store &st, const json &s, const json &p, const std::string &kind) {
    std::string t = jstr(p, "text");
    if (t.empty()) return -1;
    if (kind == "vocab")
        for (const auto &m : st.memory("vocab"))
            if (lower(jstr(m, "text")) == lower(t)) return jint(m, "id", -1);
    if (kind == "fact") return st.add_accepted_fact(s, t);  // the memory layer, with the card's quote as source
    json note = int_or_null(s, "note_id");
    return st.add_memory(kind, t, note.is_null() ? std::nullopt : std::optional<int64_t>(note.get<int64_t>()));
}

// Creates the row for an accepted suggestion; see sve_suggestion_accept for the return values.
// dose_edited: the person changed medicine.dose on the card (only that edit skips the stale check).
int64_t accept_row(sve::Store &st, const json &s, const json &p, const std::string &kind, bool dose_edited) {
    if (kind == "reminder") return accept_reminder(st, s, p, dose_edited);
    if (kind == "profile") return accept_profile(st, s, p, dose_edited);
    if (kind == "vocab") return accept_memory(st, s, p, "vocab");
    if (kind == "fact") return accept_memory(st, s, p, jstr(p, "memory_kind") == "preference" ? "preference" : "fact");
    if (kind != "task") return -1;
    std::string text = jstr(p, "text"), who = jstr(p, "who"), due = jstr(p, "due_date");
    if (text.empty()) return -1;
    return st.add_task({{"text", text}, {"who", who.empty() ? json(nullptr) : json(who)},
                        {"due_date", sve::valid_ymd(due) ? json(due) : json(nullptr)},
                        {"note_id", int_or_null(s, "note_id")}, {"start_sec", int_or_null(s, "start_sec")}});
}

// Text of the piece of a note starting at start_sec (for quoting cited sources).
std::string piece_text(sve::Store &st, int64_t note_id, int64_t start_sec) {
    for (const auto &p : st.pieces(note_id)) if (jint(p, "start_sec", -1) == start_sec) return jstr(p, "text");
    return "";
}

json ask_result(const std::string &answer, const json &sources, bool not_found, bool medicine) {
    return {{"answer", answer}, {"sources", sources}, {"not_found", not_found}, {"medicine", medicine}};
}

json source_of(const json &h) {
    return {{"note_id", jint(h, "note_id", 0)}, {"start_sec", jint(h, "start_sec", 0)}, {"title", jstr(h, "title")}};
}

// Adds hits not already in `hits` (same note and start), up to `cap`.
void add_hits(json &hits, const json &more, size_t cap) {
    for (const auto &h : more) {
        if (hits.size() >= cap) return;
        bool dup = false;
        for (const auto &x : hits)
            dup = dup || (jint(x, "note_id", 0) == jint(h, "note_id", 0) && jint(x, "start_sec", 0) == jint(h, "start_sec", 0));
        if (!dup) hits.push_back(h);
    }
}

json sources_of(const json &hits) {
    json out = json::array();
    for (const auto &h : hits) out.push_back(source_of(h));
    return out;
}

json medicine_route(sve::Store &st, const std::string &q, const std::vector<std::string> &names, const std::string &lang) {
    std::vector<std::string> asked = sve::names_in_question(q, names);
    json hits = json::array();
    if (asked.empty()) {
        // Only a medicine word: quote recording pieces that match the question and mention a medicine.
        std::string kq = sve::keyword_query(q);
        json found = json::array();
        for (const auto &h : st.search_pieces(kq.empty() ? q : kq, 10))
            if (sve::mentions_medicine(jstr(h, "text"), names)) found.push_back(h);
        add_hits(hits, found, 3);
        if (!hits.empty()) return ask_result(sve::medicine_answer(json::array(), hits, lang), sources_of(hits), false, true);
        std::string list = sve::medicine_list_answer(st.medicines(), lang);  // shown, never as the answer
        return ask_result(list.empty() ? sve::not_found_text(lang) : list, json::array(), true, true);
    }
    json meds = json::array();
    for (const auto &m : st.medicines()) {
        std::string n = sve::normalize_for_match(jstr(m, "name"));
        for (const auto &a : asked) if (sve::normalize_for_match(a) == n) { meds.push_back(m); break; }
    }
    for (const auto &name : asked) add_hits(hits, sve::hits_naming(st.search_pieces(name, 10), {name}), 3);
    std::string answer = sve::medicine_answer(meds, hits, lang);
    if (answer.empty()) return ask_result(sve::not_found_text(lang), json::array(), true, true);
    return ask_result(answer, sources_of(hits), false, true);
}

}  // namespace

// ---------------------------------------------------------------- pieces

int sve_note_set_pieces(sve_ctx *ctx, int64_t note_id, const char *pieces_json) {
    return guard("sve_note_set_pieces", -1, [&] {
        if (!ctx) return -1;
        json in = parse(pieces_json);
        if (!in.is_array()) return -1;
        json clean = json::array();
        for (const auto &p : in)
            if (p.is_object()) {
                json c = {{"start_sec", jint(p, "start_sec", 0)}, {"text", jstr(p, "text")}};
                if (p.contains("conf") && p["conf"].is_number()) c["conf"] = p["conf"];
                clean.push_back(c);
            }
        return ctx->store->set_pieces(note_id, clean) ? 0 : -1;
    });
}

char *sve_note_pieces(sve_ctx *ctx, int64_t note_id) {
    return guard<char *>("sve_note_pieces", nullptr, [&]() -> char * {
        return ctx ? dump(ctx->store->pieces(note_id)) : nullptr;
    });
}

int sve_note_set_sections(sve_ctx *ctx, int64_t note_id, const char *sections_json) {
    return guard("sve_note_set_sections", -1, [&] {
        if (!ctx) return -1;
        json in = parse(sections_json);
        if (!in.is_array()) return -1;
        json clean = json::array();
        for (const auto &s : in)
            if (s.is_object())
                clean.push_back({{"idx", jint(s, "idx", 0)}, {"first_piece", jint(s, "first_piece", 0)},
                                 {"last_piece", jint(s, "last_piece", 0)}, {"start_sec", jint(s, "start_sec", 0)},
                                 {"end_sec", jint(s, "end_sec", 0)}, {"summary", jobj(s, "summary")}});
        return ctx->store->set_sections(note_id, clean) ? 0 : -1;
    });
}

char *sve_note_sections(sve_ctx *ctx, int64_t note_id) {
    return guard<char *>("sve_note_sections", nullptr, [&]() -> char * {
        return ctx ? dump(ctx->store->sections(note_id)) : nullptr;
    });
}

// ---------------------------------------------------------------- extraction

int sve_extract(sve_ctx *ctx, int64_t note_id, sve_progress_cb cb, void *user) {
    return guard("sve_extract", -1, [&]() -> int {
        if (!ctx || !ctx->llm) return -1;
        sve::Store &st = *ctx->store;
        sve::Llm &llm = *ctx->llm;
        auto note = st.get(note_id);
        if (!note) return -1;
        if (!st.ai_allowed(note_id)) return 0;  // diary only: AI never reads it
        json pieces = st.pieces(note_id);
        if (pieces.empty() && note->transcript) {  // older notes without pieces: no exact times
            for (const auto &part : sve::split_text(*note->transcript, 1200))
                pieces.push_back({{"start_sec", 0}, {"text", part}});
        }
        if (pieces.empty()) return 0;

        const std::string ab = sve::always_block(st), today = today_iso() + " (" + sve::weekday_name(today_iso()) + ")";
        const std::string sys = sve::skills::system(sve::skills::Skill::todos, kSafety);
        const int max_new = 900;
        // Each window's transcript must fit next to the prompt, the always block and the reply.
        int scaffold = llm.count_tokens(llm.apply_template(sys, sve::extraction_prompt(ab, "", today)));
        int cap = 4500;
        if (const char *e = getenv("SVE_EXTRACT_WINDOW")) cap = std::max(256, atoi(e));  // device checks only
        int budget = std::max(256, std::min(cap, llm.n_ctx - max_new - scaffold - 64));
        sve_logf(1, "extract: note %lld, window budget %d tokens", (long long)note_id, budget);
        std::vector<json> windows = sve::group_windows(pieces, budget, [&](const std::string &s) { return llm.count_tokens(s); });

        std::vector<sve::Extracted> parts;
        const int total = (int)windows.size();
        for (int i = 0; i < total; ++i) {
            std::string prompt = llm.apply_template(sys, sve::extraction_prompt(ab, sve::pieces_with_markers(windows[i]), today));
            std::string out;
            if (!llm.complete(prompt, max_new, out, cb, user, "chunk", i, total, true)) return -2;
            if (getenv("SVE_EXTRACT_DUMP")) fprintf(stderr, "--- extract reply %d/%d\n%s\n---\n", i + 1, total, out.c_str());  // desktop checks only
            sve::Extracted e = sve::parse_extraction(sve::strip_thinking(out));
            if (!e.ok) sve_logf(1, "extract: window %d/%d gave no usable JSON", i + 1, total);
            else  // counts only, never the text: the log shows whether the model proposed anything at all
                sve_logf(1, "extract: window %d/%d: %zu reminders, %zu tasks, %zu profile, %zu facts, %zu people",
                         i + 1, total, e.reminders.size(), e.tasks.size(), e.profile.size(), e.facts.size(),
                         e.people.size());
            parts.push_back(std::move(e));
        }
        sve::Extracted merged = sve::merge_extracted(parts);
        if (!merged.ok) { sve_logf(1, "extract: no usable output for note %lld", (long long)note_id); return 0; }

        // The action-item workflow: coverage check and updater after the finder (sve_suggest.h).
        {
            int step = 0;
            const sve::ModelFn model = [&](const std::string &phase, const std::string &system, const std::string &prompt,
                                           int max_out, std::string &reply) {
                reply.clear();
                const bool ok = llm.complete(llm.apply_template(system, prompt), max_out, reply, cb, user, phase.c_str(), 0, 1, true);
                step++;
                reply = sve::strip_thinking(reply);
                if (getenv("SVE_EXTRACT_DUMP")) fprintf(stderr, "--- %s\n%s\n---\n", phase.c_str(), reply.c_str());  // desktop checks only
                return ok;
            };
            sve::ActionStats as;
            merged = sve::refine_actions(merged, pieces, model, sve::language_name(lang_of(st)), as);
            sve_logf(1, "extract: actions: %d found, %d lines checked, %d added, %d updated, %d cancelled",
                     as.found, as.lines_checked, as.added, as.updated, as.cancelled);
        }

        // A re-run replaces this note's earlier proposals that are still waiting.
        for (const auto &s : st.suggestions("pending"))
            if (jint(s, "note_id", -1) == note_id) st.set_suggestion_status(jint(s, "id", 0), "superseded");

        std::vector<std::string> known_vocab;
        for (const auto &m : st.memory("vocab")) known_vocab.push_back(lower(jstr(m, "text")));
        for (const auto &s : st.suggestions("pending"))
            if (jstr(s, "kind") == "vocab") known_vocab.push_back(lower(jstr(payload_of(s), "text")));
        int added = 0;
        for (const auto &s : sve::build_suggestions(merged, pieces, note_id, jobj(profile_of(st), "routine"), today_iso(),
                                                          lang_of(st), known_med_names(st), st.medicines())) {
            // Recording facts are memories now (sve_memories_from_section), checked against their quote.
            if (jstr(s, "kind") == "fact" && jstr(payload_of(s), "memory_kind") == "fact") continue;
            if (jstr(s, "kind") == "vocab") {
                std::string t = lower(jstr(payload_of(s), "text"));
                if (std::find(known_vocab.begin(), known_vocab.end(), t) != known_vocab.end()) continue;
                known_vocab.push_back(t);
            }
            if (st.add_suggestion(s) > 0) ++added;
        }
        const std::string self = lower(jstr(profile_of(st), "name"));
        for (const auto &[kind, names] : {std::make_pair("topic", merged.topics), std::make_pair("person", merged.people)}) {
            for (const auto &n : names) {
                std::string name = n.get<std::string>();
                if (name.size() > 80 || (std::string(kind) == "person" && !self.empty() && lower(name) == self)) continue;
                std::string as = kind;
                if (as == "person" && !sve::looks_like_person_name(name)) {
                    // A company or organisation named as a person is a topic; a description ("one of the managers")
                    // is nobody in particular and is left out.
                    if (sve::looks_like_description(name)) continue;
                    as = "topic";
                }
                for (const auto &t : st.topics(as))
                    if (lower(jstr(t, "name")) == lower(name)) name = jstr(t, "name");
                int64_t tid = st.upsert_topic(as, name);
                if (tid > 0) st.link_topic(note_id, tid);
            }
        }
        st.mark_extracted(note_id);  // the note's "Find reminders and tasks" button is no longer offered
        if (cb) cb("final", total, total, user);
        return added;
    });
}

int sve_note_extracted(sve_ctx *ctx, int64_t note_id) {
    return guard("sve_note_extracted", -1, [&] { return ctx ? (ctx->store->was_extracted(note_id) ? 1 : 0) : -1; });
}

// ---------------------------------------------------------------- suggestions

char *sve_suggestions_json(sve_ctx *ctx, const char *status) {
    return guard<char *>("sve_suggestions_json", nullptr, [&]() -> char * {
        return ctx ? dump(ctx->store->suggestions(status ? status : "")) : nullptr;
    });
}

int64_t sve_suggestion_accept(sve_ctx *ctx, int64_t id, const char *edited_payload_json) {
    return guard<int64_t>("sve_suggestion_accept", -1, [&]() -> int64_t {
        if (!ctx) return -1;
        sve::Store &st = *ctx->store;
        json s = st.suggestion(id);
        if (!s.is_object() || jstr(s, "status") != "pending") return -1;
        const std::string kind = jstr(s, "kind");
        const json before = payload_of(s);
        json p = before;
        if (edited_payload_json) {
            json e = parse(edited_payload_json);
            if (!e.is_object()) return -1;
            for (auto it = e.begin(); it != e.end(); ++it) p[it.key()] = it.value();
        }
        const bool edited = p != before;
        // Only a changed dose means the person looked at the dose; an edit to the time alone does not.
        const bool dose_edited = sve::normalize_for_match(jstr(jobj(p, "medicine"), "dose")) !=
                                 sve::normalize_for_match(jstr(jobj(before, "medicine"), "dose"));
        // All rows for one Yes are written together or not at all.
        if (!st.begin()) return -1;
        int64_t row = -1;
        try {
            row = accept_row(st, s, p, kind, dose_edited);
            if (row >= 0) {
                if (edited) sve::record_edit(st, kind, before, p);
                if (!st.set_suggestion_status(id, "accepted") || !st.log_decision(kind, "decision", "", edited ? "edit" : "yes"))
                    row = -1;
            }
        } catch (...) {
            st.rollback();
            throw;
        }
        if (row == kStale) {  // nothing applied; the card now shows "Please check" on the dose
            st.rollback();
            json fields = jarr(s, "check_fields");
            fields.push_back("dose");
            st.set_suggestion_check(id, "check", fields);
            return kStale;
        }
        if (row < 0) { st.rollback(); return -1; }
        if (!st.commit()) { st.rollback(); return -1; }
        return row;
    });
}


int sve_suggestion_reject(sve_ctx *ctx, int64_t id) {
    return guard("sve_suggestion_reject", -1, [&] {
        if (!ctx) return -1;
        json s = ctx->store->suggestion(id);
        if (!s.is_object() || jstr(s, "status") != "pending") return -1;
        if (!ctx->store->set_suggestion_status(id, "rejected")) return -1;
        ctx->store->log_decision(jstr(s, "kind"), "decision", "", "no");
        return 0;
    });
}

// ---------------------------------------------------------------- profile and medicines

char *sve_resolve_times(sve_ctx *ctx, const char *when) {
    return guard<char *>("sve_resolve_times", nullptr, [&]() -> char * {
        if (!ctx || !when) return nullptr;
        return dump(json(sve::resolve_times(when, jobj(profile_of(*ctx->store), "routine"))));
    });
}

int sve_assistant_wipe(sve_ctx *ctx) {
    return guard("sve_assistant_wipe", -1, [&] { return ctx && ctx->store->wipe_assistant() ? 0 : -1; });
}

char *sve_profile_get(sve_ctx *ctx) {
    return guard<char *>("sve_profile_get", nullptr, [&]() -> char * {
        if (!ctx) return nullptr;
        auto p = ctx->store->setting_get("profile");
        json j = p ? json::parse(*p, nullptr, false) : json();
        return dump(j.is_object() ? j : json(nullptr));
    });
}

int sve_profile_set(sve_ctx *ctx, const char *js) {
    return guard("sve_profile_set", -1, [&] {
        json j = parse(js);
        if (!ctx || !j.is_object()) return -1;
        return ctx->store->setting_set("profile", j.dump()) ? 0 : -1;
    });
}

char *sve_medicines_json(sve_ctx *ctx) {
    return guard<char *>("sve_medicines_json", nullptr, [&]() -> char * { return ctx ? dump(ctx->store->medicines()) : nullptr; });
}

namespace {
// The writes of one medicine save (see sve_medicine_save); -1 on failure, the caller rolls back.
int64_t medicine_save_rows(sve::Store &st, const json &in, const json &m) {
    int64_t id = jint(in, "id", 0);
    if (id == 0) {
        if (jstr(m, "name").empty()) return -1;
        id = st.add_medicine(m);
        if (id <= 0) return -1;
        supersede_medicine_suggestions(st, id, jstr(m, "name"));  // e.g. a recording's card for it
    } else if (m.contains("name") && jstr(m, "name").empty()) {
        return -1;
    } else {
        json old = medicine_row(st, id);
        if (!old.is_object() || (!m.empty() && !st.update_medicine(id, m))) return -1;
        json now = medicine_row(st, id);
        // A new dose, time, repeat or end date makes the old reminders wrong: turn them off now,
        // before the new card, so nothing keeps ringing on the old schedule. null and "" are the same.
        if (sve::normalize_for_match(jstr(old, "dose")) != sve::normalize_for_match(jstr(now, "dose")) ||
            jarr(old, "times") != jarr(now, "times") || jstr(old, "repeat") != jstr(now, "repeat") ||
            jstr(old, "until_date") != jstr(now, "until_date")) {
            deactivate_medicine_reminders(st, id, jstr(old, "name"));
            supersede_medicine_suggestions(st, id, jstr(old, "name"));
        }
    }
    // Quote = what the person typed, so the card shows their own words.
    std::string quote;
    for (const auto &r : st.medicines())
        if (jint(r, "id", 0) == id)
            for (const char *k : {"name", "dose", "when_text"})
                if (!jstr(r, k).empty()) quote += (quote.empty() ? "" : " ") + jstr(r, k);
    if (quote.empty()) return -1;  // unknown id
    propose_medicine_reminder(st, id, quote, nullptr, nullptr, true);
    return id;
}
}  // namespace

int64_t sve_medicine_save(sve_ctx *ctx, const char *js) {
    return guard<int64_t>("sve_medicine_save", -1, [&]() -> int64_t {
        json in = parse(js);
        if (!ctx || !in.is_object()) return -1;
        sve::Store &st = *ctx->store;
        json m;
        if (!medicine_fields(st, in, m)) return -1;
        // The row, the old reminders turned off and the new card are written together or not at all.
        if (!st.begin()) return -1;
        int64_t id = -1;
        try {
            id = medicine_save_rows(st, in, m);
        } catch (...) {
            st.rollback();
            throw;
        }
        if (id <= 0 || !st.commit()) { st.rollback(); return -1; }
        return id;
    });
}

int sve_medicine_delete(sve_ctx *ctx, int64_t id) {
    return guard("sve_medicine_delete", -1, [&] {
        if (!ctx) return -1;
        std::string name;
        for (const auto &m : ctx->store->medicines()) if (jint(m, "id", 0) == id) name = jstr(m, "name");
        if (name.empty()) return -1;
        sve::Store &st = *ctx->store;
        // The row, its reminders and its pending cards go together. Recording cards have no medicine_id
        // (the FK cascade misses them), so they are superseded by name here: an old card must not
        // recreate the medicine at the recording's dose after the person deleted it.
        if (!st.begin()) return -1;
        try {
            deactivate_medicine_reminders(st, id, name);  // also recording-born ones that only name it
            supersede_medicine_suggestions(st, id, name);
            if (!st.delete_medicine(id) || !st.commit()) { st.rollback(); return -1; }
        } catch (...) {
            st.rollback();
            throw;
        }
        return 0;
    });
}

// ---------------------------------------------------------------- reminders, tasks, topics, memory

char *sve_reminders_json(sve_ctx *ctx, int active_only) {
    return guard<char *>("sve_reminders_json", nullptr, [&]() -> char * { return ctx ? dump(ctx->store->reminders(active_only != 0)) : nullptr; });
}
int sve_reminder_set_active(sve_ctx *ctx, int64_t id, int active) {
    return guard("sve_reminder_set_active", -1, [&] { return ctx && ctx->store->set_reminder_active(id, active != 0) ? 0 : -1; });
}
char *sve_tasks_json(sve_ctx *ctx, int open_only) {
    return guard<char *>("sve_tasks_json", nullptr, [&]() -> char * { return ctx ? dump(ctx->store->tasks(open_only != 0)) : nullptr; });
}
int sve_task_set_done(sve_ctx *ctx, int64_t id, int done) {
    return guard("sve_task_set_done", -1, [&] { return ctx && ctx->store->set_task_done(id, done != 0) ? 0 : -1; });
}

namespace {
// A source note that was deleted after the answer was shown: keep the row, without the link.
void drop_missing_note(sve::Store &st, json &row) {
    if (row["note_id"].is_null() || st.get(row["note_id"].get<int64_t>())) return;
    row["note_id"] = nullptr;
    row["start_sec"] = nullptr;
}
}  // namespace

int64_t sve_reminder_create(sve_ctx *ctx, const char *js) {
    return guard<int64_t>("sve_reminder_create", -1, [&]() -> int64_t {
        if (!ctx) return -1;
        sve::Store &st = *ctx->store;
        json row = sve::direct_reminder_row(parse(js), today_iso());
        if (!row.is_object()) return -1;
        json meds = st.medicines();
        json in = parse(js);
        auto src = in.find("source_text");
        if (src != in.end() && !src->is_null() && !src->is_string()) return -1;
        std::string source = src != in.end() && src->is_string() ? src->get<std::string>() : "";
        if (!row["medicine_id"].is_null()) {
            // An explicit medicine must be the only one the words name, so no other medicine's change is missed.
            int64_t mid = row["medicine_id"].get<int64_t>();
            if (sve::medicines_named(jstr(row, "text") + "\n" + source, meds) != std::vector<int64_t>{mid}) return -1;
        } else {
            // Linked by id when the words name exactly one saved medicine, so a later dose change, stop or
            // delete reaches it even after the wording is edited. Two or more named: left unlinked.
            std::vector<int64_t> named = sve::medicines_named(jstr(row, "text"), meds);
            if (named.size() == 1) row["medicine_id"] = named[0];
        }
        drop_missing_note(st, row);
        int64_t id = st.add_reminder(row);
        return id > 0 ? id : -1;
    });
}

char *sve_medicines_named(sve_ctx *ctx, const char *text) {
    return guard<char *>("sve_medicines_named", nullptr, [&]() -> char * {
        if (!ctx || !text) return nullptr;
        return dump(json(sve::medicines_named(text, ctx->store->medicines())));
    });
}

int64_t sve_task_create(sve_ctx *ctx, const char *js) {
    return guard<int64_t>("sve_task_create", -1, [&]() -> int64_t {
        if (!ctx) return -1;
        json row = sve::direct_task_row(parse(js));
        if (!row.is_object()) return -1;
        drop_missing_note(*ctx->store, row);
        int64_t id = ctx->store->add_task(row);
        return id > 0 ? id : -1;
    });
}
char *sve_topics_json(sve_ctx *ctx, const char *kind) {
    return guard<char *>("sve_topics_json", nullptr, [&]() -> char * { return ctx ? dump(ctx->store->topics(kind ? kind : "")) : nullptr; });
}
char *sve_topic_notes_json(sve_ctx *ctx, int64_t topic_id) {
    return guard<char *>("sve_topic_notes_json", nullptr, [&]() -> char * { return ctx ? dump(ctx->store->topic_notes(topic_id)) : nullptr; });
}
int sve_topic_rename(sve_ctx *ctx, int64_t topic_id, const char *name) {
    return guard("sve_topic_rename", -1, [&] { return ctx && name && *name && ctx->store->rename_topic(topic_id, name) ? 0 : -1; });
}
int sve_topic_merge(sve_ctx *ctx, int64_t from_id, int64_t into_id) {
    return guard("sve_topic_merge", -1, [&] { return ctx && ctx->store->merge_topics(from_id, into_id) ? 0 : -1; });
}
char *sve_memory_json(sve_ctx *ctx, const char *kind) {
    return guard<char *>("sve_memory_json", nullptr, [&]() -> char * { return ctx ? dump(ctx->store->learned_memory(kind ? kind : "")) : nullptr; });
}
int sve_memory_update(sve_ctx *ctx, int64_t id, const char *text) {
    return guard("sve_memory_update", -1, [&] { return ctx && text && *text && ctx->store->update_learned_memory(id, text) ? 0 : -1; });
}
int sve_memory_delete(sve_ctx *ctx, int64_t id) {
    return guard("sve_memory_delete", -1, [&] { return ctx && ctx->store->delete_learned_memory(id) ? 0 : -1; });
}

char *sve_piece_clean(sve_ctx *ctx, const char *text, const char *prev) {
    return guard<char *>("sve_piece_clean", nullptr, [&]() -> char * {
        if (!ctx || !text) return nullptr;
        return dup(sve::clean_piece(text, prev ? prev : "", sve::saved_vocab(*ctx->store)));
    });
}

char *sve_vocab_correct(sve_ctx *ctx, const char *text) {
    return guard<char *>("sve_vocab_correct", nullptr, [&]() -> char * {
        if (!ctx || !text) return nullptr;
        std::vector<std::string> meds;
        for (const auto &m : ctx->store->medicines()) meds.push_back(jstr(m, "name"));
        const std::string out = sve::vocab_correct(text, sve::saved_vocab(*ctx->store), meds);
        return dup(out);
    });
}

int64_t sve_vocab_add(sve_ctx *ctx, const char *term) {
    return guard<int64_t>("sve_vocab_add", -1, [&]() -> int64_t {
        if (!ctx || !term) return -1;
        std::string t = sve::trim_copy(term);
        if (t.empty()) return -1;
        for (const auto &m : ctx->store->memory("vocab"))
            if (lower(jstr(m, "text")) == lower(t)) return jint(m, "id", -1);
        return ctx->store->add_memory("vocab", t, std::nullopt);
    });
}

char *sve_topic_summary(sve_ctx *ctx, int64_t topic_id, const char *lang_c, sve_progress_cb cb, void *user) {
    return guard<char *>("sve_topic_summary", nullptr, [&]() -> char * {
        if (!ctx) return nullptr;
        sve::Store &st = *ctx->store;
        json topic;
        for (const auto &t : st.topics("")) if (jint(t, "id", 0) == topic_id) topic = t;
        if (!topic.is_object()) return nullptr;
        const std::string lang = lang_c && *lang_c ? lang_c : lang_of(st);
        json cached = json::parse(jstr(topic, "summary"), nullptr, false);
        bool have = cached.is_object() && jstr(cached, "lang") == lang;
        if (have && jint(topic, "summary_stale", 1) == 0) return dump(cached);
        if (!ctx->llm) return have ? dump(cached) : nullptr;

        std::string material;
        for (const auto &n : st.topic_notes(topic_id)) {
            std::string body = jstr(n, "short_summary");
            if (body.empty())
                if (auto row = st.get(jint(n, "id", 0)); row && row->transcript)
                    body = sve::truncate_utf8(*row->transcript, 2000);
            if (!body.empty()) material += "### " + jstr(n, "title") + "\n" + body + "\n\n";
        }
        json empty = {{"summary", ""}, {"key_terms", json::array()}, {"quiz", json::array()}, {"lang", lang}};
        if (material.empty()) return dump(empty);

        sve::Llm &llm = *ctx->llm;
        const std::string sys = sve::context_system(st, sve::system_prompt(lang));
        const int max_out = 700;
        std::string fitted;
        bool fb = false;
        if (!sve::reduce_to_fit(llm, sys, material, llm.n_ctx - max_out - 400 - llm.count_tokens(sys), fitted, fb, cb, user))
            return nullptr;
        std::string userp =
            "Below are notes from recordings about \"" + jstr(topic, "name") + "\".\n"
            "Reply with ONE JSON object and nothing else: "
            "{\"summary\":\"\",\"key_terms\":[{\"term\":\"\",\"meaning\":\"\"}],\"quiz\":[{\"q\":\"\",\"a\":\"\"}]}\n"
            "- summary: at most 6 sentences on what the recordings say.\n"
            "- key_terms: up to 8 important terms, each with a one-line meaning taken from the notes.\n"
            "- quiz: up to 5 questions with short answers taken from the notes.\n"
            "Use only what is in the notes. Write the values in " + sve::language_name(lang) +
            "; keys stay in English.\n\nNotes:\n\"\"\"\n" + fitted + "\n\"\"\"\nJSON:";
        std::string out;
        if (!llm.complete(llm.apply_template(sys, userp), max_out, out, cb, user, "final", 0, 1, true)) return nullptr;
        json j;
        if (!sve::first_json_object(sve::strip_thinking(out), j)) { sve_logf(1, "topic summary: no JSON"); return nullptr; }
        json res = sve::sanitize_topic_summary(j);
        res["sources"] = json::array();
        const std::vector<std::string> med_names = known_med_names(st);
        if (sve::filter_topic_summary(res, med_names)) {
            // Medicine lines were removed: show what the recordings said, word for word.
            json hits = json::array();
            for (const auto &n : st.topic_notes(topic_id))
                for (const auto &pc : st.pieces(jint(n, "id", 0)))
                    if (sve::mentions_medicine(jstr(pc, "text"), med_names)) {
                        json h = pc;
                        h["note_id"] = jint(n, "id", 0);
                        h["title"] = jstr(n, "title");
                        add_hits(hits, json::array({h}), 3);
                    }
            std::string quotes = sve::medicine_answer(json::array(), hits, lang);
            if (!quotes.empty()) res["summary"] = jstr(res, "summary") + (jstr(res, "summary").empty() ? "" : "\n\n") + quotes;
            res["sources"] = sources_of(hits);
        }
        res["lang"] = lang;
        st.set_topic_summary(topic_id, res.dump());
        return dump(res);
    });
}

// ---------------------------------------------------------------- Ask

namespace {

// Retrieved material that mentions a medicine (even an unknown name), in a piece or a remembered fact, is quoted
// word for word, never generated. Medicine pieces come first; at most 3. Null when the material mentions none.
// is_med: mentions_medicine for sve_assistant_ask; for a chat the health check, on passages that score.
json medicine_material_answer(sve::Store &st, const sve::Relevant &rel, const std::function<bool(const std::string &)> &is_med,
                              const std::string &lang) {
    json med_hits = json::array(), other = json::array(), med_facts = json::array();
    for (const auto &src : rel.sources) {
        json h = source_of(src);
        h["text"] = piece_text(st, jint(src, "note_id", 0), jint(src, "start_sec", 0));
        (is_med(jstr(h, "text")) ? med_hits : other).push_back(h);
    }
    size_t fh = rel.block.find("Remembered facts:\n");
    if (fh != std::string::npos) {
        std::string rest = rel.block.substr(fh), line;
        for (size_t i = 0; i <= rest.size(); ++i) {
            if (i < rest.size() && rest[i] != '\n') { line += rest[i]; continue; }
            if (line.rfind("- ", 0) == 0 && is_med(line.substr(2))) med_facts.push_back(line.substr(2));
            line.clear();
        }
    }
    if (med_hits.empty() && med_facts.empty()) return nullptr;
    json hits = json::array();
    add_hits(hits, med_hits, 3);
    add_hits(hits, other, 3);
    std::string answer = sve::medicine_answer(json::array(), hits, lang);
    if (!med_facts.empty()) {
        answer += std::string(answer.empty() ? "" : "\n\n") +
                  (lang == "te" ? "Summaverick గుర్తుంచుకున్నవి:" : "Remembered facts:");
        for (const auto &f : med_facts) answer += "\n\xE2\x80\x9C" + f.get<std::string>() + "\xE2\x80\x9D";
    }
    return ask_result(answer, sources_of(hits), false, true);
}

// The model's answer (thinking stripped) with its [S<n>] labels turned into sources. NOT_FOUND or no valid label:
// the not-found sentence. An answer that drifted into medicines: the cited words verbatim instead.
json cited_answer(sve::Store &st, const std::string &model_out, const sve::Relevant &rel,
                  const std::function<bool(const std::string &)> &is_med, const std::string &lang) {
    sve::Cited c = sve::apply_citations(model_out, rel.sources);
    if (c.not_found) return ask_result(sve::not_found_text(lang), json::array(), true, false);
    if (is_med(c.answer)) {
        json hits = json::array();
        for (const auto &s : c.sources) {
            json h = s;
            h["text"] = piece_text(st, jint(s, "note_id", 0), jint(s, "start_sec", 0));
            hits.push_back(h);
        }
        std::string a = sve::medicine_answer(json::array(), hits, lang);
        if (a.empty()) return ask_result(sve::not_found_text(lang), json::array(), true, true);
        return ask_result(a, c.sources, false, true);
    }
    return ask_result(c.answer, c.sources, false, false);
}

// The recordings' decision maps (sve_brainmap.h claims_material) for the question, put first in the material under
// their own heading and labelled on from the highest label in use, so their citations resolve to the passage that
// says each line. about: {"note_id","key"} when Ask was opened from a map node: that node's words join the question
// and its recording is read first. Lines the health check flags are left out. Returns how many were added.
int add_claim_lines(sve::Store &st, sve::Relevant &rel, const std::string &question, const json &about,
                    const std::function<bool(const std::string &)> &flagged, size_t max_bytes) {
    json maps = json::array();
    std::string q = question;
    const int64_t about_note = about.is_object() ? jint(about, "note_id", 0) : 0;
    const std::string about_key = about.is_object() ? jstr(about, "key") : "";
    for (const auto &m : st.claims_maps(30)) {
        json one = {{"note_id", m["note_id"]}, {"title", m["title"]}, {"view", sve::claims_view(m["graph"])}};
        if (about_note > 0 && jint(m, "note_id", 0) == about_note) {
            for (const auto &n : one["view"]["nodes"]) if (jstr(n, "key") == about_key) q += " " + jstr(n, "label");
            maps.insert(maps.begin(), one);
        } else {
            maps.push_back(one);
        }
    }
    const json lines = sve::claims_material(maps, q, 8);
    if (lines.empty()) return 0;
    if (!rel.sources.is_array()) rel.sources = json::array();
    int high = 0;
    for (const auto &s : rel.sources) {
        const std::string l = jstr(s, "label");
        if (l.size() > 1) high = std::max(high, atoi(l.c_str() + 1));
    }
    std::string block = "Plans and decisions from the recordings' maps (a recorded plan is not something that happened; "
                        "give the latest recorded status, and say the recordings cannot tell what is true now):\n";
    json added = json::array();
    for (const auto &l : lines) {
        const std::string text = jstr(l, "text");
        if (flagged(text)) continue;
        const std::string label = "S" + std::to_string(++high);
        const int64_t sec = std::max<int64_t>(0, jint(l, "start_sec", 0));
        char at[32];
        snprintf(at, sizeof at, "%02lld:%02lld", (long long)(sec / 60), (long long)(sec % 60));
        const std::string line = "[" + label + "] " + jstr(l, "title") + " " + at + ": " + text + "\n";
        if (block.size() + line.size() + rel.block.size() > max_bytes) break;
        block += line;
        added.push_back({{"label", label}, {"note_id", l["note_id"]}, {"start_sec", l["start_sec"]}, {"title", l["title"]}});
    }
    if (added.empty()) return 0;
    rel.block = block + (rel.block.empty() ? "" : "\n" + rel.block);
    for (const auto &a : added) rel.sources.push_back(a);
    return (int)added.size();
}

std::string ask_system(sve::Store &st) {
    return sve::context_system(st, sve::skills::system(sve::skills::Skill::ask, kSafety));
}

std::string compose_system(sve::Store &st) {
    return sve::context_system(st, sve::skills::system(sve::skills::Skill::compose, kSafety));
}

constexpr int kChatMaxOut = 400;  // a chat answer: a few sentences, a little more room than sve_assistant_ask's 300

}  // namespace

char *sve_assistant_ask(sve_ctx *ctx, const char *question, sve_progress_cb cb, void *user) {
    return guard<char *>("sve_assistant_ask", nullptr, [&]() -> char * {
        if (!ctx || !question) return nullptr;
        sve::Store &st = *ctx->store;
        const std::string q = question, lang = lang_of(st);
        const std::vector<std::string> names = known_med_names(st);
        // Medicine questions are answered from stored facts only, never generated (spec §7.8a).
        if (sve::is_medicine_question(q, names)) return dump(medicine_route(st, q, names, lang));

        std::string kq = sve::keyword_query(q);
        sve::Relevant rel = sve::relevant(st, kq.empty() ? q : kq, 6000);
        const auto is_med = [&](const std::string &t) { return sve::mentions_medicine(t, names); };
        json med = medicine_material_answer(st, rel, is_med, lang);
        if (!med.is_null()) return dump(med);
        add_claim_lines(st, rel, q, json(), [&](const std::string &t) { return sve::health_text(t, names); }, 7000);
        if (rel.sources.empty()) return dump(ask_result(sve::not_found_text(lang), json::array(), true, false));
        if (!ctx->llm) return nullptr;

        sve::Llm &llm = *ctx->llm;
        const std::string lname = sve::language_name(lang);
        const std::string sys = ask_system(st);
        const std::string userp =
            "Material from the person's recordings and memory. Each recording excerpt starts with a label such as [S1].\n\n" +
            rel.block + "\nQuestion: " + q + "\n\n"
            "Answer in a few short sentences in " + lname + ", using only the material above. After each statement put "
            "the label of the excerpt it comes from, for example [S1]. If the material does not answer the question, "
            "reply with exactly NOT_FOUND and nothing else.";
        std::string out;
        if (!llm.complete(llm.apply_template(sys, userp), 300, out, cb, user, "final", 0, 1, true)) return nullptr;
        return dump(cited_answer(st, sve::strip_thinking(out), rel, is_med, lang));
    });
}

namespace {

constexpr int kSummaryMaxOut = 600;
constexpr int kGeneralMaxOut = 500;
// Ask's material from the recordings, in bytes: the search block, and the whole block once passages and map lines join.
constexpr size_t kAskSearchBytes = 3500;
constexpr size_t kAskMaterialBytes = 5000;
constexpr int kClassifyMaxOut = 3;

// One question from the stored revision questions of recent notes, not yet asked in this chat (N10). "answer" is
// the expected answer, shown when the person asks for it. All used: says so, with "quiz_done" (the host offers to
// start over). Questions that mention a medicine are never asked.
json quiz_result(sve::Store &st, const std::vector<std::string> &asked, const std::vector<std::string> &names, const std::string &lang) {
    const json notes = st.note_summaries(0, 0, 20);
    if (auto it = sve::pick_quiz(notes, asked, names)) {
        json src = {{"note_id", it->note_id}, {"start_sec", 0}, {"title", it->title}};
        json r = ask_result(it->answer, json::array({src}), false, false);
        r["question"] = it->question;
        r["source"] = src;
        r["quiz_id"] = it->id;
        return r;
    }
    const bool any = sve::quiz_count(notes, names) > 0;
    const bool te = lang == "te";
    json r = ask_result(any ? (te ? "మీ ఇటీవలి రికార్డింగ్‌ల ప్రశ్నలన్నీ అయిపోయాయి. భలే! మళ్లీ మొదటి నుండి అడగనా?"
                                  : "You've done every question from your recent recordings. Nice! Start over?")
                            : (te ? "మీ ఇటీవలి రికార్డింగ్‌ల నుండి నా దగ్గర ఇంకా ప్రశ్నలు లేవు."
                                  : "I don't have any questions from your recent recordings yet."),
                        json::array(), true, false);
    r["quiz_done"] = any;
    return r;
}

// What is due, listed in code from the reminders and tasks; no model.
json due_result(sve::Store &st, const std::vector<std::string> &names, const std::string &lang) {
    json refs = json::array();
    const std::string text = sve::due_answer(st.reminders(true), st.tasks(true), today_iso(), lang, refs);
    json sources = json::array();
    for (auto &s : refs) {
        auto row = st.get(jint(s, "note_id", 0));
        if (!row) continue;   // the recording was deleted: the line stays, without a link
        s["title"] = row->title;
        sources.push_back(s);
    }
    return ask_result(text, sources, false, sve::health_text(text, names));   // a medicine turn when replayed
}

// The stored summaries of recent notes, as candidates for a recordings answer.
std::vector<sve::Passage> summary_passages(sve::Store &st, int64_t from, int64_t to) {
    std::vector<sve::Passage> out;
    for (const auto &n : st.note_summaries(from, to, 100)) {
        const int64_t id = jint(n, "id", 0);
        const std::string title = jstr(n, "title");
        std::string t = sve::strip_unclear(jstr(n, "short_summary"));
        if (!t.empty()) out.push_back({id, 0, title, t});
        for (const auto &sec : st.sections(id)) {
            json sum = sec.is_object() && sec.contains("summary") ? sec["summary"] : json();
            if (!sum.is_object()) continue;
            std::string line = sve::strip_unclear(jstr(sum, "title"));
            if (sum.contains("points") && sum["points"].is_array())
                for (const auto &p : sum["points"]) {
                    std::string pt = sve::strip_unclear(p.is_object() ? jstr(p, "text") : p.is_string() ? p.get<std::string>() : "");
                    if (!pt.empty()) line += (line.empty() ? "" : " ") + pt;
                }
            if (!line.empty()) out.push_back({id, jint(sec, "start_sec", 0), title, line});
        }
    }
    return out;
}

}  // namespace

char *sve_assistant_chat(sve_ctx *ctx, const char *messages_json, const char *lang_hint,
                         sve_text_cb on_text, void *user, sve_progress_cb cb, void *cbuser) {
    return guard<char *>("sve_assistant_chat", nullptr, [&]() -> char * {
        if (!ctx || !messages_json) return nullptr;
        const json messages = parse(messages_json);
        std::vector<sve::ChatTurn> earlier = sve::chat_turns(messages);
        if (earlier.empty() || earlier.back().role != "user") return nullptr;
        const std::string q = earlier.back().text;
        earlier.pop_back();
        sve::Store &st = *ctx->store;
        const std::string lang = sve::chat_lang(q, lang_hint ? lang_hint : "", lang_of(st));
        const std::string lname = sve::language_name(lang);
        auto result = [&](json r, const char *kind) {
            r["kind"] = kind;
            r["lang"] = lang;
            return dump(r);
        };
        const std::vector<std::string> names = known_med_names(st);
        const sve::Route route = sve::route_question(q, (int64_t)time(nullptr), names);
        // A health question, or the one turn after one: never calls the model (R-N10-d).
        const bool health_q = sve::chat_health_question(q, earlier, names);
        // What the model may read of the conversation: nothing about health.
        const std::vector<sve::ChatTurn> history = sve::history_without_health(earlier, names);

        // No model for these three. Medicine: from stored facts only, in code, never streamed (spec §7.8a).
        if (route.kind == "medicine") return result(medicine_route(st, q, names, lang), "medicine");
        if (route.kind == "quiz") {
            std::vector<std::string> asked;
            if (messages.back().is_object() && messages.back().contains("quiz_asked") && messages.back()["quiz_asked"].is_array())
                for (const auto &x : messages.back()["quiz_asked"]) if (x.is_string()) asked.push_back(x.get<std::string>());
            return result(quiz_result(st, asked, names, lang), "quiz");
        }
        if (route.kind == "due") return result(due_result(st, names, lang), "due");

        const bool stand_in = g_sve_model_reply != nullptr;  // smoke "api": no model on the host
        sve::Llm *llm = stand_in ? nullptr : ctx->llm.get();
        const bool has_model = stand_in || llm;
        auto count = [&](const std::string &t) { return llm ? llm->count_tokens(t) : (int)t.size() / 3 + 1; };
        auto sink = [&](const std::string &piece) { return !on_text || on_text(piece.c_str(), user) == 0; };

        // One streamed model call: the earlier turns within the budget and the context (the oldest go first), the
        // pieces through `stream`; stops as soon as the stream wants nothing more. False on cancel or error.
        auto run = [&](const char *kind, const std::string &sys, int max_out, sve::AnswerStream &stream, std::string &raw,
                       const std::function<std::string(const std::string &)> &build) -> bool {
            if (cb) cb((std::string("kind:") + kind).c_str(), 0, 1, cbuser);   // before the first piece
            std::vector<sve::ChatTurn> window = sve::history_window(history, sve::kChatHistoryTokens, count);
            std::string userp = build(sve::history_block(window));
            while (llm && !window.empty() && llm->count_tokens(llm->apply_template(sys, userp)) + max_out + 16 > llm->n_ctx) {
                window.erase(window.begin());
                userp = build(sve::history_block(window));
            }
            if (stand_in) {
                const char *r = g_sve_model_reply(!strcmp(kind, "recordings") ? "chat" : kind, userp.c_str());
                if (!r) return false;
                const std::string reply = r;
                for (size_t i = 0; i < reply.size() && !stream.done(); i += 3) {  // in small pieces, as tokens come
                    raw += reply.substr(i, 3);
                    stream.feed(reply.substr(i, 3));
                }
            } else {
                bool ok = llm->complete(llm->apply_template(sys, userp), max_out, raw, cb, cbuser, "final", 0, 1, true,
                                        [&](const std::string &piece) { stream.feed(piece); return !stream.done(); });
                if (!ok && !stream.held()) return false;   // held: stopped on purpose, the answer is built in code
            }
            return stream.finish();
        };

        auto general = [&]() -> char * {
            const std::string sys = sve::context_system(st,
                sve::skills::system(sve::skills::Skill::general, "Never give medical advice, medicine names or doses."), false);
            // Held at a sentence the health check flags: the code-built line, not model text.
            sve::AnswerStream stream(names, sink);
            std::string raw;
            if (!run("general", sys, kGeneralMaxOut, stream, raw, [&](const std::string &h) { return sve::general_prompt(h, q, lname); }))
                return nullptr;
            if (stream.held()) return result(ask_result(sve::health_only_text(lang), json::array(), true, false), "recordings");
            std::string answer = stream.shown();
            if (answer.empty()) answer = lang == "te" ? "దీనికి నేను ఇక్కడ సమాధానం చెప్పలేను." : "I can't answer that here.";
            return result(ask_result(answer, json::array(), false, false), "general");
        };

        if (route.kind == "summary" && !sve::health_gate(q, names)) {
            const json rows = st.note_summaries(route.from, route.to, 200, true);
            if (rows.empty())
                return result(ask_result(lang == "te" ? "ఆ సమయంలో రికార్డింగ్‌లు నా దగ్గర లేవు." : "I don't have any recordings from then.",
                                         json::array(), true, false), "summary");
            json notes = json::array(), sources = json::array();
            std::string titles;
            for (const auto &n : rows) {
                const int64_t id = jint(n, "id", 0);
                const std::string title = jstr(n, "title");
                notes.push_back({{"title", title}, {"created_at", jint(n, "created_at", 0)}, {"short_summary", jstr(n, "short_summary")},
                                 {"sections", st.sections(id)}});
                sources.push_back({{"note_id", id}, {"start_sec", 0}, {"title", title}});
                if (!sve::health_gate(title, names)) titles += "\n\xE2\x80\xA2 " + title;
            }
            const std::string titles_answer = (lang == "te" ? "ఆ సమయంలో రికార్డింగ్‌లు:" : "Recordings from then:") +
                                              (titles.empty() ? " " + std::to_string(rows.size()) : titles);
            bool any = false;
            std::string material = sve::summary_material(notes, names, &any);
            if (!any) return result(ask_result(titles_answer, sources, false, false), "summary");   // nothing to summarise: no model
            if (!has_model) return nullptr;
            const std::string sys = sve::context_system(st, sve::skills::system(sve::skills::Skill::summary, kSafety), false);
            if (llm) {
                // Stored summaries that fit go straight to the final call; only a long period needs the model to map them.
                const int history_tokens = llm->count_tokens(sve::history_block(sve::history_window(history, sve::kChatHistoryTokens, count)));
                const int budget = llm->n_ctx - kSummaryMaxOut - 400 - llm->count_tokens(sys) - history_tokens;
                std::string fitted;
                bool from_bullets = false;
                if (!sve::reduce_to_fit(*llm, sys, material, budget, fitted, from_bullets, cb, cbuser)) return nullptr;
                material = fitted;
            }
            char from_c[16], to_c[16];
            time_t ft = (time_t)route.from, tt = (time_t)route.to - 1;
            struct tm lt;
            localtime_r(&ft, &lt);
            strftime(from_c, sizeof from_c, "%Y-%m-%d", &lt);
            localtime_r(&tt, &lt);
            strftime(to_c, sizeof to_c, "%Y-%m-%d", &lt);
            const std::string period = std::string(from_c) + " to " + to_c;
            sve::AnswerStream stream(names, sink, sve::AnswerStream::SkipMedicine);
            std::string raw;
            if (!run("summary", sys, kSummaryMaxOut, stream, raw,
                     [&](const std::string &h) { return sve::summary_prompt(h, material, period, q, lname); }))
                return nullptr;
            std::string answer = stream.shown();
            if (answer.empty()) answer = titles_answer;
            return result(ask_result(answer, sources, false, false), "summary");
        }

        // A question about the recordings, or general knowledge.
        const std::string words = sve::chat_search_query(q, history);
        // Material budgets (bytes) sized for speed on the phone: the answer's prefill reads all of it before the first
        // word (8000 bytes plus history took ~35 s warm on the iPhone 16e). kAskMaterialBytes is the whole block.
        sve::Relevant rel = sve::relevant(st, words, kAskSearchBytes, route.from, route.to);
        const auto flagged = [&](const std::string &t) { return sve::health_text(t, names); };
        // Whether a passage answers this question. A health question needs its health word in the passage ("bring it
        // down" does not answer "bring down a fever").
        const auto answers_it = [&](const std::string &t) {
            return health_q ? sve::health_passage_scores(words, t, names) : sve::passage_scores(sve::keyword_hits(words, t), words);
        };
        // Quoted word for word: what the health check flags in a passage that answers this question (a stray
        // word match in an unrelated one does not make it a medicine answer).
        const auto quote_it = [&](const std::string &t) { return flagged(t) && answers_it(t); };
        json med = medicine_material_answer(st, rel, quote_it, lang);
        if (!med.is_null()) return result(med, "medicine");

        // The best-scoring passage: decides recordings without the model, and stands in for a model that says
        // NOT_FOUND although something scores. Never one the health check flags.
        int best_hits = 0;
        std::string best_text;
        json best_source;
        std::vector<std::string> unread;
        for (const auto &src : rel.sources) {
            std::string t = piece_text(st, jint(src, "note_id", 0), jint(src, "start_sec", 0));
            int h = sve::keyword_hits(words, t);
            if (answers_it(t) && h > best_hits && !flagged(t)) {
                best_hits = h;
                best_text = t;
                best_source = source_of(src);
            }
            // Flagged and not answering (it would have been quoted above): the model does not read it.
            if (flagged(t)) unread.push_back(jstr(src, "label"));
        }
        for (const auto &label : unread) sve::drop_source(rel, label);
        sve::drop_flagged_facts(rel, names);
        std::vector<sve::Passage> passages = summary_passages(st, route.from, route.to);
        for (const auto &p : passages) {
            int h = sve::keyword_hits(words, p.title + "\n" + p.text);
            if (answers_it(p.title + "\n" + p.text) && h > best_hits && !flagged(p.title + "\n" + p.text)) {
                best_hits = h;
                best_text = p.text;
                best_source = {{"note_id", p.note_id}, {"start_sec", p.start_sec}, {"title", p.title}};
            }
        }
        sve::add_passages(rel, std::move(passages), words, names, kAskSearchBytes + 1000);
        // The recordings' maps: what was decided, what depends on what, the latest recorded status.
        const json about = messages.back().is_object() && messages.back().contains("about") ? messages.back()["about"] : json();
        const int plan_lines = add_claim_lines(st, rel, q, about, flagged, kAskMaterialBytes);
        if (plan_lines > 0 && best_hits == 0 && !rel.sources.empty()) {
            best_source = source_of(rel.sources[rel.sources.size() - (size_t)plan_lines]);
            best_text = piece_text(st, jint(best_source, "note_id", 0), jint(best_source, "start_sec", 0));
        }
        const bool scores = best_hits > 0 || plan_lines > 0;
        const auto nothing = [&]() {
            // kind "health" when the question itself was about health: the next turn is sticky. Not on a sticky refusal,
            // or one health question would refuse the whole chat after it.
            return result(ask_result(health_q ? sve::health_only_text(lang) : sve::not_found_text(lang), json::array(), true, false),
                          health_q && sve::health_gate(q, names) ? "health" : "recordings");
        };
        if (health_q) {
            // R-N10-d: never the model. The best passage word for word with its source, or the line.
            if (!scores) return nothing();
            json hit = best_source;
            hit["text"] = best_text;
            const json hits = json::array({hit});
            const std::string quoted = sve::medicine_answer(json::array(), hits, lang);
            if (quoted.empty()) return nothing();
            return result(ask_result(quoted, sources_of(hits), false, true), "medicine");
        }
        // A tiny call says whether the recordings could answer it, also when some words match them: with many
        // recordings nearly every question shares a word with one, and general questions ("Explain compound
        // interest") were answered from the recordings only. Not for a question about a map item ("about") or a
        // request to write something from the conversation (compose): those are about the recordings. Model not
        // ready: recordings.
        const bool about_item = about.is_object() && !about.empty();
        if (!health_q && has_model && !about_item && !sve::is_compose_request(q)) {
            const std::string prompt = sve::classify_prompt(q);
            std::string reply;
            bool ok = false;
            if (stand_in) {
                const char *r = g_sve_model_reply("classify", prompt.c_str());
                if (r) { reply = r; ok = true; }
            } else {
                ok = llm->complete(llm->apply_template(sve::skills::text(sve::skills::Skill::classify), prompt), kClassifyMaxOut,
                                   reply, cb, cbuser, "classify", 0, 1, true);
            }
            const char route_to = ok ? sve::classify_route(reply) : 'R';
            sve_logf(0, "ask route: %c", route_to);   // the phone test reads this
            if (route_to == 'G') return general();
            // H only when nothing scores: a health question their recordings match is answered from them as before.
            if (route_to == 'H' && !scores) return result(ask_result(sve::health_only_text(lang), json::array(), true, false), "health");
        }
        // Nothing matches the words of a question that names no topic ("What do I need to do?", or a follow-up such
        // as "Draft a message asking him for an update"): it is about the newest recording.
        const bool compose = sve::is_compose_request(q);
        if (rel.sources.empty()) {
            rel = sve::recent_relevant(st, kAskSearchBytes);
            sve::drop_flagged_facts(rel, names);
            for (const auto &src : rel.sources)
                if (flagged(piece_text(st, jint(src, "note_id", 0), jint(src, "start_sec", 0)))) { rel = sve::Relevant(); rel.sources = json::array(); break; }
        }
        if (rel.sources.empty() && !compose) return nothing();
        if (!has_model) return nullptr;

        if (compose) {
            // Writing what the person asks: new words, the facts from the conversation and the material.
            sve::AnswerStream stream(names, sink);
            std::string raw;
            if (!run("compose", compose_system(st), kChatMaxOut, stream, raw,
                     [&](const std::string &h) { return sve::chat_compose_prompt(h, rel.block, q, lname); }))
                return nullptr;
            std::string answer = sve::strip_thinking(stream.shown().empty() ? raw : stream.shown());
            if (stream.held()) return result(ask_result(sve::health_only_text(lang), json::array(), true, false), "recordings");
            json srcs = json::array();
            for (const auto &x : rel.sources) { srcs.push_back(source_of(x)); if (srcs.size() >= 3) break; }
            return result(ask_result(answer, srcs, answer.empty(), false), "compose");
        }

        sve::neutral_titles(rel, names);
        sve::AnswerStream stream(names, sink);
        std::string raw;
        if (!run("recordings", ask_system(st), kChatMaxOut, stream, raw,
                 [&](const std::string &h) { return sve::chat_recordings_prompt(h, rel.block, q, lname); }))
            return nullptr;
        json r = cited_answer(st, sve::strip_thinking(raw), rel, flagged, lang);
        if (r["not_found"] == true) {
            // The not-found sentence is only for when nothing scores: the closest passage, word for word.
            if (r["medicine"] == false && scores)
                r = ask_result((lang == "te" ? "మీ రికార్డింగ్‌లలో నేను విన్నవాటిలో దగ్గరగా ఉన్నది:\n\xE2\x80\x9C" : "The closest I heard in your recordings:\n\xE2\x80\x9C") +
                                   best_text + "\xE2\x80\x9D",
                               json::array({best_source}), false, false);
            else
                return nothing();
        }
        return result(r, r["medicine"] == true ? "medicine" : "recordings");
    });
}

char *sve_route_kind(sve_ctx *ctx, const char *question) {
    return guard<char *>("sve_route_kind", nullptr, [&]() -> char * {
        if (!ctx || !question) return nullptr;
        return dup(sve::route_question(question, (int64_t)time(nullptr), known_med_names(*ctx->store)).kind);
    });
}

// ---------------------------------------------------------------- insights

char *sve_insight_generate(sve_ctx *ctx, int64_t note_id, sve_progress_cb cb, void *user) {
    return guard<char *>("sve_insight_generate", nullptr, [&]() -> char * {
        const bool stand_in = g_sve_model_reply != nullptr;  // smoke "api": no model on the host
        if (!ctx || (!ctx->llm && !stand_in)) return nullptr;
        sve::Store &st = *ctx->store;
        const std::string today = today_iso();
        if (st.setting_get("insight.last_date").value_or("") == today) return dup("null");
        auto notes = st.list("", 10, true);
        if (notes.empty()) return dup("null");
        std::string material = "Recent recordings (newest first):\n";
        for (const auto &n : notes) material += "- " + n.title + ": " + sve::truncate_utf8(n.preview, 400) + "\n";
        json tasks = st.tasks(true);
        if (!tasks.empty()) {
            material += "\nOpen tasks:\n";
            for (size_t i = 0; i < tasks.size() && i < 10; ++i) {
                std::string due = jstr(tasks[i], "due_date");
                material += "- " + jstr(tasks[i], "text") + (due.empty() ? "" : " (due " + due + ")") + "\n";
            }
        }
        const std::string lang = lang_of(st);
        const std::string sys = sve::context_system(st, sve::skills::system(sve::skills::Skill::insight, kSafety));
        const std::string userp = material + "\nToday is " + today + ".\n"
            "Write ONE short, helpful insight for the person, at most 2 sentences, in " + sve::language_name(lang) +
            ": a topic that keeps coming up, a deadline that is close, or a suggestion to revise a topic with its quiz. "
            "Use only the material above. An observation says what the material says (\"Approval is still open\"); a "
            "suggestion is written as yours (\"You could ...\"), never as something anyone agreed, decided or promised. "
            "Do not mention medicines, doses or health advice. "
            "If nothing useful stands out, reply with exactly NONE.";
        std::string out;
        if (stand_in) {
            const char *r = g_sve_model_reply("insight", userp.c_str());
            if (!r) return nullptr;
            out = r;
        } else {
            sve::Llm &llm = *ctx->llm;
            if (!llm.complete(llm.apply_template(sys, userp), 120, out, cb, user, "final", 0, 1, true)) return nullptr;
        }
        std::string text = sve::strip_thinking(out);
        while (!text.empty() && (text.front() == '"' || text.front() == ' ')) text.erase(0, 1);
        while (!text.empty() && (text.back() == '"' || text.back() == ' ')) text.pop_back();
        if (text.empty() || text.find("NONE") != std::string::npos) return dup("null");
        if (sve::health_text(text, known_med_names(st))) { sve_logf(1, "insight dropped: about health or a medicine"); return dup("null"); }
        std::optional<int64_t> nid;
        if (note_id > 0 && st.get(note_id)) nid = note_id;
        int64_t id = st.add_insight(text, nid);
        if (id <= 0) return nullptr;
        st.setting_set("insight.last_date", today);
        return dump({{"id", id}, {"text", text}});
    });
}

char *sve_insight_latest(sve_ctx *ctx) {
    return guard<char *>("sve_insight_latest", nullptr, [&]() -> char * { return ctx ? dump(ctx->store->latest_insight()) : nullptr; });
}

int sve_insight_dismiss(sve_ctx *ctx, int64_t id) {
    return guard("sve_insight_dismiss", -1, [&] { return ctx && ctx->store->dismiss_insight(id) ? 0 : -1; });
}
