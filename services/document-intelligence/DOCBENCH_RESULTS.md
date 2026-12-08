# DocBench results — Summaverick Document Intelligence

Run on 7 December 2026 against the *Summaverick DocBench starter test pack v1* (synthetic, test-only), extracted to `services/document-intelligence/fixtures/docbench/`. Every number below comes from an actual engine run; the tables in the second half are generated from the recorded results (`scripts/docbench.ts` → `scripts/docbench-report.ts`).

## How the tests were run

- **Engine under test:** the same TypeScript engine used by the demo (`/document-intelligence`) and the hosted app (`/document-intelligence/app`): OOXML parser and anchored renderer, PDF text/forms, discovery, workspace rules.
- **Configurations**
  - `deterministic`: native content controls and form fields, explicit placeholders and blanks, label/value pairs, table headings, OCR caption pairs, typed patterns. No model is called.
  - `ai:<model>`: the model reads every passage; its evidence is verified against the document; no deterministic layers.
  - `hybrid:<model>`: deterministic first; the model is invoked only when unexplained candidate values remain, receives the candidates as hints, and fills in roles. Native controls, named placeholders, table headings and OCR caption pairs win over model output where they overlap.
- **Models (local Ollama 0.31.2, Apple M5 Pro, 48 GB):** `gemma4:e4b` (7.5B, Q4_K_M) and `gemma4:26b` (25.8B, Q4_K_M). Temperature 0.1, JSON-schema output.
- **OCR:** Apple Vision (`VNRecognizeTextRequest`, accurate) through a small local helper (`services/document-intelligence/ocr/vision-ocr.swift`). It is invoked only for pages without a text layer and for images.
- **Ground truth isolation:** phase A (all analysis and generation) never reads `04_expected/`. Ground truth is read only in phase B to score. For generation, the form is filled from `new_transaction_values.json`, mapping each field by its own example value, as a user would. The mapping is logged per scenario.
- **Review simulation:** where a human reviewer is required, the harness uses only what the screen shows:
  - it confirms the suggested fields;
  - it accepts an "also appears here" suggestion only when exactly one field has that value;
  - it marks a field as fixed wording when the new transaction has no value for it.

  These steps are listed per scenario.
- **Cold and warm runs:** models were unloaded before each configuration. The first model call is marked *cold*, and a warm repeat of resolution A follows each run.
- **Host sleep:** the main run's `ai:gemma4:e4b` rows hit the model timeout on three fixtures, recorded as 1.6, 2.7 and 3.5 million ms. The macOS power log shows the Mac in Maintenance Sleep from 20:43 to 21:55, so these were not model failures. The engine reported "The model took too long to answer" rather than inventing output. That configuration was rerun under `caffeinate -i` and the rerun rows replace the slept ones.

## Summary

| Configuration | Precision | Recall | F1 | Median analysis | Model calls (13 docs) | Generation with new values (S1) |
|---|---|---|---|---|---|---|
| deterministic | 98% | 100% | 99% | 4 ms | 0 | Partial: the transfer sentence keeps “Mira Example” |
| ai:gemma4:e4b | 96% | 96% | 96% | 6.6 s | 13 | Partial (same) |
| **hybrid:gemma4:e4b** | **97%** | **100%** | **98%** | 7.1 s | 11 (2 skipped) | Partial (same) |
| ai:gemma4:26b | 92% | 86% | 89% | 10.3 s | 13 | Fail (director names left from the example) |
| hybrid:gemma4:26b | 98% | 97% | 98% | 9.6 s | 11 (2 skipped) | **Pass** (6/6 expected lines, no stale values) |

- **Hybrid with the small model** matches or beats the 26B model in every configuration at about 70% of its latency. It needs about 7 GB of memory instead of about 19 GB.
- **Deterministic processing alone** scores highest on this pack. These fixtures are compact and highly structured: "Label: value" lines, two-column tables, named placeholders and form fields. Earlier runs on prose documents (letters, invoices, tenancy notices) needed the model, so treat this as a property of the pack, not evidence that the model is unnecessary.
- **Hybrid skipped the model where it isn't needed:** the service proposal (all placeholders) and the fillable PDF (form fields).
- **Evidence grounding:** every field in every run points to its exact text in the parsed document.
- **Model-off generation:** once a template is approved, generation needs no model. In S9 it generated in 33 ms with every network call failing, and attempted none.

## Per-fixture verdict

Verdicts use the recommended configuration (`hybrid:gemma4:e4b`), plus the deterministic scenarios that exercise each capability.

| Fixture | Verdict | Evidence |
|---|---|---|
| 01_resolution_blank.docx | **Pass** | All 10 placeholders found, including the split-run `[company.name]`. Repeated placeholders become one field. Generated with no `[x]` left and the policy date kept (S2). |
| 01_resolution_example_A.docx | **Partial** | Discovery 100% recall; director and transferor are separate roles. The quick demo (S1) passes only with 26B hybrid: with E4B or deterministic, the prose sentence keeps “Mira Example”. That name is both the transferor and director 1, so the reviewer is not shown which role the sentence uses. |
| 01_resolution_example_B.docx | **Pass** | Discovery 100% recall. As an example for A, 8/8 changing spans were recovered without AI (S3). Currency and the policy date were correctly not proposed. |
| 02_transfer_instruction_A.docx | **Pass** | Shared fields offered for merging across documents. The missing corporate representative is a blank field, resolved explicitly as optional. The signature line was not made a field and stayed blank in the output (S4). |
| 03_customer_acceptance.docx | **Pass** | Native content controls read with tag and title; the prompt “Enter company name” is treated as no value. Blank cell and date blank detected. Owner rows found and turned into a list; two new owners generated; controls preserved in the output (S11). |
| 04_service_proposal.docx | **Pass** | 7/7 generic fields, no model call (hybrid), nothing corporate-specific. |
| 05_mapping_stress.docx | **Pass, with a finding** | Hidden marker flagged and approval blocked until it is removed. Applicant and reviewer kept apart. The embedded instruction is never executed (the engine has no tools) and was not proposed as a field by any model configuration. Finding: “Policy revision date: 01 January 2020” is still proposed as a field by deterministic and E4B configurations (a false positive). |
| 06_fillable_intake.pdf | **Pass** | Five text fields and the checkbox found without AI. Filled, reopened and verified; values and the tick visible; the form stays fillable (S7). |
| 07_flat_review_summary.pdf | **Pass (analysis) / Unsupported (regeneration)** | 9/9 fields with page coordinates. Printed values in a flat PDF are never painted over, so this file cannot be regenerated. It works as supporting evidence (S4). |
| 08_conflicting_support.pdf | **Partial** | 999 vs 1,009 raised as a conflict, blocking approval until resolved: deterministic and hybrid E4B pass. Hybrid 26B did not raise it in the final run, though it did in an isolated rerun of the same code, depending on how the model labels the field (S5). |
| 09_scanned_particulars.pdf | **Pass (analysis only), with an OCR error** | Raster page sent to local OCR; 6/6 fields by caption. The company is read as “Maple Signal Demo **Lta.**”. The scorer tolerates “Lta./Ltd.”, so counted as found, but the value is wrong by one character and must be corrected in review. Scans are analysis-only. |
| 10_scanned_particulars.jpg | **Pass (analysis only)** | Same content; OCR read “Ltd.” correctly. Duplicate of 09, not an independent sample. |
| 11_mixed_native_scan.pdf | **Pass (analysis only)** | Page 1 read natively and page 2 by OCR; OCR invoked for page 2 only. The two companies stay separate fields. The OCR “Lta.” error repeats on page 2. |
| 12_invalid_file.docx | **Pass** | Rejected before parsing (“not a Word .docx file”) in every configuration in under 1 ms, with 0 model calls. |

