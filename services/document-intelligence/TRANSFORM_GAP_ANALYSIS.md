# Summaverick Transform: gap analysis

This is the assessment for the 7 December 2026 handover, *Summaverick Transform — architecture decision and Claude Code handover*. It was written after inspecting branch `docint-platform` (website repository `sumanthbolle/Summaverick`). All paths are repository-relative.

## 1. What already works (measured, not assumed)

| Capability | Where | Evidence |
|---|---|---|
| Native DOCX parsing with stable anchors (body, tables, headers/footers, split runs, content controls, hidden text) | `services/document-intelligence/src/docx.ts` (`buildIR`, `segmentsOf`, `sdtSpans`) | `tests/document-intelligence.test.ts` (225 tests total); DocBench S2, S11 |
| Anchored DOCX rendering that preserves unapproved wording, with output validation | `docx.ts` (`renderDocx`, `validateOutput`, `validateSequence`) | Every generated file in DocBench passed validation (`DOCBENCH_RESULTS.md`, S1–S11) |
| Digital PDF text with coordinates; AcroForm text fields and checkboxes; local OCR for raster pages | `src/pdf.ts`, `src/ocr.ts`, `ocr/vision-ocr.swift` | DocBench S7; fixtures 09/10/11 |
| Field discovery: native → placeholders → label/value and table headings → typed patterns → optional model (hybrid) | `src/discovery.ts` (`discover`, modes `deterministic` / `ai` / `hybrid`) | DocBench: hybrid + Gemma 4 E4B, P 97% / R 100%; deterministic P 98% / R 100% on the synthetic pack |
| Evidence validation of model output (verbatim text in a known block); model cannot change state | `discovery.ts` (`validateSuggestions`); `model.ts` (no tools) | Every field in every DocBench run is grounded |
| Learning from examples; supporting-evidence conflicts | `src/compare.ts`; `workspace.ts` (`crossDocumentReview`) | DocBench S3, S5 |
| Approved, versioned reusable templates per firm (encrypted) | `src/docint/store.ts` (`di_templates`), `src/docint/api.ts` (`approve-template`) | `scripts` hosted e2e; browser run of `/document-intelligence/app` |
| Deterministic generation with the model off | `workspace.ts` (`generateDocuments`) | DocBench S9: 0 network calls |
| Lists (repeating rows), percent and number formatting, SG identifier hints | `workspace.ts`, `docx.ts` (`RepeatSpec`), `public/assets/js/docint-form.js` | tests "repeating rows", S11 |
| Firm accounts, roles, invites, email sign-in, audit, retention sweep, encrypted R2 blobs | `src/docint/*`, `migrations/0007_docint.sql`, `src/scheduled.ts` | hosted e2e (API and browser) |

## 2. What the handover changes

| Handover requirement | Current state | Gap |
|---|---|---|
| **One application per transaction**, parent of attachments, data, templates, artifacts, approval, closure | "Jobs" start from a template and hold only values (`di_jobs`) | New `application` aggregate; source attachments come first |
| **Source retrieval into an application-scoped virtual dataset** (typed values, observations, provenance, revisions) | Discovery produces *template fields* (anchors + example values) only | New dataset builder that turns discovery output and structured sources into typed fields with observations; revisioned, edits with provenance, conflicts preserved |
| Structured sources (CSV / JSON / XLSX) | Not supported | CSV and JSON adapters in V1; XLSX deferred (P1) |
| **Templates selected after review**; saved maps reused when compatible; schema drift flagged | Job values are typed by hand per template | New mapping resolver (priority chain, typed operators) plus reusable `transform_map` records with a source-schema fingerprint |
| Safe declarative transforms (trim, case, date/currency, parse, concat, split, constant) | Value formatting inside `formatValue` only | Operator library that rejects unknown operators; no eval |
| **State machine**: CREATED → PROCESSING → REVIEW → TEMPLATE_SELECTION → GENERATING → GENERATED → APPROVED → CLOSED_COMPLETE, plus FAILED and CANCELLED | Job statuses without revision binding | Server-side transitions with revision checks; edits invalidate later stages |
| **Idempotent jobs** with keys (application, kind, revision, template/map versions); stale completions ignored | Analysis and generation run inline, without keys | `execution` table with a unique key; result is applied only if the revision still matches |
| Approval bound to data revision, template version, map version and artifact hash | Approval binds the job only | Approval records carry all four |
| ZIP package plus explicit receipt acknowledgement before closure | Individual downloads; "complete" button | Package endpoint; close requires `acknowledged: true` |
| Route `/transform` inside the existing site | `/document-intelligence/app` (same shell) | New page reusing the app shell, sign-in, template builder and styles |

## 3. What is reused unchanged

- **Parsing, rendering and validation:** `docx.ts`, `pdf.ts`, `html.ts` (PDF copies), `ocr.ts`.
- **Discovery** (all modes) as the retrieval engine for unstructured sources.
- **Templates:** the library, builder and approval (`/document-intelligence/app`, `docint.js` workspace).
- **Platform:** firms, roles, sign-in, vault encryption, audit table and retention cron.
- **Generation:** `generateDocuments()` is the Template Engine output adapter. Transform supplies its values.

## 4. Current test state before this work

- `pnpm test`: 225 passing; `pnpm typecheck`: clean (site and service).
- DocBench (`DOCBENCH_RESULTS.md`) documents the open failures, which this refactor does not hide:
  - stale “Mira Example” when one value fills two roles (S1 with E4B or deterministic);
  - a nondeterministic conflict label with 26B (S5);
  - “Policy revision date” false positive;
  - OCR “Lta.”.

## 5. Smallest viable refactor (decisions)

1. **Keep the stack.** TypeScript engine; Worker with D1 and R2; local Ollama through the existing model gateway. No Python rewrite, no new database.
2. **Add a pure `transform.ts` core** (no I/O): dataset builder, CSV/JSON adapters, mapping resolver, operator library, value binding, readiness, schema fingerprint. It is unit-tested.
3. **Add migration `0008_transform.sql`:** `tr_applications`, `tr_attachments`, `tr_executions` (unique idempotency key), `tr_maps`. Dataset JSON and artifacts are encrypted blobs in R2 under the firm prefix. Events reuse `di_audit`.
4. **Add `src/transform/api.ts`**, under `/api/transform/orgs/:org/applications/...`, following the handover's §10 contract.
   - **Processing** is a durable execution row plus a `process` call made by the client. Pending work resumes after a refresh.
   - This deliberately avoids a queue service for the pilot. Moving to Cloudflare Queues is the production path.
5. **UI at `/transform`:** the same shell as the app, with Applications, Templates (existing builder) and Team. The application workspace walks through: sources → retrieved information → templates and mappings → generate and approve → download and close.
6. **Jobs (`/document-intelligence/app`) stay working** for now. Applications supersede them; remove jobs once Transform is accepted.

## 6. Non-goals kept

No persistent company registers, external connectors, SaaS billing, graph mapping canvas, multi-agent frameworks, RAG, vector database, fine-tuning or extra mandatory models.
