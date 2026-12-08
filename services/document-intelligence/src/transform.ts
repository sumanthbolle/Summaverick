/*
 * transform.ts — the Transform core (pure, no I/O).
 *
 * Virtual Data Engine: source attachments become an application-scoped dataset of
 * typed fields, each with immutable observations (where the value was seen) and a
 * separately confirmed value. Conflicting observations are kept, never resolved
 * silently. Identical values in different roles stay different fields.
 *
 * Transform Engine: a declarative, versioned map binds dataset fields to a target
 * template's fields through a fixed set of operators (no eval). The same map and
 * dataset revision always produce the same target values, with no model involved.
 */
import { createHash } from "node:crypto";
import type { FieldSuggestion } from "./discovery.ts";
import type { DocumentIR } from "./docx.ts";
import { colLetters, gridWindow, textEvidence, type Evidence } from "./evidence.ts";
import type { Field, ApprovedRepeat } from "./workspace.ts";

export type { Evidence } from "./evidence.ts";

// ---------------------------------------------------------------- dataset

export type DataType = "string" | "text" | "date" | "integer" | "decimal" | "currency" | "boolean" | "list";

export interface Observation {
  attachmentId: string;
  fileName: string;
  /** Block / page / cell / CSV row reference; never the whole document. */
  location: string;
  text: string;
  method: "native" | "pattern" | "model" | "comparison" | "structured";
  /** Short excerpt around the value (passage, page, worksheet window) for click-through evidence. */
  context?: Evidence;
}

export type FieldStatus = "observed" | "conflict" | "confirmed" | "edited" | "ignored" | "unresolved";

export interface DatasetField {
  id: string;
  key: string;
  label: string;
  type: DataType;
  /** Current value: null = missing; list fields hold rows. */
  value: string | null | Record<string, string>[];
  status: FieldStatus;
  observations: Observation[];
  /** How the current value was set. */
  provenance: "retrieved" | "manual" | "resolved_conflict";
  /** List columns (for type "list"). */
  columns?: string[];
  /** For list fields read from a worksheet: the cell reference of every value, row by row (parallel to `value`). */
  rowRefs?: string[][];
}

export interface Dataset {
  revision: number;
  fields: DatasetField[];
}

const fid = (key: string, n: number) => `f_${createHash("sha256").update(`${key}#${n}`).digest("hex").slice(0, 10)}`;

export function normKey(s: string): string {
  return s
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, "_");
}

const normValue = (v: string) => v.toLowerCase().replace(/[\s,]/g, "").replace(/\.00$/, "");

function typeOf(t: string): DataType {
  return (["text", "date", "integer", "decimal", "currency", "boolean"] as const).includes(t as never) ? (t as DataType) : t === "multiline" ? "text" : "string";
}

/** One attachment's retrieved fields: discovery output (documents) or structured rows. */
export interface SourceResult {
  attachmentId: string;
  fileName: string;
  fields: { key: string; label: string; type: string; value: string | null; location: string; method: Observation["method"]; rows?: Record<string, string>[]; columns?: string[]; rowRefs?: string[][]; context?: Evidence }[];
}

