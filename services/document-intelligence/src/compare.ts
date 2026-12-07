/*
 * compare.ts — learn a template from completed examples (no AI).
 *
 * The base document and each example are aligned passage by passage (LCS over
 * blocks, matching passages that are mostly the same words), then word by word
 * inside each aligned pair. Spans of the base that differ between examples are
 * field candidates, with the example values as evidence. Passages present in
 * one document but not another are offered as possible conditional wording.
 * Nothing here decides business meaning: every result goes to review.
 */
import type { Block, DocumentIR } from "./docx.ts";
import type { FieldSuggestion, ReviewItem, FieldType } from "./discovery.ts";
import { safeKey } from "./discovery.ts";

interface Tok {
  t: string;
  s: number;
  e: number;
}

const tokens = (text: string): Tok[] => [...text.matchAll(/[\p{L}\p{N}]+(?:[.,'’/-][\p{L}\p{N}]+)*|[^\s\p{L}\p{N}]/gu)].map((m) => ({ t: m[0], s: m.index!, e: m.index! + m[0].length }));

const norm = (t: string) => t.toLowerCase();

/** Share of words in common (multiset Dice), 0..1. */
function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const ta = tokens(a).map((x) => norm(x.t));
  const tb = tokens(b).map((x) => norm(x.t));
  if (!ta.length || !tb.length) return 0;
  const counts = new Map<string, number>();
  for (const t of ta) counts.set(t, (counts.get(t) ?? 0) + 1);
  let common = 0;
  for (const t of tb) {
    const c = counts.get(t) ?? 0;
    if (c > 0) {
      common++;
      counts.set(t, c - 1);
    }
  }
  return (2 * common) / (ta.length + tb.length);
}

/** LCS alignment of two sequences under a match predicate; returns index pairs. */
function align<T>(a: T[], b: T[], same: (x: T, y: T) => boolean): [number, number][] {
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = same(a[i]!, b[j]!) ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: [number, number][] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (same(a[i]!, b[j]!) && dp[i]![j] === dp[i + 1]![j + 1]! + 1) {
      out.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++;
    else j++;
  }
  return out;
}

interface Diff {
  start: number;
  end: number;
  text: string;
  other: string;
}

/** Word-level differences between two versions of one passage, as spans of `a`. */
function diffSpans(a: string, b: string): Diff[] {
  const ta = tokens(a);
  const tb = tokens(b);
  const pairs = align(ta, tb, (x, y) => x.t === y.t);
  const out: Diff[] = [];
  let pi = 0;
  let pj = 0;
  const flush = (i: number, j: number) => {
    if (i > pi) {
      const start = ta[pi]!.s;
      const end = ta[i - 1]!.e;
      const other = j > pj ? b.slice(tb[pj]!.s, tb[j - 1]!.e) : "";
      const text = a.slice(start, end);
      if (/[\p{L}\p{N}]/u.test(text)) out.push({ start, end, text, other });
    }
  };
  for (const [i, j] of pairs) {
    flush(i, j);
    pi = i + 1;
    pj = j + 1;
  }
  flush(ta.length, tb.length);
  return out;
}

const DATE = /^\d{1,2}(st|nd|rd|th)?\s+\p{L}+,?\s+\d{4}$|^\p{L}+\s+\d{1,2},?\s+\d{4}$|^\d{1,2}[/.-]\d{1,2}[/.-]\d{4}$|^\d{4}-\d{2}-\d{2}$/u;
function inferType(values: string[]): FieldType {
  const v = values.filter((x) => x.trim());
  if (!v.length) return "text";
  if (v.every((x) => DATE.test(x.trim()))) return "date";
  if (v.every((x) => /^(SGD|USD|EUR|GBP|S\$|US\$|\$|£|€)\s?\d/.test(x.trim()))) return "currency";
  if (v.every((x) => /^\d{1,3}(,\d{3})*$|^\d+$/.test(x.trim()))) return "integer";
  if (v.every((x) => /^\d+(\.\d+)?$/.test(x.trim()))) return "decimal";
  return "text";
}

function labelFor(base: DocumentIR, b: Block, start: number): string {
  if (b.table) {
    // The column header names a table value.
    const header = base.blocks.find((x) => x.table && x.part === b.part && x.table.t === b.table!.t && x.table.r === 0 && x.table.c === b.table!.c);
    if (header && header.id !== b.id && header.text.trim()) return header.text.trim().slice(0, 60);
  }
  const before = b.text.slice(0, start).trim().split(/\s+/).slice(-3).join(" ").replace(/[^\p{L}\p{N} ]+/gu, "").trim();
  return before ? `Value after “${before}”` : "Changing value";
}

export interface CompareResult {
  fields: FieldSuggestion[];
  review: ReviewItem[];
  alignedPassages: number;
  changedPassages: number;
}

/**
 * Compares a base document with completed examples of the same document.
 * Fields are spans of the base that differ in at least one example.
 */
export function compareDocuments(base: DocumentIR, examples: DocumentIR[]): CompareResult {
  const usable = (ir: DocumentIR) => ir.blocks.filter((b) => b.kind !== "blank_slot");
  const A = usable(base);
  // spanKey -> suggestion
  const found = new Map<string, { block: Block; d: Diff; others: Set<string> }>();
  const review: ReviewItem[] = [];
  let aligned = 0;
  const changed = new Set<string>();
  for (const ex of examples) {
    const B = usable(ex);
    const pairs = align(A, B, (x, y) => x.part.replace(/^page-/, "p") === y.part.replace(/^page-/, "p") && similarity(x.text, y.text) >= 0.5);
    aligned = Math.max(aligned, pairs.length);
    const matchedA = new Set(pairs.map(([i]) => i));
    for (const [i, j] of pairs) {
      const a = A[i]!;
      const b = B[j]!;
      if (a.text === b.text) continue;
      changed.add(a.id);
      // A table cell holds one value: when it differs, the whole cell is the field.
      const spans = a.table ? [{ start: a.text.length - a.text.trimStart().length, end: a.text.trimEnd().length, text: a.text.trim(), other: b.text.trim() }] : diffSpans(a.text, b.text);
      for (const d of spans) {
        const k = `${a.id}:${d.start}:${d.end}`;
        const e = found.get(k) ?? { block: a, d, others: new Set<string>() };
        e.others.add(d.other);
        found.set(k, e);
      }
    }
    // Wording in the base that an example does not have: possibly conditional.
    A.forEach((a, i) => {
      if (matchedA.has(i) || !a.text.trim() || a.text.trim().length < 12) return;
      if (review.some((r) => r.blockId === a.id && r.kind === "conditional")) return;
      review.push({ documentId: base.documentId, blockId: a.id, kind: "conditional", reason: `This passage is missing from ${ex.fileName}. It may be optional wording; keep it fixed or plan a condition.` });
    });
  }
  // One field per distinct base value (the same example value in several places is one field).
  const byValue = new Map<string, FieldSuggestion>();
  for (const { block, d, others } of found.values()) {
    const values = [d.text, ...others].map((v) => v.trim()).filter(Boolean);
    const label = labelFor(base, block, d.start);
    const key = d.text.trim().toLowerCase();
    const occ = { documentId: base.documentId, anchor: { blockId: block.id, start: d.start, end: d.end, expectedText: d.text } };
    const existing = byValue.get(key);
    if (existing) {
      existing.occurrences.push(occ);
      for (const v of values) if (!existing.observedValues.includes(v)) existing.observedValues.push(v);
      continue;
    }
    byValue.set(key, {
      key: safeKey(label.replace(/^Value after /, ""), "changing_value"),
      label,
      type: inferType(values),
      group: "Compared",
      observedValues: values.slice(0, 6),
      required: true,
      provenance: "comparison",
      note: `Differs between the examples: ${values.slice(0, 3).map((v) => `“${v.slice(0, 40)}”`).join(" / ")}.`,
      occurrences: [occ],
    } as FieldSuggestion);
  }
  return { fields: [...byValue.values()], review, alignedPassages: aligned, changedPassages: changed.size };
}
