#include "check.h"
#include <algorithm>
#include <set>
#include <sqlite3.h>
#include <cstdio>
#include <ctime>
#include <unistd.h>
#include "sve_store.h"

using sve::Store;
using json = nlohmann::json;

static std::string today_local() {
    char b[11];
    time_t t = time(nullptr);
    std::strftime(b, sizeof b, "%Y-%m-%d", std::localtime(&t));
    return b;
}

static int64_t write(Store &s, const std::string &body, bool ai = false, const std::string &day = "") {
    json e = {{"title", ""}, {"body", body}, {"ai_access", ai}, {"entry_tz", "Asia/Kolkata"}};
    if (!day.empty()) e["entry_day"] = day;
    return s.create_entry(e);
}

TEST(diary_entry_kept_as_written_and_dated) {
    Store s(":memory:");
    int64_t id = write(s, "  Called Amma on the way home.\n\nGlad I did.  \n");
    CHECK(id > 0);
    json e = s.diary_entry(id);
    CHECK_EQ(e["body"].get<std::string>(), std::string("Called Amma on the way home.\n\nGlad I did."));
    CHECK_EQ(e["capture"].get<std::string>(), std::string("text"));
    CHECK_EQ(e["entry_day"].get<std::string>(), today_local());
    CHECK_EQ(e["entry_tz"].get<std::string>(), std::string("Asia/Kolkata"));
    CHECK_EQ(e["ai_access"].get<int64_t>(), (int64_t)0);
    CHECK_EQ(e["has_audio"].get<int64_t>(), (int64_t)0);
    // Unicode, and a chosen original day.
    int64_t te = write(s, "అమ్మతో మాట్లాడాను", false, "2026-10-02");
    CHECK(te > 0);
    CHECK_EQ(s.diary_entry(te)["entry_day"].get<std::string>(), std::string("2026-10-02"));
    CHECK_EQ(s.diary_list({{"day", "2026-10-02"}}).size(), (size_t)1);
    CHECK_EQ(s.diary_list({{"query", "Amma"}}).size(), (size_t)1);
    CHECK_EQ(s.diary_list({{"query", "అమ్మతో"}}).size(), (size_t)1);
    // Newest day first.
    json all = s.diary_list(json::object());
    CHECK_EQ(all.size(), (size_t)2);
    CHECK_EQ(all[0]["id"].get<int64_t>(), id);
}

TEST(diary_rejects_empty_and_bad_days) {
    Store s(":memory:");
    CHECK(write(s, "   \n ") < 0);
    CHECK(write(s, "x", false, "2026-13-01") < 0);
    CHECK(write(s, "x", false, "yesterday") < 0);
    int64_t id = write(s, "x");
    CHECK(!s.update_entry(id, {{"body", "  "}}));
    CHECK(!s.update_entry(id, {{"entry_day", "2026-02-x1"}}));
    CHECK(!s.update_entry(id + 100, {{"bookmarked", true}}));
    CHECK_EQ(s.diary_entry(id)["body"].get<std::string>(), std::string("x"));
}

TEST(diary_only_stays_out_of_every_ai_read) {
    Store s(":memory:");
    int64_t rec = s.create("Budget meeting", "en", "a.m4a", "budget review Friday", 60);
    CHECK(s.set_pieces(rec, json::parse(R"([{"start_sec":0,"text":"budget review Friday"}])")));
    int64_t d = write(s, "private budget worries");
    CHECK(d > 0);
    CHECK(s.pieces(d).empty());
    CHECK_EQ(s.search_pieces("budget", 10).size(), (size_t)1);
    CHECK_EQ(s.search_piece_refs("budget", 10).size(), (size_t)1);
    for (const auto &n : s.note_summaries(0, 0, 50)) CHECK(n["id"].get<int64_t>() != d);
    for (const auto &n : s.list("", 50, true)) CHECK(n.id != d);
    CHECK_EQ(s.list("", 50, false).size(), (size_t)2);  // the diary itself lists both
    for (const auto &n : s.claims_due(50)) CHECK(n["note_id"].get<int64_t>() != d);
    for (const auto &n : s.embed_pending("m", 50)) CHECK(n.value("note_id", (int64_t)0) != d);
    CHECK(!s.ai_allowed(d));
    CHECK(s.ai_allowed(rec));
    // Manual search still finds it.
    CHECK_EQ(s.diary_list({{"query", "worries"}}).size(), (size_t)1);
}