/** Discovery output → source result (values are the example text the document holds). */
export function fromDiscovery(attachmentId: string, fileName: string, suggestions: FieldSuggestion[], ir?: DocumentIR): SourceResult {
  return {
    attachmentId,
    fileName,
    fields: suggestions.map((s) => {
      const o = s.occurrences[0]!;
      const slot = "blankSlotId" in o.anchor;
      const text = slot ? "" : (o.anchor as { expectedText: string }).expectedText;
      // Placeholders, blanks and prompts are not values.
      // A content control still showing Word's prompt ("Enter company name") holds no value either.
      const prompt = s.provenance === "native" && s.observedValues.length === 0;
      const isPlaceholder = !text || prompt || /^(\[.*\]|\{\{.*\}\}|«.*»|<<.*>>|[_\s./-]{3,}|[xX]{2,12})$/.test(text.trim());
      return {
        key: s.key,
        label: s.label,
        type: s.type,
        value: isPlaceholder ? null : text.trim(),
        location: slot ? (o.anchor as { blankSlotId: string }).blankSlotId : `${(o.anchor as { blockId: string }).blockId}[${(o.anchor as { start: number }).start}:${(o.anchor as { end: number }).end}]`,
        method: s.provenance === "model" ? "model" : s.provenance === "native" ? "native" : s.provenance === "comparison" ? "comparison" : "pattern",
        ...(ir ? { context: textEvidence(ir, slot ? (o.anchor as { blankSlotId: string }).blankSlotId : (o.anchor as { blockId: string }).blockId, slot ? undefined : (o.anchor as { start: number }).start, slot ? undefined : (o.anchor as { end: number }).end) } : {}),
      };
    }),
  };
}

/**
 * Builds a dataset from all source results. Fields with the same key merge their
 * observations; if their values differ the field is a conflict and has no value until
 * a person chooses. Fields with different keys are never merged, even when the values
 * match (the same name can be the transferor and a director).
 */
export function buildDataset(results: SourceResult[], revision = 1): Dataset {
  const byKey = new Map<string, DatasetField>();
  let n = 0;
  for (const r of results) {
    for (const f of r.fields) {
      const key = normKey(f.key) || normKey(f.label) || `field_${++n}`;
      const obs: Observation = { attachmentId: r.attachmentId, fileName: r.fileName, location: f.location, text: f.value ?? "", method: f.method, ...(f.context ? { context: f.context } : {}) };
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          id: fid(key, 0),
          key,
          label: f.label,
          type: f.rows ? "list" : typeOf(f.type),
          value: f.rows ?? f.value,
          status: f.rows || f.value !== null ? "observed" : "unresolved",
          observations: [obs],
          provenance: "retrieved",
          ...(f.columns ? { columns: f.columns } : {}),
          ...(f.rowRefs ? { rowRefs: f.rowRefs } : {}),
        });
        continue;
      }
      existing.observations.push(obs);
      if (f.value === null || existing.type === "list") continue;
      if (existing.value === null) {
        existing.value = f.value;
        existing.status = "observed";
      } else if (typeof existing.value === "string" && normValue(existing.value) !== normValue(f.value)) {
        existing.status = "conflict";
        existing.value = null;
      }
    }
  }
  return { revision, fields: [...byKey.values()] };
}

/** Stable fingerprint of the dataset's shape (keys and types), not its values. */
export function schemaFingerprint(ds: Dataset): string {
  const shape = ds.fields
    .filter((f) => f.status !== "ignored")
    .map((f) => `${f.key}:${f.type}`)
    .sort()
    .join("|");
  return createHash("sha256").update(shape).digest("hex").slice(0, 16);
}

// ---------------------------------------------------------------- structured sources

/** RFC 4180-style CSV (quotes, escaped quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((x) => x.trim())) rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}

function guess(v: string): string {
  const t = v.trim();
  if (/^\d{4}-\d{2}-\d{2}$|^\d{1,2}\s+\p{L}+\s+\d{4}$/u.test(t)) return "date";
  if (/^(SGD|USD|EUR|GBP|S\$|\$)\s?\d/.test(t)) return "currency";
  if (/^-?\d{1,3}(,\d{3})*$|^-?\d+$/.test(t)) return "integer";
  if (/^-?\d+\.\d+%?$|^\d+%$/.test(t)) return "decimal";
  if (/^(true|false|yes|no)$/i.test(t)) return "boolean";
  return "string";
}

/**
 * CSV source: a header row plus one data row gives one field per column; several data
 * rows give a single list field (each row a record), labelled by the file name.
 */
