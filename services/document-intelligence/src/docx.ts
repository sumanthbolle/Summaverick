/*
 * docx.ts — safe OOXML intake, a layout-aware block model (IR) with stable
 * anchors, and deterministic anchored rendering.
 *
 * The original bytes are never modified: every render starts from them. The
 * model never touches XML; only renderDocx() writes, and only at anchors the
 * user approved. Untouched package parts are carried over unchanged.
 */
import { unzipSync, zipSync, strFromU8, strToU8 } from "fflate";
import { DOMParser, XMLSerializer, type Document, type Element, type Node } from "@xmldom/xmldom";
import { createHash } from "node:crypto";

export const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const XML_NS = "http://www.w3.org/XML/1998/namespace";

export const LIMITS = {
  maxFileBytes: 10 * 1024 * 1024,
  maxDecompressedBytes: 60 * 1024 * 1024,
  maxEntries: 2000,
  maxRatio: 120,
  maxBlocks: 4000,
};

export class DocError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export type BlockKind = "paragraph" | "cell" | "blank_slot";

export interface Block {
  id: string;
  kind: BlockKind;
  part: string;
  text: string;
  /** For table cells: which table, row and column (document order). */
  table?: { t: number; r: number; c: number };
  /** For blank slots: the nearest label text (the left cell or the paragraph before). */
  label?: string;
  style?: string;
  heading?: boolean;
  /** PDF lines: page (1-based), baseline y, font size, and x/width per text span (character offsets). */
  pdf?: { page: number; y: number; size: number; spans: { start: number; end: number; x: number; w: number }[] };
  /** PDF form (AcroForm) field name, for blank slots that are real form fields. */
  pdfField?: string;
  /** PDF form field kind (text field or checkbox). */
  pdfFieldKind?: "text" | "checkbox";
  /** Word content controls in this passage. */
  sdts?: SdtSpan[];
  /** The passage holds hidden (vanished) text: shown here, invisible in Word. */
  hidden?: boolean;
  /** Read by OCR from a raster page: engine confidence 0..1 (check spelling). */
  ocr?: { confidence: number; engine: string };
}

export interface DocumentIR {
  documentId: string;
  fileName: string;
  sha256: string;
  blocks: Block[];
  /** Features that make generation unsafe; analysis still runs. */
  generationBlockers: string[];
  warnings: string[];
  parts: string[];
}

/** A run of text in a paragraph, mapped to the element that holds it. */
interface Segment {
  el: Element | null; // the w:t element; null for tabs/breaks (not editable)
  run: Element | null;
  text: string;
  start: number;
  end: number;
  /** The content control (w:sdt) holding this text, if any. */
  sdt?: Element;
  hidden?: boolean;
}

/** A Word content control inside a passage: its tag/title and where its text sits. */
export interface SdtSpan {
  tag: string;
  alias: string;
  start: number;
  end: number;
  /** The text is Word's placeholder prompt ("Click or tap…", "Enter company name"), not a value. */
  prompt: boolean;
}

const SDT_PROMPT = /^(click or tap|click here|enter |type |select |choose |insert |add )/i;

function sdtProps(sdt: Element): { tag: string; alias: string; showingPlaceholder: boolean } {
  const pr = firstChild(sdt, "sdtPr");
  const val = (local: string) => {
    const e = pr ? firstChild(pr, local) : null;
    return e?.getAttributeNS(W_NS, "val") || e?.getAttribute("w:val") || "";
  };
  return { tag: val("tag"), alias: val("alias"), showingPlaceholder: !!(pr && firstChild(pr, "showingPlcHdr")) };
}

interface ParsedPart {
  path: string;
  doc: Document;
  paragraphs: Map<string, Element>; // blockId -> w:p
}

const TEXT_PARTS = /^word\/(document|header\d*|footer\d*)\.xml$/;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function bytesStartWith(b: Uint8Array, sig: number[]): boolean {
  return sig.every((v, i) => b[i] === v);
}