TEST(diary_ai_access_builds_and_drops_passages) {
    Store s(":memory:");
    int64_t id = write(s, "Anil proposed five.\nWe decide Thursday.", true);
    CHECK_EQ(s.pieces(id).size(), (size_t)2);
    CHECK_EQ(s.search_pieces("Thursday", 10).size(), (size_t)1);
    const int64_t r0 = s.note_revision(id);
    CHECK(s.update_entry(id, {{"body", "Anil proposed five.\nWe decide Friday.\nMaybe."}}));
    CHECK_EQ(s.pieces(id).size(), (size_t)3);
    CHECK_EQ(s.search_pieces("Thursday", 10).size(), (size_t)0);
    CHECK(s.note_revision(id) > r0);
    CHECK(s.set_embedding("piece", s.search_piece_refs("Friday", 1)[0]["ref"].get<int64_t>(), {1.f, 0.f}, "m", "We decide Friday."));
    CHECK(s.claims_publish(id, s.note_revision(id), json::parse(R"({"nodes":[],"edges":[]})")));
    CHECK(s.claims_stored(id)["state"].is_object());
    // Off: the passages, vectors and map go at once; the words stay.
    CHECK(s.update_entry(id, {{"ai_access", false}}));
    CHECK(s.pieces(id).empty());
    CHECK_EQ(s.embedding_count("m"), (int64_t)0);
    CHECK(s.claims_stored(id)["state"].is_null());
    CHECK_EQ(s.diary_entry(id)["body"].get<std::string>(), std::string("Anil proposed five.\nWe decide Friday.\nMaybe."));
    // Back on: rebuilt from the words.
    CHECK(s.update_entry(id, {{"ai_access", true}}));
    CHECK_EQ(s.pieces(id).size(), (size_t)3);
}

TEST(diary_recording_keeps_its_words_and_access) {
    Store s(":memory:");
    int64_t rec = s.create("Lecture", "en", "a.m4a", "heard words", 60);
    CHECK(!s.update_entry(rec, {{"body", "typed over"}}));
    CHECK(s.update_entry(rec, {{"entry_day", "2026-09-01"}, {"bookmarked", true}}));
    json e = s.diary_entry(rec);
    CHECK_EQ(e["body"].get<std::string>(), std::string("heard words"));
    CHECK_EQ(e["entry_day"].get<std::string>(), std::string("2026-09-01"));
    CHECK_EQ(e["bookmarked"].get<int64_t>(), (int64_t)1);
    CHECK_EQ(e["capture"].get<std::string>(), std::string("recording"));
    CHECK_EQ(s.diary_list({{"bookmarked", true}}).size(), (size_t)1);
    json days = s.diary_days("2026-09-01", "2026-09-30");
    CHECK_EQ(days.size(), (size_t)1);
    CHECK_EQ(days[0]["entries"].get<int64_t>(), (int64_t)1);
}

TEST(diary_drafts_recover_and_clear) {
    Store s(":memory:");
    CHECK(s.draft_put("new", {{"title", ""}, {"body", "Called Am"}, {"entry_day", "2026-11-29"}, {"ai_access", false}}));
    json d = s.draft_get("new");
    CHECK_EQ(d["body"].get<std::string>(), std::string("Called Am"));
    CHECK_EQ(d["entry_day"].get<std::string>(), std::string("2026-11-29"));
    // A draft is never an entry.
    CHECK(s.diary_list(json::object()).empty());
    CHECK(s.diary_list({{"query", "Called"}}).empty());
    // Publishing takes the draft in the same transaction.
    int64_t id = s.create_entry({{"body", "Called Amma."}, {"draft_key", "new"}});
    CHECK(id > 0);
    CHECK(s.draft_get("new").is_null());
    // Emptied: nothing left behind.
    CHECK(s.draft_put("new", {{"body", "x"}}));
    CHECK(s.draft_put("new", {{"title", " "}, {"body", "\n"}}));
    CHECK(s.draft_get("new").is_null());
    // An edit's draft goes with its note, and a draft for a missing note is refused.
    const std::string key = "note." + std::to_string(id);
    CHECK(s.draft_put(key, {{"note_id", id}, {"body", "Called Amma. Glad"}}));
    CHECK(s.update_entry(id, {{"body", "Called Amma. Glad I did."}, {"draft_key", key}}));
    CHECK(s.draft_get(key).is_null());
    CHECK(s.draft_put(key, {{"note_id", id}, {"body", "more"}}));
    CHECK(s.remove(id));
    CHECK(s.draft_get(key).is_null());
    CHECK(!s.draft_put(key, {{"note_id", id}, {"body", "stale"}}));
}