export function csvSource(attachmentId: string, fileName: string, text: string): SourceResult {
  const rows = parseCsv(text);
  if (rows.length < 2) throw new Error("The CSV needs a header row and at least one data row.");
  const head = rows[0]!.map((h, i) => h.trim() || `column_${i + 1}`);
  const data = rows.slice(1);
  const gridAt = (row: number, col: number) => gridWindow((r, c) => (r === 1 ? head[c] : data[r - 2]?.[c]) ?? "", data.length + 1, head.length - 1, { row, col }, 2, 3);
  if (data.length === 1) {
    return { attachmentId, fileName, fields: head.map((h, i) => ({ key: h, label: h, type: guess(data[0]![i] ?? ""), value: (data[0]![i] ?? "").trim() || null, location: `row 2, column ${i + 1}`, method: "structured" as const, context: { cell: `${colLetters(i)}2`, grid: gridAt(2, i) } })) };
  }
  const listKey = fileName.replace(/\.[^.]+$/, "");
  return {
    attachmentId,
    fileName,
    fields: [{ key: listKey, label: listKey.replace(/[_-]+/g, " "), type: "list", value: null, location: `rows 2–${data.length + 1}`, method: "structured", rows: data.map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? "").trim()]))), columns: head, rowRefs: data.map((_, ri) => head.map((__, ci) => `${colLetters(ci)}${ri + 2}`)), context: { grid: gridAt(2, 0) } }],
  };
}

/** JSON source: nested objects flatten to dotted keys; arrays of objects become lists. */
export function jsonSource(attachmentId: string, fileName: string, text: string): SourceResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("The JSON file is not valid JSON.");
  }
  const fields: SourceResult["fields"] = [];
  const walk = (v: unknown, path: string) => {
    if (Array.isArray(v)) {
      if (v.every((x) => x && typeof x === "object" && !Array.isArray(x))) {
        const rows = (v as Record<string, unknown>[]).map((r) => Object.fromEntries(Object.entries(r).map(([k, x]) => [k, x === null || x === undefined ? "" : String(x)])));
        const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
        fields.push({ key: path, label: path.split(".").pop()!.replace(/[_-]+/g, " "), type: "list", value: null, location: path, method: "structured", rows, columns });
      } else fields.push({ key: path, label: path, type: "string", value: v.map(String).join(", "), location: path, method: "structured" });
      return;
    }
    if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, path ? `${path}.${k}` : k);
      return;
    }
    const s = v === null || v === undefined ? null : String(v);
    fields.push({ key: path, label: path.split(".").slice(-2).join(" ").replace(/[_-]+/g, " "), type: s === null ? "string" : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "decimal") : typeof v === "boolean" ? "boolean" : guess(s), value: s, location: path, method: "structured" });
  };
  walk(data, "");
  return { attachmentId, fileName, fields };
}

// ---------------------------------------------------------------- dataset edits

export type DataOp =
  | { op: "set"; fieldId: string; value: string | null | Record<string, string>[] }
  | { op: "confirm"; fieldId: string }
  | { op: "ignore"; fieldId: string }
  | { op: "unresolved"; fieldId: string }
  | { op: "choose"; fieldId: string; observationIndex: number }
  | { op: "add"; label: string; type?: DataType; value: string | null }
  | { op: "rename"; fieldId: string; label: string };

