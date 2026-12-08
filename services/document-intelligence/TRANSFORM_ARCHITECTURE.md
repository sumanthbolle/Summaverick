# Summaverick Transform: architecture as implemented

**Route:** `/transform` (same site, shell, sign-in and firm workspace as `/document-intelligence/app`).

**Promise:** upload your information, review what matters, generate the documents you need.

## Engines

| Engine | Implementation | Notes |
|---|---|---|
| Application Engine | `src/transform/api.ts` | Server-side state machine, optimistic row updates, idempotent executions, audit (`di_audit`), retention sweep (`sweepTransform`, nightly cron in `src/scheduled.ts`) |
| Virtual Data Engine | `services/document-intelligence/src/transform.ts` (`buildDataset`, `fromDiscovery`, `csvSource`, `jsonSource`, `applyDataOps`) | Application-scoped dataset of typed fields with immutable observations (file, location, text, method) and a separately confirmed value; revisioned |
| Transform Engine | `transform.ts` (`resolveMap`, `applyOperation`, `bindValues`, `mapHash`, `schemaFingerprint`) | Declarative map; fixed operator list; no eval; deterministic |
| Template Engine | `services/document-intelligence/src/workspace.ts` (`generateDocuments`), `docx.ts` (`renderDocx`, `validateOutput`) | Anchored OOXML output, validated against the template; lists; PDF form filling |
| Optional intelligence | `discovery.ts` (`discover`, hybrid mode) + `model.ts` | Used only to name values in unfamiliar documents during retrieval; never in mapping execution or generation |

Templates are built with the existing builder (Templates tab), which uses `docint.js` and `/api/docint/orgs/:org/drafts`. They are stored as approved, versioned records (`di_templates`).

## Lifecycle

```
CREATED --commit--> PROCESSING --retrieval ok--> REVIEW --confirm-data--> TEMPLATE_SELECTION
   --generate--> GENERATING --drafts ok--> GENERATED --approve--> APPROVED --close(ack)--> CLOSED_COMPLETE
FAILED (failed_stage; retry)    CANCELLED (from any open state)
```

- **Sources are committed explicitly.** Uploading does not start retrieval. `commit` enqueues exactly one retrieval (idempotency key `<app>:retrieve:0`).
- **Edits:**
  - any edit to the information creates a new revision, clears confirmation, deletes drafts and finals, removes the approval, and returns to `REVIEW`;
  - changing templates or mappings deletes outputs and returns to `TEMPLATE_SELECTION`.
- **Generation:** the key is `<app>:generate:r<revision>:<template@version#mapHash,…>`.
  - A duplicate request while drafts are current is refused (409).
  - A generation that finishes after the information changed is marked `superseded`, and its files are deleted.
- **Approval:** requires a current draft for every selected template, reviewed (artifact IDs sent back) at the current revision. It renders the finals without the draft marker and records, per template:
  - the data revision;
  - the template ID and version;
  - the map hash;
  - the draft hash and the final hash.

  This is a self-review in V1, labelled as such: not a signature or independent approval.
- **Closing** requires the `APPROVED` state and `acknowledged: true`. Downloading does not close anything.

## API (all under `/api/transform/orgs/:org`, signed-in firm members only)

| Method & path | Purpose |
|---|---|
| `GET /applications` | List (ID, title, state, number of sources, timestamps) |
| `POST /applications` `{title, useModel}` | Create in `CREATED` |
| `POST /applications/:id/attachments` (raw body, `x-file-name`) | Add a source; Word, PDF and images are validated before storage |
| `DELETE /applications/:id/attachments/:att` | Remove a source before commit |
| `POST /applications/:id/commit` | Queue retrieval (idempotent) |
| `POST /applications/:id/process` | Run queued work (retrieval / generation); resumes after refresh |
| `POST /applications/:id/retry` | Re-queue the failed stage |
| `GET /applications/:id` | State, sources, executions (metrics), dataset, problems, templates with maps and readiness, outputs, approval |
| `PATCH /applications/:id/data` `{revision, ops}` | `set`, `confirm`, `ignore`, `unresolved`, `choose` (conflict), `add`, `rename` |
| `POST /applications/:id/confirm-data` `{revision}` | Refused while conflicts are open |
| `PUT /applications/:id/templates` `{templateIds}` | Select; maps proposed (saved map → exact → normalised → alias → fuzzy) |
| `PUT /applications/:id/mappings/:tpl` `{fieldMaps, save}` | Edit or approve; `save` stores a reusable map (no values) |
| `POST /applications/:id/generate` | Queue drafts |
| `POST /applications/:id/approve` `{dataRevision, artifactIds}` | Approve exact drafts; finals produced |
| `GET /applications/:id/artifacts/:art` | Download one file (no-store, audited) |
| `GET /applications/:id/package` | ZIP of approved finals + manifest (hash-checked) |
| `POST /applications/:id/close` `{acknowledged: true}` | Close |
| `POST /applications/:id/cancel` | Cancel; files deleted after 1 day |

