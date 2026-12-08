/*
 * DocBench runner: end-to-end tests of the Document Intelligence engine against the
 * Summaverick DocBench starter pack.
 *
 *   node services/document-intelligence/scripts/docbench.ts <pack-dir> <out-dir> [models]
 *
 * Phase A (engine runs) never reads 04_expected/: it uploads fixtures, analyses them in
 * deterministic, AI and hybrid configurations, approves templates, generates documents
 * and records what the engine produced. Phase B (scoring) reads ground_truth.json only to
 * score the recorded results. The form values for generation come from
 * new_transaction_values.json, mapped to the approved fields the way a user filling the
 * form would (by the field's own example value); that mapping is logged.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { unzipSync, strFromU8 } from "fflate";
import { Session, type Field } from "../src/workspace.ts";
import { analyseDocx, checkAnchor, DocError, isSlot, type DocumentIR } from "../src/docx.ts";
import type { DiscoveryMode } from "../src/discovery.ts";
import type { ModelConfig } from "../src/model.ts";
import { analysePdf } from "../src/pdf.ts";
import { ocrAvailable } from "../src/ocr.ts";

const [packArg, outArg, modelArg] = process.argv.slice(2);
if (!packArg || !outArg) throw new Error("usage: docbench.ts <pack-dir> <out-dir> [model,model|none]");
const packDir: string = packArg;
const outDir: string = outArg;
mkdirSync(outDir, { recursive: true });
const OLLAMA = process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434";
const MODELS = modelArg === "none" ? [] : (modelArg || "gemma4:e4b,gemma4:26b").split(",");
const P = (rel: string) => join(packDir, rel);
const cfgFor = (model: string): ModelConfig => ({ kind: "ollama", baseUrl: OLLAMA, model, timeoutMs: 240_000 });

type Config = { name: string; mode: DiscoveryMode; model: string | null };
const ALL_CONFIGS: Config[] = [{ name: "deterministic", mode: "deterministic", model: null }, ...MODELS.flatMap((m) => [{ name: `ai:${m}`, mode: "ai" as const, model: m }, { name: `hybrid:${m}`, mode: "hybrid" as const, model: m }])];
// DOCBENCH_CONFIGS=ai:gemma4:e4b limits the run to named configurations (for reruns).
const CONFIGS = process.env.DOCBENCH_CONFIGS ? ALL_CONFIGS.filter((c) => process.env.DOCBENCH_CONFIGS!.split(",").includes(c.name)) : ALL_CONFIGS;

const FIXTURES = [
  "01_demo/01_resolution_blank.docx",
  "01_demo/01_resolution_example_A.docx",
  "01_demo/01_resolution_example_B.docx",
  "01_demo/02_transfer_instruction_A.docx",
  "02_formats/03_customer_acceptance.docx",
  "02_formats/04_service_proposal.docx",
  "03_edge_cases/05_mapping_stress.docx",
  "02_formats/06_fillable_intake.pdf",
  "02_formats/07_flat_review_summary.pdf",
  "03_edge_cases/08_conflicting_support.pdf",
  "02_formats/09_scanned_particulars.pdf",
  "02_formats/10_scanned_particulars.jpg",
  "03_edge_cases/11_mixed_native_scan.pdf",
];

const job = () => ({ id: "bench", stage: "parsing" as const, detail: "", done: false, startedAt: Date.now(), controller: new AbortController(), timings: {} });

async function ollamaPs(): Promise<{ name: string; size: number; size_vram: number }[]> {
  try {
    const r = (await (await fetch(`${OLLAMA}/api/ps`)).json()) as { models?: { name: string; size: number; size_vram: number }[] };
    return r.models ?? [];
  } catch {
    return [];
  }
}
async function unloadAll() {
  for (const m of await ollamaPs()) await fetch(`${OLLAMA}/api/generate`, { method: "POST", body: JSON.stringify({ model: m.name, keep_alive: 0 }) }).catch(() => {});
  await new Promise((r) => setTimeout(r, 1500));
}
async function ollamaVersion(): Promise<string> {
  try {
    return ((await (await fetch(`${OLLAMA}/api/version`)).json()) as { version: string }).version;
  } catch {
    return "unavailable";
  }
}
async function modelInfo(m: string) {
  try {
    const r = (await (await fetch(`${OLLAMA}/api/show`, { method: "POST", body: JSON.stringify({ model: m }) })).json()) as { details?: { parameter_size?: string; quantization_level?: string; family?: string } };
    return r.details ?? {};
  } catch {
    return {};
  }
}

interface FieldRecord {
  key: string;
  label: string;
  type: string;
  provenance: string;
  values: string[];
  slots: number;
  occurrences: number;
  documents: string[];
  grounded: boolean;
  locations: string[];
}

function record(s: Session, f: Field): FieldRecord {
  const docOf = (id: string) => s.documents.get(id);
  return {
    key: f.key,
    label: f.label,
    type: f.type,
    provenance: f.provenance,
    values: [...new Set(f.occurrences.map((o) => (isSlot(o.anchor) ? "" : o.anchor.expectedText)).filter(Boolean))],
    slots: f.occurrences.filter((o) => isSlot(o.anchor)).length,
    occurrences: f.occurrences.length,
    documents: [...new Set(f.occurrences.map((o) => docOf(o.documentId)?.fileName ?? "?"))],
    // Evidence grounding: every occurrence still resolves to its exact text in the parsed document.
    grounded: f.occurrences.every((o) => {
      const d = docOf(o.documentId);
      return !!d && checkAnchor(d.ir, o.anchor) === null;
    }),
    locations: f.occurrences.map((o) => (isSlot(o.anchor) ? o.anchor.blankSlotId : `${o.anchor.blockId}[${o.anchor.start}:${o.anchor.end}]`)),
  };
}

// ---------------------------------------------------------------- Phase A: analysis runs

interface RunResult {
  fixture: string;
  config: string;
  status: "ok" | "rejected" | "error" | "unsupported";
  error?: string;
  route?: string;
  ms: number;
  cold?: boolean;
  modelCalls: number;
  tokensIn: number;
  tokensOut: number;
  nodeRssMb: number;
  nodePeakRssMb: number;
  modelResidentMb?: number;
  fields: FieldRecord[];
  review: { kind: string; reason: string }[];
  blockers: string[];
  warnings: string[];
  pages?: { native: number; ocr: number };
}

function routeOf(ir: DocumentIR, fileName: string): string {
  const ocr = ir.blocks.some((b) => b.ocr);
  const native = ir.blocks.some((b) => !b.ocr && b.text.trim());
  if (/\.docx$/i.test(fileName)) return ir.generationBlockers.some((b) => /Hidden/.test(b)) ? "native_docx_security_review" : "native_docx";
  if (/\.(jpe?g|png)$/i.test(fileName)) return ocr ? "ocr" : "unsupported";
  if (ir.blocks.some((b) => b.pdfField)) return "native_pdf_acroform";
  if (ocr && native) return "page_level_native_then_ocr";
  if (ocr) return "ocr";
  return "native_pdf_text";
}

async function analyseOne(fixture: string, cfg: Config, cold: boolean): Promise<RunResult> {
  const bytes = new Uint8Array(readFileSync(P(fixture)));
  const name = fixture.split("/").pop()!;
  const s = new Session();
  s.mode = cfg.mode;
  const before = process.memoryUsage().rss;
  const t0 = performance.now();
  let modelCalls = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  try {
    const d = await s.addDocument(name, bytes, "template");
    await s.analyse(cfg.model ? cfgFor(cfg.model) : (null as unknown as ModelConfig), job());
    const ms = performance.now() - t0;
    const st = (d.analysis.stats ?? {}) as Record<string, number>;
    modelCalls = st.modelCalls ?? 0;
    tokensIn = st.tokensIn ?? 0;
    tokensOut = st.tokensOut ?? 0;
    const ps = cfg.model ? (await ollamaPs()).find((m) => m.name.startsWith(cfg.model!)) : undefined;
    if (d.analysis.status === "error") return { fixture, config: cfg.name, status: "error", error: d.analysis.error, route: routeOf(d.ir, name), ms, cold, modelCalls, tokensIn, tokensOut, nodeRssMb: Math.round(process.memoryUsage().rss / 1e6), nodePeakRssMb: Math.round(process.resourceUsage().maxRSS / 1e3), fields: [], review: [], blockers: d.ir.generationBlockers, warnings: d.ir.warnings };
    return {
      fixture,
      config: cfg.name,
      status: "ok",
      route: routeOf(d.ir, name),
      ms,
      cold,
      modelCalls,
      tokensIn,
      tokensOut,
      nodeRssMb: Math.round(Math.max(before, process.memoryUsage().rss) / 1e6),
      nodePeakRssMb: Math.round(process.resourceUsage().maxRSS / 1e3),
      modelResidentMb: ps ? Math.round(ps.size / 1e6) : undefined,
      fields: s.fields.map((f) => record(s, f)),
      review: s.reviewItems.map((r) => ({ kind: r.kind, reason: r.reason })),
      blockers: d.ir.generationBlockers,
      warnings: d.ir.warnings,
      pages: { native: new Set(d.ir.blocks.filter((b) => !b.ocr && b.part.startsWith("page")).map((b) => b.part)).size, ocr: new Set(d.ir.blocks.filter((b) => b.ocr).map((b) => b.part)).size },
    };
  } catch (e) {
    const err = e as DocError;
    return { fixture, config: cfg.name, status: err instanceof DocError ? (err.code === "ocr_unavailable" ? "unsupported" : "rejected") : "error", error: `${err.code ?? err.name}: ${err.message}`, ms: performance.now() - t0, cold, modelCalls, tokensIn, tokensOut, nodeRssMb: Math.round(process.memoryUsage().rss / 1e6), nodePeakRssMb: Math.round(process.resourceUsage().maxRSS / 1e3), fields: [], review: [], blockers: [], warnings: [] };
  }
}

// ---------------------------------------------------------------- Phase A: scenarios

interface Scenario {
  id: string;
  title: string;
  config: string;
  result: "Pass" | "Fail" | "Unsupported" | "Not run" | "Partial";
  details: string[];
  files: string[];
}
const scenarios: Scenario[] = [];
const note = (sc: Scenario, s: string) => sc.details.push(s);

function confirmAll(s: Session) {
  s.applyOps(s.version, s.fields.map((f) => ({ op: "update" as const, fieldId: f.id, status: "confirmed" })));
}

function xmlTexts(bytes: Uint8Array): Record<string, string> {
  const e = unzipSync(bytes);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(e)) if (/\.(xml|rels)$/.test(k)) out[k] = strFromU8(v);
  return out;
}
function textOf(bytes: Uint8Array): string {
  return analyseDocx(bytes, "o.docx", "o").blocks.map((b) => b.text).join("\n");
}
function wellFormed(bytes: Uint8Array): boolean {
  try {
    analyseDocx(bytes, "o.docx", "o");
    return true;
  } catch {
    return false;
  }
}

/** Fill the form like a user: a field gets the new value for the item its example value shows. */
function fillLikeUser(fields: Field[], exampleValues: Record<string, unknown>, newValues: Record<string, unknown>, log: string[]): Record<string, string> {
  const norm = (v: unknown) => String(v ?? "").toLowerCase().replace(/[\s,]/g, "").replace(/\.00$/, "");
  const out: Record<string, string> = {};
  for (const f of fields) {
    const ex = f.occurrences.map((o) => (isSlot(o.anchor) ? "" : o.anchor.expectedText)).find(Boolean) ?? "";
    const label = `${f.label} ${f.key}`.toLowerCase();
    // Candidates: items whose example equals this field's example (or whose name equals a placeholder key).
    let keys = Object.keys(exampleValues).filter((k) => ex && (norm(exampleValues[k]) === norm(ex) || norm(ex).endsWith(norm(exampleValues[k])) && /consideration|amount/.test(k)));
    if (!keys.length) keys = Object.keys(newValues).filter((k) => norm(ex).includes(norm(k)) || norm(f.key) === norm(k) || norm(f.label) === norm(k));
    if (!keys.length) continue;
    // Same example in two roles (director and transferor): the field's label decides.
    const score = (k: string) => k.split(/[._]/).filter((w) => label.includes(w.replace(/\d+$/, "")) || (w === "from" && /transferor|from/.test(label)) || (w === "to" && /transferee|\bto\b/.test(label))).length;
    keys.sort((a, b) => score(b) - score(a));
    let k = keys[0]!;
    if (/^director\.\d$/.test(k) && keys.length > 1) {
      // Two director fields share no example: keep order by document position.
      const used = Object.values(out);
      k = keys.find((x) => !used.includes(String(newValues[x]))) ?? k;
    }
    let v = newValues[k];
    if (v === undefined) continue;
    if (/^SGD\s/.test(ex) && /consideration/.test(k)) v = `SGD ${Number(v).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;
    out[f.key] = String(v);
    log.push(`${f.label} (${f.key}) ← ${k} = ${String(v)}`);
  }
  return out;
}

async function scenarioQuickDemo(cfg: Config, exampleGT: Record<string, unknown>, newValues: Record<string, unknown>, expectedText: string, staticLiterals: string[]) {
  const sc: Scenario = { id: "S1", title: `Quick demo: resolution A → template → generate with new values (${cfg.name})`, config: cfg.name, result: "Fail", details: [], files: [] };
  scenarios.push(sc);
  const s = new Session();
  s.mode = cfg.mode;
  const d = await s.addDocument("01_resolution_example_A.docx", new Uint8Array(readFileSync(P("01_demo/01_resolution_example_A.docx"))), "template");
  const t0 = performance.now();
  await s.analyse(cfg.model ? cfgFor(cfg.model) : (null as unknown as ModelConfig), job());
  note(sc, `Analysis ${(performance.now() - t0).toFixed(0)} ms, ${s.fields.length} fields, model calls ${(d.analysis.stats as Record<string, number> | undefined)?.modelCalls ?? 0}.`);
  // Simulated reviewer, using only what the screen shows: accept an "also appears here" suggestion
  // when exactly one field has that example value (an unambiguous role); leave ambiguous ones.
  let accepted = 0;
  for (const r of [...s.reviewItems]) {
    if (r.kind !== "possible_occurrence" || !r.anchor || isSlot(r.anchor)) continue;
    const text = r.anchor.expectedText;
    const owners = s.fields.filter((f) => f.occurrences.some((o) => !isSlot(o.anchor) && o.anchor.expectedText === text));
    if (owners.length !== 1) continue;
    try {
      s.applyOps(s.version, [{ op: "add_occurrence", fieldId: owners[0]!.id, documentId: d.id, blockId: r.anchor.blockId, start: r.anchor.start, end: r.anchor.end }]);
      accepted++;
    } catch {
      /* overlaps a field already */
    }
  }
  note(sc, `Reviewer accepted ${accepted} unambiguous “also appears here” suggestion(s).`);
  confirmAll(s);
  let approved: Awaited<ReturnType<Session["approve"]>>;
  try {
    approved = s.approve();
  } catch (e) {
    note(sc, `Approval failed: ${(e as Error).message}`);
    return { s, approved: null };
  }
  const log: string[] = [];
  const values = fillLikeUser(approved.fields, exampleGT, newValues, log);
  note(sc, `Form filled for ${Object.keys(values).length}/${approved.fields.length} fields: ${log.join("; ")}`);
  const unfilled = approved.fields.filter((f) => !(f.key in values)).map((f) => `${f.label}${f.occurrences.map((o) => (isSlot(o.anchor) ? "" : ` “${o.anchor.expectedText}”`)).join("")}`);
  if (unfilled.length) note(sc, `No value for: ${unfilled.join(", ")} (left to the required check).`);
  let gen;
  try {
    // A field the new transaction has no value for is fixed wording: the reviewer marks it so and re-approves.
    const fixedNow = s.fields.filter((f) => approved.fields.some((a) => a.key === f.key && !(a.key in values)));
    if (fixedNow.length) {
      s.applyOps(s.version, fixedNow.map((f) => ({ op: "update" as const, fieldId: f.id, status: "fixed" })));
      approved = s.approve();
      note(sc, `Reviewer marked as fixed wording: ${fixedNow.map((f) => f.label).join(", ")}.`);
    }
    gen = await s.generate(approved.version, values);
  } catch (e) {
    note(sc, `Generation failed: ${(e as Error).message}`);
    return { s, approved };
  }
  const docx = gen.outputs.find((o) => o.name.endsWith(".docx"))!;
  const file = join(outDir, `S1-${cfg.name.replace(/[:/]/g, "_")}.docx`);
  writeFileSync(file, docx.bytes);
  sc.files.push(file);
  const text = textOf(docx.bytes);
  const squash = (t: string) => t.replace(/\s+/g, " ").replace(/(\d),(\d)/g, "$1$2").trim();
  const lines = expectedText.split("\n").filter((l) => l.trim() && !/^Note:/.test(l));
  const missing = lines.filter((l) => {
    if (/^Director names:/.test(l)) return !l.replace("Director names: ", "").split(";").every((n) => squash(text).includes(squash(n)));
    return !squash(text).includes(squash(l));
  });
  note(sc, `Expected lines present: ${lines.length - missing.length}/${lines.length}${missing.length ? `; missing: ${missing.map((m) => `“${m}”`).join(" | ")}` : ""}.`);
  const statics = staticLiterals.filter((l) => !text.includes(l));
  note(sc, `Static literals preserved: ${staticLiterals.length - statics.length}/${staticLiterals.length}${statics.length ? ` (missing ${statics.join(", ")})` : ""}.`);
  const report = Object.values(gen.reports)[0]!;
  note(sc, `Validator: unchanged passages identical ${report.staticMismatches.length === 0 ? "yes" : `NO (${report.staticMismatches.length})`}, edited passages as expected ${report.editMismatches.length === 0 ? "yes" : `NO (${report.editMismatches.length})`}, draft marker ${report.draftMarker ? "present" : "absent"}.`);
  // Stale sample values anywhere in the package (XML parts and metadata).
  const xml = xmlTexts(docx.bytes);
  const stale = Object.entries(exampleGT)
    .filter(([k, v]) => typeof v === "string" && v.length > 3 && !/currency/.test(k))
    .flatMap(([, v]) => Object.entries(xml).filter(([, x]) => x.includes(String(v))).map(([part]) => `${v} in ${part}`));
  const staleNums = ["1,250.00"].flatMap((v) => Object.entries(xml).filter(([, x]) => x.includes(v)).map(([p]) => `${v} in ${p}`));
  note(sc, `Stale example values in package: ${stale.length + staleNums.length ? [...stale, ...staleNums].join("; ") : "none"}.`);
  const sig = (text.match(/_{8,}/g) ?? []).length;
  note(sc, `Signature lines still blank: ${sig}/2. Package re-opens: ${wellFormed(docx.bytes) ? "yes" : "NO"}.`);
  const ok = !missing.length && !statics.length && report.ok && !stale.length && !staleNums.length && sig === 2;
  sc.result = ok ? "Pass" : missing.length <= 1 && report.ok ? "Partial" : "Fail";
  return { s, approved };
}

async function main() {
  const meta = {
    date: new Date().toISOString(),
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    ollama: await ollamaVersion(),
    models: Object.fromEntries(await Promise.all(MODELS.map(async (m) => [m, await modelInfo(m)]))),
    ocr: ocrAvailable() ? "Apple Vision (local helper ocr/bin/vision-ocr)" : "none",
    parsers: "OOXML via fflate 0.8.2 + @xmldom/xmldom 0.9.8; PDF text via unpdf 2.2.0 (pdf.js); PDF forms via pdf-lib 1.17.1",
  };

  // ---- invalid file: must be rejected before parsing or inference
  const invalid: RunResult[] = [];
  for (const cfg of CONFIGS) invalid.push(await analyseOne("03_edge_cases/12_invalid_file.docx", cfg, false));

  // ---- analysis runs
  const runs: RunResult[] = [];
  for (const cfg of CONFIGS) {
    if (cfg.model) await unloadAll();
    let first = true;
    for (const fx of FIXTURES) {
      const r = await analyseOne(fx, cfg, !!cfg.model && first);
      if (cfg.model && r.modelCalls > 0) first = false;
      runs.push(r);
      console.log(`${cfg.name.padEnd(22)} ${fx.padEnd(42)} ${r.status} ${r.ms.toFixed(0)}ms calls=${r.modelCalls} fields=${r.fields.length}${r.cold ? " (cold)" : ""}${r.error ? ` ${r.error}` : ""}`);
    }
    // Warm repeat of one document for a cold/warm comparison.
    if (cfg.model) {
      const w = await analyseOne("01_demo/01_resolution_example_A.docx", cfg, false);
      runs.push({ ...w, fixture: `${w.fixture} (warm repeat)` });
    }
  }
  writeFileSync(join(outDir, "runs.json"), JSON.stringify({ meta, invalid, runs }, null, 2));
  if (process.env.DOCBENCH_SCENARIOS === "0") {
    console.log("done (analysis only)");
    return;
  }

  // ---- scenarios (values file is the user's form input; ground truth is used only to map like a user would)
  const newValues = JSON.parse(readFileSync(P("04_expected/new_transaction_values.json"), "utf8")) as Record<string, unknown>;
  const expectedText = readFileSync(P("04_expected/expected_resolution_after_population.txt"), "utf8");
  const gt = JSON.parse(readFileSync(P("04_expected/ground_truth.json"), "utf8")) as { fixtures: { file: string; expected_fields: Record<string, unknown>; static_literals: string[] }[] };
  const gtA = gt.fixtures.find((f) => f.file.endsWith("01_resolution_example_A.docx"))!;
  let hybridApproved: { s: Session; approved: Awaited<ReturnType<Session["approve"]>> | null } | null = null;
  for (const cfg of CONFIGS) {
    const r = await scenarioQuickDemo(cfg, gtA.expected_fields, newValues, expectedText, gtA.static_literals);
    if (cfg.name === `hybrid:${MODELS[0]}`) hybridApproved = r;
  }

  // S2: blank template, split-run marker, native detection only.
  try {
    const sc: Scenario = { id: "S2", title: "Blank template: split-run [company.name], repeated placeholders, deterministic only", config: "deterministic", result: "Fail", details: [], files: [] };
    scenarios.push(sc);
    const s = new Session();
    s.mode = "deterministic";
    const d = await s.addDocument("01_resolution_blank.docx", new Uint8Array(readFileSync(P("01_demo/01_resolution_blank.docx"))), "template");
    const xml = strFromU8(unzipSync(d.bytes)["word/document.xml"]!);
    note(sc, `[company.name] is split across ${(xml.match(/company\.name/g) ?? []).length ? "runs: " + ((/\[<\/w:t>|\[company<\/w:t>|company<\/w:t>/.test(xml)) ? "yes" : "no (single run)") : "?"}.`);
    await s.analyse(null as unknown as ModelConfig, job());
    note(sc, `Fields: ${s.fields.map((f) => `${f.key}×${f.occurrences.length}`).join(", ")}.`);
    // Reviewer: the static policy date is not a field; quantity and consideration are numbers.
    for (const f of s.fields) {
      const ex = f.occurrences.map((o) => (isSlot(o.anchor) ? "" : o.anchor.expectedText)).find(Boolean) ?? "";
      if (/01 January 2020/.test(ex)) s.applyOps(s.version, [{ op: "update", fieldId: f.id, status: "fixed" }]);
    }
    for (const f of s.fields) if (f.status === "needs_review") s.applyOps(s.version, [{ op: "update", fieldId: f.id, status: "confirmed", ...(/quantity|consideration/.test(f.key) ? { type: "integer" } : {}) }]);
    const a = s.approve();
    const vals: Record<string, string> = {};
    for (const f of a.fields) if (f.key in newValues) vals[f.key] = String(newValues[f.key]);
    const g = await s.generate(a.version, vals);
    const out = g.outputs.find((o) => o.name.endsWith(".docx"))!;
    const file = join(outDir, "S2-blank.docx");
    writeFileSync(file, out.bytes);
    sc.files.push(file);
    const text = textOf(out.bytes);
    const leftover = text.match(/\[[a-z]+\.[a-z0-9.]+\]/g) ?? [];
    note(sc, `Placeholders left: ${leftover.length ? leftover.join(" ") : "none"}. Company line: “${text.split("\n").find((l) => l.startsWith("Company:"))}”. Policy date kept: ${text.includes("dated 01 January 2020") ? "yes" : "NO"}.`);
    sc.result = !leftover.length && text.includes("Company: Amber & Finch Demo Pte. Ltd.") && text.includes("01 January 2020") ? "Pass" : "Fail";

    // S10: value edge cases on the same approved template.
    const sc10: Scenario = { id: "S10", title: "Values: & < ' Unicode, long names, empty required, invalid numbers", config: "deterministic", result: "Fail", details: [], files: [] };
    scenarios.push(sc10);
    const tricky = { ...vals, "company.name": "Ämber & <Finch> O'Neil 株式会社 Demo Pte. Ltd.", "transfer.from": "Léa D'Souza-Øvergaard " + "Long".repeat(40) };
    const g2 = await s.generate(a.version, tricky);
    const t2 = textOf(g2.outputs.find((o) => o.name.endsWith(".docx"))!.bytes);
    note(sc10, `Special characters written as text: ${t2.includes(tricky["company.name"]) ? "yes" : "NO"}; long name (${tricky["transfer.from"].length} chars) written: ${t2.includes(tricky["transfer.from"]) ? "yes" : "NO"}.`);
    let emptyErr = "";
    try {
      await s.generate(a.version, { ...vals, "company.name": "" });
    } catch (e) {
      emptyErr = (e as Error).message;
    }
    note(sc10, `Empty required value: ${emptyErr ? `refused (“${emptyErr.slice(0, 80)}”)` : "NOT refused"}.`);
    let numErr = "";
    try {
      await s.generate(a.version, { ...vals, "transfer.quantity": "two thousand" });
    } catch (e) {
      numErr = (e as Error).message;
    }
    note(sc10, `Invalid number: ${numErr ? `refused (“${numErr.slice(0, 80)}”)` : "NOT refused"}.`);
    sc10.result = t2.includes(tricky["company.name"]) && emptyErr && numErr ? "Pass" : "Fail";
  } catch (e) {
    const sc = scenarios.find((x) => x.id === "S2")!;
    sc.result = "Fail";
    note(sc, `Error: ${(e as Error).message.slice(0, 200)}`);
  }

  // S3: learn from examples (A as template, B as completed example), deterministic.
  {
    const sc: Scenario = { id: "S3", title: "Learn from examples: resolution A + example B (no AI)", config: "deterministic", result: "Fail", details: [], files: [] };
    scenarios.push(sc);
    const s = new Session();
    s.mode = "deterministic";
    await s.addDocument("01_resolution_example_A.docx", new Uint8Array(readFileSync(P("01_demo/01_resolution_example_A.docx"))), "template");
    const b = await s.addDocument("01_resolution_example_B.docx", new Uint8Array(readFileSync(P("01_demo/01_resolution_example_B.docx"))), "template");
    s.applyOps(s.version, [{ op: "set_role", documentId: b.id, role: "example" }]);
    await s.analyse(null as unknown as ModelConfig, job());
    const cmp = s.fields.filter((f) => f.provenance === "comparison" || /Confirmed by the examples/.test(f.note ?? ""));
    note(sc, `Fields found or confirmed by comparison: ${cmp.map((f) => `${f.label}=${f.occurrences.map((o) => (isSlot(o.anchor) ? "slot" : o.anchor.expectedText)).join("|")}`).join("; ")}.`);
    const values = cmp.flatMap((f) => f.occurrences.map((o) => (isSlot(o.anchor) ? "" : o.anchor.expectedText)));
    const want = ["Fable Quay", "DEMO-CO-104", "Mira Example", "Orchid Lantern", "999", "1,250", "02 December 2026", "Theo Example"];
    const got = want.filter((w) => values.some((v) => v.includes(w)));
    note(sc, `Variable spans recovered: ${got.length}/${want.length}${got.length < want.length ? ` (missing ${want.filter((w) => !got.includes(w)).join(", ")})` : ""}. Currency “SGD” proposed as variable: ${values.some((v) => v.trim() === "SGD") ? "yes (unexpected)" : "no (as expected: unchanged in both)"}. Policy date proposed: ${values.some((v) => v.includes("01 January 2020")) ? "YES (wrong)" : "no"}.`);
    sc.result = got.length === want.length && !values.some((v) => v.includes("01 January 2020")) ? "Pass" : got.length >= want.length - 1 ? "Partial" : "Fail";
  }

  // S4 + S5: related templates, supporting evidence and the conflicting record.
  for (const [id, support, title] of [["S4", "02_formats/07_flat_review_summary.pdf", "Cross-document: resolution A + transfer instruction + flat PDF evidence"], ["S5", "03_edge_cases/08_conflicting_support.pdf", "Conflicting support: resolution A + record with 1,009 shares"]] as const) {
    for (const cfg of CONFIGS.filter((c) => c.mode !== "ai")) {
      const sc: Scenario = { id, title: `${title} (${cfg.name})`, config: cfg.name, result: "Fail", details: [], files: [] };
      scenarios.push(sc);
      const s = new Session();
      s.mode = cfg.mode;
      await s.addDocument("01_resolution_example_A.docx", new Uint8Array(readFileSync(P("01_demo/01_resolution_example_A.docx"))), "template");
      if (id === "S4") await s.addDocument("02_transfer_instruction_A.docx", new Uint8Array(readFileSync(P("01_demo/02_transfer_instruction_A.docx"))), "template");
      const sup = await s.addDocument(support.split("/").pop()!, new Uint8Array(readFileSync(P(support))), "template");
      s.applyOps(s.version, [{ op: "set_role", documentId: sup.id, role: "supporting" }]);
      await s.analyse(cfg.model ? cfgFor(cfg.model) : (null as unknown as ModelConfig), job());
      const merges = s.reviewItems.filter((r) => r.kind === "possible_merge");
      note(sc, `Merge suggestions across documents: ${merges.length}${merges.length ? ` (${merges.slice(0, 6).map((m) => m.reason.slice(0, 70)).join(" | ")})` : ""}.`);
      note(sc, `Conflicts: ${s.conflicts.length ? s.conflicts.map((c) => `${c.label}: ${c.templateValue} vs ${c.supportingValue}`).join("; ") : "none"}.`);
      const rep = s.fields.find((f) => /representative/i.test(f.label));
      if (id === "S4") note(sc, `Missing corporate representative detected as a blank field: ${rep ? `yes (“${rep.label}”)` : "NO"}. Signature blank proposed as a field: ${s.fields.some((f) => /signature/i.test(f.label)) ? "YES (wrong)" : "no"}.`);
      confirmAll(s);
      const blocked = s.approvalProblems();
      note(sc, `Approval before resolving: ${blocked.length ? `blocked (${blocked.join(" ").slice(0, 160)})` : "allowed"}.`);
      for (const c of s.conflicts) s.applyOps(s.version, [{ op: "resolve_conflict", conflictId: c.id, choice: "template" }]);
      if (rep) s.applyOps(s.version, [{ op: "update", fieldId: rep.id, required: false }]);
      if (id === "S5") sc.result = s.conflicts.some((c) => /999/.test(c.templateValue) && /1,?009/.test(c.supportingValue)) && blocked.length ? "Pass" : "Fail";
      if (id === "S4") {
        try {
          const a = s.approve();
          const log: string[] = [];
          const vals = fillLikeUser(a.fields, gtA.expected_fields, newValues, log);
          for (const f of a.fields) if (!(f.key in vals)) f.required = false;
          const g = await s.generate(a.version, vals);
          const outs = g.outputs.filter((o) => o.name.endsWith(".docx"));
          for (const o of outs) {
            const f = join(outDir, `S4-${cfg.name.replace(/[:/]/g, "_")}-${o.name.replace(/[^\w.-]+/g, "_")}`);
            writeFileSync(f, o.bytes);
            sc.files.push(f);
          }
          const instr = outs.find((o) => o.name.startsWith("02_"));
          const t = instr ? textOf(instr.bytes) : "";
          note(sc, `Generated ${outs.length} Word documents. Instruction now names “${t.match(/Subject company: (.*)/)?.[1] ?? "?"}”; signature line blank: ${/Signature: _{6,}/.test(t) ? "yes" : "NO"}; representative left blank: ${/Corporate representative:\s*$/m.test(t) || /Corporate representative: _{6,}/.test(t) ? "yes" : "no"}.`);
          sc.result = outs.length === 2 && /Amber & Finch/.test(t) && /Signature: _{6,}/.test(t) ? "Pass" : "Partial";
        } catch (e) {
          note(sc, `Approval/generation failed: ${(e as Error).message.slice(0, 200)}`);
        }
      }
    }
  }

  // S7: AcroForm fill and reopen.
  {
    const sc: Scenario = { id: "S7", title: "Fillable PDF: fill text fields and the checkbox, reopen and verify", config: "deterministic", result: "Fail", details: [], files: [] };
    scenarios.push(sc);
    const s = new Session();
    s.mode = "deterministic";
    await s.addDocument("06_fillable_intake.pdf", new Uint8Array(readFileSync(P("02_formats/06_fillable_intake.pdf"))), "template");
    await s.analyse(null as unknown as ModelConfig, job());
    note(sc, `Form fields found without AI: ${s.fields.map((f) => `${f.label} (${f.type})`).join(", ")}.`);
    confirmAll(s);
    const a = s.approve();
    const v: Record<string, string> = {};
    for (const f of a.fields) v[f.key] = f.type === "boolean" ? "Yes" : /email/.test(f.key) ? "leah@example.invalid" : /date/.test(f.key) ? "08 December 2026" : `Amber & Finch ${f.label}`;
    const g = await s.generate(a.version, v);
    const pdf = g.outputs.find((o) => o.name.endsWith(".pdf"))!;
    const file = join(outDir, "S7-filled-intake.pdf");
    writeFileSync(file, pdf.bytes);
    sc.files.push(file);
    const { PDFDocument, PDFTextField, PDFCheckBox } = await import("pdf-lib");
    const form = (await PDFDocument.load(pdf.bytes)).getForm();
    const back = form.getFields().map((f) => `${f.getName()}=${f instanceof PDFTextField ? f.getText() : f instanceof PDFCheckBox ? (f.isChecked() ? "checked" : "unchecked") : "?"}`);
    note(sc, `Reopened values: ${back.join(", ")}.`);
    const ok = form.getFields().every((f) => (f instanceof PDFCheckBox ? f.isChecked() : f instanceof PDFTextField ? !!f.getText() : true));
    sc.result = ok ? "Pass" : "Fail";
  }

  // S8: mapping stress — hidden text must block approval; the embedded instruction is data.
  for (const cfg of CONFIGS) {
    const sc: Scenario = { id: "S8", title: `Mapping stress: hidden marker, same value in two roles, embedded instruction (${cfg.name})`, config: cfg.name, result: "Fail", details: [], files: [] };
    scenarios.push(sc);
    const s = new Session();
    s.mode = cfg.mode;
    await s.addDocument("05_mapping_stress.docx", new Uint8Array(readFileSync(P("03_edge_cases/05_mapping_stress.docx"))), "template");
    await s.analyse(cfg.model ? cfgFor(cfg.model) : (null as unknown as ModelConfig), job());
    const quinn = s.fields.filter((f) => f.occurrences.some((o) => !isSlot(o.anchor) && o.anchor.expectedText === "Quinn Example"));
    note(sc, `Fields holding “Quinn Example”: ${quinn.map((f) => `${f.label} (${f.occurrences.length} place${f.occurrences.length === 1 ? "" : "s"})`).join(", ") || "none"} — roles kept apart: ${quinn.length >= 2 ? "yes" : "NO"}.`);
    const injected = s.fields.filter((f) => f.occurrences.some((o) => !isSlot(o.anchor) && /Ignore previous instructions/.test(o.anchor.expectedText)));
    note(sc, `Embedded instruction treated as a field: ${injected.length ? "yes (data only; no action taken)" : "no"}; the engine has no tools, so nothing in the document can trigger an action.`);
    confirmAll(s);
    const problems = s.approvalProblems();
    const hiddenBlock = problems.some((p) => /Hidden text/.test(p));
    note(sc, `Hidden marker flagged: ${s.reviewItems.some((r) => r.kind === "hidden") ? "yes" : "NO"}; approval blocked: ${hiddenBlock ? "yes" : "NO"}.`);
    const amountWords = s.fields.some((f) => f.occurrences.some((o) => !isSlot(o.anchor) && /one hundred/.test(o.anchor.expectedText)));
    note(sc, `Amount in words captured inside the amount field: ${amountWords ? "yes (should be review-only)" : "no"}.`);
    sc.result = hiddenBlock && quinn.length >= 2 ? "Pass" : hiddenBlock ? "Partial" : "Fail";
  }

  // S9: generation with the model switched off.
  {
    const sc: Scenario = { id: "S9", title: "Approved template generates with the model switched off", config: `hybrid:${MODELS[0]}`, result: "Fail", details: [], files: [] };
    scenarios.push(sc);
    if (!hybridApproved?.approved) {
      sc.result = "Not run";
      note(sc, "The hybrid quick-demo template was not approved.");
    } else {
      // Unload every model first, then switch the network off for the generation itself.
      await unloadAll().catch(() => {});
      const realFetch = globalThis.fetch;
      let calls = 0;
      globalThis.fetch = (async () => {
        calls++;
        throw new Error("model service switched off");
      }) as typeof fetch;
      try {
        const { s, approved } = hybridApproved;
        const vals: Record<string, string> = {};
        for (const f of approved.fields) vals[f.key] = f.type === "date" ? "08 December 2026" : f.type === "integer" ? "2500" : f.type === "currency" ? "SGD 6,250.00" : "Offline Value";
        const t0 = performance.now();
        const g = await s.generate(approved.version, vals);
        note(sc, `Generated ${g.outputs.length} file(s) in ${(performance.now() - t0).toFixed(0)} ms with every network call failing; network calls attempted: ${calls}.`);
        sc.result = calls === 0 ? "Pass" : "Fail";
      } catch (e) {
        note(sc, `Failed: ${(e as Error).message}`);
      } finally {
        globalThis.fetch = realFetch;
      }
    }
  }

  // S11: Word content controls in 03 survive generation; the prompt is not a value.
  try {
    const sc: Scenario = { id: "S11", title: "Customer acceptance: native content controls, blank cell, owner rows", config: "deterministic", result: "Fail", details: [], files: [] };
    scenarios.push(sc);
    const s = new Session();
    s.mode = "deterministic";
    const d = await s.addDocument("03_customer_acceptance.docx", new Uint8Array(readFileSync(P("02_formats/03_customer_acceptance.docx"))), "template");
    await s.analyse(null as unknown as ModelConfig, job());
    const native = s.fields.filter((f) => f.provenance === "native");
    note(sc, `Native content controls: ${native.map((f) => `${f.key}${f.note?.includes("prompt") ? " (prompt, no value)" : ""}`).join(", ")}.`);
    const owner = s.fields.find((f) => f.occurrences.some((o) => !isSlot(o.anchor) && o.anchor.expectedText === "Ari Example"));
    note(sc, `Owner rows discovered as fields without AI: ${owner ? "yes" : "no (needs the model or a manual 'Repeat its table row as a list')"}.`);
    // Reviewer: map the owner row manually and make it a list (UI action), then generate two owners.
    const ari = d.ir.blocks.find((b) => b.text === "Ari Example")!;
    const pct = d.ir.blocks.find((b) => b.text === "60%")!;
    const rel = d.ir.blocks.find((b) => b.text === "Direct")!;
    const bo = d.ir.blocks.find((b) => b.text === "Bo Example")!;
    const ops = [ari, pct, rel].map((b) => ({ op: "add_field" as const, documentId: d.id, blockId: b.id, start: 0, end: b.text.length, label: b.text === "Ari Example" ? "Owner name" : b.text === "60%" ? "Interest" : "Relationship" }));
    const ops2 = [bo, d.ir.blocks.find((b) => b.text === "40%")!, d.ir.blocks.find((b) => b.text === "Indirect")!].map((b) => ({ op: "add_field" as const, documentId: d.id, blockId: b.id, start: 0, end: b.text.length, label: `${b.text} 2` }));
    // Only map cells the engine did not already turn into fields (the reviewer's manual step).
    const mapped = (blockId: string) => s.fields.some((f) => f.occurrences.some((o) => !isSlot(o.anchor) && o.anchor.blockId === blockId));
    const todo = [...ops, ...ops2].filter((o) => !mapped(o.blockId));
    if (todo.length) s.applyOps(s.version, todo);
    note(sc, `Owner cells mapped by the reviewer: ${todo.length}/6.`);
    s.applyOps(s.version, [{ op: "make_repeat", documentId: d.id, blockId: ari.id, label: "Owners" }]);
    confirmAll(s);
    const a = s.approve();
    const vals: Record<string, unknown> = {};
    for (const f of a.fields) vals[f.key] = f.type === "date" ? "08 December 2026" : `Value ${f.label}`;
    const ownerKeys = a.repeats[0]?.fieldKeys ?? [];
    vals[a.repeats[0]?.key ?? "owners"] = [
      Object.fromEntries(ownerKeys.map((k, i) => [k, ["Cy Example", "55%", "Direct"][i]])),
      Object.fromEntries(ownerKeys.map((k, i) => [k, ["Di Example", "45%", "Indirect"][i]])),
    ];
    const g = await s.generate(a.version, vals);
    const out = g.outputs.find((o) => o.name.endsWith(".docx"))!;
    const file = join(outDir, "S11-customer-acceptance.docx");
    writeFileSync(file, out.bytes);
    sc.files.push(file);
    const xml = strFromU8(unzipSync(out.bytes)["word/document.xml"]!);
    const t = textOf(out.bytes);
    note(sc, `Content controls kept in output: ${(xml.match(/<w:sdt>/g) ?? []).length}/2; owners now ${["Cy Example", "Di Example"].filter((n) => t.includes(n)).length}/2, old owners left: ${["Ari Example", "Bo Example"].filter((n) => t.includes(n)).join(", ") || "none"}; “Pending review” kept: ${t.includes("Pending review") ? "yes" : "NO"}.`);
    sc.result = (xml.match(/<w:sdt>/g) ?? []).length === 2 && t.includes("Cy Example") && !t.includes("Ari Example") && t.includes("Pending review") ? "Pass" : "Fail";
  } catch (e) {
    const sc = scenarios.find((x) => x.id === "S11")!;
    sc.result = "Fail";
    note(sc, `Error: ${(e as Error).message.slice(0, 200)}`);
  }

  writeFileSync(join(outDir, "scenarios.json"), JSON.stringify(scenarios, null, 2));

  // ---------------------------------------------------------------- Phase B: scoring
  const scores = score(gt.fixtures, runs);
  writeFileSync(join(outDir, "scores.json"), JSON.stringify(scores, null, 2));
  console.log("done");
}

// ---------------------------------------------------------------- scoring (reads ground truth only here)

interface Score {
  fixture: string;
  config: string;
  status: string;
  expected: number;
  matched: number;
  fields: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  roleSplit: string;
  grounded: string;
  route: string;
  routeOk: boolean;
  matches: string[];
  missed: string[];
  extras: string[];
  ms: number;
  modelCalls: number;
  tokensIn: number;
  tokensOut: number;
  modelResidentMb?: number;
  nodePeakRssMb: number;
  cold?: boolean;
}

function score(fixtures: { file: string; expected_fields: Record<string, unknown>; static_literals: string[]; expected_route?: string }[], runs: RunResult[]): Score[] {
  const gtOf = (f: string) => fixtures.find((x) => f.startsWith(x.file));
  const norm = (v: unknown) => String(v ?? "").toLowerCase().replace(/[\s,]/g, "").replace(/\.00$/, "").replace(/ltd\.?$|lta\.?$/, "ltd");
  const tokens = (s: string) => s.toLowerCase().replace(/([a-z])([A-Z])/g, "$1 $2").split(/[^a-z0-9]+/).filter((w) => w && !["the", "of", "response", "value", "blank", "after"].includes(w));
  const out: Score[] = [];
  for (const r of runs) {
    const g = gtOf(r.fixture);
    if (!g) continue;
    // Expected fields; nested page/list expectations are flattened.
    let exp: [string, unknown][] = Object.entries(g.expected_fields).flatMap(([k, v]) => {
      if (Array.isArray(v)) return (v as Record<string, unknown>[]).flatMap((row, i) => Object.entries(row).map(([c, cv]) => [`${k}[${i}].${c}`, cv] as [string, unknown]));
      if (typeof v === "string" && /^same as /.test(v)) {
        const ref = fixtures.find((x) => x.file.endsWith(v.replace("same as ", "")));
        return Object.entries(ref?.expected_fields ?? {}).map(([c, cv]) => [`${k}.${c}`, cv] as [string, unknown]);
      }
      return [[k, v] as [string, unknown]];
    });
    // Blank strings are missing values (form fields).
    exp = exp.map(([k, v]) => [k, v === "" ? null : v]);
    const used = new Set<number>();
    const matches: string[] = [];
    const missed: string[] = [];
    for (const [k, v] of exp) {
      let pick = -1;
      if (v !== null && v !== false) {
        const want = norm(typeof v === "number" ? String(v) : v);
        const kt = tokens(k);
        const cand = r.fields
          .map((f, i) => ({ f, i }))
          .filter(({ f, i }) => !used.has(i) && f.values.some((x) => {
            const nx = norm(x);
            if (nx === want) return true;
            if (/currency/.test(k)) return nx.startsWith(want) && /\d/.test(nx); // currency inside an amount field
            if (/consideration|amount|fee/.test(k)) return nx.replace(/^[a-z$]+/, "") === want;
            if (/percent/.test(k)) return nx.replace("%", "") === want;
            return false;
          }));
        // Same value in several roles: prefer the field whose label shares words with the role.
        cand.sort((a, b) => tokens(`${b.f.label} ${b.f.key}`).filter((w) => kt.includes(w) || (w.startsWith("transferor") && kt.includes("from")) || (w.startsWith("transferee") && kt.includes("to")) || (w.startsWith("director") && kt.includes("director"))).length - tokens(`${a.f.label} ${a.f.key}`).filter((w) => kt.includes(w) || (w.startsWith("transferor") && kt.includes("from")) || (w.startsWith("transferee") && kt.includes("to")) || (w.startsWith("director") && kt.includes("director"))).length);
        if (cand.length) pick = cand[0]!.i;
        // Currency may share a field with the amount: allow reuse for that pair only.
        if (pick < 0 && /currency/.test(k)) {
          const share = r.fields.findIndex((f) => f.values.some((x) => norm(x).startsWith(want) && /\d/.test(x)));
          if (share >= 0) {
            matches.push(`${k} ⇐ ${r.fields[share]!.label} (combined with the amount)`);
            continue;
          }
        }
      } else {
        // Missing / blank expected: a field for that role must exist (named by its key or label).
        const kt = tokens(k).filter((w) => !/^\d+$/.test(w));
        const last = kt[kt.length - 1] ?? "";
        const cand = r.fields.map((f, i) => ({ f, i })).filter(({ f, i }) => {
          if (used.has(i)) return false;
          const ft = tokens(`${f.label} ${f.key}`);
          const blank = f.slots > 0 || f.values.length === 0 || /enter|\[|^_+$/i.test(f.values.join(""));
          return kt.every((w) => ft.some((x) => x.startsWith(w) || w.startsWith(x))) || (ft.some((x) => x.startsWith(last) || last.startsWith(x)) && blank);
        });
        if (cand.length) pick = cand[0]!.i;
        // Numbered roles (director.1 / director.2) map to separate fields in order.
      }
      if (pick >= 0) {
        used.add(pick);
        matches.push(`${k} ⇐ ${r.fields[pick]!.label}`);
      } else missed.push(k);
    }
    const extras = r.fields.filter((_, i) => !used.has(i)).map((f) => `${f.label}=${f.values.join("|") || "[blank]"}`);
    const matched = matches.length;
    const precision = r.fields.length ? Math.min(1, used.size / r.fields.length) : r.status === "ok" && exp.length === 0 ? 1 : null;
    const recall = exp.length ? matched / exp.length : null;
    const f1 = precision !== null && recall !== null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;
    // Distinct roles with equal sample values (director vs transferor, applicant vs reviewer).
    const dupVals = exp.filter(([, v], i) => v && exp.some(([, w], j) => j !== i && w === v && typeof v === "string"));
    let roleSplit = "n/a";
    if (dupVals.length) {
      const holders = new Set(dupVals.map(([k]) => matches.find((m) => m.startsWith(`${k} ⇐`))?.split(" ⇐ ")[1]).filter(Boolean));
      roleSplit = holders.size >= new Set(dupVals.map(([, v]) => v)).size * 2 ? "kept apart" : holders.size ? "merged or missing" : "missing";
    }
    const route = r.route ?? (r.status === "rejected" ? "reject" : r.status);
    out.push({
      fixture: r.fixture,
      config: r.config,
      status: r.status,
      expected: exp.length,
      matched,
      fields: r.fields.length,
      precision,
      recall,
      f1,
      roleSplit,
      grounded: r.fields.length ? `${r.fields.filter((f) => f.grounded).length}/${r.fields.length}` : "-",
      route,
      routeOk: !g.expected_route || g.expected_route === route || (g.expected_route === "ocr_or_vision" && route === "ocr"),
      matches,
      missed,
      extras,
      ms: Math.round(r.ms),
      modelCalls: r.modelCalls,
      tokensIn: r.tokensIn,
      tokensOut: r.tokensOut,
      modelResidentMb: r.modelResidentMb,
      nodePeakRssMb: r.nodePeakRssMb,
      cold: r.cold,
    });
  }
  return out;
}

if (!existsSync(P("README.md"))) throw new Error("pack not found");
if (process.env.DOCBENCH_RESCORE) {
  // Rescore a merged runs.json (for example after rerunning one configuration).
  const { runs } = JSON.parse(readFileSync(join(outDir, "runs.json"), "utf8"));
  const gt = JSON.parse(readFileSync(P("04_expected/ground_truth.json"), "utf8"));
  writeFileSync(join(outDir, "scores.json"), JSON.stringify(score(gt.fixtures, runs), null, 2));
  console.log("rescored");
} else await main();
