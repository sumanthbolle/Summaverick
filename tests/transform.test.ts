/* Summaverick Transform core: dataset, structured sources, mapping, operators, binding. No model. */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyDataOps,
  applyOperation,
  bindValues,
  buildDataset,
  csvSource,
  dataProblems,
  fromDiscovery,
  jsonSource,
  mapHash,
  normKey,
  resolveMap,
  schemaFingerprint,
  TransformError,
  type Dataset,
} from "../services/document-intelligence/src/transform.ts";
import { Session } from "../services/document-intelligence/src/workspace.ts";
import { analyseDocx } from "../services/document-intelligence/src/docx.ts";
import { analysePdf } from "../services/document-intelligence/src/pdf.ts";
import { discover } from "../services/document-intelligence/src/discovery.ts";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DB = (p: string) => new Uint8Array(readFileSync(resolve(root, "services/document-intelligence/fixtures/docbench", p)));

async function approvedResolution() {
  const s = new Session();
  s.mode = "deterministic";
  await s.addDocument("01_resolution_blank.docx", DB("01_demo/01_resolution_blank.docx"), "template");
  await s.analyse(null as never, { id: "j", stage: "parsing", detail: "", done: false, startedAt: 0, controller: new AbortController(), timings: {} });
  for (const f of s.fields) {
    const fixed = f.occurrences.some((o) => !("blankSlotId" in o.anchor) && o.anchor.expectedText.includes("01 January 2020"));
    s.applyOps(s.version, [{ op: "update", fieldId: f.id, status: fixed ? "fixed" : "confirmed" }]);
  }
  const a = s.approve();
  return { s, a, template: { id: "tpl_res", version: 1, fields: a.fields, repeats: a.repeats } };
}

describe("virtual dataset", () => {
  it("retrieves typed values with evidence from a Word source, without a model", async () => {
    const ir = analyseDocx(DB("01_demo/01_resolution_example_A.docx"), "A.docx", "att1");
    const r = await discover(ir, null, () => {}, undefined, "deterministic");
    const ds = buildDataset([fromDiscovery("att1", "A.docx", r.fields)]);
    const company = ds.fields.find((f) => f.value === "Fable Quay Demo Pte. Ltd.")!;
    expect(company.observations[0]).toMatchObject({ attachmentId: "att1", fileName: "A.docx" });
    expect(company.observations[0]!.location).toMatch(/^document:p\d+\[\d+:\d+\]$/);
    // Same name, different roles: separate fields.
    expect(ds.fields.filter((f) => f.value === "Mira Example").length).toBeGreaterThanOrEqual(2);
  });

  it("keeps conflicting observations and refuses to confirm until a person chooses", async () => {
    const a = await discover(analyseDocx(DB("01_demo/01_resolution_example_A.docx"), "A.docx", "a"), null, () => {}, undefined, "deterministic");
    const b = await discover(await analysePdf(DB("03_edge_cases/08_conflicting_support.pdf"), "s.pdf", "b"), null, () => {}, undefined, "deterministic");
    // Align the shares field names as a reviewer would see them (same key in both sources).
    const ra = fromDiscovery("a", "A.docx", a.fields).fields.map((f) => (f.value === "999" ? { ...f, key: "shares" } : f));
    const rb = fromDiscovery("b", "s.pdf", b.fields).fields.map((f) => (f.value === "1,009" ? { ...f, key: "shares" } : f));
    const ds = buildDataset([{ attachmentId: "a", fileName: "A.docx", fields: ra }, { attachmentId: "b", fileName: "s.pdf", fields: rb }]);
    const shares = ds.fields.find((f) => f.key === "shares")!;
    expect(shares.status).toBe("conflict");
    expect(shares.value).toBeNull();
    expect(shares.observations.map((o) => o.text)).toEqual(["999", "1,009"]);
    expect(dataProblems(ds).join(" ")).toMatch(/disagree/);
    expect(() => applyDataOps(ds, ds.revision, [{ op: "confirm", fieldId: shares.id }])).toThrow(/Choose/);
    const next = applyDataOps(ds, ds.revision, [{ op: "choose", fieldId: shares.id, observationIndex: 0 }]);
    expect(next.fields.find((f) => f.key === "shares")).toMatchObject({ value: "999", provenance: "resolved_conflict", status: "confirmed" });
    expect(next.revision).toBe(ds.revision + 1);
    expect(() => applyDataOps(next, ds.revision, [{ op: "ignore", fieldId: shares.id }])).toThrow(/changed/);
  });

  it("reads CSV and JSON sources; several CSV rows become one list", () => {
    const one = csvSource("c1", "deal.csv", 'company.name,transfer.quantity,notes\n"Amber & Finch Demo Pte. Ltd.",2500,"said ""hi"""\n');
    expect(one.fields.map((f) => [f.key, f.value])).toEqual([["company.name", "Amber & Finch Demo Pte. Ltd."], ["transfer.quantity", "2500"], ["notes", 'said "hi"']]);
    const many = csvSource("c2", "directors.csv", "name,date\nJon Example,2026-12-08\nAda Example,2026-12-08\n");
    expect(many.fields[0]!.rows).toHaveLength(2);
    const j = jsonSource("j1", "x.json", JSON.stringify({ company: { name: "A" }, owners: [{ name: "Ari", pct: 60 }], missing: null }));
    expect(j.fields.map((f) => f.key)).toEqual(["company.name", "owners", "missing"]);
    expect(j.fields.find((f) => f.key === "missing")!.value).toBeNull();
    expect(() => jsonSource("j2", "bad.json", "{")).toThrow(/not valid JSON/);
  });
});

