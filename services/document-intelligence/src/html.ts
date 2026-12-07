/*
 * html.ts — a print rendition of a generated .docx for PDF output.
 *
 * Covers what corporate secretarial documents use: paragraphs with alignment,
 * indentation and spacing, headings, bold / italic / underline / caps, line
 * breaks and tabs, tables with merged columns and borders, headers and footers
 * (as running text), page size and margins. All document text is escaped; no
 * scripts, links or external resources are emitted. The Word file remains the
 * source of truth; the PDF is a convenience copy.
 */
import { strFromU8, unzipSync } from "fflate";
import { W_NS, parseXml } from "./docx.ts";
import type { Element } from "@xmldom/xmldom";

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const twip = (v: string | null | undefined) => (v && /^-?\d+$/.test(v) ? Number(v) / 20 : null); // points

function kids(el: Element, local?: string): Element[] {
  const out: Element[] = [];
  for (let n = el.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1 && (n as Element).namespaceURI === W_NS && (!local || (n as Element).localName === local)) out.push(n as Element);
  }
  return out;
}
const kid = (el: Element | null | undefined, local: string) => (el ? kids(el, local)[0] ?? null : null);
const attr = (el: Element | null | undefined, name: string) => el?.getAttributeNS(W_NS, name) || el?.getAttribute(`w:${name}`) || null;
const on = (el: Element | null) => !!el && !["0", "false", "off"].includes(attr(el, "val") ?? "");

function runHtml(r: Element): string {
  const pr = kid(r, "rPr");
  if (pr && on(kid(pr, "vanish"))) return "";
  let text = "";
  for (const c of kids(r)) {
    if (c.localName === "t") text += esc(c.textContent ?? "");
    else if (c.localName === "tab") text += '<span class="tab"></span>';
    else if (c.localName === "br") text += attr(c, "type") === "page" ? '<span class="pb"></span>' : "<br>";
    else if (c.localName === "noBreakHyphen") text += "&#8209;";
  }
  if (!text) return "";
  const styles: string[] = [];
  if (pr) {
    if (on(kid(pr, "b"))) styles.push("font-weight:700");
    if (on(kid(pr, "i"))) styles.push("font-style:italic");
    const u = kid(pr, "u");
    if (u && attr(u, "val") !== "none") styles.push("text-decoration:underline");
    if (on(kid(pr, "strike"))) styles.push("text-decoration:line-through");
    if (on(kid(pr, "caps"))) styles.push("text-transform:uppercase");
    if (on(kid(pr, "smallCaps"))) styles.push("font-variant:small-caps");
    const sz = attr(kid(pr, "sz"), "val");
    if (sz && /^\d+$/.test(sz)) styles.push(`font-size:${Number(sz) / 2}pt`);
    const va = attr(kid(pr, "vertAlign"), "val");
    if (va === "superscript") return `<sup>${text}</sup>`;
    if (va === "subscript") return `<sub>${text}</sub>`;
  }
  return styles.length ? `<span style="${styles.join(";")}">${text}</span>` : text;
}

function paragraphHtml(p: Element): string {
  const pr = kid(p, "pPr");
  const styles: string[] = [];
  const jc = attr(kid(pr, "jc"), "val");
  if (jc === "center") styles.push("text-align:center");
  else if (jc === "right" || jc === "end") styles.push("text-align:right");
  else if (jc === "both" || jc === "distribute") styles.push("text-align:justify");
  const ind = kid(pr, "ind");
  const left = twip(attr(ind, "left") ?? attr(ind, "start"));
  const right = twip(attr(ind, "right") ?? attr(ind, "end"));
  const first = twip(attr(ind, "firstLine"));
  const hanging = twip(attr(ind, "hanging"));
  if (left) styles.push(`margin-left:${left}pt`);
  if (right) styles.push(`margin-right:${right}pt`);
  if (first) styles.push(`text-indent:${first}pt`);
  if (hanging) styles.push(`text-indent:-${hanging}pt`);
  const sp = kid(pr, "spacing");
  const before = twip(attr(sp, "before"));
  const after = twip(attr(sp, "after"));
  if (before !== null) styles.push(`margin-top:${before}pt`);
  if (after !== null) styles.push(`margin-bottom:${after}pt`);
  if (kid(pr, "pageBreakBefore")) styles.push("break-before:page");
  const style = attr(kid(pr, "pStyle"), "val") ?? "";
  const level = /^Heading(\d)$/i.exec(style)?.[1] ?? (/^Title$/i.test(style) ? "1" : null);
  const numbered = !!kid(pr, "numPr");
  let inner = "";
  const collect = (el: Element) => {
    for (const c of kids(el)) {
      if (c.localName === "r") inner += runHtml(c);
      else if (["hyperlink", "smartTag", "ins", "fldSimple", "customXml", "sdt", "sdtContent"].includes(c.localName ?? "")) collect(c);
    }
  };
  collect(p);
  const tag = level ? `h${Math.min(4, Number(level))}` : "p";
  const cls = numbered ? ' class="li"' : "";
  return `<${tag}${cls}${styles.length ? ` style="${styles.join(";")}"` : ""}>${inner || "&nbsp;"}</${tag}>`;
}