## Persistence (`migrations/0008_transform.sql`)

- **`tr_applications`:** state, revisions, and JSON columns for selection, maps, outputs, approval and options; retention date.
- **`tr_attachments`:** source metadata and per-source retrieval result (counts and errors, no values).
- **`tr_executions`:** idempotency key (UNIQUE), input revision, status, attempts, error, metrics (ms, model calls, model name).
- **`tr_maps`:** reusable approved maps per template version and source-schema fingerprint. No transaction values are stored in maps.
- **R2 blobs** under `docint/<org>/apps/<app>/`:
  - `src/<att>.bin`: sources;
  - `data.json`: the dataset;
  - `out/<art>.bin`: drafts and finals.

  Each is encrypted with AES-256-GCM using a per-firm key (`src/docint/vault.ts`), with its path as authenticated data.

Every query is scoped by firm (`WHERE id = ? AND org_id = ?`). Another firm's IDs return 404.

## Mapping and transforms

- **Priority order:**
  1. an approved saved map (pre-approved only when both the source fingerprint and the template version match);
  2. an exact key match;
  3. a normalised name match;
  4. firm aliases;
  5. a fuzzy match (suggested only);
  6. unmapped.
- **Schema drift:** a different source shape or template version turns saved mappings into suggestions and lists the drift.
- **Operators:** `copy`, `trim`, `upper`, `lower`, `title`, `date_format`, `parse_integer`, `parse_decimal`, `currency_format`, `concat`, `constant`, `split_first`, `split_last`. Anything else is refused.
- **List targets** (repeating rows) map from list sources (CSV with several rows, JSON arrays) column by column.

## Security and privacy

- **Sign-in and roles:** email-link sign-in; firm membership checked on every route; the server owns every state transition.
- **Uploads:**
  - size limit 10 MiB;
  - Word package checks: macros, signatures, encryption, traversal, entity expansion and external links;
  - PDF active content refused;
  - the format comes from the file's bytes, and the extension must match.
- **Logs:** request lines only. The e2e test greps the server log for the test values and finds none.
- **Model:** loopback Ollama in development, or a self-hosted server behind Cloudflare Access in production. It is never reached from the browser and has no tools.
- **OCR:** raster pages go to an OCR engine behind one contract (`src/ocr.ts`): Apple Vision (`ocr/bin/vision-ocr`) by default on macOS, or any HTTP service set via `DOCINT_OCR_URL` (the PaddleOCR sidecar `ocr/paddle-server.py`, or a GPU-served PaddleOCR-VL). The URL engine takes priority and runs on the model server, never the browser. See `ocr/README.md`.
- **Retention:**
  - open applications: 30 days;
  - closed: 14 days after closing;
  - cancelled: 1 day.

  The cron deletes blobs, then rows.

## Migration path

- Datasets are typed fields with keys and observations. A later move to persistent business entities (companies, people, shareholdings) maps keys to entity attributes; repeating lists become child records.
- Jobs (`/document-intelligence/app`) still work. Applications supersede them and can replace them once the design partner accepts Transform.
- **Production moves:**
  - Cloudflare Queues instead of client-driven `process`;
  - a second-reviewer role, and the Python sidecar for OCR and NER.

## Reproduce locally

```sh
pnpm install && pnpm migrate:local
# .dev.vars: DOCINT_DATA_KEY (openssl rand -base64 32), DOCINT_OLLAMA_URL=http://127.0.0.1:11434, DOCINT_MODEL=gemma4:e4b
ollama pull gemma4:e4b
pnpm dev:local                                  # http://localhost:8799/transform
pnpm test                                       # unit + core tests
node services/document-intelligence/scripts/transform-e2e.mjs http://localhost:8799 <wrangler.log> services/document-intelligence/fixtures/docbench /tmp/transform-e2e
```

Without an email provider, sign-in links are printed in the wrangler log.

## MVP acceptance criteria (7 Dec 2026 spec, AC01–AC15)

The ServiceNow-Transform-Map spec's acceptance criteria against the build:

