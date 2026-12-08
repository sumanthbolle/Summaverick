/*
 * residual.ts — blocking residual-value check (pure, no I/O).
 *
 * A template is built from a real, completed document. After the mapped places are
 * rewritten, the example values can still sit elsewhere in the text (a sentence that
 * names the old shareholder again, a footer, a comment). Such a leftover is historical
 * customer information and must never reach a final document unnoticed.
 *
 * findResiduals() scans a generated Word file for the template's example values and
 * returns every one that is still present and is not one of the new values.
 */
import { createHash } from "node:crypto";
import { strFromU8, unzipSync } from "fflate";
import { isSlot } from "./docx.ts";
import type { Field } from "./workspace.ts";

export interface Residual {
  /** Stable id (hash of template + value); safe to store, carries no customer text. */
  id: string;
  /** The field(s) whose example value this was. Several fields share one value when a person holds two roles (transferor and director). */
  fieldKey: string;
  fieldLabel: string;
  fieldKeys: string[];
  /** Where in the file (e.g. word/document.xml). */
  part: string;
  /** The leftover example value. Shown to the signed-in reviewer only. */
  value: string;
  /** A short passage around it (at most ~160 characters). */
  context: string;
  /** How many times it appears. */
  count: number;
}

const decode = (s: string) =>
  s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");

/** Readable text of the Word parts that print on the page. Runs join without a gap, so a name split across runs still matches. */
function partTexts(bytes: Uint8Array): { part: string; text: string }[] {
  const entries = unzipSync(bytes);
  return Object.keys(entries)
    .filter((n) => /^word\/(document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/.test(n))
    .map((n) => ({
      part: n,
      text: decode(
        strFromU8(entries[n]!)
          .replace(/<w:(?:tab|br|cr)\b[^>]*\/>/g, " ")
          .replace(/<\/w:p>/g, " ")
          .replace(/<[^>]+>/g, ""),
      ),
    }));
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const fold = (s: string) => squash(s).toLowerCase();

/** Hash that identifies one finding without storing the value. */
export function residualId(templateKey: string, value: string): string {
  return createHash("sha256").update(`${templateKey}|${fold(value)}`).digest("hex").slice(0, 16);
}

/** All strings in the bound values (scalars and list cells), folded for comparison. */
function newValues(values: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const v of Object.values(values)) {
    if (typeof v === "string" || typeof v === "number") out.push(fold(String(v)));
    else if (Array.isArray(v)) for (const row of v) for (const c of Object.values((row ?? {}) as Record<string, unknown>)) if (c !== null && c !== undefined) out.push(fold(String(c)));
  }
  return out.filter(Boolean);
}

/** An example worth scanning for: long enough to be identifying, not a bare small number. */
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** The value as a whole token: "999" must not match inside "1999", nor a name inside a longer word. */
const tokenRe = (needle: string) => new RegExp(`(?<![\\p{L}\\p{N}.,])${escapeRe(needle)}(?![\\p{L}\\p{N}])`, "giu");
const scannable = (v: string) => {
  const t = squash(v);
  if (t.length < 4 && !/\d{3}/.test(t)) return false;
  if (/^\d{1,2}$/.test(t)) return false;
  if (/^(yes|no|true|false|none|n\/a)$/i.test(t)) return false;
  return true;
};

export function exampleValues(fields: Field[]): { fieldKey: string; fieldLabel: string; fieldKeys: string[]; value: string }[] {
  // One entry per distinct value: a name that is both transferor and director is one leftover with two roles.
  const byValue = new Map<string, { fieldKey: string; fieldLabel: string; fieldKeys: string[]; value: string; labels: string[] }>();
  for (const f of fields) {
    for (const o of f.occurrences) {
      if (isSlot(o.anchor)) continue;
      const v = squash(o.anchor.expectedText);
      if (!scannable(v)) continue;
      const k = fold(v);
      const have = byValue.get(k);
      if (!have) byValue.set(k, { fieldKey: f.key, fieldLabel: f.label, fieldKeys: [f.key], value: v, labels: [f.label] });
      else if (!have.fieldKeys.includes(f.key)) {
        have.fieldKeys.push(f.key);
        have.labels.push(f.label);
        have.fieldLabel = have.labels.join(" / ");
      }
    }
  }
  return [...byValue.values()].map(({ labels: _l, ...rest }) => rest);
}

/**
 * Scans a generated .docx for the template's example values. A value is NOT a residual
 * when it is also one of the new values (the same customer, unchanged) or is contained
 * in one (the new value legitimately includes it).
 */
export function findResiduals(templateKey: string, output: Uint8Array, fields: Field[], bound: Record<string, unknown>): Residual[] {
  const fresh = newValues(bound);
  const parts = partTexts(output);
  const found: Residual[] = [];
  for (const ex of exampleValues(fields)) {
    const needle = fold(ex.value);
    if (fresh.some((n) => n === needle || n.includes(needle))) continue;
    let count = 0;
    let firstPart = "";
    let context = "";
    const re = tokenRe(needle);
    for (const p of parts) {
      const hay = squash(p.text);
      for (const m of hay.matchAll(re)) {
        count++;
        if (!firstPart) {
          firstPart = p.part;
          const at = m.index ?? 0;
          const from = Math.max(0, at - 60);
          context = `${from > 0 ? "…" : ""}${hay.slice(from, Math.min(hay.length, at + needle.length + 60))}${at + needle.length + 60 < hay.length ? "…" : ""}`;
        }
      }
    }
    if (count) found.push({ id: residualId(templateKey, ex.value), fieldKey: ex.fieldKey, fieldLabel: ex.fieldLabel, fieldKeys: ex.fieldKeys, part: firstPart, value: ex.value, context, count });
  }
  return found;
}
