# Document Intelligence — hosted product plan

Goal: sell Document Intelligence as a web product on summaverick.com for corporate
secretarial firms (first lead: share transfers). Builds on the local demo (PR #71).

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