function tableHtml(tbl: Element): string {
  const rows = kids(tbl, "tr").map((tr) => {
    const cells = kids(tr, "tc").map((tc) => {
      const pr = kid(tc, "tcPr");
      const span = Number(attr(kid(pr, "gridSpan"), "val") ?? "1") || 1;
      const vm = kid(pr, "vMerge");
      if (vm && attr(vm, "val") !== "restart") return "";
      const w = twip(attr(kid(pr, "tcW"), "w"));
      return `<td${span > 1 ? ` colspan="${span}"` : ""}${w ? ` style="width:${w}pt"` : ""}>${blocksHtml(tc)}</td>`;
    });
    return `<tr>${cells.join("")}</tr>`;
  });
  const borders = kid(kid(tbl, "tblPr"), "tblBorders");
  const none = borders && kids(borders).every((b) => attr(b, "val") === "none" || attr(b, "val") === "nil");
  return `<table class="${none ? "plain" : "grid"}">${rows.join("")}</table>`;
}

function blocksHtml(el: Element): string {
  let html = "";
  for (const c of kids(el)) {
    if (c.localName === "p") html += paragraphHtml(c);
    else if (c.localName === "tbl") html += tableHtml(c);
    else if (c.localName === "sdt") {
      const content = kid(c, "sdtContent");
      if (content) html += blocksHtml(content);
    }
  }
  return html;
}

export function docxToHtml(bytes: Uint8Array, title: string): string {
  const entries = unzipSync(bytes);
  const doc = parseXml(strFromU8(entries["word/document.xml"]!), "word/document.xml");
  const body = kid(doc.documentElement!, "body")!;
  const sect = kid(body, "sectPr");
  const pg = kid(sect, "pgSz");
  const mar = kid(sect, "pgMar");
  const w = twip(attr(pg, "w")) ?? 595;
  const h = twip(attr(pg, "h")) ?? 842;
  const m = (k: string, d: number) => twip(attr(mar, k)) ?? d;
  const part = (name: string) => {
    const keys = Object.keys(entries).filter((k) => new RegExp(`^word/${name}\\d*\\.xml$`).test(k)).sort();
    const first = keys[0];
    if (!first) return "";
    const d = parseXml(strFromU8(entries[first]!), first);
    return blocksHtml(d.documentElement!);
  };
  const header = part("header");
  const footer = part("footer");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
@page { size: ${w}pt ${h}pt; margin: ${m("top", 72)}pt ${m("right", 72)}pt ${m("bottom", 72)}pt ${m("left", 72)}pt; }
html { -webkit-print-color-adjust: exact; }
body { font-family: "Times New Roman", Times, serif; font-size: 11pt; line-height: 1.35; color: #000; margin: 0; }
p, h1, h2, h3, h4 { margin: 0 0 6pt; }
h1 { font-size: 16pt; } h2 { font-size: 14pt; } h3 { font-size: 12pt; } h4 { font-size: 11pt; }
.li { padding-left: 18pt; }
.tab { display: inline-block; width: 36pt; }
.pb { display: block; break-after: page; }
table { border-collapse: collapse; width: 100%; margin: 4pt 0 8pt; }
table.grid td { border: 0.75pt solid #000; }
td { padding: 3pt 5pt; vertical-align: top; }
td p { margin: 0; }
.running { color: #333; font-size: 9pt; }
</style></head><body>${header ? `<div class="running">${header}</div>` : ""}${blocksHtml(body)}${footer ? `<div class="running">${footer}</div>` : ""}</body></html>`;
}
