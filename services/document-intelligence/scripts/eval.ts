/*
 * Precision / recall of real-model discovery against a hand-labelled gold set:
 *   node services/document-intelligence/scripts/eval.ts gold.json <docs-dir>
 * gold.json: { "<file>": { "gold": [exact values or "[slot]"], "neutral": [...] } }
 * A suggestion matches a gold value when one contains the other and they share at
 * least 60% of the longer length. Neutral values count neither way.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { analyseDocx } from "../src/docx.ts";
import { discover } from "../src/discovery.ts";
import { modelConfigFromEnv } from "../src/model.ts";

const [goldPath, dir] = process.argv.slice(2);
const gold = JSON.parse(readFileSync(goldPath!, "utf8")) as Record<string, { gold: string[]; neutral: string[] }>;
const cfg = modelConfigFromEnv();
const close = (a: string, b: string) => (a.includes(b) || b.includes(a)) && Math.min(a.length, b.length) / Math.max(a.length, b.length) >= 0.6;
let tp = 0, fp = 0, fn = 0, totalMs = 0;
for (const [file, g] of Object.entries(gold)) {
  const ir = analyseDocx(new Uint8Array(readFileSync(join(dir!, file))), file, "eval");
  const t = Date.now();
  const r = await discover(ir, cfg);
  const ms = Date.now() - t;
  totalMs += ms;
  const predicted = r.fields.flatMap((f) => f.occurrences.map((o) => ("blankSlotId" in o.anchor ? "[slot]" : o.anchor.expectedText)));
  const remaining = [...g.gold];
  let ftp = 0, ffp = 0;
  const misses: string[] = [], extras: string[] = [];
  for (const p of predicted) {
    const i = remaining.findIndex((x) => close(x, p));
    if (i >= 0) { remaining.splice(i, 1); ftp++; }
    else if (g.neutral.some((n) => close(n, p)) || g.gold.some((x) => close(x, p))) { /* neutral or repeat */ }
    else { ffp++; extras.push(p); }
  }
  misses.push(...remaining);
  tp += ftp; fp += ffp; fn += remaining.length;
  console.log(`${file}: ${(ms / 1000).toFixed(1)} s · ${r.fields.length} fields · precision ${(ftp / Math.max(1, ftp + ffp) * 100).toFixed(0)}% · recall ${(ftp / g.gold.length * 100).toFixed(0)}%${misses.length ? ` · missed ${JSON.stringify(misses)}` : ""}${extras.length ? ` · extra ${JSON.stringify(extras)}` : ""}`);
}
console.log(`TOTAL precision ${(tp / (tp + fp) * 100).toFixed(1)}% · recall ${(tp / (tp + fn) * 100).toFixed(1)}% · model ${cfg.model} · ${(totalMs / 1000).toFixed(1)} s for ${Object.keys(gold).length} documents`);
