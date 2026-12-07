/*
 * pdf.ts — PDF analysis and filling.
 *
 * Analysis: text is read with pdf.js (unpdf build; no rendering, no fonts) into
 * one block per text line with stable IDs (page + line), keeping where each
 * text span sits on the page. Fillable form fields (AcroForm text fields) become
 * blank slots named after the field.
 *
 * Filling (fillPdf): form fields are set and flattened; on a flat page a value is
 * written over a placeholder (xx, ____, [Name], {{name}}) after covering it. A
 * span that holds printed example text (a real name, a number) is never painted
 * over: its text would stay hidden in the file. Those places are reported, not
 * filled. Every filled PDF is re-read to confirm each value landed.
 */
import { createHash } from "node:crypto";
import { DocError, type Block, type DocumentIR } from "./docx.ts";
import { runOcr, type OcrPage } from "./ocr.ts";

export const PDF_LIMITS = { maxFileBytes: 10 * 1024 * 1024, maxPages: 25, maxBlocks: 4000 };

interface TextItem {
  str: string;
  transform: number[];
  width: number;
}

export function isPdf(bytes: Uint8Array): boolean {
  return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
}

/** True when a span of a flat PDF may be covered and written over (a placeholder, not printed content). */
export const FILLABLE_PDF_TEXT = /^(\s*|[_.·…\-–—\s]{2,}|[xX]{2,12}|(?:DD|dd)[ ./-]?(?:MM|mm)[ ./-]?(?:YYYY|yyyy|YY|yy)|\[[^\]]{1,60}\]|\{\{[^}]{1,60}\}\}|<<[^>]{1,60}>>|«[^»]{1,60}»)$/;

async function loadText(bytes: Uint8Array) {
  const { getDocumentProxy } = await import("unpdf");
  try {
    return await getDocumentProxy(new Uint8Array(bytes), { disableFontFace: true, useSystemFonts: false, stopAtErrors: true, verbosity: 0 } as never);
  } catch (e) {
    if ((e as Error).name === "PasswordException") throw new DocError("encrypted", "Password-protected PDFs are not accepted.");
    throw new DocError("corrupt", "The PDF could not be read (it may be damaged).");
  }
}

/** Lines of text per page with span geometry. */
async function readLines(bytes: Uint8Array): Promise<{ blocks: Block[]; emptyPages: number; emptyList: number[] }> {
  const doc = await loadText(bytes);
  if (doc.numPages > PDF_LIMITS.maxPages) throw new DocError("too_many_pages", `PDFs are limited to ${PDF_LIMITS.maxPages} pages.`);
  const blocks: Block[] = [];
  let emptyPages = 0;
  const emptyList: number[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    const items = (content.items as TextItem[]).filter((i) => typeof i.str === "string" && i.str.length > 0);
    if (!items.some((i) => i.str.trim())) {
      emptyPages++;
      emptyList.push(n);
    }
    const lines: { y: number; items: TextItem[] }[] = [];
    for (const it of items) {
      const y = it.transform[5] ?? 0;
      const line = lines.find((l) => Math.abs(l.y - y) < 2.5);
      if (line) line.items.push(it);
      else lines.push({ y, items: [it] });
    }
    lines.sort((a, b) => b.y - a.y);
    let i = 0;
    for (const line of lines) {
      line.items.sort((a, b) => (a.transform[4] ?? 0) - (b.transform[4] ?? 0));
      let text = "";
      let lastEnd: number | null = null;
      const spans: { start: number; end: number; x: number; w: number }[] = [];
      let size = 0;
      for (const it of line.items) {
        const x = it.transform[4] ?? 0;
        if (lastEnd !== null && x - lastEnd > 1.5 && !text.endsWith(" ") && !it.str.startsWith(" ")) text += x - lastEnd > 18 ? "   " : " ";
        spans.push({ start: text.length, end: text.length + it.str.length, x, w: it.width ?? 0 });
        text += it.str;
        lastEnd = x + (it.width ?? 0);
        size = Math.max(size, Math.abs(it.transform[3] ?? it.transform[0] ?? 10));
      }
      const trimmed = text.replace(/\s+$/, "");
      if (!trimmed.trim()) continue;
      blocks.push({ id: `page${n}:l${i++}`, kind: "paragraph", part: `page-${n}`, text: trimmed, pdf: { page: n, y: line.y, size: size || 10, spans } });
    }
    page.cleanup();
  }
  await doc.cleanup?.();
  return { blocks, emptyPages, emptyList };
}