describe("mapping and transforms", () => {
  const values = JSON.parse(readFileSync(resolve(root, "services/document-intelligence/fixtures/docbench/04_expected/new_transaction_values.json"), "utf8"));

  it("maps a structured source to a template by exact keys and generates without a model", async () => {
    const { s, template } = await approvedResolution();
    const ds = buildDataset([jsonSource("j", "deal.json", JSON.stringify(values))]);
    const { map, drift } = resolveMap(ds, template, null);
    expect(drift).toEqual([]);
    expect(map.fieldMaps.filter((m) => m.status === "approved").length).toBe(template.fields.length);
    const bound = bindValues(ds, map, template);
    expect(bound.missing).toEqual([]);
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls++; throw new Error("off"); }) as typeof fetch;
    try {
      const g = await s.generate(s.approved!.version, bound.values);
      const text = analyseDocx(g.outputs.find((o) => o.name.endsWith(".docx"))!.bytes, "o.docx", "o").blocks.map((b) => b.text).join("\n");
      expect(text).toContain("Company: Amber & Finch Demo Pte. Ltd.");
      expect(text).toContain("from Leah Example to Quartz Harbour Demo Ltd.");
      expect(text).toContain("Jon Example");
      expect(text).toContain("dated 01 January 2020");
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("reuses an approved map on a second application and flags schema drift", async () => {
    const { template } = await approvedResolution();
    const ds1 = buildDataset([jsonSource("j", "a.json", JSON.stringify(values))]);
    const saved = resolveMap(ds1, template, null).map;
    const ds2 = buildDataset([jsonSource("j", "b.json", JSON.stringify({ ...values, "company.name": "Other Co" }))]);
    const again = resolveMap(ds2, template, saved);
    expect(again.drift).toEqual([]);
    expect(again.map.fieldMaps.every((m) => m.provenance === "saved_map" && m.status === "approved")).toBe(true);
    expect(mapHash(again.map)).toBe(mapHash(saved));
    const changed = { ...values } as Record<string, unknown>;
    delete changed["transfer.to"];
    const ds3 = buildDataset([jsonSource("j", "c.json", JSON.stringify({ ...changed, recipient: "X" }))]);
    const drifted = resolveMap(ds3, template, saved);
    expect(drifted.drift.join(" ")).toMatch(/different shape/);
    expect(drifted.map.fieldMaps.find((m) => m.target === "transfer.to")!.status).not.toBe("approved");
  });

  it("never auto-approves fuzzy matches", async () => {
    const { template } = await approvedResolution();
    const ds = buildDataset([jsonSource("j", "x.json", JSON.stringify({ "Company legal name": "A", "Registration": "B" }))]);
    const { map } = resolveMap(ds, template, null);
    const company = map.fieldMaps.find((m) => m.target === "company.name")!;
    expect(company.status).toBe("suggested");
    expect(bindValues(ds, map, template).pending).toContain(template.fields.find((f) => f.key === "company.name")!.label);
  });

  it("applies only the declared operators", () => {
    expect(applyOperation("parse_integer", ["2,500"])).toBe("2500");
    expect(applyOperation("currency_format", ["6250"], { currency: "SGD" })).toBe("SGD 6,250.00");
    expect(applyOperation("date_format", ["2026-12-08"], { format: "DD MMMM YYYY" })).toBe("08 December 2026");
    expect(applyOperation("concat", ["Leah", null, "Example"], { separator: " " })).toBe("Leah Example");
    expect(() => applyOperation("eval" as never, ["1+1"])).toThrow(TransformError);
    expect(() => applyOperation("parse_integer", ["two"])).toThrow(/whole number/);
  });

  it("fingerprints the dataset's shape, not its values", () => {
    const a: Dataset = buildDataset([jsonSource("j", "a.json", JSON.stringify({ x: "1", y: "a" }))]);
    const b: Dataset = buildDataset([jsonSource("j", "b.json", JSON.stringify({ x: "2", y: "b" }))]);
    expect(schemaFingerprint(a)).toBe(schemaFingerprint(b));
  });
});

describe("retrieval keeps model-found values", () => {
  it("does not drop a value because the suggestion lists no observed values", () => {
    const r = fromDiscovery("a", "A.docx", [
      { key: "transferor_name", label: "Transferor", type: "text", group: "x", observedValues: [], required: true, provenance: "model", note: null, occurrences: [{ documentId: "a", anchor: { blockId: "document:p5", start: 0, end: 12, expectedText: "Mira Example" } }] },
      { key: "customer.name", label: "customer.name", type: "text", group: "x", observedValues: [], required: true, provenance: "native", note: "prompt", occurrences: [{ documentId: "a", anchor: { blockId: "document:p2", start: 0, end: 18, expectedText: "Enter company name" } }] },
    ]);
    expect(r.fields.map((f) => f.value)).toEqual(["Mira Example", null]);
  });
});

describe("canonical aliases", () => {
  it("maps a differently-named source to the template field via a firm alias", async () => {
    const { template } = await approvedResolution();
    const company = template.fields.find((f) => /company/.test(f.key) && /name/.test(f.key))!;
    const ds = buildDataset([jsonSource("j", "x.json", JSON.stringify({ "entity name": "Acme Holdings Pte. Ltd." }))]);
    // Without an alias, "entity name" does not reach the company-name field.
    const bare = resolveMap(ds, template, null);
    expect(bare.map.fieldMaps.find((m) => m.target === company.key)?.status).not.toBe("approved");
    // With a learned alias it is suggested (a human still approves).
    const withAlias = resolveMap(ds, template, null, { [normKey(company.key)]: ["entity_name"] });
    const fm = withAlias.map.fieldMaps.find((m) => m.target === company.key);
    expect(fm?.sources).toEqual(["entity_name"]);
    expect(fm?.provenance).toBe("alias");
    expect(fm?.status).toBe("suggested");
  });
});
