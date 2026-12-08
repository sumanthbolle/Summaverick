/*
 * xlsx.ts — native Excel (.xlsx) source adapter (pure, no I/O).
 *
 * Reads a workbook without a spreadsheet engine: worksheets, shared strings, date
 * styles and cached formula results come straight from the package XML. Each value
 * keeps its cell reference (Sheet1!B7) and a small window of the sheet around it, so a
 * reviewer can click a retrieved value and see the exact cell.
 *
 * Layouts handled per worksheet:
 *   - records  : a header row followed by several data rows → one list field
 *   - one row  : a header row and a single data row         → one field per column
 *   - pairs    : two columns, label then value              → one field per label
 * Titles and notes above the header, blank rows and trailing blank columns are skipped.
 *
 * Safety: macro-enabled and password-protected workbooks are refused, the package is
 * size- and ratio-limited, DTDs are rejected, external links are never followed, and
 * formulas are never evaluated (the cached result is read).
 */
import { strFromU8, unzipSync } from "fflate";
import type { Document, Element, Node } from "@xmldom/xmldom";
import { DocError, LIMITS, parseXml } from "./docx.ts";
import { colIndex, colLetters, gridWindow, type Evidence } from "./evidence.ts";
import type { SourceResult } from "./transform.ts";

export const XLSX_LIMITS = { maxRows: 5000, maxCols: 60, maxCells: 150_000, maxSheets: 30 };

export type SheetLayout = "records" | "one_row" | "pairs" | "empty";

export interface SheetSummary {
  name: string;
  hidden: boolean;
  layout: SheetLayout;
  /** Data rows (records) or labelled values (pairs) found. */
  rows: number;
  cols: number;
  selected: boolean;
}

interface Cell {
  text: string;
  ref: string;
}

interface Sheet {
  name: string;
  hidden: boolean;
  rows: Map<number, Map<number, Cell>>;
  maxRow: number;
  maxCol: number;
}

const WORKSHEET = /\/worksheet$/;

/** Built-in number formats that display a date or time. */
const BUILTIN_DATE_FMT = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);
const looksLikeDateFormat = (code: string) => {
  const c = code.replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "").replace(/\\./g, "");
  return /[dmyhs]/i.test(c) && !/^(general|@)$/i.test(c.trim()) && /(d|y|h|s)/i.test(c);
};

function attr(el: Element, name: string): string {
  return el.getAttribute(name) ?? "";
}

function all(root: Element | Document, local: string): Element[] {
  const out: Element[] = [];
  const walk = (n: Node) => {
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (c.nodeType !== 1) continue;
      if ((c as Element).localName === local) out.push(c as Element);
      walk(c);
    }
  };
  walk(root);
  return out;
}

function kids(el: Element, local: string): Element[] {
  const out: Element[] = [];
  for (let c = el.firstChild; c; c = c.nextSibling) if (c.nodeType === 1 && (c as Element).localName === local) out.push(c as Element);
  return out;
}

/** Text of a string item or inline string: all <t> descendants (rich text runs join), phonetic text skipped. */
function stringItem(si: Element): string {
  let out = "";
  const walk = (n: Node) => {
    for (let c = n.firstChild; c; c = c.nextSibling) {
      if (c.nodeType !== 1) continue;
      const e = c as Element;
      if (e.localName === "rPh" || e.localName === "phoneticPr") continue;
      if (e.localName === "t") out += e.textContent ?? "";
      else walk(e);
    }
  };
  walk(si);
  return out;
}

function excelDate(serial: number, date1904: boolean): string | null {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return null;
  const whole = Math.floor(serial);
  // 1900 system counts a phantom 29 Feb 1900; day 60 is that day.
  const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const days = !date1904 && whole < 61 ? whole + (whole === 0 ? 0 : 1) : whole;
  const ms = base + days * 86_400_000;
  const d = new Date(ms);
  const iso = d.toISOString();
  const frac = serial - whole;
  if (frac > 0.0001) {
    const secs = Math.round(frac * 86_400);
    const hh = String(Math.floor(secs / 3600) % 24).padStart(2, "0");
    const mm = String(Math.floor((secs % 3600) / 60)).padStart(2, "0");
    return whole === 0 ? `${hh}:${mm}` : `${iso.slice(0, 10)} ${hh}:${mm}`;
  }
  return iso.slice(0, 10);
}

