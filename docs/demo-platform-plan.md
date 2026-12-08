# demo.summaverick.com — Cloudflare-native AI platform plan

A plan, not built yet. Stands up a demo subdomain that runs the AI, RAG and
agentic workflows entirely on Cloudflare, separate from the sign-in-gated main
site.

## Why

- The main site stays secure and sign-in-gated. The public, no-sign-in demo and
  the heavier AI work move to `demo.summaverick.com`, so there is no public
  no-auth surface on `summaverick.com` itself (today's `DOCINT_POC` concern).
- The LLM already runs on Cloudflare — `wrangler.jsonc` binds Workers AI
  (`"ai": { "binding": "AI" }`, model `@cf/google/gemma-4-26b-a4b-it`) and the
  engine calls `env.AI.run(model, { messages, response_format: json_schema })`.
  No self-hosted model server is needed for inference. We build on that.

## What runs where

| Capability | Cloudflare piece | State today |
|---|---|---|
| LLM (extraction, drafting, chat, agent steps) | Workers AI (`env.AI`) | wired (`model.ts` `WorkersAiConfig`) |
| Embeddings | Workers AI (`@cf/baai/bge-m3` or current best) | not used |
| Vector search (RAG) | Vectorize index | not used |
| Agent state / memory / tools loop | Agents SDK (Durable Objects) | none yet (no DO binding) |
| Caching, cost control, observability | AI Gateway (in front of `env.AI`) | not used |
| App data / files / sessions | D1, R2, KV | in use |
| OCR of scans / complex docs | **not on Workers AI** — sidecar via `DOCINT_OCR_URL`, or a Workers AI vision model (to evaluate) | provider shipped |

**Gap to call out up front:** Workers AI is a fixed model catalog. PaddleOCR-VL
and other custom/GPU models do not run on it. OCR stays a sidecar (the
`DOCINT_OCR_URL` provider already in `ocr.ts`) or we test a Workers AI vision
model for document parsing. LLM + embeddings + RAG + agentic are all native CF.

## Topology — one Worker, host-aware (recommended)

Keep a single Worker (`src/index.ts`) and route by hostname, rather than a
second Worker to maintain.

- Add `demo.summaverick.com` to `wrangler.jsonc` `routes` (next to the two
  existing custom domains) and as a DNS record (proxied) on the zone.
- In the Worker, read `url.hostname`. On the demo host: POC/no-auth demo on, the
  RAG and agentic routes exposed, rate-limited. On the main host: unchanged,
  sign-in required, demo and agentic routes return 404.
- Gate by host, not a global `DOCINT_POC` env, so the main domain is never a
  public demo. `DOCINT_POC` stays a local-dev convenience.

Alternative (separate Worker/service) only if we later need independent deploys
or hard blast-radius isolation. Not worth the duplication now.

## RAG (phase 2)

Goal: answers grounded in a corporate-secretarial knowledge base (ACRA/IRAS
guidance, the firm's own precedents, template notes), with citations, never
invented.

1. **Ingest**: documents (DOCX/PDF/MD) → text (reuse the engine's parsers; OCR
   via the sidecar for scans) → chunk (~500–800 tokens, overlap) with source
   metadata (doc id, page, heading).
2. **Embed**: Workers AI embeddings per chunk.
3. **Store**: Vectorize index (vector + metadata); chunk text in D1 or R2, keyed
   by vector id. One index per firm/workspace, or namespace by firm.
4. **Retrieve**: embed the query, Vectorize top-k, optional metadata filter by
   firm → candidate chunks.
5. **Ground**: Workers AI LLM answers from retrieved chunks only, returns the
   answer plus the chunk ids it used; the UI shows citations. If nothing
   retrieves above a threshold, it says so instead of guessing.

New bindings: a Vectorize index; reuse D1/R2 for chunk text. New routes under the
demo host for ingest and query. Retention and per-firm isolation mirror the
existing `tr_*` rules (scope every query by firm; another firm's ids 404).

## Agentic layer (phase 3)

Goal: the multi-step retrieve → reason → verify loop, behind the same review
gate the Transform engine already enforces. Deterministic extraction stays the
default; the agent is an opt-in mode for hard documents and open questions.

- **Runtime**: Cloudflare Agents SDK (built on Durable Objects) for per-session
  state, memory and a tool-calling loop. Needs a Durable Object binding and a DO
  migration in `wrangler.jsonc` (none today).
- **Tools** (all server-side, no browser reach, mirroring today's model with "no
  tools" being replaced by a *scoped* tool set): `retrieve(query)` over
  Vectorize; `read_field(doc, key)` over a parsed document; `check(value,
  rule)`; `list_templates()`. No open web, no code exec.
- **Loop**: plan → call tools → draft → self-verify against retrieved evidence →
  emit result with citations and a confidence. Bounded steps and token budget.
- **Guardrails**: every agent output is a *proposal* behind the existing review
  gate — a person confirms before anything reaches a generated document, exactly
  as fuzzy/alias mappings work now. Full audit of steps and tool calls.
- **Honest trade-offs**: nondeterminism, latency, cost versus the single-pass
  deterministic path. That is why it is an opt-in mode, not the default.

## Security, cost, isolation

- **Public demo**: `demo.summaverick.com` is no-auth. Shared demo workspace,
  retention-swept (open 30d / closed 14d / cancelled 1d, as today). Rate-limit
  the demo and AI routes (KV or DO counter) to bound abuse and spend.
- **Data separation**: demo data in the shared demo firm; never mixed with real
  firms. RAG indexes namespaced by firm.
- **Cost**: Workers AI bills per inference; Vectorize per query/stored vector;
  AI Gateway caches repeated prompts and gives spend/latency visibility — put it
  in front of `env.AI` from day one.
- **Privacy**: inference stays on Cloudflare (the binding notes zero data
  retention); no third-party model provider; no document text in logs (the
  engine already logs request lines only).

## Phasing

1. **Subdomain + Workers AI live.** Add the `demo.summaverick.com` route + DNS,
   host-aware gating, POC on the demo host only, AI Gateway in front of `env.AI`,
   and confirm the Gemma extraction/drafting path end-to-end in prod. Unblocks
   the no-email demo cleanly. Low risk.
2. **RAG.** Vectorize index, embeddings, ingest + query routes, grounded answers
   with citations.
3. **Agentic.** Agents SDK + Durable Objects, scoped tools, the review-gated
   reasoning loop.

## Open decisions (need your call)

- One Worker host-aware (recommended) vs a separate demo Worker.
- RAG knowledge base contents and source of truth (public guidance vs the firm's
  own precedents) and who may see which.
- Agent autonomy ceiling: how many steps, which tools, and whether it may ever
  write without a human confirming (recommendation: never, keep the review gate).
- OCR for the demo: keep the sidecar (needs a host that can run it) vs accept a
  Workers AI vision model's quality for scanned documents.
- Cost ceiling / rate limits for the public demo.