/** Validates the container and returns its entries. Throws DocError with a user-safe message. */
export function openPackage(bytes: Uint8Array, fileName: string): Record<string, Uint8Array> {
  if (bytes.length === 0) throw new DocError("empty", "The file is empty.");
  if (bytes.length > LIMITS.maxFileBytes) throw new DocError("too_large", "The file is larger than 10 MiB.");
  if (bytesStartWith(bytes, [0xd0, 0xcf, 0x11, 0xe0])) {
    throw new DocError("encrypted_or_legacy", "This is a password-protected document or a legacy .doc file. Save it as an unprotected .docx and try again.");
  }
  if (bytesStartWith(bytes, [0x25, 0x50, 0x44, 0x46])) {
    throw new DocError("pdf_unsupported", "This is a PDF; it is read by the PDF reader (analysis only).");
  }
  if (!bytesStartWith(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    throw new DocError("not_docx", "This is not a Word .docx file (its contents do not match the extension).");
  }
  if (!/\.docx$/i.test(fileName)) throw new DocError("bad_extension", "Only .docx files are accepted (macro-enabled .docm is not).");

  let entries: Record<string, Uint8Array>;
  let total = 0;
  let count = 0;
  try {
    entries = unzipSync(bytes, {
      filter(file) {
        count += 1;
        if (count > LIMITS.maxEntries) throw new DocError("too_many_entries", "The document package has too many parts.");
        if (file.name.includes("..") || file.name.startsWith("/") || file.name.includes("\\")) {
          throw new DocError("unsafe_path", "The document package contains an unsafe path.");
        }
        total += file.originalSize;
        if (total > LIMITS.maxDecompressedBytes) throw new DocError("too_large_expanded", "The document expands beyond 60 MiB.");
        if (file.size > 0 && file.originalSize / file.size > LIMITS.maxRatio) {
          throw new DocError("compression_ratio", "The document package is compressed suspiciously far.");
        }
        return true;
      },
    });
  } catch (e) {
    if (e instanceof DocError) throw e;
    throw new DocError("corrupt", "The file could not be opened as a Word document (it may be damaged).");
  }
  const ct = entries["[Content_Types].xml"];
  if (!ct || !entries["word/document.xml"]) throw new DocError("corrupt", "The file is not a complete Word document.");
  const ctText = strFromU8(ct);
  if (/macroEnabled|vbaProject/i.test(ctText) || Object.keys(entries).some((n) => /vbaProject\.bin$/i.test(n))) {
    throw new DocError("macros", "Documents with macros are not accepted.");
  }
  if (Object.keys(entries).some((n) => /^word\/embeddings\//i.test(n))) {
    throw new DocError("embedded_objects", "Documents with embedded files or objects are not accepted.");
  }
  if (Object.keys(entries).some((n) => /_xmlsignatures\//i.test(n))) {
    throw new DocError("signed", "Digitally signed documents cannot be turned into templates. Use an unsigned copy.");
  }
  return entries;
}

/** Hardened parse: no DTDs or entity declarations, ever. */
export function parseXml(text: string, path: string): Document {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new DocError("unsafe_xml", `Unsafe XML in ${path}.`);
  let failed = false;
  const doc = new DOMParser({
    onError: (level: string) => {
      if (level === "error" || level === "fatalError") failed = true;
    },
  }).parseFromString(text, "text/xml") as unknown as Document;
  if (failed || !doc.documentElement) throw new DocError("corrupt_xml", `Damaged XML in ${path}.`);
  return doc;
}

function relsFor(entries: Record<string, Uint8Array>, part: string): string | null {
  const slash = part.lastIndexOf("/");
  const rels = `${part.slice(0, slash)}/_rels/${part.slice(slash + 1)}.rels`;
  const b = entries[rels];
  return b ? strFromU8(b) : null;
}

function children(el: Element, local: string): Element[] {
  const out: Element[] = [];
  for (let n = el.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 1 && (n as Element).localName === local && (n as Element).namespaceURI === W_NS) out.push(n as Element);
  }
  return out;
}

function firstChild(el: Element, local: string): Element | null {
  return children(el, local)[0] ?? null;
}

/** The paragraph's text, as ordered segments with offsets. Runs inside hyperlinks and smart tags count. */
function segmentsOf(p: Element): Segment[] {
  const segs: Segment[] = [];
  let pos = 0;
  const isHidden = (run: Element | null) => {
    const pr = run ? firstChild(run, "rPr") : null;
    const v = pr ? firstChild(pr, "vanish") : null;
    return !!v && !["0", "false"].includes(v.getAttributeNS(W_NS, "val") || v.getAttribute("w:val") || "");
  };
  const walk = (node: Element, run: Element | null, sdt?: Element) => {
    for (let n = node.firstChild; n; n = n.nextSibling) {
      if (n.nodeType !== 1) continue;
      const el = n as Element;
      if (el.namespaceURI !== W_NS) continue;
      const name = el.localName;
      if (name === "r") walk(el, el, sdt);
      else if (name === "hyperlink" || name === "smartTag" || name === "fldSimple" || name === "customXml" || name === "sdtContent") walk(el, run, sdt);
      else if (name === "sdt") {
        const content = firstChild(el, "sdtContent");
        if (content) walk(content, run, el);
      } else if (name === "t" && run) {
        const text = el.textContent ?? "";
        segs.push({ el, run, text, start: pos, end: pos + text.length, sdt, hidden: isHidden(run) });
        pos += text.length;
      } else if ((name === "tab" || name === "br" || name === "cr") && run) {
        const text = name === "tab" ? "\t" : "\n";
        segs.push({ el: null, run, text, start: pos, end: pos + 1, sdt, hidden: isHidden(run) });
        pos += 1;
      }
    }
  };
  // A paragraph inside a block-level content control belongs to that control.
  let outer: Element | undefined;
  for (let a = p.parentNode as Element | null; a; a = a.parentNode as Element | null) {
    if (a.nodeType === 1 && a.localName === "sdtContent" && a.namespaceURI === W_NS) {
      outer = a.parentNode as Element;
      break;
    }
    if (a.nodeType === 1 && (a.localName === "body" || a.localName === "tc")) break;
  }
  walk(p, null, outer);
  return segs;
}

/** Content controls in a passage, with their text spans. */
function sdtSpans(segs: Segment[]): SdtSpan[] {
  const out: SdtSpan[] = [];
  for (const sg of segs) {
    if (!sg.sdt) continue;
    const last = out[out.length - 1] as (SdtSpan & { el?: Element }) | undefined;
    if (last && last.el === sg.sdt) {
      last.end = sg.end;
      continue;
    }
    const pr = sdtProps(sg.sdt);
    out.push({ tag: pr.tag, alias: pr.alias, start: sg.start, end: sg.end, prompt: pr.showingPlaceholder, el: sg.sdt } as SdtSpan & { el: Element });
  }
  const text = segs.map((x) => x.text).join("");
  return out.map(({ el: _el, ...x }: SdtSpan & { el?: Element }) => ({ ...x, prompt: x.prompt || SDT_PROMPT.test(text.slice(x.start, x.end).trim()) || !text.slice(x.start, x.end).trim() }));
}

function paragraphText(p: Element): string {
  return segmentsOf(p).map((s) => s.text).join("");
}

function styleOf(p: Element): string | undefined {
  const pPr = firstChild(p, "pPr");
  const st = pPr && firstChild(pPr, "pStyle");
  return st?.getAttributeNS(W_NS, "val") ?? st?.getAttribute("w:val") ?? undefined;
}

const BLANK_TEXT = /^[\s_.·…\-–—]*$/;
const SIGNATURE_NOTE = "Signature cells are left untouched: signatures are never generated.";

function partShort(path: string): string {
  return path.replace(/^word\//, "").replace(/\.xml$/, "");
}

/**
 * Walks a part in document order. Calls onParagraph for every w:p, giving it
 * table coordinates when inside a table cell.
 */
function walkPart(
  root: Element,
  onParagraph: (p: Element, cell: { t: number; r: number; c: number; cellEl: Element; rowEl: Element } | null) => void,
  counter = { t: 0 },
) {
  const visit = (node: Element, cell: { t: number; r: number; c: number; cellEl: Element; rowEl: Element } | null) => {
    for (let n = node.firstChild; n; n = n.nextSibling) {
      if (n.nodeType !== 1) continue;
      const el = n as Element;
      if (el.namespaceURI !== W_NS) continue;
      if (el.localName === "p") onParagraph(el, cell);
      else if (el.localName === "tbl") {
        const t = counter.t++;
        children(el, "tr").forEach((tr, r) => {
          children(tr, "tc").forEach((tc, c) => visit(tc, { t, r, c, cellEl: tc, rowEl: tr }));
        });
      } else if (el.localName === "sdt") {
        const content = firstChild(el, "sdtContent");
        if (content) visit(content, cell);
      } else if (el.localName === "customXml" || el.localName === "body" || el.localName === "hdr" || el.localName === "ftr") {
        visit(el, cell);
      }
    }
  };
  visit(root, null);
}

function cellText(tc: Element): string {
  const parts: string[] = [];
  walkPart(tc, (p) => parts.push(paragraphText(p)));
  return parts.join(" ").trim();
}

function parseParts(entries: Record<string, Uint8Array>): ParsedPart[] {
  const parts = Object.keys(entries).filter((n) => TEXT_PARTS.test(n));
  parts.sort((a, b) => (a === "word/document.xml" ? -1 : b === "word/document.xml" ? 1 : a.localeCompare(b)));
  return parts.map((path) => ({ path, doc: parseXml(strFromU8(entries[path]!), path), paragraphs: new Map() }));
}

/** Builds the IR. Block IDs are stable for the same bytes: part + document-order index. */
export function buildIR(entries: Record<string, Uint8Array>, fileName: string, bytes: Uint8Array, documentId: string): { ir: DocumentIR; parts: ParsedPart[] } {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const blocks: Block[] = [];
  const parts = parseParts(entries);

  for (const part of parts) {
    const root = part.doc.documentElement;
    const xml = strFromU8(entries[part.path]!);
    if (/<w:(ins|del|moveFrom|moveTo)\b/.test(xml)) blockers.push("Tracked changes are present. Accept or reject them in Word, then upload a clean copy.");
    if (/<w:(object|altChunk)\b/.test(xml)) blockers.push("The document contains embedded objects.");
    if (/<w:fldChar\b/.test(xml)) warnings.push("The document uses Word fields (for example page numbers); their text is shown but not editable.");
    if (/<w:vanish\/>/.test(xml)) warnings.push("The document contains hidden text. Hidden text is not shown in the preview; review it in Word.");
    if (/<w:txbxContent\b/.test(xml)) warnings.push("Text boxes are not analysed in this demo.");
    const rels = relsFor(entries, part.path);
    if (rels && /TargetMode="External"/.test(rels)) {
      const nonLink = [...rels.matchAll(/<Relationship\b[^>]*>/g)].filter((m) => /TargetMode="External"/.test(m[0]) && !/\/hyperlink"/.test(m[0]));
      if (nonLink.length) throw new DocError("external_relationship", "The document links to external content (for example an attached template). Remove the link and try again.");
      warnings.push("The document contains web links. They are kept as they are.");
    }

    let n = 0;
    const short = partShort(part.path);
    walkPart(root!, (p, cell) => {
      const id = `${short}:p${n++}`;
      part.paragraphs.set(id, p);
      const segs = segmentsOf(p);
      const text = segs.map((x) => x.text).join("");
      const sdts = sdtSpans(segs);
      const hiddenText = segs.filter((x) => x.hidden).map((x) => x.text).join("").trim();
      if (hiddenText) blockers.push(`Hidden text is present (“${hiddenText.slice(0, 60)}”). Hidden text can carry earlier clients' details: remove or reveal it in Word, then upload again.`);
      const extra = { ...(sdts.length ? { sdts } : {}), ...(hiddenText ? { hidden: true } : {}) };
      const style = styleOf(p);
      const heading = !!style && /^(Heading|Title)/i.test(style);
      if (cell) {
        const empty = BLANK_TEXT.test(text);
        if (empty) {
          // A blank cell is a slot for a value when its column header or the cell to its
          // left names it ("Date", "Start date"). Signature cells are never slots: a
          // signature is not something this tool writes.
          const cells = children(cell.rowEl, "tc");
          // The nearest non-empty cell to the left names the row ("Daniel Ferreira-Lim" for his date).
          let left = "";
          for (let c = cell.c - 1; c >= 0 && !left; c--) left = cellText(cells[c]!);
          const tbl = cell.rowEl.parentNode as Element;
          const headerRow = children(tbl, "tr")[0];
          const header = cell.r > 0 && headerRow && headerRow !== cell.rowEl ? cellText(children(headerRow, "tc")[cell.c] ?? headerRow) : "";
          const label = header ? (left && cell.c > 0 ? `${header} — ${left}` : header) : left;
          const onlyParagraph = children(cell.cellEl, "p").length === 1;
          if (/signature|signed|sign here|initials/i.test(`${header} ${left}`)) {
            if (!warnings.includes(SIGNATURE_NOTE)) warnings.push(SIGNATURE_NOTE);
          } else if (label && onlyParagraph) {
            blocks.push({ id, kind: "blank_slot", part: part.path, text, table: { t: cell.t, r: cell.r, c: cell.c }, label: label.slice(0, 80), style, ...extra });
            return;
          }
        }
        blocks.push({ id, kind: "cell", part: part.path, text, table: { t: cell.t, r: cell.r, c: cell.c }, style, heading, ...extra });
      } else {
        blocks.push({ id, kind: "paragraph", part: part.path, text, style, heading, ...extra });
      }
    });
  }
  if (blocks.length > LIMITS.maxBlocks) throw new DocError("too_many_blocks", "The document is too long for this demo.");
  const ir: DocumentIR = {
    documentId,
    fileName,
    sha256: sha256(bytes),
    blocks,
    generationBlockers: [...new Set(blockers)],
    warnings: [...new Set(warnings)],
    parts: parts.map((p) => p.path),
  };
  return { ir, parts };
}

export function analyseDocx(bytes: Uint8Array, fileName: string, documentId: string): DocumentIR {
  const entries = openPackage(bytes, fileName);
  return buildIR(entries, fileName, bytes, documentId).ir;
}

// ---------------------------------------------------------------- rendering

export interface TextAnchor {
  blockId: string;
  start: number;
  end: number;
  expectedText: string;
}
export interface SlotAnchor {
  blankSlotId: string;
}
export type Anchor = TextAnchor | SlotAnchor;
export const isSlot = (a: Anchor): a is SlotAnchor => "blankSlotId" in a;

export interface Edit {
  anchor: Anchor;
  value: string;
}

/** Checks an anchor against the IR: the exact text must sit at the offsets, inside editable text. */
export function checkAnchor(ir: DocumentIR, anchor: Anchor): string | null {
  if (isSlot(anchor)) {
    const b = ir.blocks.find((x) => x.id === anchor.blankSlotId);
    if (!b || b.kind !== "blank_slot") return "unknown blank slot";
    return null;
  }
  const b = ir.blocks.find((x) => x.id === anchor.blockId);
  if (!b) return "unknown block";
  if (b.kind === "blank_slot") return "use the blank slot itself";
  if (anchor.start < 0 || anchor.end <= anchor.start || anchor.end > b.text.length) return "offsets out of range";
  if (b.text.slice(anchor.start, anchor.end) !== anchor.expectedText) return "text at the anchor does not match";
  if (/[\t\n]/.test(anchor.expectedText)) return "the selection crosses a tab or line break";
  return null;
}

function setText(t: Element, text: string) {
  while (t.firstChild) t.removeChild(t.firstChild);
  t.appendChild(t.ownerDocument!.createTextNode(text));
  t.setAttributeNS(XML_NS, "xml:space", "preserve");
}

/** Writes `value` (newlines become w:br) into a w:t, splitting into further runs when multiline. */
function writeValue(t: Element, before: string, value: string, after: string) {
  const lines = value.split(/\r?\n/);
  if (lines.length === 1) {
    setText(t, before + value + after);
    return;
  }
  const run = t.parentNode as Element;
  const doc = t.ownerDocument!;
  setText(t, before + lines[0]);
  let anchor: Node = t;
  for (let i = 1; i < lines.length; i++) {
    const br = doc.createElementNS(W_NS, "w:br");
    run.insertBefore(br, anchor.nextSibling);
    const nt = doc.createElementNS(W_NS, "w:t");
    setText(nt, lines[i]! + (i === lines.length - 1 ? after : ""));
    run.insertBefore(nt, br.nextSibling);
    anchor = nt;
  }
}

function applyTextEdit(p: Element, start: number, end: number, value: string) {
  const segs = segmentsOf(p);
  const hit = segs.filter((s) => s.end > start && s.start < end);
  if (!hit.length || hit.some((s) => !s.el)) throw new DocError("anchor_unsupported", "An anchor crosses a tab, line break or field.");
  const first = hit[0]!;
  const last = hit[hit.length - 1]!;
  const before = first.text.slice(0, start - first.start);
  const after = last.text.slice(end - last.start);
  if (first === last) {
    writeValue(first.el!, before, value, after);
    return;
  }
  writeValue(first.el!, before, value, "");
  for (const mid of hit.slice(1, -1)) setText(mid.el!, "");
  setText(last.el!, after);
}

function applySlotEdit(p: Element, value: string) {
  const doc = p.ownerDocument!;
  // Clear underscores or dots that stood in for the value, then add one run.
  for (const s of segmentsOf(p)) if (s.el) setText(s.el, "");
  const run = doc.createElementNS(W_NS, "w:r");
  const pPr = firstChild(p, "pPr");
  const markRPr = pPr && firstChild(pPr, "rPr");
  if (markRPr) run.appendChild(markRPr.cloneNode(true));
  const t = doc.createElementNS(W_NS, "w:t");
  run.appendChild(t);
  p.appendChild(run);
  writeValue(t, "", value, "");
}

const DRAFT_TEXT = "DEMO / DRAFT — FOR REVIEW";

function insertDraftMarker(doc: Document) {
  const body = doc.getElementsByTagNameNS(W_NS, "body")[0];
  if (!body) throw new DocError("no_body", "The document has no body.");
  const p = doc.createElementNS(W_NS, "w:p");
  const r = doc.createElementNS(W_NS, "w:r");
  const rPr = doc.createElementNS(W_NS, "w:rPr");
  const b = doc.createElementNS(W_NS, "w:b");
  const color = doc.createElementNS(W_NS, "w:color");
  color.setAttributeNS(W_NS, "w:val", "C00000");
  rPr.appendChild(b);
  rPr.appendChild(color);
  r.appendChild(rPr);
  const t = doc.createElementNS(W_NS, "w:t");
  setText(t, DRAFT_TEXT);
  r.appendChild(t);
  p.appendChild(r);
  body.insertBefore(p, body.firstChild);
}

export interface RenderResult {
  bytes: Uint8Array;
  /** Per edited block: the expected final text. Used by validation. */
  expected: Map<string, string>;
  /** With repeating rows: every passage of the output in order, computed from the IR (not the DOM). */
  sequence?: SequenceItem[];
}

/** A table row (its paragraphs) generated once per item; dropRowBlockIds are example rows removed. */
export interface RepeatSpec {
  rowBlockIds: string[];
  dropBlockIds: string[];
  items: Edit[][];
}

export interface SequenceItem {
  part: string;
  text: string;
  edited: boolean;
  source: string; // original block id (clones share it)
}

function ancestor(el: Element, local: string): Element | null {
  for (let n = el.parentNode as Element | null; n; n = n.parentNode as Element | null) if (n.nodeType === 1 && n.localName === local && n.namespaceURI === W_NS) return n;
  return null;
}

/** Text of a block after its edits (same rules as the renderer). */
function editedText(block: Block, list: Edit[]): string {
  if (block.kind === "blank_slot") return list[0]?.value ?? block.text;
  let t = block.text;
  for (const e of [...list].sort((a, b) => (b.anchor as TextAnchor).start - (a.anchor as TextAnchor).start)) {
    const a = e.anchor as TextAnchor;
    t = t.slice(0, a.start) + e.value + t.slice(a.end);
  }
  return t;
}

/**
 * Applies edits to a fresh parse of the original bytes. Edits in one block are
 * applied from the end backwards so earlier offsets stay valid; overlapping
 * edits are rejected.
 */
export function renderDocx(
  original: Uint8Array,
  fileName: string,
  ir: DocumentIR,
  edits: Edit[],
  opts: { draftMarker: boolean; stripMetadata?: boolean; repeats?: RepeatSpec[] },
): RenderResult {
  const entries = openPackage(original, fileName);
  const { parts } = buildIR(entries, fileName, original, ir.documentId);
  const repeats = opts.repeats ?? [];
  const sequence = repeats.length ? buildSequence(ir, edits, repeats) : undefined;
  // Repeating rows first, on the untouched DOM: clone the template row per item, edit each copy, drop example rows.
  const inRepeat = new Set<string>();
  for (const rep of repeats) {
    const part = parts.find((pp) => pp.paragraphs.has(rep.rowBlockIds[0] ?? ""));
    const first = part?.paragraphs.get(rep.rowBlockIds[0] ?? "");
    const row = first ? ancestor(first, "tr") : null;
    if (!part || !row) throw new DocError("anchor_invalid", "A repeating row is no longer in the document.");
    for (const id of rep.rowBlockIds) {
      const p = part.paragraphs.get(id);
      if (!p || ancestor(p, "tr") !== row) throw new DocError("anchor_invalid", "A repeating row's cells changed.");
      inRepeat.add(id);
    }
    const dropRows = new Set<Element>();
    for (const id of rep.dropBlockIds) {
      const p = part.paragraphs.get(id);
      const r = p ? ancestor(p, "tr") : null;
      if (!r || r === row) throw new DocError("anchor_invalid", "An example row to remove is no longer in the document.");
      dropRows.add(r);
      inRepeat.add(id);
    }
    const template = row.cloneNode(true) as Element;
    const rowParas = rep.rowBlockIds.map((id) => part.paragraphs.get(id)!);
    const paraIndex = (all: Element[], p: Element) => all.indexOf(p);
    const allParas = (r: Element) => Array.from(r.getElementsByTagNameNS(W_NS, "p")) as Element[];
    const templateOrder = allParas(row);
    let insertAfter: Element = row;
    rep.items.forEach((item, i) => {
      const target = i === 0 ? row : (template.cloneNode(true) as Element);
      if (i > 0) {
        row.parentNode!.insertBefore(target, insertAfter.nextSibling);
        insertAfter = target;
      }
      const paras = allParas(target);
      const byBlock = new Map<string, Edit[]>();
      for (const e of item) {
        const id = isSlot(e.anchor) ? e.anchor.blankSlotId : e.anchor.blockId;
        if (!rep.rowBlockIds.includes(id)) throw new DocError("anchor_invalid", "A list field points outside its row.");
        byBlock.set(id, [...(byBlock.get(id) ?? []), e]);
      }
      for (const [id, list] of byBlock) {
        const p = paras[paraIndex(templateOrder, rowParas[rep.rowBlockIds.indexOf(id)]!)]!;
        const block = ir.blocks.find((b) => b.id === id)!;
        if (block.kind === "blank_slot") applySlotEdit(p, list[0]!.value);
        else for (const e of [...list].sort((a, b) => (b.anchor as TextAnchor).start - (a.anchor as TextAnchor).start)) applyTextEdit(p, (e.anchor as TextAnchor).start, (e.anchor as TextAnchor).end, e.value);
      }
    });
    if (!rep.items.length) row.parentNode!.removeChild(row);
    for (const r of dropRows) r.parentNode!.removeChild(r);
  }
  const byBlock = new Map<string, Edit[]>();
  const expected = new Map<string, string>();
  for (const e of [...edits, ...repeats.flatMap((r) => r.items.flat())]) {
    const problem = checkAnchor(ir, e.anchor);
    if (problem) throw new DocError("anchor_invalid", `An approved anchor no longer matches the document (${problem}).`);
  }
  for (const e of edits) {
    const id = isSlot(e.anchor) ? e.anchor.blankSlotId : e.anchor.blockId;
    if (inRepeat.has(id)) throw new DocError("anchor_invalid", "A field inside a repeating row must be part of that list.");
    const list = byBlock.get(id) ?? [];
    list.push(e);
    byBlock.set(id, list);
  }
  for (const [id, list] of byBlock) {
    const part = parts.find((pp) => pp.paragraphs.has(id));
    const p = part?.paragraphs.get(id);
    const block = ir.blocks.find((b) => b.id === id)!;
    if (!p) throw new DocError("anchor_invalid", "An anchor points outside the document.");
    if (block.kind === "blank_slot") {
      if (list.length !== 1) throw new DocError("anchor_overlap", "Two fields point at the same blank slot.");
      applySlotEdit(p, list[0]!.value);
      expected.set(id, list[0]!.value);
      continue;
    }
    const text = list as (Edit & { anchor: TextAnchor })[];
    text.sort((a, b) => b.anchor.start - a.anchor.start);
    for (let i = 1; i < text.length; i++) {
      if (text[i]!.anchor.end > text[i - 1]!.anchor.start) throw new DocError("anchor_overlap", "Two approved fields overlap in the same sentence.");
    }
    let exp = block.text;
    for (const e of text) {
      applyTextEdit(p, e.anchor.start, e.anchor.end, e.value);
      exp = exp.slice(0, e.anchor.start) + e.value + exp.slice(e.anchor.end);
    }
    expected.set(id, exp);
  }
  const out: Record<string, Uint8Array> = {};
  const serializer = new XMLSerializer();
  for (const part of parts) {
    if (opts.draftMarker && part.path === "word/document.xml") insertDraftMarker(part.doc);
  }
  for (const name of Object.keys(entries)) {
    const part = parts.find((pp) => pp.path === name);
    if (part) out[name] = strToU8(serializer.serializeToString(part.doc));
    else if (opts.stripMetadata && name === "docProps/core.xml") out[name] = strToU8(stripCore(strFromU8(entries[name]!)));
    else out[name] = entries[name]!;
  }
  return { bytes: zipSync(out, { level: 6 }), expected, sequence };
}

/** The output's passages in order, from the IR and the edits alone (independent of the DOM work). */
function buildSequence(ir: DocumentIR, edits: Edit[], repeats: RepeatSpec[]): SequenceItem[] {
  const idOf = (e: Edit) => (isSlot(e.anchor) ? e.anchor.blankSlotId : e.anchor.blockId);
  const byBlock = new Map<string, Edit[]>();
  for (const e of edits) byBlock.set(idOf(e), [...(byBlock.get(idOf(e)) ?? []), e]);
  const startOf = new Map(repeats.map((r) => [r.rowBlockIds[0]!, r]));
  const skip = new Set(repeats.flatMap((r) => [...r.rowBlockIds, ...r.dropBlockIds]));
  const seq: SequenceItem[] = [];
  for (const b of ir.blocks) {
    const rep = startOf.get(b.id);
    if (rep) {
      for (const item of rep.items) {
        const per = new Map<string, Edit[]>();
        for (const e of item) per.set(idOf(e), [...(per.get(idOf(e)) ?? []), e]);
        for (const id of rep.rowBlockIds) {
          const blk = ir.blocks.find((x) => x.id === id)!;
          const list = per.get(id) ?? [];
          seq.push({ part: blk.part, text: list.length ? editedText(blk, list) : blk.text, edited: list.length > 0, source: id });
        }
      }
      continue;
    }
    if (skip.has(b.id)) continue;
    const list = byBlock.get(b.id) ?? [];
    seq.push({ part: b.part, text: list.length ? editedText(b, list) : b.text, edited: list.length > 0, source: b.id });
  }
  return seq;
}

/** Removes author/editor names and comments from core properties (template export). */
function stripCore(xml: string): string {
  return xml
    .replace(/<dc:creator>[\s\S]*?<\/dc:creator>/, "<dc:creator></dc:creator>")
    .replace(/<cp:lastModifiedBy>[\s\S]*?<\/cp:lastModifiedBy>/, "<cp:lastModifiedBy></cp:lastModifiedBy>")
    .replace(/<dc:description>[\s\S]*?<\/dc:description>/, "<dc:description></dc:description>");
}

export interface ValidationReport {
  ok: boolean;
  checkedBlocks: number;
  editedBlocks: number;
  staticMismatches: { blockId: string }[];
  editMismatches: { blockId: string }[];
  draftMarker: boolean;
  unresolvedTokens: number;
}

/**
 * Re-reads the generated file: every untouched block must read exactly as in
 * the original, every edited block exactly as expected, and the draft marker
 * must be first. Template tokens left in a populated output count as unresolved.
 */
export function validateOutput(original: DocumentIR, rendered: Uint8Array, fileName: string, expected: Map<string, string>, draftMarker: boolean, sequence?: SequenceItem[]): ValidationReport {
  const out = analyseDocx(rendered, fileName, original.documentId);
  const outBlocks = out.blocks.filter((b) => !(draftMarker && b.part === "word/document.xml" && b.id === "document:p0"));
  if (sequence) return validateSequence(out, outBlocks, sequence, draftMarker);
  // Inserting the marker shifts document.xml indices by one: realign.
  const shift = (id: string) => {
    if (!draftMarker || !id.startsWith("document:p")) return id;
    return `document:p${Number(id.slice("document:p".length)) + 1}`;
  };
  const byId = new Map(out.blocks.map((b) => [b.id, b]));
  const staticMismatches: { blockId: string }[] = [];
  const editMismatches: { blockId: string }[] = [];
  for (const b of original.blocks) {
    const now = byId.get(shift(b.id));
    const want = expected.get(b.id);
    if (want !== undefined) {
      if (!now || now.text.replace(/[_.·…\-–—]/g, "").trim() !== want.replace(/[_.·…\-–—]/g, "").trim()) editMismatches.push({ blockId: b.id });
    } else if (!now || now.text !== b.text) {
      staticMismatches.push({ blockId: b.id });
    }
  }
  const marker = !draftMarker || out.blocks.find((b) => b.id === "document:p0")?.text === DRAFT_TEXT;
  const unresolvedTokens = outBlocks.reduce((n, b) => n + (b.text.match(/\{\{[a-z0-9_.]+\}\}/g)?.length ?? 0), 0);
  return {
    ok: staticMismatches.length === 0 && editMismatches.length === 0 && marker && (draftMarker ? unresolvedTokens === 0 : true),
    checkedBlocks: original.blocks.length,
    editedBlocks: expected.size,
    staticMismatches,
    editMismatches,
    draftMarker: marker,
    unresolvedTokens,
  };
}

/** Repeating rows change the passage count: compare the output with the expected sequence, in order. */
function validateSequence(out: DocumentIR, outBlocks: Block[], sequence: SequenceItem[], draftMarker: boolean): ValidationReport {
  const norm = (t: string) => t.replace(/[_.·…\-–—]/g, "").trim();
  const staticMismatches: { blockId: string }[] = [];
  const editMismatches: { blockId: string }[] = [];
  const n = Math.max(outBlocks.length, sequence.length);
  for (let i = 0; i < n; i++) {
    const want = sequence[i];
    const got = outBlocks[i];
    if (!want || !got || want.part !== got.part) {
      (want?.edited ? editMismatches : staticMismatches).push({ blockId: want?.source ?? got?.id ?? `#${i}` });
      continue;
    }
    if (want.edited ? norm(got.text) !== norm(want.text) : got.text !== want.text) (want.edited ? editMismatches : staticMismatches).push({ blockId: want.source });
  }
  const marker = !draftMarker || out.blocks.find((b) => b.id === "document:p0")?.text === DRAFT_TEXT;
  const unresolvedTokens = outBlocks.reduce((k, b) => k + (b.text.match(/\{\{[a-z0-9_.]+\}\}/g)?.length ?? 0), 0);
  return {
    ok: staticMismatches.length === 0 && editMismatches.length === 0 && marker && (draftMarker ? unresolvedTokens === 0 : true),
    checkedBlocks: sequence.length,
    editedBlocks: sequence.filter((x) => x.edited).length,
    staticMismatches,
    editMismatches,
    draftMarker: marker,
    unresolvedTokens,
  };
}

/** Finds the n-th occurrence of `needle` in `hay`; returns its start or -1. */
export function nthIndexOf(hay: string, needle: string, n: number): number {
  if (!needle) return -1;
  let from = 0;
  for (let i = 0; ; i++) {
    const at = hay.indexOf(needle, from);
    if (at < 0) return -1;
    if (i === n) return at;
    from = at + 1;
  }
}

export function countOccurrences(hay: string, needle: string): number {
  if (!needle) return 0;
  let c = 0;
  let from = 0;
  for (;;) {
    const at = hay.indexOf(needle, from);
    if (at < 0) return c;
    c++;
    from = at + 1;
  }
}

/** Every text in all XML parts (for the residual-value scan of template exports). */
export function allPartTexts(bytes: Uint8Array): { part: string; text: string }[] {
  const entries = unzipSync(bytes);
  return Object.keys(entries)
    .filter((n) => n.endsWith(".xml") || n.endsWith(".rels"))
    .map((n) => ({ part: n, text: strFromU8(entries[n]!).replace(/<[^>]+>/g, " ") }));
}

/** Replaces {{key}} tokens (each written whole into one w:t by compileTemplate) with values. */
export function fillTemplate(template: Uint8Array, values: Record<string, string>): Uint8Array {
  const entries = unzipSync(template);
  const out: Record<string, Uint8Array> = {};
  for (const [name, data] of Object.entries(entries)) {
    if (!TEXT_PARTS.test(name)) {
      out[name] = data;
      continue;
    }
    const doc = parseXml(strFromU8(data), name);
    const ts = doc.getElementsByTagNameNS(W_NS, "t");
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i]!;
      const text = t.textContent ?? "";
      if (!text.includes("{{")) continue;
      const replaced = text.replace(/\{\{([a-z0-9_.]+)\}\}/g, (m, key: string) => (key in values ? values[key]! : m));
      if (replaced !== text) setText(t, replaced);
    }
    out[name] = strToU8(new XMLSerializer().serializeToString(doc));
  }
  return zipSync(out, { level: 6 });
}

/**
 * Turns {{key}} tokens into native Word content controls (plain-text structured
 * document tags): tag = field key, title = field label, showing the label as
 * placeholder text. The result is an ordinary Word template that works outside
 * Summaverick (Word's Developer tab, document automation tools). Tokens inside
 * runs with more than one text element are left as tokens and counted.
 */
export function toContentControls(template: Uint8Array, labels: Record<string, string>): { bytes: Uint8Array; controls: number; leftAsTokens: number } {
  const entries = unzipSync(template);
  const out: Record<string, Uint8Array> = {};
  let controls = 0;
  let leftAsTokens = 0;
  let id = 1000;
  for (const [name, data] of Object.entries(entries)) {
    if (!TEXT_PARTS.test(name)) {
      out[name] = data;
      continue;
    }
    const doc = parseXml(strFromU8(data), name);
    const ts = Array.from(doc.getElementsByTagNameNS(W_NS, "t")) as Element[];
    for (const t of ts) {
      const text = t.textContent ?? "";
      if (!/\{\{[a-z0-9_.]+\}\}/.test(text)) continue;
      const run = t.parentNode as Element;
      const texts = run ? Array.from(run.childNodes).filter((n) => n.nodeType === 1 && (n as Element).localName !== "rPr") : [];
      if (!run || run.localName !== "r" || texts.length !== 1) {
        leftAsTokens += (text.match(/\{\{/g) ?? []).length;
        continue;
      }
      const rPr = Array.from(run.childNodes).find((n) => n.nodeType === 1 && (n as Element).localName === "rPr") as Element | undefined;
      const makeRun = (value: string) => {
        const r = doc.createElementNS(W_NS, "w:r");
        if (rPr) r.appendChild(rPr.cloneNode(true));
        const nt = doc.createElementNS(W_NS, "w:t");
        nt.setAttributeNS(XML_NS, "xml:space", "preserve");
        nt.appendChild(doc.createTextNode(value));
        r.appendChild(nt);
        return r;
      };
      const parent = run.parentNode!;
      for (const part of text.split(/(\{\{[a-z0-9_.]+\}\})/)) {
        if (!part) continue;
        const m = /^\{\{([a-z0-9_.]+)\}\}$/.exec(part);
        if (!m) {
          parent.insertBefore(makeRun(part), run);
          continue;
        }
        const key = m[1]!;
        const label = labels[key] ?? key;
        const sdt = doc.createElementNS(W_NS, "w:sdt");
        const pr = doc.createElementNS(W_NS, "w:sdtPr");
        const el = (tag: string, val?: string) => {
          const e = doc.createElementNS(W_NS, tag);
          if (val !== undefined) e.setAttributeNS(W_NS, "w:val", val);
          return e;
        };
        pr.appendChild(el("w:alias", label.slice(0, 64)));
        pr.appendChild(el("w:tag", key));
        pr.appendChild(el("w:id", String(id++)));
        pr.appendChild(el("w:showingPlcHdr"));
        pr.appendChild(el("w:text"));
        const content = doc.createElementNS(W_NS, "w:sdtContent");
        content.appendChild(makeRun(`[${label}]`));
        sdt.appendChild(pr);
        sdt.appendChild(content);
        parent.insertBefore(sdt, run);
        controls++;
      }
      parent.removeChild(run);
    }
    out[name] = strToU8(new XMLSerializer().serializeToString(doc));
  }
  return { bytes: zipSync(out, { level: 6 }), controls, leftAsTokens };
}

/** Fills a content-control template by tag (keeps the controls, so the file stays a template-bound document). */
export function fillContentControls(template: Uint8Array, values: Record<string, string>): Uint8Array {
  const entries = unzipSync(template);
  const out: Record<string, Uint8Array> = {};
  for (const [name, data] of Object.entries(entries)) {
    if (!TEXT_PARTS.test(name)) {
      out[name] = data;
      continue;
    }
    const doc = parseXml(strFromU8(data), name);
    for (const sdt of Array.from(doc.getElementsByTagNameNS(W_NS, "sdt")) as Element[]) {
      const pr = Array.from(sdt.childNodes).find((n) => n.nodeType === 1 && (n as Element).localName === "sdtPr") as Element | undefined;
      const tag = pr ? (Array.from(pr.childNodes).find((n) => n.nodeType === 1 && (n as Element).localName === "tag") as Element | undefined) : undefined;
      const key = tag?.getAttributeNS(W_NS, "val") || tag?.getAttribute("w:val");
      if (!key || !(key in values)) continue;
      const ph = Array.from(pr!.childNodes).find((n) => n.nodeType === 1 && (n as Element).localName === "showingPlcHdr");
      if (ph) pr!.removeChild(ph);
      const ts = Array.from(sdt.getElementsByTagNameNS(W_NS, "t")) as Element[];
      ts.forEach((t, i) => setText(t, i === 0 ? values[key]! : ""));
    }
    out[name] = strToU8(new XMLSerializer().serializeToString(doc));
  }
  return zipSync(out, { level: 6 });
}

export { DRAFT_TEXT };
