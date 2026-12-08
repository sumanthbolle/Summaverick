# Document Intelligence — hosted product plan

Goal: sell Document Intelligence as a web product on summaverick.com for corporate
secretarial firms (first lead: share transfers). Builds on the local demo (PR #71).

## Architecture revision (2026-12-07, later): adaptive document engine

The owner adopted a "document compiler with intelligence" architecture:
native parsing first, deterministic candidate discovery, small specialised
models only where needed, deterministic generation.

| Topic | Decision |
|---|---|
| Backend | Hybrid. Keep the TypeScript compiler core (OOXML/PDF parsing, anchors, renderer, validator). Add a Python sidecar only for GLiNER, OCR (Tesseract / PP-OCR), Docling/Granite and LibreOffice when those phases start. |
| Models | Self-hosted model server the owner controls (Mac mini for the pilot, Linux GPU later), reached from the Worker through an authenticated tunnel. Workers AI is no longer the default. Semantic baseline Gemma 4 E4B; challengers Gemma E2B / Qwen 4B; 26B only as escalation. |
| Field discovery levels | 1 explicit placeholders/blanks/form fields (done) · 2 typed patterns (dates, SGD, email, UEN, NRIC, share quantities) · 3 GLiNER entities (sidecar) · 4 learn from 2+ completed examples (structural diff). LLM receives candidates with context, not whole documents. |
| Template output | Anchored OOXML (done); add native Word content controls so templates work in Word outside Summaverick. |
| Evaluation | Summaverick DocBench: synthetic/authorised documents, held-out template families, precision/recall of variable spans, static-content preservation 100%. |

Earlier decisions below still apply except where this table changes them.

## Decisions (2026-12-07)

| Topic | Decision |
|---|---|
| Model | Workers AI `@cf/google/gemma-4-26b-a4b-it` (zero data retention, JSON schema output). Ollama stays as the local/dev provider. Never a silent fallback between them. |
| Sign-in | Accounts in organisations (firm workspaces). Magic-link email, invites by email, roles owner / admin / member. Reuses site users + sessions + magic_links. |
| Storage | Approved templates kept per firm. Jobs (client values, questionnaire answers, generated files, signatures) auto-delete when completed + 14 days, or 30 days after creation if never completed. Blobs AES-GCM encrypted in R2 with a per-firm key derived from `DOCINT_DATA_KEY`. |
| First release scope | PDF output, filling PDF forms, repeating rows, client questionnaire links, approvals, e-signature with audit trail, due-date reminders. |

## Architecture

- Worker routes `/api/docint/*` (hosted). The local demo proxy `/api/document-intelligence/*` stays for offline demos.
- Engine (`services/document-intelligence/src`): docx/pdf readers, discovery, workspace rules, renderer, validator. Runtime-neutral (Node and workerd with `nodejs_compat`).
- D1: `orgs`, `org_members`, `org_invites`, `di_drafts` (template being built), `di_templates`, `di_jobs`, `di_links` (questionnaire / signing tokens, hashed), `di_signatures`, `di_audit`.
- R2 (`BODIES`, prefix `docint/`): encrypted source documents, IRs, template files, job outputs.
- Analysis runs per document per request (no wall-clock limit while the client waits); progress shown per document.
- Cron (existing 02:00 SGT sweep): delete expired jobs and drafts (D1 rows + R2 objects), send due-date reminders.

## Phases

1. Platform backbone: model client abstraction + Workers AI; orgs, roles, invites; drafts and template library persisted; jobs with retention; audit log; hosted API; app page `/document-intelligence/app`.
2. Repeating rows (list fields; table row cloning) and PDF output (Browser Run renders the generated document's HTML).
3. PDF forms: AcroForm field filling; flat PDFs filled by overlaying values at detected blanks (pdf-lib), with a verification pass.
4. Client questionnaire links (public, token, expiry, chosen fields only) and approvals (reviewer approves before the draft marker is removed).
5. E-signature (simple electronic signature: name, email, timestamp, IP hash, document SHA-256; signature certificate page appended) and due-date reminders.
6. Hardening: rate limits, size limits, security headers, accessibility, mobile, load and accuracy checks on Workers AI, deploy runbook.

## Not in scope (stated limits)

- Filing with ACRA BizFile+ or IRAS e-Stamping (needs Singpass/Corppass; the product prepares documents and data only).
- Qualified/digital (certificate-based) signatures; the signature is a simple electronic signature with an audit trail.
- Legacy `.doc` input (save as `.docx`), scanned PDFs (no OCR).

## Runbook: self-hosted model server (pilot on a Mac mini)

Nothing here is applied automatically; each step needs the owner's Cloudflare account.

1. On the model machine: install Ollama, `ollama pull gemma4:e4b` (and any escalation model). Ollama stays bound to 127.0.0.1.
2. `cloudflared tunnel create docint-models` and route a hostname (e.g. `models.summaverick.com`) to `http://127.0.0.1:11434`.
3. Cloudflare Zero Trust → Access → Application for that hostname, policy "Service Auth" only. Create a service token.
4. Worker secrets: `wrangler secret put DOCINT_MODEL_URL` (https://models.summaverick.com), `DOCINT_MODEL_ACCESS_ID`, `DOCINT_MODEL_ACCESS_SECRET`; optional `DOCINT_MODEL` (default gemma4:e4b); `DOCINT_DATA_KEY` (`openssl rand -base64 32`, kept in a password manager: losing it makes stored files unreadable).
5. `pnpm migrate:remote` applies `0007_docint.sql`.
6. Check: `/document-intelligence/app` → sign in → new template → analyse. If the tunnel or model is down, analysis says so; nothing falls back to another provider.

Without `DOCINT_MODEL_URL` the Worker uses Workers AI if the `AI` binding exists, else analysis is unavailable (deterministic placeholders, patterns and example comparison still need a model run today; a model-free analysis mode is a follow-up).