TEST(diary_pieces_cut_long_paragraphs_safely) {
    std::string para;
    while (para.size() < 4000) para += "తెలుగు words ";
    json ps = Store::diary_pieces("first\n\n" + para + "\nlast");
    CHECK(ps.size() >= 4);
    for (const auto &p : ps) {
        const std::string t = p["text"].get<std::string>();
        CHECK(t.size() <= Store::kDiaryPieceBytes);
        CHECK(!t.empty() && (static_cast<unsigned char>(t[0]) & 0xC0) != 0x80);
        CHECK_EQ(p["start_sec"].get<int>(), 0);
    }
    CHECK_EQ(ps[0]["text"].get<std::string>(), std::string("first"));
    CHECK_EQ(ps.back()["text"].get<std::string>(), std::string("last"));
}

TEST(diary_migrates_an_older_store_in_place) {
    char path[] = "/tmp/sve_diary_migrateXXXXXX";
    int fd = mkstemp(path);
    CHECK(fd >= 0);
    close(fd);
    std::remove(path);
    {   // A store as it is today, with one recording...
        Store s(path);
        CHECK(s.create("Old", "en", "a.m4a", "t", 10) > 0);
    }
    sqlite3 *db = nullptr;
    CHECK(sqlite3_open(path, &db) == SQLITE_OK);
    // ...taken back to the notes table as it shipped before the diary (no capture, day, bookmark or AI columns).
    CHECK(sqlite3_exec(db,
                       "UPDATE notes SET id=7, created_at=1764000000; DROP TABLE drafts; "
                       "ALTER TABLE notes DROP COLUMN capture; ALTER TABLE notes DROP COLUMN entry_day; "
                       "ALTER TABLE notes DROP COLUMN entry_tz; ALTER TABLE notes DROP COLUMN updated_at; "
                       "ALTER TABLE notes DROP COLUMN bookmarked; ALTER TABLE notes DROP COLUMN ai_access;",
                       nullptr, nullptr, nullptr) == SQLITE_OK);
    sqlite3_close(db);
    {
        Store s(path);
        CHECK(s.ok());
        if (!s.ok()) return;
        json e = s.diary_entry(7);
        CHECK(e.is_object());
        CHECK_EQ(e["capture"].get<std::string>(), std::string("recording"));
        CHECK_EQ(e["ai_access"].get<int64_t>(), (int64_t)1);
        CHECK_EQ(e["bookmarked"].get<int64_t>(), (int64_t)0);
        CHECK_EQ(e["updated_at"].get<int64_t>(), (int64_t)1764000000);
        CHECK_EQ(e["entry_day"].get<std::string>().size(), (size_t)10);
        CHECK(s.update_entry(7, {{"bookmarked", true}}));
    }
    {   // Reopened: nothing migrates twice, the bookmark stays.
        Store s(path);
        CHECK(s.ok());
        CHECK_EQ(s.diary_entry(7)["bookmarked"].get<int64_t>(), (int64_t)1);
    }
    for (const char *suf : {"", "-wal", "-shm"}) std::remove((std::string(path) + suf).c_str());
}


TEST(diary_backdated_entry_is_found_by_its_day_in_ask) {
    Store s(":memory:");
    int64_t id = write(s, "Planted the neem sapling with Appa.", true, "2026-10-02");
    CHECK(id > 0);
    // Local midnight to midnight of 2 October, as Ask's date route asks for it.
    struct tm tm0 = {};
    tm0.tm_year = 2026 - 1900; tm0.tm_mon = 9; tm0.tm_mday = 2; tm0.tm_isdst = -1;
    const int64_t from = (int64_t)mktime(&tm0);
    struct tm tm1 = tm0; tm1.tm_mday = 3; tm1.tm_isdst = -1;
    const int64_t to = (int64_t)mktime(&tm1);
    CHECK_EQ(s.search_pieces_between("neem", from, to, 10).size(), (size_t)1);
    json sums = s.note_summaries(from, to, 10);
    CHECK_EQ(sums.size(), (size_t)1);
    if (!sums.empty()) { CHECK(sums[0]["created_at"].get<int64_t>() >= from); CHECK(sums[0]["created_at"].get<int64_t>() < to); }
    // Today's range no longer holds it.
    const int64_t now = (int64_t)time(nullptr);
    CHECK(s.search_pieces_between("neem", now - 86400, now + 86400, 10).empty());
    // Moved to 5 October: found there, not on the 2nd.
    CHECK(s.update_entry(id, {{"entry_day", "2026-10-05"}}));
    CHECK(s.search_pieces_between("neem", from, to, 10).empty());
    CHECK(s.note_summaries(from, to, 10).empty());
    struct tm tm5 = tm0; tm5.tm_mday = 5; tm5.tm_isdst = -1;
    struct tm tm6 = tm0; tm6.tm_mday = 6; tm6.tm_isdst = -1;
    CHECK_EQ(s.search_pieces_between("neem", (int64_t)mktime(&tm5), (int64_t)mktime(&tm6), 10).size(), (size_t)1);
    // An entry still on the day it was saved keeps its exact instant.
    int64_t today = write(s, "Tea with Ravi.", true);
    json t = s.note_summaries(now - 86400, now + 86400, 10);
    CHECK_EQ(t.size(), (size_t)1);
    if (!t.empty()) CHECK_EQ(t[0]["id"].get<int64_t>(), today);
}