/** OCR lines become passages of their page (part page-N), marked as OCR with the engine's confidence. */
export function ocrBlocks(pages: OcrPage[], engine: string): Block[] {
  const out: Block[] = [];
  for (const p of pages) {
    p.lines.forEach((l, i) => {
      if (!l.text.trim()) return;
      out.push({ id: `page${p.page}:o${i}`, kind: "paragraph", part: `page-${p.page}`, text: l.text, ocr: { confidence: Math.round(l.confidence * 100) / 100, engine } });
    });
  }
  return out;
}

export async function analysePdf(bytes: Uint8Array, fileName: string, documentId: string): Promise<DocumentIR> {
  if (bytes.length > PDF_LIMITS.maxFileBytes) throw new DocError("too_large", "The file is larger than 10 MiB.");
  if (!/\.pdf$/i.test(fileName)) throw new DocError("bad_extension", "This file's contents are a PDF but its name does not end in .pdf.");
  const head = Buffer.from(bytes).toString("latin1");
  if (/\/(JavaScript|JS|Launch|EmbeddedFile|RichMedia)\b/.test(head)) {
    throw new DocError("pdf_active_content", "PDFs with scripts, launch actions or embedded files are not accepted.");
  }
  if (/\/Encrypt\b/.test(head)) throw new DocError("encrypted", "Encrypted PDFs are not accepted.");
  const { blocks, emptyPages, emptyList } = await readLines(bytes);
  const warnings: string[] = [];
  // Raster pages only: OCR runs on the pages without a text layer, never on pages that have one.
  let ocrPages = 0;
  if (emptyList.length) {
    const ocr = await runOcr(bytes, "pdf", emptyList).catch(() => null);
    if (ocr) {
      const added = ocrBlocks(ocr.pages, ocr.engine);
      blocks.push(...added);
      ocrPages = ocr.pages.length;
      warnings.push(`${ocrPages} scanned page${ocrPages === 1 ? "" : "s"} read by OCR (${ocr.engine}, ${ocr.ms} ms). Check names and numbers: OCR can misread characters. Scanned pages are analysis-only.`);
    }
  }
  // Fillable form fields become blank slots named after the field.
  const { PDFDocument, PDFTextField, PDFCheckBox } = await import("pdf-lib");
  try {
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    let k = 0;
    for (const f of pdf.getForm().getFields()) {
      const isText = f instanceof PDFTextField;
      const isBox = f instanceof PDFCheckBox;
      if (!isText && !isBox) continue;
      const name = f.getName();
      const label = name.replace(/[._]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim().slice(0, 80) || `Field ${k + 1}`;
      const text = isText ? ((f as unknown as { getText(): string | undefined }).getText() ?? "") : (f as unknown as { isChecked(): boolean }).isChecked() ? "Yes" : "";
      blocks.push({ id: `form:f${k++}`, kind: "blank_slot", part: "form", text, label, pdfField: name, pdfFieldKind: isText ? "text" : "checkbox" });
    }
    if (k) warnings.push(`${k} fillable form field${k === 1 ? "" : "s"} found; they are filled directly.`);
  } catch {
    /* not a form, or a form pdf-lib cannot read: the text analysis stands */
  }
  if (blocks.length > PDF_LIMITS.maxBlocks) throw new DocError("too_many_blocks", "The PDF is too long.");
  if (emptyPages && !ocrPages) warnings.push(`${emptyPages} page${emptyPages === 1 ? " has" : "s have"} no text layer (scanned?). Those pages were not analysed: scanned PDFs need OCR, which is not supported.`);
  warnings.push("PDF values are written into form fields and over placeholders (xx, ____, [Name]). Printed example text is never painted over; such places are listed in the field report.");
  return {
    documentId,
    fileName,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    blocks,
    generationBlockers: ocrPages ? [`${ocrPages} page${ocrPages === 1 ? " was" : "s were"} read by OCR; scanned pages are analysis-only.`] : [],
    warnings,
    parts: [...new Set(blocks.map((b) => b.part))],
  };
}

export interface PdfEdit {
  blockId: string;
  start?: number;
  end?: number;
  value: string;
  /** The reviewer confirmed the printed text here is a placeholder that may be covered. */
  cover?: boolean;
}

/** Whether a PDF anchor can be filled (form field, or a placeholder span on a flat page). */
export function pdfAnchorFillable(ir: DocumentIR, blockId: string, expectedText: string | null, coverPrinted = false): boolean {
  const b = ir.blocks.find((x) => x.id === blockId);
  if (!b) return false;
  if (b.pdfField) return true;
  return !!b.pdf && expectedText !== null && (coverPrinted || FILLABLE_PDF_TEXT.test(expectedText));
}

/**
 * Fills a PDF and reads it back. Throws when a value cannot be written legibly
 * in its place, or when a written value cannot be found on its page afterwards.
 */
export async function fillPdf(original: Uint8Array, ir: DocumentIR, edits: PdfEdit[], opts: { draftMarker: boolean }): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb, PDFTextField, PDFCheckBox } = await import("pdf-lib");
  const pdf = await PDFDocument.load(original, { updateMetadata: false });
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const pages = pdf.getPages();
  const form = pdf.getForm();
  const encodable = (v: string) => {
    try {
      font.encodeText(v);
      return true;
    } catch {
      return false;
    }
  };
  for (const e of edits) {
    const b = ir.blocks.find((x) => x.id === e.blockId);
    if (!b) throw new DocError("anchor_invalid", "A PDF anchor points outside the document.");
    const value = e.value.replace(/[\r\n]+/g, " ");
    if (!encodable(value)) throw new DocError("pdf_charset", `"${value.slice(0, 30)}" uses characters the PDF filler cannot write. Use the Word version of this document.`);
    if (b.pdfField) {
      const f = form.getField(b.pdfField);
      if (b.pdfFieldKind === "checkbox") {
        if (!(f instanceof PDFCheckBox)) throw new DocError("anchor_invalid", "A PDF form field changed type.");
        if (/^(yes|true|1|x|✓)$/i.test(value.trim())) f.check();
        else f.uncheck();
        continue;
      }
      if (!(f instanceof PDFTextField)) throw new DocError("anchor_invalid", "A PDF form field changed type.");
      f.setText(value);
      continue;
    }
    if (!b.pdf || e.start === undefined || e.end === undefined) throw new DocError("anchor_invalid", "A PDF anchor has no position.");
    const span = b.text.slice(e.start, e.end);
    if (!e.cover && !FILLABLE_PDF_TEXT.test(span)) throw new DocError("pdf_printed_text", "A PDF place covers printed example text; it is listed in the report, not filled.");
    const page = pages[b.pdf.page - 1]!;
    const xs: number[] = [];
    for (const s of b.pdf.spans) {
      const lo = Math.max(e.start, s.start);
      const hi = Math.min(e.end, s.end);
      if (lo >= hi) continue;
      const per = s.w / Math.max(1, s.end - s.start);
      xs.push(s.x + (lo - s.start) * per, s.x + (hi - s.start) * per);
    }
    if (!xs.length) throw new DocError("anchor_invalid", "A PDF anchor has no position.");
    const x0 = Math.min(...xs);
    let x1 = Math.max(...xs);
    // Room to the right: up to the next printed character on the line (in this text run or the next), or the margin.
    const end = e.end;
    let nextChar = end;
    while (nextChar < b.text.length && /\s/.test(b.text[nextChar]!)) nextChar++;
    let limit = page.getWidth() - 36;
    if (nextChar < b.text.length) {
      const s = b.pdf.spans.find((x) => nextChar >= x.start && nextChar < x.end);
      if (s) limit = s.x + ((nextChar - s.start) * s.w) / Math.max(1, s.end - s.start) - 3;
    }
    const size = b.pdf.size;
    let fs = size;
    while (fs > 6 && font.widthOfTextAtSize(value, fs) > limit - x0) fs -= 0.5;
    if (font.widthOfTextAtSize(value, fs) > limit - x0) throw new DocError("pdf_no_room", `"${value.slice(0, 30)}" does not fit in its place on page ${b.pdf.page}. Use a shorter value or the Word version.`);
    x1 = Math.max(x1, x0 + font.widthOfTextAtSize(value, fs));
    page.drawRectangle({ x: x0 - 0.5, y: b.pdf.y - size * 0.25, width: x1 - x0 + 1, height: size * 1.15, color: rgb(1, 1, 1) });
    page.drawText(value, { x: x0, y: b.pdf.y, size: fs, font, color: rgb(0, 0, 0) });
  }
  // Keep the form fillable; regenerate each field's visible appearance so viewers show the values.
  if (form.getFields().length) form.updateFieldAppearances(font);
  if (opts.draftMarker) {
    const p0 = pages[0]!;
    for (const pg of pages) pg.drawText("DEMO / DRAFT - FOR REVIEW", { x: 36, y: 14, size: 9, font, color: rgb(0.75, 0.1, 0.1) });
    void p0;
  }
  pdf.setProducer("Summaverick Document Intelligence");
  const out = await pdf.save({ useObjectStreams: true });
  // Read back. Form fields: reopen and compare values. Flat pages: every written value must be on its page.
  const reopened = (await PDFDocument.load(out)).getForm();
  for (const e of edits) {
    const b = ir.blocks.find((x) => x.id === e.blockId)!;
    if (!b.pdfField) continue;
    const f = reopened.getField(b.pdfField);
    const ok = b.pdfFieldKind === "checkbox" ? (f as unknown as { isChecked(): boolean }).isChecked() === /^(yes|true|1|x|✓)$/i.test(e.value.trim()) : (f as unknown as { getText(): string | undefined }).getText() === e.value.replace(/[\r\n]+/g, " ");
    if (!ok) throw new DocError("validation_failed", `The PDF form field "${b.pdfField}" did not keep its value. Nothing was produced.`);
  }
  const { blocks } = await readLines(out);
  const squash = (t: string) => t.replace(/\s+/g, "");
  for (const e of edits) {
    const b = ir.blocks.find((x) => x.id === e.blockId)!;
    const v = squash(e.value);
    if (!v || b.pdfField) continue;
    const n = b.pdf?.page;
    const hay = squash(blocks.filter((x) => !n || x.pdf?.page === n).map((x) => x.text).join(""));
    if (!hay.includes(v)) throw new DocError("validation_failed", `A filled PDF value could not be read back${n ? ` on page ${n}` : ""}. Nothing was produced.`);
  }
  return out;
}

