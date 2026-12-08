/*
 * evidence.ts — where a retrieved value came from (pure, no I/O).
 *
 * Every observation can carry a small, self-contained excerpt so the reviewer can
 * click a value and see it in context without the source file being re-opened:
 * a passage of a Word or PDF document (with its page), a worksheet window with the
 * cell highlighted, or a CSV row. Excerpts are short by design: never a whole document.
 */
import type { DocumentIR } from "./docx.ts";

export interface Evidence {
  /** Passage evidence: text before, the value as written, text after (one paragraph or line). */
  before?: string;
  match?: string;
  after?: string;
  /** The neighbouring paragraphs or lines, for orientation. */
  prev?: string;
  next?: string;
  /** PDF page (1-based). */
  page?: number;
  /** Table cell position in a Word table, when the value sits in one. */
  table?: { t: number; r: number; c: number };
  /** Worksheet evidence. */
  sheet?: string;
  cell?: string;
  grid?: Grid;
  /** The value was read by OCR with this confidence (0..1). */
  ocrConfidence?: number;
}

export interface Grid {
  /** Column labels for the window (A, B, C…). */
  cols: string[];
  /** Rows of the window; `n` is the worksheet row number. */
  rows: { n: number; cells: string[] }[];
  /** Position of the highlighted cell inside the window, if any. */
  hit?: { row: number; col: number };
}

const cut = (s: string, n: number, fromEnd = false) => (s.length <= n ? s : fromEnd ? `…${s.slice(s.length - n)}` : `${s.slice(0, n)}…`);

/** Excerpt of a passage in a parsed Word/PDF document around [start, end). */
export function textEvidence(ir: DocumentIR, blockId: string, start?: number, end?: number): Evidence | undefined {
  const i = ir.blocks.findIndex((b) => b.id === blockId);
  if (i < 0) return undefined;
  const b = ir.blocks[i]!;
  const ev: Evidence = {};
  const text = b.text ?? "";
  if (start !== undefined && end !== undefined && end > start && end <= text.length) {
    ev.before = cut(text.slice(0, start), 110, true);
    ev.match = cut(text.slice(start, end), 200);
    ev.after = cut(text.slice(end), 110);
  } else if (b.kind === "blank_slot") {
    ev.before = cut(b.label ?? "", 160);
  } else {
    ev.match = cut(text, 240);
  }
  const prev = ir.blocks[i - 1];
  const next = ir.blocks[i + 1];
  if (prev?.text) ev.prev = cut(prev.text, 140, true);
  if (next?.text) ev.next = cut(next.text, 140);
  if (b.pdf) ev.page = b.pdf.page;
  if (b.table) ev.table = b.table;
  if (b.ocr) ev.ocrConfidence = b.ocr.confidence;
  return ev;
}

/** Letters for a 0-based column index (0 → A, 26 → AA). */
export function colLetters(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** 0-based column index of letters (A → 0). */
export function colIndex(letters: string): number {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** "B7" → { col: 1, row: 7 }; null if not a plain cell reference. */
export function parseCell(ref: string): { col: number; row: number } | null {
  const m = /^([A-Za-z]{1,3})(\d{1,7})$/.exec(ref.trim());
  return m ? { col: colIndex(m[1]!), row: Number(m[2]) } : null;
}

/**
 * A window of a worksheet around a cell: up to `rowsAround` rows above/below and
 * `colsAround` columns either side, each cell clipped. `get(row, col)` returns the
 * display text (row 1-based, col 0-based).
 */
export function gridWindow(get: (row: number, col: number) => string, maxRow: number, maxCol: number, hit: { row: number; col: number }, rowsAround = 3, colsAround = 3): Grid {
  const top = Math.max(1, hit.row - rowsAround);
  const bottom = Math.min(maxRow, hit.row + rowsAround);
  const left = Math.max(0, hit.col - colsAround);
  const right = Math.min(maxCol, hit.col + colsAround);
  const cols = Array.from({ length: right - left + 1 }, (_, k) => colLetters(left + k));
  const rows = [];
  for (let r = top; r <= bottom; r++) rows.push({ n: r, cells: cols.map((_, k) => cut(get(r, left + k), 40)) });
  return { cols, rows, hit: { row: hit.row - top, col: hit.col - left } };
}