/** Applies reviewer edits. Every accepted batch creates a new revision; edits are manual provenance. */
export function applyDataOps(ds: Dataset, revision: number, ops: DataOp[]): Dataset {
  if (revision !== ds.revision) throw new TransformError("stale", "The information changed since you loaded it. Reload and try again.");
  const next: Dataset = structuredClone(ds);
  const get = (id: string) => {
    const f = next.fields.find((x) => x.id === id);
    if (!f) throw new TransformError("not_found", "No such field.");
    return f;
  };
  for (const o of ops.slice(0, 200)) {
    switch (o.op) {
      case "set": {
        const f = get(o.fieldId);
        if (f.type === "list" && o.value !== null && !Array.isArray(o.value)) throw new TransformError("bad_value", `${f.label} is a list.`);
        f.value = typeof o.value === "string" ? o.value.slice(0, 4000) : o.value;
        f.status = o.value === null ? "unresolved" : "edited";
        f.provenance = "manual";
        break;
      }
      case "confirm": {
        const f = get(o.fieldId);
        if (f.status === "conflict") throw new TransformError("conflict", `Choose a value for ${f.label} first.`);
        f.status = f.value === null ? "unresolved" : "confirmed";
        break;
      }
      case "ignore":
        get(o.fieldId).status = "ignored";
        break;
      case "unresolved": {
        const f = get(o.fieldId);
        f.status = "unresolved";
        f.value = null;
        break;
      }
      case "choose": {
        const f = get(o.fieldId);
        const obs = f.observations[o.observationIndex];
        if (!obs) throw new TransformError("not_found", "No such observation.");
        f.value = obs.text;
        f.status = "confirmed";
        f.provenance = "resolved_conflict";
        break;
      }
      case "add": {
        const key = normKey(o.label);
        if (!key) throw new TransformError("bad_value", "Name the field.");
        if (next.fields.some((x) => x.key === key)) throw new TransformError("exists", `${o.label} already exists.`);
        next.fields.push({ id: fid(key, next.fields.length + 1), key, label: o.label.slice(0, 80), type: o.type ?? "string", value: o.value, status: o.value === null ? "unresolved" : "edited", observations: [], provenance: "manual" });
        break;
      }
      case "rename":
        get(o.fieldId).label = String(o.label).slice(0, 80) || get(o.fieldId).label;
        break;
      default:
        throw new TransformError("bad_op", "Unknown change.");
    }
  }
  next.revision = ds.revision + 1;
  return next;
}

/** Problems that block confirming the dataset. */
export function dataProblems(ds: Dataset): string[] {
  const conflicts = ds.fields.filter((f) => f.status === "conflict");
  return conflicts.map((f) => `${f.label}: the sources disagree (${f.observations.map((o) => `“${o.text}” in ${o.fileName}`).join(" vs ")}). Choose one, edit it, or mark it unresolved.`);
}

// ---------------------------------------------------------------- mapping

export const OPERATIONS = ["copy", "trim", "upper", "lower", "title", "date_format", "parse_integer", "parse_decimal", "currency_format", "concat", "constant", "split_first", "split_last"] as const;
export type Operation = (typeof OPERATIONS)[number];

export interface FieldMap {
  /** Target template field key (or list key for list targets). */
  target: string;
  /** Source dataset field keys (concat uses several; constant uses none). */
  sources: string[];
  operation: Operation;
  params?: { format?: string; currency?: string; separator?: string; value?: string; decimals?: number };
  status: "approved" | "suggested" | "unmapped";
  provenance: "saved_map" | "exact" | "normalised" | "alias" | "fuzzy" | "model" | "manual";
  /** For list targets: target column key -> source column name. */
  columns?: Record<string, string>;
}

export interface TransformMapDef {
  templateId: string;
  templateVersion: number;
  sourceFingerprint: string;
  fieldMaps: FieldMap[];
}

export interface TargetField {
  key: string;
  label: string;
  type: string;
  required: boolean;
  list?: string | null;
}

/** The fields a template needs, from its approved schema (list columns grouped under the list). */
export function targetFields(fields: Field[], repeats: ApprovedRepeat[] = []): { scalars: TargetField[]; lists: { key: string; label: string; columns: TargetField[] }[] } {
  const listOf = new Map(repeats.flatMap((g) => g.fieldKeys.map((k) => [k, g.key] as const)));
  return {
    scalars: fields.filter((f) => !listOf.has(f.key)).map((f) => ({ key: f.key, label: f.label, type: f.type, required: f.required })),
    lists: repeats.map((g) => ({ key: g.key, label: g.label, columns: fields.filter((f) => g.fieldKeys.includes(f.key)).map((f) => ({ key: f.key, label: f.label, type: f.type, required: f.required, list: g.key })) })),
  };
}

