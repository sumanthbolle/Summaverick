/*
 * Builds DOCBENCH_RESULTS.md tables from a docbench.ts run (runs.json, scores.json,
 * scenarios.json). Only recorded results are printed; the narrative sections
 * (failures, unsupported capabilities, recommendations) are written by hand in
 * the report and must cite these tables.
 *
 *   node services/document-intelligence/scripts/docbench-report.ts <run-dir> > tables.md
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2]!;
const { meta, invalid, runs } = JSON.parse(readFileSync(join(dir, "runs.json"), "utf8"));
const scores = JSON.parse(readFileSync(join(dir, "scores.json"), "utf8")) as Record<string, any>[];
const scenarios = JSON.parse(readFileSync(join(dir, "scenarios.json"), "utf8")) as Record<string, any>[];
const pct = (v: number | null) => (v === null || v === undefined ? "–" : `${Math.round(v * 100)}%`);
const configs = [...new Set(scores.map((s) => s.config))];
const short = (f: string) => f.split("/").pop()!.replace(/\.(docx|pdf|jpg)$/, "");
const out: string[] = [];
const p = (s = "") => out.push(s);

p("### Environment (recorded)");
p();
p(`- Run: ${meta.date} · Node ${meta.node} · ${meta.platform}`);
p(`- Ollama ${meta.ollama}; models: ${Object.entries(meta.models).map(([m, d]: [string, any]) => `\`${m}\` (${d.parameter_size ?? "?"}, ${d.quantization_level ?? "?"})`).join(", ")}`);
p(`- Parsers: ${meta.parsers}`);
p(`- OCR: ${meta.ocr}`);
p();

p("### Field discovery per fixture and configuration");
p();
p(`| Fixture | ${configs.map((c) => `${c} P / R / F1`).join(" | ")} |`);
p(`|---|${configs.map(() => "---").join("|")}|`);
for (const f of [...new Set(scores.map((s) => s.fixture))].filter((x) => !/warm repeat/.test(x))) {
  const cells = configs.map((c) => {
    const s = scores.find((x) => x.fixture === f && x.config === c);
    if (!s) return "–";
    if (s.status !== "ok") return s.status;
    return `${pct(s.precision)} / ${pct(s.recall)} / ${pct(s.f1)}`;
  });
  p(`| ${short(f)} | ${cells.join(" | ")} |`);
}
p();
p("Micro-averaged over fixtures with expected fields (matched / expected, matched / proposed):");
p();
p("| Configuration | Expected items | Items matched | Fields proposed | Fields correct | Precision | Recall | F1 |");
p("|---|---|---|---|---|---|---|---|");
for (const c of configs) {
  const ss = scores.filter((s) => s.config === c && s.status === "ok" && s.expected > 0 && !/warm repeat/.test(s.fixture));
  const exp = ss.reduce((a, s) => a + s.expected, 0);
  const mat = ss.reduce((a, s) => a + s.matched, 0);
  const pro = ss.reduce((a, s) => a + s.fields, 0);
  // Precision counts proposed fields that matched an expected item (a combined "SGD 1,250.00" field
  // satisfies both currency and amount but is one field).
  const usedFields = ss.reduce((a, s) => a + Math.round((s.precision ?? 0) * s.fields), 0);
  const P = pro ? usedFields / pro : 0;
  const R = exp ? mat / exp : 0;
  p(`| ${c} | ${exp} | ${mat} | ${pro} | ${usedFields} | ${pct(P)} | ${pct(R)} | ${pct(P + R ? (2 * P * R) / (P + R) : 0)} |`);
}
p();

p("### Cost per fixture: latency, model calls, tokens, memory, evidence grounding, route");
p();
p("| Fixture | Configuration | Status | Route | ms | Model calls | Tokens in / out | Ollama-reported model MB¹ | Node peak RSS MB | Grounded | Roles |");
p("|---|---|---|---|---|---|---|---|---|---|---|");
for (const s of scores) {
  p(`| ${short(s.fixture)}${!/warm/.test(s.fixture) && s.cold ? " (cold)" : ""} | ${s.config} | ${s.status} | ${s.route}${s.routeOk ? "" : " ⚠"} | ${s.ms} | ${s.modelCalls} | ${s.tokensIn || 0} / ${s.tokensOut || 0} | ${s.modelResidentMb ?? "–"} | ${s.nodePeakRssMb} | ${s.grounded} | ${s.roleSplit} |`);
}
p();

p("¹ As reported by Ollama `/api/ps`. For gemma4:e4b this under-reports: the llama-server process measured 7,171 MB resident (`ps`); gemma4:26b measured 18,793 MB.");
p();
p("### Invalid file (12_invalid_file.docx)");
p();
p("| Configuration | Status | Model calls | ms | Message |");
p("|---|---|---|---|---|");
for (const r of invalid) p(`| ${r.config} | ${r.status} | ${r.modelCalls} | ${Math.round(r.ms)} | ${String(r.error ?? "").replace(/\|/g, "/")} |`);
p();

p("### Scenarios (end-to-end)");
p();
p("| ID | Scenario | Result |");
p("|---|---|---|");
for (const s of scenarios) p(`| ${s.id} | ${s.title.replace(/\|/g, "/")} | **${s.result}** |`);
p();
for (const s of scenarios) {
  p(`**${s.id} — ${s.title}: ${s.result}**`);
  p();
  for (const d of s.details) p(`- ${d}`);
  for (const f of s.files) p(`- File: \`${f.split("/").slice(-2).join("/")}\``);
  p();
}

p("### Misses and extras per run (for adjudication)");
p();
for (const s of scores.filter((x) => (x.missed.length || x.extras.length) && !/warm/.test(x.fixture))) {
  p(`- **${short(s.fixture)} · ${s.config}** — missed: ${s.missed.join(", ") || "none"}; extra fields: ${s.extras.map((e: string) => `“${e.slice(0, 70)}”`).join(", ") || "none"}`);
}
console.log(out.join("\n"));