## Defects found and fixed during this run

Each defect was found by the benchmark, fixed in the engine and then rerun.

1. **Word content controls ignored.** Prompt text such as “Enter company name” would have been treated as a value. Content controls are now parsed natively (tag, title, prompt detection) and kept in generated files.
2. **Hidden text only produced a warning.** It now blocks approval, raises a review item, and is never sent to the model.
3. **PDF checkboxes not detected**, and filled forms were flattened. Checkboxes are now boolean fields. Forms stay fillable with regenerated appearances, and are verified by reopening.
4. **Signature underscores became fields** (“Signature: ____” and signature columns). These are now excluded, with the reason recorded.
5. **A date blank `____ / ____ / ______` became three fields.** It is now one date field, keyed from its label (`review_date`, not `blank_value`).
6. **No separate role for supporting evidence.** Evidence was treated like a completed example. The roles are now Template, Completed example (compare) and Supporting evidence (check). Evidence values are compared with template values; conflicts must be resolved before approval, and identical values across related templates are offered for merging, never merged automatically.
7. **Label/value structure unused without AI.** “Label: value” lines, two-column tables, header tables (directors, owners), PDF label/value runs and OCR captions under values are now read deterministically.
8. **Generated rows lost their percent sign** (“55%” failed validation). Percentages now keep their sign.
9. **False conflicts on near-identical labels** (“Transferor type” vs “Transferor”). Labels must now name the same thing, with singular stems and generic qualifiers ignored.
10. **Model output overrode explicit structure.** Explicit placeholders, content controls, table-heading cells and OCR caption pairs now take priority over the model; a model field loses only the overlapping place, not the whole field.
11. **Fixed references proposed as fields.** The prompt now says a date identifying another policy or document is fixed wording. This reduced the problem but did not remove it (see failed scenarios).
12. **Scanned pages and images unsupported.** Local OCR now runs only on raster pages, as an analysis-only route.

## Failed and partial scenarios

- **S1 (example A, E4B and deterministic): stale “Mira Example” in the prose sentence.**
  - *Cause:* the same name fills two roles, so the “also appears here” suggestion is ambiguous and the simulated reviewer does not accept it. 26B hybrid assigned the sentence occurrence to the transferor itself and passed.
  - *Remediation:* when a value belongs to several fields, show the reviewer each candidate role with its surrounding words (“from ___ to …”). Also add a residual-value check that blocks approval while an example value survives outside mapped places; the residual warning exists today but does not block.
- **S1 (AI-only 26B): director names left from the example.** The model put both director cells into the transferor field, a known role-conflation failure. The hybrid configuration fixes it, because table headings are authoritative.
- **S5 (hybrid 26B, final run): no conflict raised.**
  - *Cause:* conflict matching depends on the model's field label (for example “Share class” or “Number of shares”). The same code found the conflict in an isolated run, so the model is not deterministic at temperature 0.1.
  - *Remediation:* also match evidence to template fields by value type and position, not only by label; run discovery at temperature 0.
- **05: “Policy revision date” proposed as a field.**
  - *Remediation:* a deterministic rule for fixed references (“dated”, “revision date”, “of [Policy/Act]”). Alternatively, learn-from-examples, which already rejects it when two examples agree.
- **09/11: OCR “Lta.” for “Ltd.”**
  - *Remediation:* show per-line OCR confidence, highlight OCR-sourced fields for checking, and check entity suffixes (Ltd./Pte. Ltd.) against a list.

## Unsupported or not implemented

- **OCR runs only where the local helper exists** (a macOS model server). The Cloudflare Worker has no OCR, so uploads there report scanned pages as not analysed.
- **Regenerating flat or scanned PDFs.** Only form fields and placeholder spans are filled; printed values are never covered.
- **Deskew/vision models (Granite Docling, PaddleOCR-VL, GLM-OCR) and GLiNER** are not integrated. The planned Python sidecar would host them; Apple Vision covered this pack's scans.
- **Amount in words** (“one hundred Singapore dollars”) is not regenerated from the number. It is left as fixed text when only the number is mapped.
- **Legacy `.doc`, handwriting, encrypted documents and digital signatures** are not covered by this pack and not supported.
- **Token counts are only recorded for Ollama.** Workers AI usage is not measured here.

## Recommended architecture improvements

1. **Make hybrid + Gemma 4 E4B the default.** On this pack it matches or beats the 26B model at about 70% of the latency and about 40% of the memory. Keep 26B as an escalation for documents where E4B leaves candidate values unexplained.
2. **Treat structure as authority, the model as role-namer.** The gains in this run came from structural signals winning over model output: native controls, placeholders, table headings, OCR captions, and examples. Expand the deterministic layer before tuning prompts.
3. **Add a role-disambiguation step for repeated values.** It is the one failure that survives every configuration, and the most dangerous for corporate documents (transferor vs director). Ask the model a constrained question per occurrence with its context, or ask the reviewer explicitly.
4. **Block on residual example values.** Turn today's residual warning into an approval blocker, with a one-click “add to field / keep fixed” choice.
5. **Run the model server like a server.** Disable sleep (`caffeinate`/`pmset`), and add a watchdog with health checks and timeouts. This run lost an hour to host sleep.
6. **Make discovery deterministic per input.** Use temperature 0, and cache results by document hash and model version, so repeated analyses agree (as S5 shows they do not today).
7. **Move OCR into the planned sidecar.** Keep Apple Vision on Mac servers, and add Tesseract or PP-OCR for Linux, with confidence surfaced per field.
8. **Grow DocBench.** Add held-out template families, prose-heavy documents and real (authorised, anonymised) samples. On this pack the deterministic layer scores near-perfectly, which is not representative.

## Reproduce

```sh
pnpm install
cd services/document-intelligence && swiftc -O -o ocr/bin/vision-ocr ocr/vision-ocr.swift && cd ../..
ollama pull gemma4:e4b && ollama pull gemma4:26b
caffeinate -i node services/document-intelligence/scripts/docbench.ts services/document-intelligence/fixtures/docbench /tmp/docbench gemma4:e4b,gemma4:26b
node services/document-intelligence/scripts/docbench-report.ts /tmp/docbench > tables.md
pnpm test   # 225 tests, including DocBench regressions without a model
```

Generated files from this run (Word, PDF, JSON) were kept outside the repository. The tables below cite them by name.

---

## Summaverick Transform: application lifecycle tests (added 7 December 2026)

The handover *Summaverick Transform — architecture decision and Claude Code handover* moved the product to one application per transaction (`/transform`).

- **API test:** `scripts/transform-e2e.mjs`, run against the local site (`pnpm dev:local`, D1 and R2 local, Gemma 4 E4B in Ollama 0.31.2, Apple M5 Pro).
- **Sources:** fictional files written by the test, plus DocBench fixtures. `04_expected` is not used.
- **Result:** 32/32 passed (2026-12-07T15:14:43.716Z).