TEST(diary_pages_reach_every_entry_past_the_first_page) {
    Store s(":memory:");
    // 501 entries, one a day back from 2026-11-30, plus two on the oldest day.
    for (int i = 0; i < 501; ++i) {
        struct tm tm = {};
        tm.tm_year = 2026 - 1900; tm.tm_mon = 10; tm.tm_mday = 30 - i; tm.tm_hour = 12; tm.tm_isdst = -1;
        mktime(&tm);
        char b[11];
        std::strftime(b, sizeof b, "%Y-%m-%d", &tm);
        CHECK(write(s, "entry " + std::to_string(i), false, b) > 0);
    }
    const std::string oldest = s.diary_list({{"limit", 1000}}).back()["entry_day"].get<std::string>();
    CHECK(write(s, "second on the oldest day", false, oldest) > 0);
    std::vector<int64_t> seen;
    json after;
    for (int page = 0; page < 20; ++page) {
        json f = {{"limit", 200}};
        if (!after.is_null()) f["after"] = after;
        json rows = s.diary_list(f);
        for (const auto &r : rows) seen.push_back(r["id"].get<int64_t>());
        if (rows.size() < 200) break;
        const json &last = rows.back();
        after = {{"entry_day", last["entry_day"]}, {"created_at", last["created_at"]}, {"id", last["id"]}};
    }
    CHECK_EQ(seen.size(), (size_t)502);
    std::vector<int64_t> sorted = seen;
    std::sort(sorted.begin(), sorted.end());
    CHECK(std::adjacent_find(sorted.begin(), sorted.end()) == sorted.end());   // no entry twice
    CHECK_EQ(s.diary_list({{"day", oldest}}).size(), (size_t)2);              // the calendar's day, fetched directly
    CHECK(s.diary_list({{"after", {{"entry_day", "x"}}}}).empty());
}

TEST(diary_recording_diary_only_keeps_its_words_drops_ai_output) {
    Store s(":memory:");
    int64_t rec = s.create("Call with Anil", "en", "a.wav", "Anil proposed five.", 30);
    CHECK(s.set_pieces(rec, json::parse(R"([{"start_sec":0,"text":"Anil proposed five."}])")));
    CHECK(s.set_text_column(rec, "short_summary", "Anil proposed inviting five."));
    CHECK(s.set_sections(rec, json::parse(R"([{"idx":0,"first_piece":0,"last_piece":0,"start_sec":0,"end_sec":30,"summary_json":"{}"}])")));
    CHECK(s.update_entry(rec, {{"ai_access", false}}));
    CHECK(!s.ai_allowed(rec));
    CHECK_EQ(s.pieces(rec).size(), (size_t)1);                       // its transcript stays, to read and search
    CHECK(s.get(rec)->transcript.has_value());
    CHECK(!s.get(rec)->short_summary.has_value());                    // what the model wrote goes
    CHECK(s.sections(rec).empty());
    CHECK(s.search_pieces("Anil", 10).empty());                        // Ask cannot find it
    for (const auto &n : s.notes_needing_memories(10)) CHECK(n.get<int64_t>() != rec);
    CHECK_EQ(s.diary_list({{"query", "Anil"}}).size(), (size_t)1);     // the diary can
    CHECK(s.update_entry(rec, {{"ai_access", true}}));
    CHECK_EQ(s.search_pieces("Anil", 10).size(), (size_t)1);
}