const numText = (v: string): string => {
  const n = Number(v);
  if (!Number.isFinite(n)) return v;
  if (Number.isInteger(n)) return String(n);
  // Remove binary noise (0.1+0.2) without losing real decimals.
  return String(Number(n.toPrecision(12)));
};

export interface Workbook {
  sheets: Sheet[];
  date1904: boolean;
}

/** Opens and validates the package, then reads every worksheet into cells. */
export function readWorkbook(bytes: Uint8Array, fileName: string): Workbook {
  if (!bytes.length) throw new DocError("empty", "The file is empty.");
  if (bytes.length > LIMITS.maxFileBytes) throw new DocError("too_large", "The file is larger than 10 MiB.");
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) throw new DocError("encrypted_or_legacy", "This is a password-protected workbook or a legacy .xls file. Save it as an unprotected .xlsx and try again.");
  if (!(bytes[0] === 0x50 && bytes[1] === 0x4b)) throw new DocError("not_xlsx", "This is not an Excel .xlsx file (its contents do not match the extension).");
  if (!/\.xlsx$/i.test(fileName)) throw new DocError("bad_extension", "Only .xlsx workbooks are accepted (macro-enabled .xlsm is not).");
  let total = 0;
  let count = 0;
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes, {
      filter(file) {
        if (++count > LIMITS.maxEntries) throw new DocError("too_many_entries", "The workbook package has too many parts.");
        if (file.name.includes("..") || file.name.startsWith("/") || file.name.includes("\\")) throw new DocError("unsafe_path", "The workbook package contains an unsafe path.");
        total += file.originalSize;
        if (total > LIMITS.maxDecompressedBytes) throw new DocError("too_large_expanded", "The workbook expands beyond 60 MiB.");
        if (file.size > 0 && file.originalSize / file.size > LIMITS.maxRatio) throw new DocError("compression_ratio", "The workbook package is compressed suspiciously far.");
        return true;
      },
    });
  } catch (e) {
    if (e instanceof DocError) throw e;
    throw new DocError("corrupt", "The file could not be opened as an Excel workbook (it may be damaged).");
  }
  const names = Object.keys(entries);
  if (!entries["[Content_Types].xml"] || !entries["xl/workbook.xml"]) throw new DocError("corrupt", "The file is not a complete Excel workbook.");
  if (/macroEnabled|vbaProject/i.test(strFromU8(entries["[Content_Types].xml"]!)) || names.some((n) => /vbaProject\.bin$/i.test(n))) throw new DocError("macros", "Workbooks with macros are not accepted.");
  if (names.some((n) => /^xl\/(embeddings|activeX)\//i.test(n))) throw new DocError("embedded_objects", "Workbooks with embedded files or objects are not accepted.");

  const wb = parseXml(strFromU8(entries["xl/workbook.xml"]!), "xl/workbook.xml");
  const date1904 = all(wb, "workbookPr").some((e) => /^(1|true)$/i.test(attr(e, "date1904")));
  const relsXml = entries["xl/_rels/workbook.xml.rels"];
  if (!relsXml) throw new DocError("corrupt", "The workbook has no relationships part.");
  const rels = new Map(all(parseXml(strFromU8(relsXml), "workbook.xml.rels"), "Relationship").filter((r) => WORKSHEET.test(attr(r, "Type"))).map((r) => [attr(r, "Id"), attr(r, "Target")]));

  // Shared strings.
  const shared: string[] = [];
  if (entries["xl/sharedStrings.xml"]) for (const si of all(parseXml(strFromU8(entries["xl/sharedStrings.xml"]!), "sharedStrings.xml"), "si")) shared.push(stringItem(si));

  // Which cell formats are dates.
  const dateXf = new Set<number>();
  if (entries["xl/styles.xml"]) {
    const st = parseXml(strFromU8(entries["xl/styles.xml"]!), "styles.xml");
    const custom = new Map<number, string>(all(st, "numFmt").map((e) => [Number(attr(e, "numFmtId")), attr(e, "formatCode")]));
    const xfs = all(st, "cellXfs")[0];
    if (xfs) kids(xfs, "xf").forEach((xf, i) => {
      const id = Number(attr(xf, "numFmtId"));
      if (BUILTIN_DATE_FMT.has(id) || (custom.has(id) && looksLikeDateFormat(custom.get(id)!))) dateXf.add(i);
    });
  }

  const sheets: Sheet[] = [];
  const declared = all(wb, "sheet").slice(0, XLSX_LIMITS.maxSheets);
  let cells = 0;
  for (const sh of declared) {
    const rid = sh.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id") || attr(sh, "r:id");
    const target = rels.get(rid);
    if (!target) continue;
    const path = target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`;
    const data = entries[path];
    if (!data) continue;
    const doc = parseXml(strFromU8(data), path);
    const rows = new Map<number, Map<number, Cell>>();
    let maxRow = 0;
    let maxCol = 0;
    const sheetName = attr(sh, "name");
    for (const c of all(doc, "c")) {
      const ref = attr(c, "r");
      const m = /^([A-Z]{1,3})(\d{1,7})$/.exec(ref);
      if (!m) continue;
      const row = Number(m[2]);
      const col = colIndex(m[1]!);
      if (row > XLSX_LIMITS.maxRows || col >= XLSX_LIMITS.maxCols) continue;
      if (++cells > XLSX_LIMITS.maxCells) throw new DocError("too_many_cells", "The workbook has too many cells to read safely.");
      const t = attr(c, "t");
      const vEl = kids(c, "v")[0];
      const v = vEl?.textContent ?? "";
      let text = "";
      if (t === "s") text = shared[Number(v)] ?? "";
      else if (t === "inlineStr") text = kids(c, "is").map(stringItem).join("");
      else if (t === "str") text = v;
      else if (t === "b") text = v === "1" ? "true" : "false";
      else if (t === "e") text = "";
      else if (v !== "") {
        const style = Number(attr(c, "s") || 0);
        text = dateXf.has(style) ? (excelDate(Number(v), date1904) ?? numText(v)) : numText(v);
      }
      text = text.replace(/ /g, " ").trim();
      if (!text) continue;
      if (!rows.has(row)) rows.set(row, new Map());
      rows.get(row)!.set(col, { text, ref: `${colLetters(col)}${row}` });
      if (row > maxRow) maxRow = row;
      if (col > maxCol) maxCol = col;
    }
    sheets.push({ name: sheetName, hidden: /^(hidden|veryHidden)$/.test(attr(sh, "state")), rows, maxRow, maxCol });
    void sheetName;
  }
  if (!sheets.length) throw new DocError("corrupt", "The workbook has no readable worksheets.");
  return { sheets, date1904 };
}

const isNumeric = (s: string) => /^-?[\d,]+(\.\d+)?%?$/.test(s) || /^\d{4}-\d{2}-\d{2}$/.test(s);

interface Table {
  layout: SheetLayout;
  headerRow: number;
  headers: { col: number; label: string }[];
  dataRows: number[];
}

type Kind = "number" | "date" | "id" | "word";
const kindOf = (t: string): Kind => (/^\d{4}-\d{2}-\d{2}$/.test(t) ? "date" : isNumeric(t) ? "number" : /\d/.test(t) && /[A-Za-z]/.test(t) && !/\s/.test(t) ? "id" : "word");

/** Finds the header row and data rows of a worksheet. `force` overrides the guess between a table and label/value pairs. */
function detect(sh: Sheet, force?: SheetLayout): Table {
  const rowNums = [...sh.rows.keys()].sort((a, b) => a - b);
  if (!rowNums.length) return { layout: "empty", headerRow: 0, headers: [], dataRows: [] };
  const textual = (r: number) => [...(sh.rows.get(r)?.values() ?? [])].filter((c) => !isNumeric(c.text)).length;
  const width = (r: number) => sh.rows.get(r)?.size ?? 0;
  // Header: the first of the leading rows that is mostly text, at least two wide, and followed by data.
  const widest = Math.max(...rowNums.slice(0, 40).map(width));
  let header = 0;
  for (let i = 0; i < Math.min(rowNums.length - 1, 25); i++) {
    const r = rowNums[i]!;
    const w = width(r);
    const next = width(rowNums[i + 1]!);
    if (w >= 2 && textual(r) >= Math.ceil(w * 0.7) && next >= 1 && w >= Math.ceil(widest * 0.6)) {
      header = r;
      break;
    }
  }
  // Two-column label/value sheet: no multi-column header, most rows are label + value.
  const pairRows = rowNums.filter((r) => width(r) === 2 && !isNumeric([...sh.rows.get(r)!.values()][0]!.text));
  // A two-column sheet is a table ("Name | Role") or label/value pairs ("Company | Northwind"). The values of a
  // table's second column look alike below the header; the values of a label/value sheet mix text, numbers and ids.
  const secondKinds = new Set(pairRows.slice(1).map((r) => kindOf([...sh.rows.get(r)!.entries()].sort((a, b) => a[0] - b[0])[1]![1].text)));
  const labelled = pairRows.some((r) => [...sh.rows.get(r)!.values()][0]!.text.endsWith(":"));
  const looksLikePairs = widest <= 2 && pairRows.length >= Math.ceil(rowNums.length * 0.6) && (labelled || pairRows.length === 1 || (pairRows.length >= 3 && secondKinds.size >= 2));
  if (force === "pairs" ? pairRows.length >= 1 : force ? false : (!header && pairRows.length >= 1) || (header !== 0 && looksLikePairs)) {
    return { layout: "pairs", headerRow: 0, headers: [], dataRows: pairRows };
  }
  if (!header) return { layout: "empty", headerRow: 0, headers: [], dataRows: [] };
  const hdrCells = [...sh.rows.get(header)!.entries()].sort((a, b) => a[0] - b[0]);
  const seen = new Map<string, number>();
  const headers = hdrCells.map(([col, c]) => {
    const base = c.text.replace(/\s+/g, " ");
    const n = (seen.get(base.toLowerCase()) ?? 0) + 1;
    seen.set(base.toLowerCase(), n);
    return { col, label: n > 1 ? `${base} ${n}` : base };
  });
  const dataRows = rowNums.filter((r) => r > header && [...sh.rows.get(r)!.keys()].some((c) => headers.some((h) => h.col === c)));
  return { layout: dataRows.length === 1 ? "one_row" : "records", headerRow: header, headers, dataRows };
}

/** Sheets of a workbook with their detected layout (for the sheet picker). */
export function summariseWorkbook(wb: Workbook, selected?: string[], layouts: Record<string, SheetLayout> = {}): SheetSummary[] {
  return wb.sheets.map((sh) => {
    const t = detect(sh, layouts[sh.name]);
    const on = selected ? selected.includes(sh.name) : !sh.hidden && t.layout !== "empty";
    return { name: sh.name, hidden: sh.hidden, layout: t.layout, rows: t.dataRows.length, cols: t.headers.length || (t.layout === "pairs" ? 2 : 0), selected: on };
  });
}

const display = (sh: Sheet) => (row: number, col: number) => sh.rows.get(row)?.get(col)?.text ?? "";

/**
 * Turns the selected worksheets into a source result. With several sheets selected,
 * keys are prefixed with the sheet name so equally named columns never collide.
 */
export function xlsxSource(attachmentId: string, fileName: string, bytes: Uint8Array, selected?: string[], layouts: Record<string, SheetLayout> = {}): { result: SourceResult; sheets: SheetSummary[] } {
  const wb = readWorkbook(bytes, fileName);
  const sheets = summariseWorkbook(wb, selected, layouts);
  const use = wb.sheets.filter((s) => sheets.find((x) => x.name === s.name)?.selected);
  if (!use.length) throw new DocError("no_sheets", "No worksheet with readable data is selected.");
  const prefix = use.length > 1;
  const fields: SourceResult["fields"] = [];
  for (const sh of use) {
    const t = detect(sh, layouts[sh.name]);
    if (t.layout === "empty") continue;
    const key = (k: string) => (prefix ? `${sh.name}.${k}` : k);
    const label = (k: string) => (prefix ? `${sh.name} · ${k}` : k);
    const get = display(sh);
    const ev = (row: number, col: number): Evidence => ({ sheet: sh.name, cell: `${colLetters(col)}${row}`, grid: gridWindow(get, sh.maxRow, sh.maxCol, { row, col }, 3, 3) });
    if (t.layout === "pairs") {
      for (const r of t.dataRows) {
        const cells = [...sh.rows.get(r)!.entries()].sort((a, b) => a[0] - b[0]);
        const [lab, val] = [cells[0]!, cells[1]!];
        fields.push({ key: key(lab[1].text), label: label(lab[1].text), type: guessType(val[1].text), value: val[1].text, location: `${sh.name}!${val[1].ref}`, method: "structured", context: ev(r, val[0]) });
      }
      continue;
    }
    if (t.layout === "one_row") {
      const r = t.dataRows[0]!;
      for (const h of t.headers) {
        const c = sh.rows.get(r)?.get(h.col);
        fields.push({ key: key(h.label), label: label(h.label), type: guessType(c?.text ?? ""), value: c?.text ?? null, location: `${sh.name}!${c?.ref ?? `${colLetters(h.col)}${r}`}`, method: "structured", context: ev(r, h.col) });
      }
      continue;
    }
    const columns = t.headers.map((h) => h.label);
    const rows = t.dataRows.map((r) => Object.fromEntries(t.headers.map((h) => [h.label, sh.rows.get(r)?.get(h.col)?.text ?? ""])));
    const rowRefs = t.dataRows.map((r) => t.headers.map((h) => `${colLetters(h.col)}${r}`));
    const first = t.dataRows[0]!;
    const last = t.dataRows[t.dataRows.length - 1]!;
    fields.push({
      // A worksheet's records are named after the sheet; only its columns need a prefix elsewhere.
      key: sh.name,
      label: sh.name,
      type: "list",
      value: null,
      location: `${sh.name}!${colLetters(t.headers[0]!.col)}${first}:${colLetters(t.headers[t.headers.length - 1]!.col)}${last}`,
      method: "structured",
      rows,
      columns,
      rowRefs,
      context: { sheet: sh.name, cell: `${colLetters(t.headers[0]!.col)}${t.headerRow}`, grid: gridWindow(get, sh.maxRow, sh.maxCol, { row: t.headerRow, col: t.headers[0]!.col }, 4, 4) },
    });
  }
  if (!fields.length) throw new DocError("no_data", "The selected worksheets hold no readable table or label/value pairs.");
  return { result: { attachmentId, fileName, fields }, sheets };
}

function guessType(v: string): string {
  const t = v.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return "date";
  if (/^(SGD|USD|EUR|GBP|S\$|\$)\s?\d/.test(t)) return "currency";
  if (/^-?\d{1,3}(,\d{3})*$|^-?\d+$/.test(t)) return "integer";
  if (/^-?\d+\.\d+%?$|^\d+%$/.test(t)) return "decimal";
  if (/^(true|false)$/i.test(t)) return "boolean";
  return "string";
}

/** Evidence for a cell reference like "Sheet1!B7" (for re-opening a workbook on demand). */
export function cellEvidence(wb: Workbook, location: string): Evidence | null {
  const m = /^(.+)!([A-Z]{1,3})(\d+)(?::[A-Z]{1,3}\d+)?$/.exec(location);
  if (!m) return null;
  const sh = wb.sheets.find((s) => s.name === m[1]);
  if (!sh) return null;
  const row = Number(m[3]);
  const col = colIndex(m[2]!);
  return { sheet: sh.name, cell: `${m[2]}${row}`, grid: gridWindow(display(sh), sh.maxRow, sh.maxCol, { row, col }, 3, 3) };
}
