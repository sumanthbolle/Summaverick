// The decision map (sve_claims_build) with the real model on a fixture, then Ask from it, then a corrected word.
//   claims_eval <model.gguf> <fixture.txt> <db> [lang] [question] [--fix FROM TO]
// Prints the drawn map (nodes with status and passages, links), the build's time and yes/no calls, Ask's answer with
// its sources, and after --fix the recheck and the same question again.
#include "sve_core.h"
#include "third_party/nlohmann/json.hpp"
#include <chrono>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <regex>
#include <string>
using json = nlohmann::json;
static void quiet(int, const char *, void *) {}
static void loud(int, const char *m, void *) { fprintf(stderr, "  [log] %s\n", m); }
static json take(char *p) { json j = p ? json::parse(p, nullptr, false) : json(); if (p) sve_free_string(p); return j; }
static double now() { return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count(); }

static void print_map(const json &v) {
    printf("MAP state=%s unchecked=%d root=%s\n", v.value("state", "").c_str(), v.value("unchecked", -1), v.value("root", "").c_str());
    for (const auto &n : v["nodes"]) {
        printf("  [%s] %s", n.value("kind", "").c_str(), n.value("label", "").c_str());
        if (!n.value("owner", "").empty()) printf(" | owner %s", n.value("owner", "").c_str());
        if (!n.value("date", "").empty()) printf(" | %s", n.value("date", "").c_str());
        printf(" | %s | %s", n.value("verify", "").c_str(), n.value("status_text", "").c_str());
        for (const auto &e : n["evidence"]) printf(" @%d", e.value("start_sec", -1));
        for (const auto &h : n["history"]) printf(" (previously %s %s)", h.value("label", "").c_str(), h.value("date", "").c_str());
        printf("\n");
    }
    for (const auto &e : v["edges"])
        printf("  %s --%s%s--> %s  [%s]\n", e.value("from", "").c_str(), e.value("label", "").c_str(), e.value("dashed", false) ? " (dashed)" : "",
               e.value("to", "").c_str(), e.value("verify", "").c_str());
}

static void ask(sve_ctx *c, const std::string &q) {
    const json msgs = json::array({{{"role", "user"}, {"text", q}}});
    double t = now();
    json a = take(sve_assistant_chat(c, msgs.dump().c_str(), "en", nullptr, nullptr, nullptr, nullptr));
    printf("ASK %s (%.0fs)\n  %s\n", q.c_str(), now() - t, a.value("answer", std::string("(none)")).c_str());
    for (const auto &s : a.value("sources", json::array())) printf("  source %lld @%lld\n", (long long)s.value("note_id", 0LL), (long long)s.value("start_sec", -1LL));
}

int main(int argc, char **argv) {
    if (argc < 4) { fprintf(stderr, "claims_eval <model> <fixture> <db> [lang] [question] [--fix FROM TO]\n"); return 2; }
    const std::string lang = argc > 4 && argv[4][0] != '-' ? argv[4] : "en";
    const std::string question = argc > 5 && argv[5][0] != '-' ? argv[5] : "Can Ravi order now?";
    std::string fix_from, fix_to;
    for (int i = 4; i + 2 < argc; ++i) if (!strcmp(argv[i], "--fix")) { fix_from = argv[i + 1]; fix_to = argv[i + 2]; }
    sve_set_log(getenv("SVE_LOG") ? loud : quiet, nullptr);
    std::remove(argv[3]);
    sve_ctx *c = sve_init(argv[3]);
    if (!c || sve_load_llm(c, argv[1], 8192, 8, 99) != 0) return 1;
    sve_profile_set(c, (std::string(R"({"name":"Sumanth","lang":")") + lang + "\"}").c_str());
    std::ifstream in(argv[2]);
    json pieces = json::array();
    std::string line, transcript;
    std::regex re(R"(^\[t=(\d+)\]\s*(.*)$)");
    int last = 0;
    while (std::getline(in, line)) {
        std::smatch m;
        if (!std::regex_match(line, m, re)) continue;
        last = std::stoi(m[1]);
        pieces.push_back({{"start_sec", last}, {"text", m[2].str()}});
        transcript += m[2].str() + "\n";
    }
    int64_t id = sve_note_create(c, "Budget sync", lang.c_str(), nullptr, transcript.c_str(), last + 30);
    sve_note_set_pieces(c, id, pieces.dump().c_str());
    double t0 = now();
    json r = take(sve_claims_build(c, id, nullptr, nullptr));
    printf("BUILD %s in %.0fs: %s\n", r.value("mode", "").c_str(), now() - t0, r.dump().c_str());
    print_map(take(sve_claims_json(c, id)));
    ask(c, question);
    if (!fix_from.empty()) {
        printf("FIX %s -> %s: %d fields\n", fix_from.c_str(), fix_to.c_str(), sve_note_replace_word(c, id, fix_from.c_str(), fix_to.c_str()));
        t0 = now();
        r = take(sve_claims_build(c, id, nullptr, nullptr));
        printf("RECHECK in %.0fs: %s\n", now() - t0, r.dump().c_str());
        print_map(take(sve_claims_json(c, id)));
        ask(c, "When will Priya review the budget?");
    }
    sve_free(c);
    return 0;
}
