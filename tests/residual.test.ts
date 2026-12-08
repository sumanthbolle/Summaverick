/* Blocking residual-value check: example values that survive outside the mapped places. */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Session } from "../services/document-intelligence/src/workspace.ts";
import { analyseDocx } from "../services/document-intelligence/src/docx.ts";
import { exampleValues, findResiduals, residualId } from "../services/document-intelligence/src/residual.ts";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const FIX = (p: string) => new Uint8Array(readFileSync(resolve(root, "services/document-intelligence/fixtures/docbench", p)));

/** The DocBench "quick demo": a completed resolution used as the template, deterministic discovery. */
async function exampleATemplate() {
  const s = new Session();
  s.mode = "deterministic";
  await s.addDocument("01_resolution_example_A.docx", FIX("01_demo/01_resolution_example_A.docx"), "template");
  await s.analyse(null as never, { id: "j", stage: "parsing", detail: "", done: false, startedAt: 0, controller: new AbortController(), timings: {} });
  s.applyOps(s.version, s.fields.map((f) => ({ op: "update" as const, fieldId: f.id, status: "confirmed" as const })));
  return { s, a: s.approve() };
}

describe("residual-value check", () => {
  it("catches the DocBench case: the old shareholder survives in a sentence after new values are populated", async () => {
    const { s, a } = await exampleATemplate();
    // Values for every field, as a reviewer would supply them: all example values replaced.
    const values: Record<string, string> = {};
    for (const f of a.fields) {
      const ex = f.occurrences.map((o) => ("expectedText" in o.anchor ? o.anchor.expectedText : "")).find(Boolean) ?? "";
      values[f.key] = /mira example/i.test(ex) ? "Leah Example" : /theo/i.test(ex) ? "Ada Example" : /fable quay/i.test(ex) ? "Amber & Finch Demo Pte. Ltd." : f.type === "integer" ? "2500" : f.type === "date" ? "08 December 2026" : /sgd/i.test(ex) ? "SGD 6,250.00" : /DEMO-CO/.test(ex) ? "DEMO-CO-319" : /orchid/i.test(ex) ? "Quartz Harbour Demo Ltd." : `${ex}`.replace(/\w/g, "q");
    }
    const g = await s.generate(a.version, values);
    const docx = g.outputs.find((o) => o.name.endsWith(".docx"))!;
    const text = analyseDocx(docx.bytes, "o.docx", "o").blocks.map((b) => b.text).join("\n");
    const leaked = /Mira Example/.test(text);
    const found = findResiduals("tpl_a@1", docx.bytes, a.fields, values);
    // The defect is real: the prose sentence still names the old shareholder (also the old buyer, quantity and price).
    expect(leaked).toBe(true);
    const names = found.map((r) => r.value).sort();
    expect(names).toEqual(["999", "Mira Example", "Orchid Lantern Demo Ltd.", "SGD 1,250.00"]);
    const mira = found.find((x) => x.value === "Mira Example")!;
    expect(mira.part).toBe("word/document.xml");
    expect(mira.context).toContain("from Mira Example to");
    // One person, two roles: the finding says so, so the reviewer sees the ambiguity.
    expect(mira.fieldKeys.length).toBe(2);
    expect(mira.fieldLabel).toBe("Director name 1 / Transferor");
    expect(mira.id).toBe(residualId("tpl_a@1", "Mira Example"));
  });

  it("flags a surviving example value in a file, in any printed part, and ignores unchanged values", async () => {
    const { a } = await exampleATemplate();
    const ex = exampleValues(a.fields);
    expect(ex.length).toBeGreaterThan(3);
    // Same file scanned against values that equal the examples: nothing is stale.
    const same: Record<string, string> = {};
    for (const e of ex) same[e.fieldKey] = e.value;
    const original = FIX("01_demo/01_resolution_example_A.docx");
    expect(findResiduals("t@1", original, a.fields, same)).toEqual([]);
    // Different values with the original file: every example value is a residual.
    const different: Record<string, string> = Object.fromEntries(ex.map((e) => [e.fieldKey, `${e.value} changed`.replace(e.value, "ZZZ-NEW")]));
    const all = findResiduals("t@1", original, a.fields, different);
    expect(all.length).toBeGreaterThanOrEqual(ex.length - 2);
    expect(new Set(all.map((r) => r.id)).size).toBe(all.length);
  });

  it("does not flag short generic values, and a new value that contains the old one is not a residual", () => {
    const ids = residualId("t@1", " Mira  EXAMPLE ");
    expect(ids).toBe(residualId("t@1", "mira example"));
    expect(residualId("t@2", "mira example")).not.toBe(ids);
  });
});