export function isImage(bytes: Uint8Array): "jpg" | "png" | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "png";
  return null;
}

/** A photographed or scanned image: OCR only, analysis only. */
export async function analyseImage(bytes: Uint8Array, fileName: string, documentId: string): Promise<DocumentIR> {
  const kind = isImage(bytes);
  if (!kind) throw new DocError("not_image", "This file is not a JPEG or PNG image.");
  if (bytes.length > PDF_LIMITS.maxFileBytes) throw new DocError("too_large", "The file is larger than 10 MiB.");
  if (!new RegExp(`\\.(${kind === "jpg" ? "jpe?g" : "png"})$`, "i").test(fileName)) throw new DocError("bad_extension", "The file's name does not match its contents.");
  const ocr = await runOcr(bytes, kind).catch(() => null);
  if (!ocr) throw new DocError("ocr_unavailable", "Images need OCR, which is not available on this server.");
  const blocks = ocrBlocks(ocr.pages, ocr.engine);
  return {
    documentId,
    fileName,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    blocks,
    generationBlockers: ["Images are analysis-only."],
    warnings: [`Read by OCR (${ocr.engine}, ${ocr.ms} ms). Check names and numbers: OCR can misread characters.`],
    parts: [...new Set(blocks.map((b) => b.part))],
  };
}