// Structurally weak tokens carry no identity on their own; a field is not "the same"
// as another just because both mention "number" or "type". Dropping them stops
// spurious fuzzy matches (e.g. "registration number" vs "number of shares").
const WEAK_TOKENS = new Set(["the", "of", "and", "name", "value", "number", "no", "id", "type", "field", "details"]);
const tokens = (s: string) => new Set(normKey(s).split("_").filter((w) => w.length > 1 && !WEAK_TOKENS.has(w)).map((w) => w.replace(/s$/, "")));
function similarity(a: string, b: string): number {
  const x = tokens(a);
  const y = tokens(b);
  if (!x.size || !y.size) return 0;
  let common = 0;
  for (const w of x) if (y.has(w)) common++;
  return common / Math.max(x.size, y.size);
}

/**
 * Proposes a map. Priority: a saved approved map for this template (when the source shape
 * matches) → exact key → normalised name → tenant aliases → fuzzy (suggested only) → unmapped.
 * Only saved maps and exact/normalised matches come pre-approved; fuzzy ones need a person.
 */
export function resolveMap(
  ds: Dataset,
  template: { id: string; version: number; fields: Field[]; repeats?: ApprovedRepeat[] },
  saved: TransformMapDef | null,
  aliases: Record<string, string[]> = {},
): { map: TransformMapDef; drift: string[] } {
  const fp = schemaFingerprint(ds);
  const usable = ds.fields.filter((f) => f.status !== "ignored");
  const { scalars, lists } = targetFields(template.fields, template.repeats);
  const drift: string[] = [];
  const maps: FieldMap[] = [];
  const savedBy = new Map((saved?.fieldMaps ?? []).map((m) => [m.target, m]));
  if (saved && saved.sourceFingerprint !== fp) drift.push("The source information has a different shape from the one the saved map was approved for. Saved mappings are offered as suggestions; check them.");
  if (saved && saved.templateVersion !== template.version) drift.push(`The saved map was approved for version ${saved.templateVersion} of this template; this is version ${template.version}.`);
  const sourceKeys = new Set(usable.map((f) => f.key));
  // A source value is proposed for at most one target, so one name can't fill
  // transferor, transferor_type and transferor_id all at once.
  const used = new Set<string>();
  const pending: TargetField[] = [];

  for (const t of scalars) {
    const s = savedBy.get(t.key);
    if (s && s.sources.every((k) => sourceKeys.has(k))) {
      maps.push({ ...s, status: saved!.sourceFingerprint === fp && saved!.templateVersion === template.version ? "approved" : "suggested", provenance: "saved_map" });
      s.sources.forEach((k) => used.add(k));
      continue;
    }
    if (s) drift.push(`${t.label}: the saved mapping uses ${s.sources.join(", ")}, which this application does not have.`);
    const exact = usable.find((f) => f.type !== "list" && f.key === normKey(t.key));
    const named = exact ?? usable.find((f) => f.type !== "list" && (normKey(f.label) === normKey(t.label) || f.key === normKey(t.label)));
    const alias = named ? null : usable.find((f) => f.type !== "list" && (aliases[normKey(t.key)] ?? []).map(normKey).includes(f.key));
    if (named || alias) {
      const src = (named ?? alias)!;
      maps.push({ target: t.key, sources: [src.key], operation: opFor(t.type), status: alias ? "suggested" : "approved", provenance: exact ? "exact" : named ? "normalised" : "alias" });
      used.add(src.key);
      continue;
    }
    pending.push(t);
  }
  // Fuzzy fallback: rank every (target, source) candidate, then assign greedily so
  // each source and each target is used once — the strongest pairs win.
  const cands: { t: TargetField; key: string; s: number }[] = [];
  for (const t of pending) {
    for (const f of usable) {
      if (f.type === "list" || used.has(f.key)) continue;
      const s = Math.max(similarity(f.label, t.label), similarity(f.key, t.key));
      if (s >= 0.5) cands.push({ t, key: f.key, s });
    }
  }
  cands.sort((a, b) => b.s - a.s);
  const tookTarget = new Set<string>();
  for (const c of cands) {
    if (tookTarget.has(c.t.key) || used.has(c.key)) continue;
    maps.push({ target: c.t.key, sources: [c.key], operation: opFor(c.t.type), status: "suggested", provenance: "fuzzy" });
    used.add(c.key);
    tookTarget.add(c.t.key);
  }
  for (const t of pending) if (!tookTarget.has(t.key)) maps.push({ target: t.key, sources: [], operation: "copy", status: "unmapped", provenance: "manual" });
  for (const l of lists) {
    const s = savedBy.get(l.key);
    const src = (s && usable.find((f) => f.key === s.sources[0] && f.type === "list")) ?? usable.filter((f) => f.type === "list").sort((a, b) => similarity(b.label, l.label) - similarity(a.label, l.label))[0];
    if (!src) {
      maps.push({ target: l.key, sources: [], operation: "copy", status: "unmapped", provenance: "manual" });
      continue;
    }
    const columns: Record<string, string> = {};
    for (const c of l.columns) {
      const col = (src.columns ?? []).find((x) => normKey(x) === normKey(c.key) || normKey(x) === normKey(c.label)) ?? (src.columns ?? []).sort((a, b) => similarity(b, c.label) - similarity(a, c.label))[0];
      if (col) columns[c.key] = col;
    }
    const exact = l.columns.every((c) => columns[c.key] && (normKey(columns[c.key]!) === normKey(c.key) || normKey(columns[c.key]!) === normKey(c.label)));
    maps.push({ target: l.key, sources: [src.key], operation: "copy", columns, status: s && saved?.sourceFingerprint === fp ? "approved" : exact ? "approved" : "suggested", provenance: s ? "saved_map" : exact ? "exact" : "fuzzy" });
  }
  return { map: { templateId: template.id, templateVersion: template.version, sourceFingerprint: fp, fieldMaps: maps }, drift };
}

