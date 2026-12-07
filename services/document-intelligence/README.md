# Document Intelligence (live demo)

Upload an unfamiliar Word document; a Gemma model proposes its dynamic fields; a reviewer confirms them; the app builds a reusable template and input form; the customer fills the form and downloads the real document with its original formatting and wording.

Page: `/document-intelligence` (noindex, not in navigation, direct link only).

## Live demo

Requirements: Node 24+, pnpm, [Ollama](https://ollama.com) with the model pulled.

```sh
ollama pull gemma4:26b
pnpm install
cp .dev.vars.example .dev.vars          # set DOCINT_SHARED_SECRET to a long random string
DOCINT_SHARED_SECRET=<same secret> pnpm docint   # service on 127.0.0.1:8790
pnpm dev                                # site on http://localhost:8799/document-intelligence
```

`.dev.vars` (example, no real values):

```
DOCINT_SERVICE_URL=http://127.0.0.1:8790
DOCINT_SHARED_SECRET=
```

Service environment: `OLLAMA_BASE_URL` (default `http://127.0.0.1:11434`, loopback only), `DOCUMENT_MODEL` (default `gemma4:26b`), `MODEL_TIMEOUT_MS` (default 180000), `DOCINT_QUIET=1` to silence the access log.

Command line run (no browser): `node services/document-intelligence/scripts/cli.ts <file.docx|file.pdf> <out-dir>`.
Accuracy check: `node services/document-intelligence/scripts/eval.ts <gold.json> <docs-dir>`.

## Privacy boundary

- The service listens on 127.0.0.1 only and accepts requests only from the site's Worker, which adds a shared secret. The deployed site has no upload API: without `DOCINT_SERVICE_URL` and `DOCINT_SHARED_SECRET` it answers `503 local_only`.
- The model runs in Ollama on the same machine; the model URL must be loopback. There is no cloud fallback: if the model is down, analysis reports "Model offline".
- Documents, values and outputs live in memory per session (HttpOnly, SameSite=Strict cookie), are deleted on "Clear session", after 30 minutes idle or 2 hours in total. Nothing is written to disk, logs hold method, route and status only, and the browser stores nothing.
- Model output is untrusted: evidence must be verbatim text in a known block; offsets are computed by the service; the renderer edits only approved anchors (no global find and replace) and every output is re-read and compared with the original before download.

## Supported formats

| Format | Support |
|---|---|
| Word `.docx` | Full: analysis, reusable template bundle, generated editable `.docx` marked `DEMO / DRAFT — FOR REVIEW` |
| PDF with a text layer | Analysis only: fields, schema, field report with page and line |
| `.doc`, scans, images | Not accepted (save `.doc` as `.docx` in Word) |
| Rejected | Macro-enabled, password-protected/encrypted, digitally signed, embedded objects, external content links, DTD/entities, unsafe zip paths, zip bombs; PDFs with scripts or embedded files |
| Analysis only | `.docx` with tracked changes |

Limits: 5 files per session, 10 MiB per file, 60 MiB unzipped, 25 PDF pages.

## Run tests

```sh
pnpm test         # vitest: parser, anchors, split runs, special characters, rejections, workspace rules, service API, proxy
pnpm typecheck    # site + service
```

The service tests replace Ollama with a local test double (labelled fixture mode); real-model results are below.

## Test report (real model)

Model `gemma4:26b` (25.8B, Q4_K_M) in Ollama 0.31.2 on an Apple M5 Pro, 48 GiB.

| Document (fictional, unseen) | Analysis | Fields | Precision | Recall |
|---|---|---|---|---|
| Invoice | 23.4 s | 16 | 85% | 89% |
| Tenancy renewal | 17.8 s | 13 | 100% | 100% |
| AGM notice | 8.7 s | 6 | 100% | 100% |
| Proxy form | 8.9 s | 6 | 100% | 100% |
| Supplier onboarding (prompt injection, special characters) | 9.9 s | 7 | 100% | 100% |
| **Total** | 68.7 s | | **93.8%** | **95.7%** |

Generation and verification: 15–60 ms per document; every output passed verification (unchanged passages identical, edited passages as expected, draft marker present). Multi-document session (AGM notice + proxy form): shared company field filled in both, conflicting dates flagged.

## Troubleshooting

- "Analysis is unavailable right now": the service is not running or `.dev.vars` is missing either variable; restart `pnpm dev` after editing `.dev.vars`.
- "Model offline": start Ollama and check `ollama list` shows the model named in `DOCUMENT_MODEL`.
- 404 for `/api/document-intelligence/*`: the route must be in `run_worker_first` in `wrangler.jsonc`.
- A stale `workerd` process can hold port 8799; stop it and restart `pnpm dev`.

## Summaverick Transform (/transform)

One application per transaction:
1. Upload sources (Word, PDF, scans, CSV, JSON).
2. Review the retrieved values with their evidence, and resolve conflicts.
3. Select approved templates and approve the mappings, which are reusable.
4. Generate drafts, approve them, download the ZIP, confirm receipt and close.

**Live demo pack** (`fixtures/demo/`, clean synthetic documents):
- Templates to build in the Templates tab: `directors-resolution.docx`, `share-transfer-form.docx`, `engagement-letter.docx`.
- Sources to upload to an application: `share-transfer.json`, `directors.csv`.
- Keys align, so mapping is exact and automatic. Regenerate with `.venv-docx/bin/python services/document-intelligence/scripts/make-demo.py` (needs python-docx).

The model is optional; approved templates and maps generate with no inference. See `TRANSFORM_ARCHITECTURE.md`, `TRANSFORM_GAP_ANALYSIS.md`, and the Transform section of `DOCBENCH_RESULTS.md`.

## Hosted product (/document-intelligence/app)

Firms sign in by email link, build templates once and reuse them for jobs. Plan, decisions and runbook: `docs/document-intelligence-platform.md`.

- Discovery: placeholders and blanks (rules) → typed candidates (dates, amounts, UEN, NRIC/FIN, email, phone, share quantities) → model, given the candidates as hints → learn-from-examples (2+ completed copies; what differs becomes a field). Every suggestion is reviewed.
- Templates: anchored OOXML with `{{key}}` tokens, plus a Word content-control version (tag = field key); lists (repeating table rows); PDF form fields and placeholders.
- Jobs: values (firm or client questionnaire), draft documents (Word + PDF copy), approval by someone other than the preparer, signature links with a certificate, completion; files deleted automatically after the retention period.
- Storage: D1 metadata, R2 blobs AES-256-GCM per firm. Model: self-hosted server behind Cloudflare Access (`DOCINT_MODEL_URL`), Workers AI if configured instead, loopback Ollama in development.

Local development: `pnpm migrate:local`, set `DOCINT_DATA_KEY` and `DOCINT_OLLAMA_URL` in `.dev.vars`, `pnpm dev:local`, open http://localhost:8799/document-intelligence/app. Sign-in links print in the wrangler log when no email provider is set.

## Production gaps

- Model server: provision the tunnel and Access application (runbook); a model-free analysis mode when the model is down.
- GLiNER entities, OCR for scanned PDFs, Docling/Granite layout and LibreOffice (.doc input) need the planned Python sidecar.
- E-signature is a simple electronic signature with an audit trail, not a certificate-based digital signature.
- Billing, firm data export, SSO.
- The preview is approximate; a value replacing text split across differently formatted runs takes the first run's formatting.
