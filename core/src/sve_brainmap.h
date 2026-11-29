#pragma once
// The mind map's data: one centre (you, or one recording) with branches of people, topics, promises,
// decisions and questions. Pure C++ over JSON; no SQLite. Tested in core/tests/test_brainmap.cpp.
#include <cstdint>
#include <string>
#include <vector>
#include "sve_sections.h"  // json
#include "sve_suggest.h"   // ModelFn

namespace sve {

using nlohmann::json;

// memories: memory rows as Store::memory_items gives them, each also with "topics":[{"id"}].
// people/topics: [{id,kind,name}]. meaning_pairs: [{a,b,cos}] of memory ids.
// Returns {"center":{"kind":"you"|"recording","note_id"},"list":bool,"branches":[{"kind","items":[{"ref":"m12"|"t3",
// "label","importance","new","low_confidence","done","count","waiting"}],"more":N}],"links":[{"a","b","kind"}]}.
// Only memories memory_on_map allows. "waiting": a memory still in the review queue, or a person/topic whose
// shown memories all are; within a branch, importance first, then checked before waiting. Counts, "more" and
// "list" include waiting ones. Empty branches are left out. Facts and ideas are not branches: they are counted
// under their topic.
// relations: ACCEPTED relation rows (Store::relations): a person who decided or asked a shown decision or question
// links to it, and a person who told or asked another links to them, both drawn: {"a":"t<person>","b":"m<id>"|
// "t<person>","kind":"relation","label":"decided"|"asked"|"told"}. The caller passes accepted rows only (pending
// ones never reach the map). Question items carry "open": true until done.
// note_links: every {note_id, topic_id} of note_topics. On the whole map (note_id <= 0) each person and topic on a
// recording (note_count > 0) is a point even with no memory, counted by its recordings, and people and topics on
// the same recording are linked: {"a":"t<id>","b":"t<id>","kind":"together"}. A recording's own map is unchanged.
json build_brain_map(const json &memories, const json &people, const json &topics, const json &meaning_pairs,
                     int64_t note_id, int per_branch = 6, const json &relations = json::array(),
                     const json &note_links = json::array());

// ---- A recording's decision map: typed claims and how they connect, each with the passage that says it ----------
// One recording's map as the person reads it: what was decided, who does what and when, what depends on what, what
// is still open; for a lesson, which concept explains which, with examples and exceptions. Every node and every link
// carries the exact passages (many-to-many) that say it, and three outcomes are kept apart: supported (the passages
// say it), contradicted (they do not; never shown) and unchecked (nobody could tell: a failed or missing yes/no
// check, or a word the person corrected that has not been checked again). Whether a passage was checked is not
// whether the thing happened: "Approval is still pending" is a supported claim about a pending decision.
// Pure C++ over JSON; the model calls come in as ModelFn. Tested in core/tests/test_claims.cpp.

struct ClaimSpan {
    int64_t start_sec = -1;
    std::string quote;
};

// kind: topic | person | decision | action | concept | example | exception | question | idea.
// modality: stated | conditional (it depends on `condition`; it has not happened) | tentative (could, might) | question.
// status (the world, as last said): pending | open | decided | done | "".
// verify: supported | contradicted | unchecked; why: what failed ("quote_not_found", "owner_not_said", ...).
struct ClaimNode {
    std::string key, kind, label, owner, date, condition, modality = "stated", status, replaces;
    std::string verify = "unchecked", why, superseded_by;
    std::vector<ClaimSpan> evidence;
    bool corrected = false;   // a word in it was corrected by the person
};

// relation: assigned_to | requires | if_yes | if_no | leads_to | explains | example_of | exception_to | depends_on |
// about | part_of | disputed (two passages disagree and nothing said which stands). verb: the short label drawn.
struct ClaimEdge {
    std::string from, to, relation, verb, condition;
    std::string verify = "unchecked", why;
    std::vector<ClaimSpan> evidence;
};

struct ClaimGraph {
    std::vector<ClaimNode> nodes;
    std::vector<ClaimEdge> edges;
};

constexpr int kMaxClaimNodes = 16, kMaxClaimEdges = 20, kMaxClaimJudge = 12;

// The model's prompt for one recording (or one long section): its timestamped passages and, as a starting point,
// the decisions, promises and questions already found (`seed`: memory rows, may be empty).
std::string claims_prompt(const json &pieces, const json &seed, const std::string &lang_name);
// The model's JSON ({"items":[...],"links":[...]}, as claims_prompt asks): shape and kinds checked, at most
// kMaxClaimNodes items and kMaxClaimEdges links, ids made stable keys, links to unknown items dropped.
ClaimGraph parse_claims(const json &model_json);
// The model's reply as JSON for parse_claims: the whole object when it is complete, else every complete item and
// link object of a reply cut off at the token limit ({"items":[...],"links":[...]}, either may be empty).
json claims_reply_json(const std::string &reply);

struct ClaimCheckStats {
    int judge_calls = 0, unjudged = 0;
};
// Checks every node and link against the passages, in code first (the quote said, the owner and the date in the same
// sentence as the action, a condition said as a condition, tentative words kept, "pending" kept), then a yes/no call
// (judge, may be null) for what code alone cannot settle, at most max_judge calls. An explicit correction ("Correction,
// Priya will review it on Thursday") supersedes the item it replaces and its links move to the new one; a conflict
// with no correction stays as a disputed link. Idempotent: checking a checked graph again changes nothing.
void check_claims(ClaimGraph &g, const json &pieces, const ModelFn &judge, ClaimCheckStats &stats,
                  int max_judge = kMaxClaimJudge);

// Stored form: {"nodes":[{key,kind,label,owner,date,condition,modality,status,verify,why,superseded_by,corrected,
// evidence:[{start_sec,quote}]}],"edges":[{from,to,relation,verb,condition,verify,why,evidence}]}.
json claims_to_json(const ClaimGraph &g);
ClaimGraph claims_from_json(const json &j);

// What the map draws, from the stored graph: nodes neither contradicted nor superseded, each with "history" (what it
// replaced, oldest first, with its passages) and "status_text"; links whose ends are both drawn, "dashed" when
// conditional, with their label. "root": the first decision, else the node with the most links. "unchecked": how
// many drawn nodes and links are unchecked.
json claims_view(const json &stored);

// Lines for Ask from recordings' maps: the nodes whose label, owner or condition shares a word with the question,
// then up to two links away, each as {note_id, start_sec, text}: what the map says ("Ravi places the order: only if
// Finance approval; that is a recorded plan, not something done"), the latest recorded status, the passage, and
// "user-corrected" or "not checked" where so. maps: [{note_id, title, view (claims_view)}]. At most max_lines.
json claims_material(const json &maps, const std::string &question, size_t max_lines = 8);

}  // namespace sve
