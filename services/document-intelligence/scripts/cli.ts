/*
 * Milestone A check from the command line, with the REAL local model:
 *   node services/document-intelligence/scripts/cli.ts <file.docx> <out-dir>
 * Analyses the file, confirms every suggestion whose evidence validated (a CLI
 * stand-in for the reviewer), fills each field with a new fictional value,
 * generates the DOCX, validates it and writes it with a JSON report.
 * Prints only counts, timings and field labels/keys (no document text).
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { Session } from "../src/workspace.ts";
import { modelConfigFromEnv, providerStatus } from "../src/model.ts";

const [file, outDir = "."] = process.argv.slice(2);
if (!file) throw new Error("usage: cli.ts <file.docx> <out-dir>");
const cfg = modelConfigFromEnv();
const status = await providerStatus(cfg);
if (!status.online || !status.installed) throw new Error(`Model offline or not installed: ${JSON.stringify(status)}`);

const s = new Session();
const t0 = Date.now();
await s.addDocument(basename(file), new Uint8Array(readFileSync(file)), "template");
const tParse = Date.now() - t0;
const job = { id: "cli", stage: "parsing" as const, detail: "", done: false, startedAt: Date.now(), controller: new AbortController(), timings: {} as Record<string, number> };
await s.analyse(cfg, job as never);
const doc = [...s.documents.values()][0]!;
const tAnalyse = Date.now() - t0 - tParse;
const fields = s.fields;
// Stand-in reviewer: confirm suggestions in order, mark any that overlap an earlier one "not applicable".
const taken: { doc: string; block: string; start: number; end: number; slot?: string }[] = [];
const clash = (o: (typeof fields)[number]["occurrences"][number]) =>
  taken.some((t) => t.doc === o.documentId && ("blankSlotId" in o.anchor ? t.slot === o.anchor.blankSlotId : t.block === o.anchor.blockId && t.start < o.anchor.end && o.anchor.start < t.end));
const ops = fields.map((f) => {
  if (f.occurrences.some(clash)) return { op: "update" as const, fieldId: f.id, status: "not_applicable" };
  for (const o of f.occurrences) taken.push("blankSlotId" in o.anchor ? { doc: o.documentId, block: "", start: 0, end: 0, slot: o.anchor.blankSlotId } : { doc: o.documentId, block: o.anchor.blockId, start: o.anchor.start, end: o.anchor.end });
  return { op: "update" as const, fieldId: f.id, status: "confirmed" };
});
s.applyOps(s.version, ops);
const approved = s.approve();
const values: Record<string, string> = {};
for (const f of approved.fields) {
  values[f.key] =
    f.type === "date" ? "2027-04-09" :
    f.type === "integer" ? "3200" :
    f.type === "decimal" ? "12.5" :
    f.type === "currency" ? "SGD 61,400.00" :
    f.type === "boolean" ? "Yes" :
    process.env.CLI_SHORT ? ["Alex Tan", "Bo Lim", "Chen Wei", "Dara Ng"][Object.keys(values).length % 4]! : `New ${f.label.slice(0, 30)}`;
}
const t1 = Date.now();
const gen = await s.generate(approved.version, values).catch((e) => (doc.format === "pdf" ? { outputs: [], reports: {}, note: (e as Error).message } : Promise.reject(e)));
const { outputs, reports } = gen;
const tRender = Date.now() - t1;
mkdirSync(outDir, { recursive: true });
for (const o of outputs) writeFileSync(join(outDir, o.name), o.bytes);
writeFileSync(join(outDir, "template-bundle.zip"), approved.templateBundle.bytes);
const report = {
  file: basename(file),
  model: cfg.model,
  blocks: doc.ir.blocks.length,
  documentType: doc.analysis.documentType,
  stats: doc.analysis.stats,
  timingsMs: { parse: tParse, analyse: tAnalyse, render: tRender },
  fields: approved.fields.map((f) => ({ key: f.key, label: f.label, type: f.type, provenance: f.provenance, occurrences: f.occurrences.length })),
  reviewItems: s.reviewItems.map((r) => ({ kind: r.kind, blockId: r.blockId })),
  residualWarnings: approved.residualWarnings.length,
  format: doc.format,
  validation: Object.values(reports)[0] ?? null,
};
writeFileSync(join(outDir, "report.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ...report, fields: report.fields.map((f) => `${f.key} (${f.type}, ${f.provenance}, ${f.occurrences}x)`) }, null, 1));
