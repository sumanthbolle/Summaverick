/* Native Excel source adapter: layouts, provenance, dates, safety. */
import { describe, expect, it } from "vitest";
import { buildDataset } from "../services/document-intelligence/src/transform.ts";
import { readWorkbook, summariseWorkbook, xlsxSource } from "../services/document-intelligence/src/xlsx.ts";
import { makeXlsx } from "./helpers/xlsx-builder.ts";

const people = [
  ["Register of Shareholders — Northwind Example Ltd.", "", ""],
  ["Prepared 2026-12-01", "", ""],
  [],
  ["Name", "Shares", "Acquired"],
  ["Priya Example", 1500, { date: 46000 }],
  ["Jon Example", 2500, { date: 46001 }],
  ["Ada Example", 1000, "2026-01-05"],
];

describe("xlsx source", () => {
  it("finds the header below title rows and reads repeating records with cell-level provenance", () => {
    const { result, sheets } = xlsxSource("a1", "register.xlsx", makeXlsx([{ name: "Register", rows: people, startRow: 1 }]));
    expect(sheets[0]).toMatchObject({ name: "Register", layout: "records", rows: 3, selected: true });
    const list = result.fields[0]!;
    expect(list.type).toBe("list");
    expect(list.columns).toEqual(["Name", "Shares", "Acquired"]);
    expect(list.rows).toHaveLength(3);
    expect(list.rows![0]).toMatchObject({ Name: "Priya Example", Shares: "1500" });
    // Excel date serials come out as ISO dates.
    expect(list.rows![0]!.Acquired).toBe("2025-12-09");
    // Cell references per row, parallel to the values.
    expect(list.rowRefs![0]).toEqual(["A5", "B5", "C5"]);
    expect(list.location).toBe("Register!A5:C7");
    expect(list.context?.grid?.rows.length).toBeGreaterThan(2);
  });

  it("reads a one-row sheet as one field per column, each pointing at its cell", () => {
    const { result } = xlsxSource("a", "deal.xlsx", makeXlsx([{ name: "Deal", rows: [["Company", "Transferor", "Shares", "Consideration"], ["Northwind Example Ltd.", "Priya Example", 1500, "S$6,250"]] }]));
    expect(result.fields.map((f) => [f.key, f.value, f.location])).toEqual([
      ["Company", "Northwind Example Ltd.", "Deal!A2"],
      ["Transferor", "Priya Example", "Deal!B2"],
      ["Shares", "1500", "Deal!C2"],
      ["Consideration", "S$6,250", "Deal!D2"],
    ]);
    const shares = result.fields.find((f) => f.key === "Shares")!;
    expect(shares.type).toBe("integer");
    expect(shares.context).toMatchObject({ sheet: "Deal", cell: "C2" });
    expect(shares.context!.grid!.rows[shares.context!.grid!.hit!.row]!.cells[shares.context!.grid!.hit!.col]).toBe("1500");
  });

  it("reads label/value sheets and keeps the value's cell", () => {
    const { result, sheets } = xlsxSource("a", "kv.xlsx", makeXlsx([{ name: "Summary", rows: [["Company", "Northwind Example Ltd."], ["UEN", "201900000A"], ["Shares", 1500]] }]));
    expect(sheets[0]!.layout).toBe("pairs");
    expect(result.fields.map((f) => [f.key, f.value, f.location])).toEqual([["Company", "Northwind Example Ltd.", "Summary!B1"], ["UEN", "201900000A", "Summary!B2"], ["Shares", "1500", "Summary!B3"]]);
  });

  it("tells a two-column table from label/value pairs, and lets the reviewer override the guess", () => {
    const table = makeXlsx([{ name: "T", rows: [["Name", "Role"], ["Jon Example", "Director"], ["Ada Example", "Director"]] }]);
    expect(xlsxSource("t", "t.xlsx", table).sheets[0]!.layout).toBe("records");
    const kv = makeXlsx([{ name: "K", rows: [["Company", "Northwind Example Ltd."], ["UEN", "201900000A"], ["Shares", 1500]] }]);
    expect(xlsxSource("k", "k.xlsx", kv).sheets[0]!.layout).toBe("pairs");
    expect(xlsxSource("k", "k.xlsx", kv, undefined, { K: "records" }).sheets[0]!.layout).toBe("records");
    expect(xlsxSource("t", "t.xlsx", table, undefined, { T: "pairs" }).result.fields.map((f) => f.key)).toEqual(["Name", "Jon Example", "Ada Example"]);
  });

  it("supports sheet selection, skips hidden sheets by default and prefixes keys across sheets", () => {
    const bytes = makeXlsx([
      { name: "Deal", rows: [["Company", "Shares"], ["Northwind", 1]] },
      { name: "Hidden", hidden: true, rows: [["A", "B"], ["x", "y"]] },
      { name: "Directors", rows: [["Name", "Role"], ["Jon", "Director"], ["Ada", "Director"]] },
    ]);
    const wb = readWorkbook(bytes, "multi.xlsx");
    expect(summariseWorkbook(wb).map((s) => [s.name, s.selected])).toEqual([["Deal", true], ["Hidden", false], ["Directors", true]]);
    const both = xlsxSource("m", "multi.xlsx", bytes);
    expect(both.result.fields.map((f) => f.key)).toEqual(["Deal.Company", "Deal.Shares", "Directors"]);
    const only = xlsxSource("m", "multi.xlsx", bytes, ["Directors"]);
    expect(only.result.fields.map((f) => f.key)).toEqual(["Directors"]);
    expect(() => xlsxSource("m", "multi.xlsx", bytes, ["Nope"])).toThrow(/No worksheet/);
  });

  it("reads shared strings, formulas (cached result) and the 1904 date system", () => {
    const bytes = makeXlsx([{ name: "S", rows: [["Item", "Qty", "Total"], ["Widget", 3, { formula: "B2*2", cached: 6 }], ["Gadget", 4, { formula: "B3*2", cached: 8 }]] }], { sharedStrings: true });
    const f = xlsxSource("s", "s.xlsx", bytes).result.fields[0]!;
    expect(f.rows).toEqual([{ Item: "Widget", Qty: "3", Total: "6" }, { Item: "Gadget", Qty: "4", Total: "8" }]);
    const d = xlsxSource("d", "d.xlsx", makeXlsx([{ name: "D", rows: [["When", "Who"], [{ date: 1000 }, "x"]] }], { date1904: true })).result.fields.find((x) => x.key === "When")!;
    expect(d.value).toBe("1906-09-27");
  });

  it("feeds the virtual dataset: scalar cells and a list with row provenance", () => {
    const { result } = xlsxSource("a1", "register.xlsx", makeXlsx([{ name: "Register", rows: people }]));
    const ds = buildDataset([result]);
    const reg = ds.fields.find((f) => f.type === "list")!;
    expect(reg.rowRefs).toHaveLength(3);
    expect(reg.observations[0]!.location).toBe("Register!A5:C7");
  });

  it("refuses macros, legacy and protected files, wrong extensions and empty workbooks", () => {
    expect(() => readWorkbook(makeXlsx([{ name: "A", rows: [["x", "y"], [1, 2]] }], { macro: true }), "m.xlsx")).toThrow(/macros/);
    expect(() => readWorkbook(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0]), "old.xlsx")).toThrow(/password-protected|legacy/);
    expect(() => readWorkbook(makeXlsx([{ name: "A", rows: [["x", "y"], [1, 2]] }]), "m.xlsm")).toThrow(/xlsx/);
    expect(() => readWorkbook(new Uint8Array([1, 2, 3, 4]), "x.xlsx")).toThrow(/not an Excel/);
    expect(() => xlsxSource("e", "e.xlsx", makeXlsx([{ name: "Empty", rows: [] }]))).toThrow(/No worksheet|no readable/);
  });
});