| AC | Criterion | Status |
|---|---|---|
| AC01 | Upload PDF and DOCX | Done (also scans, CSV, JSON) |
| AC02 | Extract structured information | Done (hybrid/deterministic discovery) |
| AC03 | Store in a staging dataset | Done (`tr_applications` + encrypted `data.json`: typed fields, observations, revision) |
| AC04 | Review and correct | Done (review grid; edits create a new revision with provenance) |
| AC05 | Upload a DOCX template | Done (Templates tab / `di_templates`) |
| AC06 | Identify placeholders | Done (native controls, brackets, blanks, table headings) |
| AC07 | Map source fields to placeholders | Done (`resolveMap`, mapping UI) |
| AC08 | Save and reuse mappings | Done (`tr_maps`, by template version + source fingerprint) |
| AC09 | Validate mandatory fields | Done (`bindValues` readiness; approval blocked otherwise) |
| AC10 | Generate a populated DOCX | Done (anchored OOXML, validated) |
| AC11 | PDF export | Done (Browser Run docx→PDF copy per document; skipped gracefully if unavailable) |
| AC12 | One dataset → many documents | Done (select several templates; per-template status; one dataset binds all) |
| AC13 | Preserve originals and versions | Done (sources + outputs stored encrypted; data revisions; map/artifact hashes) |
| AC14 | Retain template formatting | Done (anchored replacement; unapproved wording verified unchanged) |
| AC15 | Flag missing/conflicting, never invent | Done (conflicts kept, missing stays missing, evidence grounded) |

**Canonical field model (the spec's "one important design decision").** The three layers are separated:
- *Extraction schema* — what a source yields (`SourceResult`, `fromDiscovery`/`csvSource`/`jsonSource`).
- *Canonical dataset* — normalised, typed fields with provenance (`buildDataset`); the same value in different roles stays distinct.
- *Transform map* — binds dataset keys to one template (`resolveMap`/`bindValues`).

Firm **aliases** (`tr_aliases`, migration 0009) carry the spec's example: "Company Registration Number", "UEN" and "Entity Number" all map to one template field. An alias is *learned* when a reviewer maps a differently-named source by hand and saves, and is *offered* (as a suggestion, never auto-approved) on later applications. This keeps templates referencing one canonical key regardless of the source's wording.

## Reliability and review additions (Dec 2026)

- **Execution**: generation runs from the Cloudflare Queue `summaverick-transform` (binding `TRANSFORM_QUEUE`), not from the browser. Each run is a `tr_executions` row with a unique idempotency key. A consumer claims it with a conditional UPDATE (queued, or running with an expired lease), holds a 4-minute lease, and settles with a fence on `lease_owner`. Transient failures retry with backoff (10 s doubling, capped at 120 s) up to 3 attempts. Permanent errors fail at once. The cron `*/5 * * * *` (`recoverTransform`) re-queues expired leases and lost messages and fails exhausted runs. Without the binding (local dev), work runs through `waitUntil`.
- **Data revisions**: application data is stored as immutable blobs; `data_key` and `data_revision` move together in one conditional UPDATE guarded by `updated_at` and `data_revision`. A losing edit gets 409 and its blob is deleted. A generation result computed for an older revision is discarded.
- **Residual values**: generated drafts are scanned for values that came from the template's example customer. Approval is blocked until each finding is fixed or explicitly kept, and approval is bound to the checksums of the drafts the reviewer saw.
- **Reading**: deterministic first. The model is called only when the option is on and the deterministic pass reports a gap. The state (off, not needed, used, unavailable, failed) is recorded per source and in run metrics.
- **XLSX**: native adapter with `Sheet!Cell` provenance; hidden sheets off by default; .xlsm and legacy .xls are refused.
- **Word preview**: if PDF conversion is unavailable, the review screen shows a sandboxed HTML preview of the .docx with a banner.
- **Demo workspace**: `POST /api/transform/demo-workspace` (authenticated) creates one isolated demo organisation per user, seeded with synthetic templates, with 2-day retention.
- **Public page**: `/products/transform` is public. `/transform` and `/api/transform/*` stay authenticated.

### Deployment prerequisite
The queue must exist before `wrangler deploy`. `.github/workflows/deploy.yml` creates it, which needs a token with Queues permission. Run migration `0010_transform_reliability.sql` as well.

### Known limitations
- Not tested on Cloudflare's real queue, with Workers AI, or with Browser Run (PDF).
- Evidence is a text or grid excerpt, not a rendered page image. Scan/OCR evidence is not end-to-end tested.
- Building a new template still needs a model.