TEST(diary_withdrawn_mid_run_publishes_nothing) {
    Store s(":memory:");
    int64_t rec = s.create("Beta review", "en", "a.wav", "Let's start with three testers.", 40);
    CHECK(s.set_pieces(rec, json::parse(R"([{"start_sec":42,"text":"Let's start with three testers."}])")));
    const int64_t rev = s.note_revision(rec);
    CHECK(s.update_entry(rec, {{"ai_access", false}}));   // the person withdraws while a job is running
    // What the running job then tries to save is refused.
    CHECK(!s.set_text_column(rec, "short_summary", "Three testers agreed."));
    CHECK(!s.claims_publish(rec, s.note_revision(rec), json::parse(R"({"nodes":[],"edges":[]})")));
    CHECK(!s.claims_publish(rec, rev, json::parse(R"({"nodes":[],"edges":[]})")));
    CHECK(!s.set_sections(rec, json::parse(R"([{"idx":0,"first_piece":0,"last_piece":0,"start_sec":0,"end_sec":40,"summary_json":"{}"}])")));
    CHECK(s.add_suggestion({{"kind", "task"}, {"payload", {{"text", "send invites"}}}, {"note_id", rec}}) < 0);
    CHECK(s.add_insight("three testers", rec) < 0);
    int64_t mem = s.add_memory("fact", "three testers", std::nullopt);
    CHECK(!s.add_memory_source(mem, rec, 42, "three testers", std::nullopt));
    // Its own words and the person's marks are still saved.
    CHECK(s.set_text_column(rec, "title", "Beta review, Thursday"));
    CHECK(s.set_marks(rec, json::array({42, 12, 42})));
    CHECK_EQ(s.marks(rec), json::array({12, 42}));
    CHECK(s.set_text_column(rec, "short_summary", nullptr));   // clearing is allowed
}

TEST(diary_imported_recording_saved_with_day_and_access_at_once) {
    Store s(":memory:");
    int64_t id = s.create_entry({{"title", "Beta review"}, {"audio_path", "/r/import-1.wav"}, {"duration_seconds", 360},
                                 {"entry_day", "2026-11-26"}, {"ai_access", false}});
    CHECK(id > 0);
    json e = s.diary_entry(id);
    CHECK_EQ(e["capture"].get<std::string>(), std::string("recording"));
    CHECK_EQ(e["entry_day"].get<std::string>(), std::string("2026-11-26"));
    CHECK_EQ(e["ai_access"].get<int64_t>(), (int64_t)0);
    CHECK_EQ(e["has_audio"].get<int64_t>(), (int64_t)1);
    CHECK_EQ(e["duration_seconds"].get<int64_t>(), (int64_t)360);
    CHECK(e["body"].is_null());                       // waiting to be written down
    CHECK(s.pieces(id).empty());
    CHECK(s.create_entry({{"title", "x"}}) < 0);       // neither words nor audio
    CHECK(s.remove(id));
    CHECK(s.marks(id).empty());
}

static int64_t sec_of(Store &s, int64_t id, const std::string &text) {
    for (const auto &p : s.pieces(id)) if (p["text"] == text) return p["start_sec"].get<int64_t>();
    return -1;
}

TEST(diary_citation_keeps_pointing_at_the_same_words_after_edits) {
    Store s(":memory:");
    int64_t id = write(s, "Monday call.\nLet's start with three testers.\nI'll send the invites.", true);
    const int64_t cited = sec_of(s, id, "Let's start with three testers.");
    CHECK(cited >= 0);
    // A paragraph inserted before it: same words, same id.
    CHECK(s.update_entry(id, {{"body", "Weather was bad.\nMonday call.\nLet's start with three testers.\nI'll send the invites."}}));
    CHECK_EQ(sec_of(s, id, "Let's start with three testers."), cited);
    // One before it deleted: still the same.
    CHECK(s.update_entry(id, {{"body", "Let's start with three testers.\nI'll send the invites."}}));
    CHECK_EQ(sec_of(s, id, "Let's start with three testers."), cited);
    // Its own words changed: the old id is gone (the reader says Source changed), and never given to other words.
    CHECK(s.update_entry(id, {{"body", "Let's start with four testers.\nI'll send the invites."}}));
    bool found = false;
    for (const auto &p : s.pieces(id)) if (p["start_sec"].get<int64_t>() == cited) found = true;
    CHECK(!found);
    CHECK(s.update_entry(id, {{"body", "Something new.\nLet's start with four testers.\nI'll send the invites."}}));
    for (const auto &p : s.pieces(id)) CHECK(p["start_sec"].get<int64_t>() != cited);
    // Ids stay unique within the entry.
    std::set<int64_t> ids;
    for (const auto &p : s.pieces(id)) ids.insert(p["start_sec"].get<int64_t>());
    CHECK_EQ(ids.size(), s.pieces(id).size());
}

TEST(diary_vector_made_during_withdrawal_is_not_saved_or_found) {
    Store s(":memory:");
    int64_t rec = s.create("Beta review", "en", "a.wav", "three testers", 40);
    CHECK(s.set_pieces(rec, json::parse(R"([{"start_sec":42,"text":"Let's start with three testers."}])")));
    // The embedding job picks the passage...
    json pending = s.embed_pending("m", 10);
    CHECK_EQ(pending.size(), (size_t)1);
    const int64_t ref = pending[0]["ref"].get<int64_t>();
    // ...the person makes the recording diary only (its passages stay: they are its transcript)...
    CHECK(s.update_entry(rec, {{"ai_access", false}}));
    // ...and the finished vector is refused.
    CHECK(!s.set_embedding("piece", ref, {1.f, 0.f}, "m", "Let's start with three testers."));
    CHECK_EQ(s.embedding_count("m"), (int64_t)0);
    // A vector saved before the withdrawal is not found by meaning search either.
    CHECK(s.update_entry(rec, {{"ai_access", true}}));
    CHECK(s.set_embedding("piece", ref, {1.f, 0.f}, "m", "Let's start with three testers."));
    CHECK_EQ(s.embeddings("piece", "m").size(), (size_t)1);
    // Withdrawal drops the vector, and the passage no longer resolves for meaning search.
    CHECK(s.update_entry(rec, {{"ai_access", false}}));
    CHECK(s.embeddings("piece", "m").empty());
    CHECK(s.piece_refs({ref}).empty());
}

TEST(diary_talk_it_out_keeps_a_line_and_comes_back) {
    Store s(":memory:");
    int64_t tue = s.create_entry({{"title", "Talk it out"}, {"audio_path", "/r/talk.wav"}, {"duration_seconds", 95},
                                  {"entry_day", "2026-12-01"}, {"ai_access", false}});
    CHECK(tue > 0);
    // Keep a line: the person's words and where they were said.
    CHECK(s.update_entry(tue, {{"kept_line", "  I had something to say and didn't say it. "}, {"kept_sec", 41}}));
    json e = s.diary_entry(tue);
    CHECK_EQ(e["kept_line"].get<std::string>(), std::string("I had something to say and didn't say it."));
    CHECK_EQ(e["kept_sec"].get<int64_t>(), (int64_t)41);
    // Come back on Friday: due from Friday, not before.
    CHECK(s.update_entry(tue, {{"come_back_on", "2026-12-04"}}));
    CHECK(s.diary_list({{"come_back_due", "2026-12-03"}}).empty());
    CHECK_EQ(s.diary_list({{"come_back_due", "2026-12-04"}}).size(), (size_t)1);
    CHECK(!s.update_entry(tue, {{"come_back_on", "Friday"}}));
    // Friday's answer is linked, and Tuesday stops asking.
    int64_t ans = s.create_entry({{"body", "Said it in the standup."}, {"entry_day", "2026-12-04"}, {"follows", tue}});
    CHECK(ans > 0);
    CHECK(s.diary_list({{"come_back_due", "2026-12-04"}}).empty());
    json a = s.diary_entry(ans);
    CHECK_EQ(a["follows"].get<int64_t>(), tue);
    CHECK_EQ(a["follows_day"].get<std::string>(), std::string("2026-12-01"));
    CHECK_EQ(s.diary_entry(tue)["followups"].get<int64_t>(), (int64_t)1);
    CHECK_EQ(s.diary_list({{"follows", tue}}).size(), (size_t)1);
    // Letting the line go.
    CHECK(s.update_entry(tue, {{"kept_line", nullptr}}));
    CHECK(s.diary_entry(tue)["kept_line"].is_null());
    CHECK(s.diary_entry(tue)["kept_sec"].is_null());
    // The first entry deleted: the follow-up stays, its link reads as none.
    CHECK(s.remove(tue));
    CHECK(s.diary_entry(ans)["follows"].is_null());
}