function opFor(type: string): Operation {
  return type === "integer" ? "parse_integer" : type === "decimal" ? "parse_decimal" : type === "currency" ? "copy" : "trim";
}

export class TransformError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Applies one declared operation. Unknown operations are rejected; nothing is evaluated. */
export function applyOperation(op: Operation, inputs: (string | null)[], params: FieldMap["params"] = {}): string | null {
  if (!(OPERATIONS as readonly string[]).includes(op)) throw new TransformError("bad_operation", `Unknown operation “${op}”.`);
  const first = inputs[0] ?? null;
  switch (op) {
    case "constant":
      return params.value ?? "";
    case "concat": {
      const parts = inputs.filter((x): x is string => !!x && !!x.trim());
      return parts.length ? parts.join(params.separator ?? " ") : null;
    }
    default:
      if (first === null) return null;
  }
  const v = first!;
  switch (op) {
    case "copy":
      return v;
    case "trim":
      return v.trim();
    case "upper":
      return v.toUpperCase();
    case "lower":
      return v.toLowerCase();
    case "title":
      return v.toLowerCase().replace(/\b\p{L}/gu, (c) => c.toUpperCase());
    case "parse_integer": {
      const n = v.replace(/[,\s]/g, "");
      if (!/^-?\d+$/.test(n)) throw new TransformError("bad_value", `“${v}” is not a whole number.`);
      return n;
    }
    case "parse_decimal": {
      const n = v.replace(/[,\s%]/g, "");
      if (!/^-?\d+(\.\d+)?$/.test(n)) throw new TransformError("bad_value", `“${v}” is not a number.`);
      return /%$/.test(v.trim()) ? `${n}%` : n;
    }
    case "currency_format": {
      const n = Number(v.replace(/[^0-9.-]/g, ""));
      if (!Number.isFinite(n)) throw new TransformError("bad_value", `“${v}” is not an amount.`);
      const code = params.currency ?? (/^[A-Z]{3}/.exec(v.trim())?.[0] ?? "");
      return `${code ? `${code} ` : ""}${n.toLocaleString("en-US", { minimumFractionDigits: params.decimals ?? 2, maximumFractionDigits: params.decimals ?? 2 })}`;
    }
    case "date_format": {
      const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim());
      const dmy = /^(\d{1,2})\s+(\p{L}+)\s+(\d{4})$/u.exec(v.trim());
      let y: number, m: number, d: number;
      if (iso) [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
      else if (dmy && MONTHS.findIndex((x) => x.toLowerCase().startsWith(dmy[2]!.toLowerCase().slice(0, 3))) >= 0) [d, m, y] = [Number(dmy[1]), MONTHS.findIndex((x) => x.toLowerCase().startsWith(dmy[2]!.toLowerCase().slice(0, 3))) + 1, Number(dmy[3])];
      else throw new TransformError("bad_value", `“${v}” is not a recognised date.`);
      const fmt = params.format ?? "D MMMM YYYY";
      return fmt.replace("YYYY", String(y)).replace("MMMM", MONTHS[m - 1]!).replace("MM", String(m).padStart(2, "0")).replace("DD", String(d).padStart(2, "0")).replace(/\bD\b/, String(d));
    }
    case "split_first":
      return v.split(params.separator ?? " ")[0] ?? v;
    case "split_last": {
      const parts = v.split(params.separator ?? " ");
      return parts[parts.length - 1] ?? v;
    }
  }
  return v;
}