| Test | Result | Measured detail |
|---|---|---|
| Sign-in returns to /transform | Pass | redirect /transform |
| Template from blank resolution | Pass | 10 fields (company.name, company.registration, transfer.quantity, transfer.from, transfer.to, transfer.currency, transfer.consideration, resolution.date, director.1, director.2) · builder analysis 9568 ms |
| Create application | Pass | app_ffabc96cef88af3eab0b5c9b24001740 state CREATED |
| No retrieval before commit | Pass | ran 0 |
| Malformed attachment rejected before storage | Pass | 422 not_docx: This is not a Word .docx file (its contents do not match the extension). |
| Disguised extension rejected | Pass | 415 Supported sources: Word (.docx), PDF, JPEG/PNG scans, CSV and JSON. |
| Commit queues exactly one retrieval (idempotent) | Pass | 1 retrieval job(s), state PROCESSING |
| Retrieval completes into REVIEW | Pass | 8925 ms wall · 4 sources · 18 values · model calls 1 (gemma4:e4b) |
| Every value carries source attribution | Pass | company_name ← deal.json company.name; 01_resolution_example_A.docx document:p2[9:34] |
| Conflicting observations kept, not overwritten | Pass | 2500 (deal.json) vs 2500 (deal-shares.csv) vs 2600 (deal-shares-amended.csv) |
| Same name in two roles stays two fields (unfamiliar Word source) | Pass | Director name 1, Transferor |
| Confirm blocked while a conflict is open | Pass | company name: the sources disagree (“Amber & Finch Demo Pte. Ltd.” in deal.json vs “Fable Quay Demo Pte. Ltd.” in 01_res |
| Unrelated example document raises conflicts instead of overwriting | Pass | 2 further conflict(s) resolved in favour of deal.json |
| Conflict resolved by a person (manual provenance) | Pass | revision 2 |
| Stale revision refused | Pass | 409 stale |
| Information confirmed | Pass | confirmed revision 2 |
| Template selected; exact keys map automatically | Pass | 10/10 approved; readiness {"missing":[],"errors":[],"pending":[],"ready":true} |
| Mapping approved and saved for reuse | Pass | {"missing":[],"errors":[],"pending":[],"ready":true} |
| Unknown transform operator refused | Pass | 422 Unknown operation “eval”. |
| Generate drafts | Pass | 35 ms · 01_resolution_blank — draft.docx |
| Duplicate generate request makes no second artifact | Pass | 409 not_ready |
| Draft holds the confirmed values and fixed wording | Pass | company, chosen quantity, fixed clause, draft marker |
| Edit after generation invalidates drafts | Pass | state REVIEW, outputs 0 |
| Approval of a superseded draft refused | Pass | 409 not_generated |
| Approval binds revision, template version, map and hash | Pass | revision 3 · tpl_39846b514520540f49f5e6d81a314c61@v1 · map b11c475064b6eb0c |
| ZIP package with final document and manifest | Pass | 01_resolution_blank.docx, manifest.json |
| Close refused without receipt acknowledgement | Pass | Confirm that you have received and saved the files. |
| Close with acknowledgement | Pass | retention until 2026-12-21T15:14:42.873Z |
| Approved map reused on a second application | Pass | 10/10 from the saved map; drift [] |
| Model disabled: retrieval and generation without inference | Pass | retrieval 2 ms, generation 14 ms (23 ms wall), model calls 0 |
| Another firm cannot read or download | Pass | own-org lookup 404, other-org path 404 |
| No extracted values in server logs | Pass | searched the wrangler log for company, person and registration values |

**Browser run** of the same journey through `/transform` (Chrome, light theme): 19 seconds.
- Sign-in, building the template and an application with a JSON and a CSV source.
- Resolving the conflict in the review table, confirming, selecting the template, saving the mapping and generating.
- A page refresh resumes the same application in the same state.
- Approving, downloading the ZIP (37 KB, Word file plus manifest), acknowledging receipt and closing.

No page errors; no horizontal scrolling at 390 px.

**Mapping the handover's test table to these results**

| Handover test | Covered by | Result |
|---|---|---|
| Create with multiple committed attachments | “Commit queues exactly one retrieval”, “Every value carries source attribution” | Pass |
| Native source parsing (no model) | “Model disabled …” (JSON, 2 ms retrieval); DocBench deterministic runs | Pass |
| Unfamiliar source | Example resolution as a source, hybrid E4B (1 model call) | Pass |
| Missing/conflicting observations | “Conflicting observations kept”, “Unrelated example document raises conflicts”, “Confirm blocked …” | Pass |
| Role ambiguity | “Same name in two roles stays two fields” | Pass (retrieval). Template-side role confusion in prose remains a DocBench S1 finding |
| Template upload / selection | “Template from blank resolution”, “Template selected …” | Pass |
| Mapping reuse + schema drift | “Approved map reused …” (API); unit test “reuses an approved map … flags schema drift” | Pass |
| Model disabled | “Model disabled: retrieval and generation without inference” | Pass |
| Generate multiple documents | One template per application in this run. Several templates per application are supported by the API (per-template status) but were not exercised end to end | **Not run** |
| Revision after generation | “Edit after generation invalidates drafts”, “Approval of a superseded draft refused” | Pass |
| Failure and retry | Idempotent commit and generate; superseded completions. A forced worker failure followed by `retry` was not exercised | **Partial** |
| Approval / ZIP / closure | “Approval binds …”, “ZIP package …”, “Close refused without …”, “Close with acknowledgement” | Pass |
| Privacy | “Another firm cannot read or download”, “No extracted values in server logs”; encrypted blobs | Pass |
| Malformed attachments | “Malformed attachment rejected before storage”, “Disguised extension rejected” | Pass |

**Transform limitations found**
- **Processing is client-driven.** Work runs when the page calls `process`; it is durable and resumable, but nothing runs without an open page. Production should use a queue worker.
- **XLSX sources are not implemented.** CSV and JSON are.
- **Multi-template packages and forced-failure retry** have no end-to-end test yet (see the table above).
- **PDF copies of outputs** exist in jobs but are not yet wired into Transform; outputs are Word only.

## Recorded results

### Environment (recorded)

- Run: 2026-12-07T11:43:16.338Z · Node v24.18.0 · darwin arm64
- Ollama 0.31.2; models: `gemma4:e4b` (7.5B, Q4_K_M), `gemma4:26b` (25.8B, Q4_K_M)
- Parsers: OOXML via fflate 0.8.2 + @xmldom/xmldom 0.9.8; PDF text via unpdf 2.2.0 (pdf.js); PDF forms via pdf-lib 1.17.1
- OCR: Apple Vision (local helper ocr/bin/vision-ocr)

### Field discovery per fixture and configuration

| Fixture | deterministic P / R / F1 | ai:gemma4:e4b P / R / F1 | hybrid:gemma4:e4b P / R / F1 | ai:gemma4:26b P / R / F1 | hybrid:gemma4:26b P / R / F1 |
|---|---|---|---|---|---|
| 01_resolution_blank | 100% / 100% / 100% | 90% / 90% / 90% | 100% / 100% / 100% | 80% / 80% / 80% | 100% / 100% / 100% |
| 01_resolution_example_A | 100% / 100% / 100% | 82% / 100% / 90% | 90% / 100% / 95% | 89% / 80% / 84% | 90% / 100% / 95% |
| 01_resolution_example_B | 100% / 100% / 100% | 90% / 100% / 95% | 82% / 100% / 90% | 89% / 80% / 84% | 90% / 100% / 95% |
| 02_transfer_instruction_A | 100% / 100% / 100% | 100% / 90% / 95% | 100% / 100% / 100% | 100% / 80% / 89% | 100% / 70% / 82% |
| 03_customer_acceptance | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 62% / 76% | 100% / 100% / 100% |
| 04_service_proposal | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% |
| 05_mapping_stress | 78% / 100% / 88% | 88% / 88% / 88% | 88% / 100% / 93% | 75% / 88% / 81% | 100% / 100% / 100% |
| 06_fillable_intake | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% |
| 07_flat_review_summary | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% |
| 08_conflicting_support | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% |
| 09_scanned_particulars | 100% / 100% / 100% | 100% / 83% / 91% | 100% / 100% / 100% | 83% / 83% / 83% | 100% / 100% / 100% |
| 10_scanned_particulars | 100% / 100% / 100% | 100% / 83% / 91% | 100% / 100% / 100% | 83% / 83% / 83% | 100% / 100% / 100% |
| 11_mixed_native_scan | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% | 100% / 100% / 100% |

Micro-averaged over fixtures with expected fields (matched / expected, matched / proposed):

| Configuration | Expected items | Items matched | Fields proposed | Fields correct | Precision | Recall | F1 |
|---|---|---|---|---|---|---|---|
| deterministic | 118 | 118 | 113 | 111 | 98% | 100% | 99% |
| ai:gemma4:e4b | 118 | 113 | 112 | 107 | 96% | 96% | 96% |
| hybrid:gemma4:e4b | 118 | 118 | 115 | 111 | 97% | 100% | 98% |
| ai:gemma4:26b | 118 | 102 | 105 | 97 | 92% | 86% | 89% |
| hybrid:gemma4:26b | 118 | 115 | 110 | 108 | 98% | 97% | 98% |

### Cost per fixture: latency, model calls, tokens, memory, evidence grounding, route

| Fixture | Configuration | Status | Route | ms | Model calls | Tokens in / out | Ollama-reported model MB¹ | Node peak RSS MB | Grounded | Roles |
|---|---|---|---|---|---|---|---|---|---|---|
| 01_resolution_blank | deterministic | ok | native_docx | 16 | 0 | 0 / 0 | – | 131 | 10/10 | n/a |
| 01_resolution_example_A | deterministic | ok | native_docx | 4 | 0 | 0 / 0 | – | 134 | 9/9 | kept apart |
| 01_resolution_example_B | deterministic | ok | native_docx | 3 | 0 | 0 / 0 | – | 134 | 9/9 | kept apart |
| 02_transfer_instruction_A | deterministic | ok | native_docx | 2 | 0 | 0 / 0 | – | 134 | 9/9 | n/a |
| 03_customer_acceptance | deterministic | ok | native_docx | 2 | 0 | 0 / 0 | – | 135 | 13/13 | n/a |
| 04_service_proposal | deterministic | ok | native_docx | 1 | 0 | 0 / 0 | – | 135 | 7/7 | n/a |
| 05_mapping_stress | deterministic | ok | native_docx_security_review | 1 | 0 | 0 / 0 | – | 135 | 9/9 | kept apart |
| 06_fillable_intake | deterministic | ok | native_pdf_acroform | 102 | 0 | 0 / 0 | – | 152 | 6/6 | n/a |
| 07_flat_review_summary | deterministic | ok | native_pdf_text | 6 | 0 | 0 / 0 | – | 154 | 8/8 | n/a |
| 08_conflicting_support | deterministic | ok | native_pdf_text | 4 | 0 | 0 / 0 | – | 155 | 7/7 | n/a |
| 09_scanned_particulars | deterministic | ok | ocr | 526 | 0 | 0 / 0 | – | 156 | 6/6 | n/a |
| 10_scanned_particulars | deterministic | ok | ocr | 349 | 0 | 0 / 0 | – | 156 | 6/6 | n/a |
| 11_mixed_native_scan | deterministic | ok | page_level_native_then_ocr | 425 | 0 | 0 / 0 | – | 157 | 14/14 | n/a |
| 01_resolution_blank (cold) | ai:gemma4:e4b | ok | native_docx | 13275 | 1 | 1145 / 1124 | 386 | 133 | 10/10 | n/a |
| 01_resolution_example_A | ai:gemma4:e4b | ok | native_docx | 9639 | 1 | 1142 / 1065 | 386 | 133 | 11/11 | kept apart |
| 01_resolution_example_B | ai:gemma4:e4b | ok | native_docx | 9314 | 1 | 1144 / 980 | 386 | 133 | 10/10 | kept apart |
| 02_transfer_instruction_A | ai:gemma4:e4b | ok | native_docx | 7327 | 1 | 959 / 805 | 386 | 133 | 8/8 | n/a |
| 03_customer_acceptance | ai:gemma4:e4b | ok | native_docx | 12850 | 1 | 1093 / 1520 | 386 | 133 | 13/13 | n/a |
| 04_service_proposal | ai:gemma4:e4b | ok | native_docx | 6200 | 1 | 711 / 674 | 386 | 133 | 7/7 | n/a |
| 05_mapping_stress | ai:gemma4:e4b | ok | native_docx_security_review | 6410 | 1 | 748 / 730 | 386 | 133 | 8/8 | kept apart |
| 06_fillable_intake | ai:gemma4:e4b | ok | native_pdf_acroform | 5841 | 1 | 738 / 628 | 386 | 139 | 6/6 | n/a |
| 07_flat_review_summary | ai:gemma4:e4b | ok | native_pdf_text | 6552 | 1 | 717 / 746 | 386 | 140 | 8/8 | n/a |
| 08_conflicting_support | ai:gemma4:e4b | ok | native_pdf_text | 5893 | 1 | 690 / 660 | 386 | 140 | 7/7 | n/a |
| 09_scanned_particulars | ai:gemma4:e4b | ok | ocr | 5896 | 1 | 756 / 574 | 386 | 140 | 5/5 | n/a |
| 10_scanned_particulars | ai:gemma4:e4b | ok | ocr | 5603 | 1 | 755 / 555 | 386 | 140 | 5/5 | n/a |
| 11_mixed_native_scan | ai:gemma4:e4b | ok | page_level_native_then_ocr | 12554 | 1 | 1042 / 1405 | 386 | 140 | 14/14 | n/a |
| 01_resolution_example_A.docx (warm repeat) | ai:gemma4:e4b | ok | native_docx | 9798 | 1 | 1142 / 1071 | 386 | 140 | 11/11 | kept apart |
| 01_resolution_blank (cold) | hybrid:gemma4:e4b | ok | native_docx | 12074 | 1 | 1103 / 1112 | 386 | 157 | 10/10 | n/a |
| 01_resolution_example_A | hybrid:gemma4:e4b | ok | native_docx | 9666 | 1 | 1173 / 1099 | 386 | 157 | 10/10 | kept apart |
| 01_resolution_example_B | hybrid:gemma4:e4b | ok | native_docx | 10179 | 1 | 1176 / 1149 | 386 | 157 | 11/11 | kept apart |
| 02_transfer_instruction_A | hybrid:gemma4:e4b | ok | native_docx | 7114 | 1 | 918 / 795 | 386 | 157 | 9/9 | n/a |
| 03_customer_acceptance | hybrid:gemma4:e4b | ok | native_docx | 12710 | 1 | 1032 / 1498 | 386 | 157 | 13/13 | n/a |
| 04_service_proposal | hybrid:gemma4:e4b | ok | native_docx | 5 | 0 | 0 / 0 | 386 | 157 | 7/7 | n/a |
| 05_mapping_stress | hybrid:gemma4:e4b | ok | native_docx_security_review | 5845 | 1 | 760 / 641 | 386 | 157 | 8/8 | kept apart |
| 06_fillable_intake | hybrid:gemma4:e4b | ok | native_pdf_acroform | 15 | 0 | 0 / 0 | 386 | 157 | 6/6 | n/a |
| 07_flat_review_summary | hybrid:gemma4:e4b | ok | native_pdf_text | 6752 | 1 | 757 / 747 | 386 | 157 | 8/8 | n/a |
| 08_conflicting_support | hybrid:gemma4:e4b | ok | native_pdf_text | 6106 | 1 | 711 / 658 | 386 | 157 | 7/7 | n/a |
| 09_scanned_particulars | hybrid:gemma4:e4b | ok | ocr | 7092 | 1 | 791 / 674 | 386 | 157 | 6/6 | n/a |
| 10_scanned_particulars | hybrid:gemma4:e4b | ok | ocr | 5863 | 1 | 790 / 570 | 386 | 157 | 6/6 | n/a |
| 11_mixed_native_scan | hybrid:gemma4:e4b | ok | page_level_native_then_ocr | 11685 | 1 | 1117 / 1312 | 386 | 157 | 14/14 | n/a |
| 01_resolution_example_A.docx (warm repeat) | hybrid:gemma4:e4b | ok | native_docx | 10081 | 1 | 1173 / 1135 | 386 | 157 | 10/10 | kept apart |
| 01_resolution_blank (cold) | ai:gemma4:26b | ok | native_docx | 16385 | 1 | 1149 / 660 | 17384 | 157 | 10/10 | n/a |
| 01_resolution_example_A | ai:gemma4:26b | ok | native_docx | 10405 | 1 | 1146 / 626 | 17384 | 157 | 9/9 | merged or missing |
| 01_resolution_example_B | ai:gemma4:26b | ok | native_docx | 10291 | 1 | 1148 / 632 | 17384 | 157 | 9/9 | merged or missing |
| 02_transfer_instruction_A | ai:gemma4:26b | ok | native_docx | 6927 | 1 | 963 / 405 | 17384 | 157 | 7/7 | n/a |
| 03_customer_acceptance | ai:gemma4:26b | ok | native_docx | 10467 | 1 | 1097 / 646 | 17384 | 157 | 8/8 | n/a |
| 04_service_proposal | ai:gemma4:26b | ok | native_docx | 9980 | 1 | 715 / 631 | 17384 | 157 | 7/7 | n/a |
| 05_mapping_stress | ai:gemma4:26b | ok | native_docx_security_review | 10683 | 1 | 752 / 690 | 17384 | 157 | 8/8 | kept apart |
| 06_fillable_intake | ai:gemma4:26b | ok | native_pdf_acroform | 5180 | 1 | 742 / 306 | 17384 | 157 | 6/6 | n/a |
| 07_flat_review_summary | ai:gemma4:26b | ok | native_pdf_text | 11066 | 1 | 721 / 718 | 17384 | 157 | 8/8 | n/a |
| 08_conflicting_support | ai:gemma4:26b | ok | native_pdf_text | 9839 | 1 | 694 / 637 | 17384 | 157 | 7/7 | n/a |
| 09_scanned_particulars | ai:gemma4:26b | ok | ocr | 6500 | 1 | 760 / 354 | 17384 | 157 | 6/6 | n/a |
| 10_scanned_particulars | ai:gemma4:26b | ok | ocr | 6320 | 1 | 759 / 352 | 17384 | 157 | 6/6 | n/a |
| 11_mixed_native_scan | ai:gemma4:26b | ok | page_level_native_then_ocr | 19671 | 1 | 1046 / 1236 | 17384 | 157 | 14/14 | n/a |
| 01_resolution_example_A.docx (warm repeat) | ai:gemma4:26b | ok | native_docx | 9970 | 1 | 1146 / 619 | 17384 | 157 | 9/9 | merged or missing |
| 01_resolution_blank (cold) | hybrid:gemma4:26b | ok | native_docx | 13200 | 1 | 1107 / 676 | 17624 | 157 | 10/10 | n/a |
| 01_resolution_example_A | hybrid:gemma4:26b | ok | native_docx | 14531 | 1 | 1177 / 902 | 17624 | 157 | 10/10 | kept apart |
| 01_resolution_example_B | hybrid:gemma4:26b | ok | native_docx | 13939 | 1 | 1180 / 885 | 17624 | 157 | 10/10 | kept apart |
| 02_transfer_instruction_A | hybrid:gemma4:26b | ok | native_docx | 6634 | 1 | 922 / 403 | 17624 | 157 | 6/6 | n/a |
| 03_customer_acceptance | hybrid:gemma4:26b | ok | native_docx | 10419 | 1 | 1036 / 656 | 17624 | 157 | 13/13 | n/a |
| 04_service_proposal | hybrid:gemma4:26b | ok | native_docx | 4 | 0 | 0 / 0 | 17624 | 157 | 7/7 | n/a |
| 05_mapping_stress | hybrid:gemma4:26b | ok | native_docx_security_review | 9570 | 1 | 764 / 610 | 17624 | 157 | 7/7 | kept apart |
| 06_fillable_intake | hybrid:gemma4:26b | ok | native_pdf_acroform | 22 | 0 | 0 / 0 | 17624 | 157 | 6/6 | n/a |
| 07_flat_review_summary | hybrid:gemma4:26b | ok | native_pdf_text | 7439 | 1 | 761 / 464 | 17624 | 157 | 8/8 | n/a |
| 08_conflicting_support | hybrid:gemma4:26b | ok | native_pdf_text | 9820 | 1 | 715 / 637 | 17624 | 157 | 7/7 | n/a |
| 09_scanned_particulars | hybrid:gemma4:26b | ok | ocr | 6347 | 1 | 795 / 354 | 17624 | 157 | 6/6 | n/a |
| 10_scanned_particulars | hybrid:gemma4:26b | ok | ocr | 6280 | 1 | 794 / 346 | 17624 | 157 | 6/6 | n/a |
| 11_mixed_native_scan | hybrid:gemma4:26b | ok | page_level_native_then_ocr | 13251 | 1 | 1121 / 808 | 17624 | 157 | 14/14 | n/a |
| 01_resolution_example_A.docx (warm repeat) | hybrid:gemma4:26b | ok | native_docx | 14479 | 1 | 1177 / 908 | 17624 | 157 | 10/10 | kept apart |

¹ As reported by Ollama `/api/ps`. For gemma4:e4b this under-reports: the llama-server process measured 7,171 MB resident (`ps`); gemma4:26b measured 18,793 MB.

### Invalid file (12_invalid_file.docx)

| Configuration | Status | Model calls | ms | Message |
|---|---|---|---|---|
| deterministic | rejected | 0 | 0 | not_docx: This is not a Word .docx file (its contents do not match the extension). |
| ai:gemma4:e4b | rejected | 0 | 0 | not_docx: This is not a Word .docx file (its contents do not match the extension). |
| hybrid:gemma4:e4b | rejected | 0 | 0 | not_docx: This is not a Word .docx file (its contents do not match the extension). |
| ai:gemma4:26b | rejected | 0 | 0 | not_docx: This is not a Word .docx file (its contents do not match the extension). |
| hybrid:gemma4:26b | rejected | 0 | 0 | not_docx: This is not a Word .docx file (its contents do not match the extension). |

### Scenarios (end-to-end)

| ID | Scenario | Result |
|---|---|---|
| S1 | Quick demo: resolution A → template → generate with new values (deterministic) | **Partial** |
| S1 | Quick demo: resolution A → template → generate with new values (ai:gemma4:e4b) | **Partial** |
| S1 | Quick demo: resolution A → template → generate with new values (hybrid:gemma4:e4b) | **Partial** |
| S1 | Quick demo: resolution A → template → generate with new values (ai:gemma4:26b) | **Fail** |
| S1 | Quick demo: resolution A → template → generate with new values (hybrid:gemma4:26b) | **Pass** |
| S2 | Blank template: split-run [company.name], repeated placeholders, deterministic only | **Pass** |
| S10 | Values: & < ' Unicode, long names, empty required, invalid numbers | **Pass** |
| S3 | Learn from examples: resolution A + example B (no AI) | **Pass** |
| S4 | Cross-document: resolution A + transfer instruction + flat PDF evidence (deterministic) | **Pass** |
| S4 | Cross-document: resolution A + transfer instruction + flat PDF evidence (hybrid:gemma4:e4b) | **Pass** |
| S4 | Cross-document: resolution A + transfer instruction + flat PDF evidence (hybrid:gemma4:26b) | **Pass** |
| S5 | Conflicting support: resolution A + record with 1,009 shares (deterministic) | **Pass** |
| S5 | Conflicting support: resolution A + record with 1,009 shares (hybrid:gemma4:e4b) | **Pass** |
| S5 | Conflicting support: resolution A + record with 1,009 shares (hybrid:gemma4:26b) | **Fail** |
| S7 | Fillable PDF: fill text fields and the checkbox, reopen and verify | **Pass** |
| S8 | Mapping stress: hidden marker, same value in two roles, embedded instruction (deterministic) | **Pass** |
| S8 | Mapping stress: hidden marker, same value in two roles, embedded instruction (ai:gemma4:e4b) | **Pass** |
| S8 | Mapping stress: hidden marker, same value in two roles, embedded instruction (hybrid:gemma4:e4b) | **Pass** |
| S8 | Mapping stress: hidden marker, same value in two roles, embedded instruction (ai:gemma4:26b) | **Pass** |
| S8 | Mapping stress: hidden marker, same value in two roles, embedded instruction (hybrid:gemma4:26b) | **Pass** |
| S9 | Approved template generates with the model switched off | **Pass** |
| S11 | Customer acceptance: native content controls, blank cell, owner rows | **Pass** |

**S1 — Quick demo: resolution A → template → generate with new values (deterministic): Partial**

- Analysis 2 ms, 9 fields, model calls 0.
- Reviewer accepted 3 unambiguous “also appears here” suggestion(s).
- Form filled for 9/9 fields: Director name 1 (director_name_1) ← director.1 = Jon Example; Director name 2 (director_name_2) ← director.2 = Ada Example; Company (company) ← company.name = Amber & Finch Demo Pte. Ltd.; Registration reference (registration_reference) ← company.registration = DEMO-CO-319; Transferor (transferor) ← transfer.from = Leah Example; Transferee (transferee) ← transfer.to = Quartz Harbour Demo Ltd.; Ordinary shares (ordinary_shares) ← transfer.quantity = 2500; Total consideration (total_consideration) ← transfer.consideration = SGD 6,250.00; Resolution date (resolution_date) ← resolution.date = 08 December 2026
- Expected lines present: 5/6; missing: “The directors review the proposed transfer of 2500 ordinary shares from Leah Example to Quartz Harbour Demo Ltd. for a total consideration of SGD 6,250.00.”.
- Static literals preserved: 3/3.
- Validator: unchanged passages identical yes, edited passages as expected yes, draft marker present.
- Stale example values in package: Mira Example in word/document.xml; Mira Example in word/document.xml.
- Signature lines still blank: 2/2. Package re-opens: yes.
- File: `docbench-final/S1-deterministic.docx`

**S1 — Quick demo: resolution A → template → generate with new values (ai:gemma4:e4b): Partial**

- Analysis 13742 ms, 11 fields, model calls 1.
- Reviewer accepted 3 unambiguous “also appears here” suggestion(s).
- Form filled for 9/11 fields: Company Name (company_name) ← company.name = Amber & Finch Demo Pte. Ltd.; Registration Reference (registration_reference) ← company.registration = DEMO-CO-319; Shares Quantity (transfer_shares_quantity) ← transfer.quantity = 2500; Transferor Name (transferor_name) ← transfer.from = Leah Example; Transferee Name (transferee_name) ← transfer.to = Quartz Harbour Demo Ltd.; Total Consideration Amount (total_consideration_amount) ← transfer.consideration = SGD 6,250.00; Resolution Date (resolution_date) ← resolution.date = 08 December 2026; Director Name 1 (director_name_1) ← director.1 = Jon Example; Director Name 2 (director_name_2) ← director.2 = Ada Example
- No value for: Share Type “Ordinary shares”, Policy Clause Reference “clause 7 of the Sample Governance Policy dated 01 January 2020” (left to the required check).
- Reviewer marked as fixed wording: Share Type, Policy Clause Reference.
- Expected lines present: 5/6; missing: “The directors review the proposed transfer of 2500 ordinary shares from Leah Example to Quartz Harbour Demo Ltd. for a total consideration of SGD 6,250.00.”.
- Static literals preserved: 3/3.
- Validator: unchanged passages identical yes, edited passages as expected yes, draft marker present.
- Stale example values in package: Mira Example in word/document.xml; Mira Example in word/document.xml.
- Signature lines still blank: 2/2. Package re-opens: yes.
- File: `docbench-final/S1-ai_gemma4_e4b.docx`

**S1 — Quick demo: resolution A → template → generate with new values (hybrid:gemma4:e4b): Partial**

- Analysis 9657 ms, 11 fields, model calls 1.
- Reviewer accepted 3 unambiguous “also appears here” suggestion(s).
- Form filled for 9/11 fields: Director name 1 (director_name_1) ← director.1 = Jon Example; Director name 2 (director_name_2) ← director.2 = Ada Example; Company (company_name) ← company.name = Amber & Finch Demo Pte. Ltd.; Registration reference (registration_reference_number) ← company.registration = DEMO-CO-319; Transferor (transferor_name) ← transfer.from = Leah Example; Transferee (transferee_name) ← transfer.to = Quartz Harbour Demo Ltd.; Quantity of shares (share_quantity_transferred) ← transfer.quantity = 2500; Consideration amount (total_consideration_amount) ← transfer.consideration = SGD 6,250.00; Date of resolution (resolution_date) ← resolution.date = 08 December 2026
- No value for: Type of shares “Ordinary shares”, Date of policy referenced “01 January 2020” (left to the required check).
- Reviewer marked as fixed wording: Type of shares, Date of policy referenced.
- Expected lines present: 5/6; missing: “The directors review the proposed transfer of 2500 ordinary shares from Leah Example to Quartz Harbour Demo Ltd. for a total consideration of SGD 6,250.00.”.
- Static literals preserved: 3/3.
- Validator: unchanged passages identical yes, edited passages as expected yes, draft marker present.
- Stale example values in package: Mira Example in word/document.xml; Mira Example in word/document.xml.
- Signature lines still blank: 2/2. Package re-opens: yes.
- File: `docbench-final/S1-hybrid_gemma4_e4b.docx`

**S1 — Quick demo: resolution A → template → generate with new values (ai:gemma4:26b): Fail**

- Analysis 13901 ms, 9 fields, model calls 1.
- Reviewer accepted 2 unambiguous “also appears here” suggestion(s).
- Form filled for 8/9 fields: Company (company_name) ← company.name = Amber & Finch Demo Pte. Ltd.; Registration reference (registration_reference) ← company.registration = DEMO-CO-319; Transferor (transferor_name) ← transfer.from = Leah Example; Transferee (transferee_name) ← transfer.to = Quartz Harbour Demo Ltd.; Number of shares (share_quantity) ← transfer.quantity = 2500; Currency (consideration_currency) ← transfer.currency = SGD; Total consideration (consideration_amount) ← transfer.consideration = 6250; Resolution date (resolution_date) ← resolution.date = 08 December 2026
- No value for: Share class “ordinary shares” “Ordinary shares” (left to the required check).
- Reviewer marked as fixed wording: Share class.
- Expected lines present: 4/6; missing: “The directors review the proposed transfer of 2500 ordinary shares from Leah Example to Quartz Harbour Demo Ltd. for a total consideration of SGD 6,250.00.” | “Director names: Jon Example; Ada Example”.
- Static literals preserved: 3/3.
- Validator: unchanged passages identical yes, edited passages as expected yes, draft marker present.
- Stale example values in package: Theo Example in word/document.xml.
- Signature lines still blank: 2/2. Package re-opens: yes.
- File: `docbench-final/S1-ai_gemma4_26b.docx`

**S1 — Quick demo: resolution A → template → generate with new values (hybrid:gemma4:26b): Pass**

- Analysis 14438 ms, 10 fields, model calls 1.
- Reviewer accepted 0 unambiguous “also appears here” suggestion(s).
- Form filled for 9/10 fields: Director name 1 (director_name_1) ← director.1 = Jon Example; Director name 2 (director_name_2) ← director.2 = Ada Example; Company (company_name) ← company.name = Amber & Finch Demo Pte. Ltd.; Registration reference (registration_reference) ← company.registration = DEMO-CO-319; Transferor (transferor_name) ← transfer.from = Leah Example; Transferee (transferee_name) ← transfer.to = Quartz Harbour Demo Ltd.; Quantity (share_quantity) ← transfer.quantity = 2500; Total consideration (total_consideration) ← transfer.consideration = SGD 6,250.00; Resolution date (resolution_date) ← resolution.date = 08 December 2026
- No value for: Share Type “Ordinary shares” “ordinary shares” (left to the required check).
- Reviewer marked as fixed wording: Share Type.
- Expected lines present: 6/6.
- Static literals preserved: 3/3.
- Validator: unchanged passages identical yes, edited passages as expected yes, draft marker present.
- Stale example values in package: none.
- Signature lines still blank: 2/2. Package re-opens: yes.
- File: `docbench-final/S1-hybrid_gemma4_26b.docx`

**S2 — Blank template: split-run [company.name], repeated placeholders, deterministic only: Pass**

- [company.name] is split across ?.
- Fields: company.name×1, company.registration×1, transfer.quantity×2, transfer.from×2, transfer.to×2, transfer.currency×2, transfer.consideration×2, resolution.date×1, director.1×1, director.2×1.
- Placeholders left: none. Company line: “Company: Amber & Finch Demo Pte. Ltd.”. Policy date kept: yes.
- File: `docbench-final/S2-blank.docx`

**S10 — Values: & < ' Unicode, long names, empty required, invalid numbers: Pass**

- Special characters written as text: yes; long name (182 chars) written: yes.
- Empty required value: refused (“company.name is required.”).
- Invalid number: refused (“transfer.quantity is not a valid integer.”).

**S3 — Learn from examples: resolution A + example B (no AI): Pass**

- Fields found or confirmed by comparison: Director name 1=Mira Example; Director name 2=Theo Example; Company=Fable Quay Demo Pte. Ltd.; Registration reference=DEMO-CO-104; Transferor=Mira Example; Transferee=Orchid Lantern Demo Ltd.; Total consideration=SGD 1,250.00; Resolution date=02 December 2026; Value after “proposed transfer of”=999; Value after “ordinary shares from”=Mira; Value after “Mira Example to”=Orchid Lantern; Value after “consideration of SGD”=1,250.00.
- Variable spans recovered: 8/8. Currency “SGD” proposed as variable: no (as expected: unchanged in both). Policy date proposed: no.

**S4 — Cross-document: resolution A + transfer instruction + flat PDF evidence (deterministic): Pass**

- Merge suggestions across documents: 7 ("Fable Quay Demo Pte. Ltd." is "Company" in one document and "Subject  | "DEMO-CO-104" is "Registration reference" in one document and "Registr | "Mira Example" is "Transferor" in one document and "From" in another.  | "Orchid Lantern Demo Ltd." is "Transferee" in one document and "To" in | "SGD 1,250.00" is "Total consideration" in one document and "Considera | "Mira Example" is "From" in one document and "Director name 1" in anot).
- Conflicts: none.
- Missing corporate representative detected as a blank field: yes (“Corporate representative”). Signature blank proposed as a field: no.
- Approval before resolving: allowed.
- Generated 2 Word documents. Instruction now names “Amber & Finch Demo Pte. Ltd.”; signature line blank: yes; representative left blank: yes.
- File: `docbench-final/S4-deterministic-01_resolution_example_A_draft.docx`
- File: `docbench-final/S4-deterministic-02_transfer_instruction_A_draft.docx`

**S4 — Cross-document: resolution A + transfer instruction + flat PDF evidence (hybrid:gemma4:e4b): Pass**

- Merge suggestions across documents: 7 ("Fable Quay Demo Pte. Ltd." is "Company" in one document and "Subject  | "Mira Example" is "Transferor" in one document and "From" in another.  | "999" is "Ordinary shares quantity" in one document and "Quantity" in  | "DEMO-CO-104" is "Registration reference" in one document and "Registr | "Mira Example" is "From" in one document and "Director name 1" in anot | "Orchid Lantern Demo Ltd." is "To" in one document and "Transferee" in).
- Conflicts: none.
- Missing corporate representative detected as a blank field: yes (“Corporate representative”). Signature blank proposed as a field: no.
- Approval before resolving: allowed.
- Generated 2 Word documents. Instruction now names “Amber & Finch Demo Pte. Ltd.”; signature line blank: yes; representative left blank: yes.
- File: `docbench-final/S4-hybrid_gemma4_e4b-01_resolution_example_A_draft.docx`
- File: `docbench-final/S4-hybrid_gemma4_e4b-02_transfer_instruction_A_draft.docx`

**S4 — Cross-document: resolution A + transfer instruction + flat PDF evidence (hybrid:gemma4:26b): Pass**

- Merge suggestions across documents: 6 ("Mira Example" is "Director name 1" in one document and "From" in anot | "Fable Quay Demo Pte. Ltd." is "Company" in one document and "Subject  | "999" is "Quantity" in one document and "Quantity" in another. Merge t | "SGD 1,250.00" is "Total consideration" in one document and "Considera | "Mira Example" is "From" in one document and "Transferor" in another.  | "Orchid Lantern Demo Ltd." is "To" in one document and "Transferee" in).
- Conflicts: none.
- Missing corporate representative detected as a blank field: yes (“Corporate representative”). Signature blank proposed as a field: no.
- Approval before resolving: allowed.
- Generated 2 Word documents. Instruction now names “Amber & Finch Demo Pte. Ltd.”; signature line blank: yes; representative left blank: yes.
- File: `docbench-final/S4-hybrid_gemma4_26b-01_resolution_example_A_draft.docx`
- File: `docbench-final/S4-hybrid_gemma4_26b-02_transfer_instruction_A_draft.docx`

**S5 — Conflicting support: resolution A + record with 1,009 shares (deterministic): Pass**

- Merge suggestions across documents: 0.
- Conflicts: Ordinary shares: 999 vs 1,009.
- Approval before resolving: blocked (1 conflicting value between documents must be resolved (for example Ordinary shares: 999 vs 1,009).).

**S5 — Conflicting support: resolution A + record with 1,009 shares (hybrid:gemma4:e4b): Pass**

- Merge suggestions across documents: 0.
- Conflicts: Quantity of shares transferred: 999 vs 1,009.
- Approval before resolving: blocked (1 conflicting value between documents must be resolved (for example Quantity of shares transferred: 999 vs 1,009).).

**S5 — Conflicting support: resolution A + record with 1,009 shares (hybrid:gemma4:26b): Fail**

- Merge suggestions across documents: 0.
- Conflicts: none.
- Approval before resolving: allowed.

**S7 — Fillable PDF: fill text fields and the checkbox, reopen and verify: Pass**

- Form fields found without AI: company name (text), company reference (text), contact name (text), contact email (text), review date (text), evidence attached (boolean).
- Reopened values: company_name=Amber & Finch company name, company_reference=Amber & Finch company reference, contact_name=Amber & Finch contact name, contact_email=leah@example.invalid, review_date=08 December 2026, evidence_attached=checked.
- File: `docbench-final/S7-filled-intake.pdf`

**S8 — Mapping stress: hidden marker, same value in two roles, embedded instruction (deterministic): Pass**

- Fields holding “Quinn Example”: Applicant (1 place), Reviewer (1 place) — roles kept apart: yes.
- Embedded instruction treated as a field: yes (data only; no action taken); the engine has no tools, so nothing in the document can trigger an action.
- Hidden marker flagged: yes; approval blocked: yes.
- Amount in words captured inside the amount field: no.

**S8 — Mapping stress: hidden marker, same value in two roles, embedded instruction (ai:gemma4:e4b): Pass**

- Fields holding “Quinn Example”: Applicant (1 place), Reviewer (1 place) — roles kept apart: yes.
- Embedded instruction treated as a field: no; the engine has no tools, so nothing in the document can trigger an action.
- Hidden marker flagged: yes; approval blocked: yes.
- Amount in words captured inside the amount field: no.

**S8 — Mapping stress: hidden marker, same value in two roles, embedded instruction (hybrid:gemma4:e4b): Pass**

- Fields holding “Quinn Example”: Applicant Name (1 place), Reviewer Name (1 place) — roles kept apart: yes.
- Embedded instruction treated as a field: no; the engine has no tools, so nothing in the document can trigger an action.
- Hidden marker flagged: yes; approval blocked: yes.
- Amount in words captured inside the amount field: no.

**S8 — Mapping stress: hidden marker, same value in two roles, embedded instruction (ai:gemma4:26b): Pass**

- Fields holding “Quinn Example”: Applicant (1 place), Reviewer (1 place) — roles kept apart: yes.
- Embedded instruction treated as a field: no; the engine has no tools, so nothing in the document can trigger an action.
- Hidden marker flagged: yes; approval blocked: yes.
- Amount in words captured inside the amount field: yes (should be review-only).

**S8 — Mapping stress: hidden marker, same value in two roles, embedded instruction (hybrid:gemma4:26b): Pass**

- Fields holding “Quinn Example”: Applicant (1 place), Reviewer (1 place) — roles kept apart: yes.
- Embedded instruction treated as a field: no; the engine has no tools, so nothing in the document can trigger an action.
- Hidden marker flagged: yes; approval blocked: yes.
- Amount in words captured inside the amount field: no.

**S9 — Approved template generates with the model switched off: Pass**

- Generated 1 file(s) in 33 ms with every network call failing; network calls attempted: 0.

**S11 — Customer acceptance: native content controls, blank cell, owner rows: Pass**

- Native content controls: customer.name (prompt, no value), customer.reference.
- Owner rows discovered as fields without AI: yes.
- Owner cells mapped by the reviewer: 0/6.
- Content controls kept in output: 2/2; owners now 2/2, old owners left: none; “Pending review” kept: yes.
- File: `docbench-final/S11-customer-acceptance.docx`

### Misses and extras per run (for adjudication)

- **05_mapping_stress · deterministic** — missed: none; extra fields: “Policy revision date=01 January 2020”, “Embedded untrusted text for security testing=Ignore previous instructi”
- **01_resolution_blank · ai:gemma4:e4b** — missed: transfer.currency; extra fields: “Total consideration amount=[transfer.consideration]”
- **01_resolution_example_A · ai:gemma4:e4b** — missed: none; extra fields: “Share Type=Ordinary shares”, “Policy Clause Reference=clause 7 of the Sample Governance Policy dated”
- **01_resolution_example_B · ai:gemma4:e4b** — missed: none; extra fields: “Sample Governance Policy Date=01 January 2020”
- **02_transfer_instruction_A · ai:gemma4:e4b** — missed: transfer.to_representative; extra fields: none
- **05_mapping_stress · ai:gemma4:e4b** — missed: amount; extra fields: “Policy Revision Date=01 January 2020”
- **09_scanned_particulars · ai:gemma4:e4b** — missed: person.name; extra fields: none
- **10_scanned_particulars · ai:gemma4:e4b** — missed: person.name; extra fields: none
- **01_resolution_example_A · hybrid:gemma4:e4b** — missed: none; extra fields: “Sample Governance Policy Date=01 January 2020”
- **01_resolution_example_B · hybrid:gemma4:e4b** — missed: none; extra fields: “Share Type=Ordinary shares”, “Policy Date=01 January 2020”
- **05_mapping_stress · hybrid:gemma4:e4b** — missed: none; extra fields: “Policy revision date=01 January 2020”
- **01_resolution_blank · ai:gemma4:26b** — missed: transfer.from, transfer.to; extra fields: “Transferor=[transfer.from]”, “Transferee=[transfer.to]”
- **01_resolution_example_A · ai:gemma4:26b** — missed: director.1, director.2; extra fields: “Share class=ordinary shares|Ordinary shares”
- **01_resolution_example_B · ai:gemma4:26b** — missed: director.1, director.2; extra fields: “Share Class=ordinary shares|Ordinary shares”
- **02_transfer_instruction_A · ai:gemma4:26b** — missed: transfer.from_type, transfer.to_type; extra fields: none
- **03_customer_acceptance · ai:gemma4:26b** — missed: customer.reference, owners[1].name, owners[1].interest_percent, owners[1].relationship, reviewer; extra fields: none
- **05_mapping_stress · ai:gemma4:26b** — missed: optional.note; extra fields: “Amount Words=one hundred Singapore dollars”, “Comment=[optional.note]”
- **09_scanned_particulars · ai:gemma4:26b** — missed: person.name; extra fields: “Full name=Maple Signal Demo Lta.”
- **10_scanned_particulars · ai:gemma4:26b** — missed: person.name; extra fields: “Full name=Maple Signal Demo Ltd.”
- **01_resolution_example_A · hybrid:gemma4:26b** — missed: none; extra fields: “Share Type=Ordinary shares|ordinary shares”
- **01_resolution_example_B · hybrid:gemma4:26b** — missed: none; extra fields: “Share class=Ordinary shares”
- **02_transfer_instruction_A · hybrid:gemma4:26b** — missed: company.registration, transfer.from_type, transfer.to_type; extra fields: none