/**
 * Binds the dataset to a template through a map. Only approved maps are used; anything
 * else leaves the target empty and reported. Deterministic: same inputs, same outputs.
 */
export function bindValues(ds: Dataset, map: TransformMapDef, template: { fields: Field[]; repeats?: ApprovedRepeat[] }): { values: Record<string, unknown>; missing: string[]; errors: string[]; pending: string[] } {
  const byKey = new Map(ds.fields.filter((f) => f.status !== "ignored").map((f) => [f.key, f]));
  const { scalars, lists } = targetFields(template.fields, template.repeats);
  const values: Record<string, unknown> = {};
  const missing: string[] = [];
  const errors: string[] = [];
  const pending: string[] = [];
  for (const t of scalars) {
    const m = map.fieldMaps.find((x) => x.target === t.key);
    if (!m || m.status !== "approved") {
      if (m?.status === "suggested") pending.push(t.label);
      if (t.required) missing.push(t.label);
      continue;
    }
    const inputs = m.sources.map((k) => {
      const f = byKey.get(k);
      return f && typeof f.value === "string" && f.status !== "conflict" ? f.value : null;
    });
    try {
      const out = applyOperation(m.operation, inputs, m.params);
      if (out === null || out === "") {
        if (t.required) missing.push(t.label);
      } else values[t.key] = out;
    } catch (e) {
      errors.push(`${t.label}: ${(e as Error).message}`);
    }
  }
  for (const l of lists) {
    const m = map.fieldMaps.find((x) => x.target === l.key);
    if (!m || m.status !== "approved") {
      if (m?.status === "suggested") pending.push(l.label);
      missing.push(l.label);
      continue;
    }
    const src = byKey.get(m.sources[0] ?? "");
    const rows = Array.isArray(src?.value) ? src!.value : [];
    if (!rows.length) {
      missing.push(l.label);
      continue;
    }
    values[l.key] = rows.map((r) => Object.fromEntries(l.columns.map((c) => [c.key, r[m.columns?.[c.key] ?? ""] ?? ""])));
  }
  return { values, missing, errors, pending };
}

/** Stable hash of a map definition (binds approvals to the exact map). */
export function mapHash(map: TransformMapDef): string {
  return createHash("sha256").update(JSON.stringify(map.fieldMaps.map((m) => [m.target, m.sources, m.operation, m.params ?? null, m.status, m.columns ?? null]))).digest("hex").slice(0, 16);
}
