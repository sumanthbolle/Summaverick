/*
 * pdf.ts — flat PDF analysis (analysis only).
 *
 * Text is read with pdf.js (no rendering, no scripts, no fonts loaded) into one
 * block per text line, with stable IDs (page + line index). Fields found in a
 * PDF go into the schema and the field report; a filled PDF is never produced:
 * a flat PDF has no fields to fill, and painting over text is not a safe edit.
 */
import { createHash } from "node:crypto";
import { DocError, type Block, type DocumentIR } from "./docx.ts";

export const PDF_LIMITS = { maxFileBytes: 10 * 1024 * 1024, maxPages: 25, maxBlocks: 4000 };

export const PDF_ANALYSIS_ONLY = "PDF: analysis only. Fields and the schema can be exported; this demo does not fill flat PDFs.";

interface TextItem {
  str: string;
  transform: number[];
  width: number;
  hasEOL?: boolean;
}

export function isPdf(bytes: Uint8Array): boolean {
  return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
}

export async function analysePdf(bytes: Uint8Array, fileName: string, documentId: string): Promise<DocumentIR> {
  if (bytes.length > PDF_LIMITS.maxFileBytes) throw new DocError("too_large", "The file is larger than 10 MiB.");
  if (!/\.pdf$/i.test(fileName)) throw new DocError("bad_extension", "This file's contents are a PDF but its name does not end in .pdf.");
  const head = Buffer.from(bytes).toString("latin1");
  if (/\/(JavaScript|JS|Launch|EmbeddedFile|RichMedia)\b/.test(head)) {
    throw new DocError("pdf_active_content", "PDFs with scripts, launch actions or embedded files are not accepted.");
  }
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  let doc;
  try {
    doc = await pdfjs.getDocument({
      data: new Uint8Array(bytes), // pdf.js takes ownership of the buffer
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      stopAtErrors: true,
      verbosity: 0,
    }).promise;
  } catch (e) {
    const name = (e as Error).name;
    if (name === "PasswordException") throw new DocError("encrypted", "Password-protected PDFs are not accepted.");
    throw new DocError("corrupt", "The PDF could not be read (it may be damaged).");
  }
  if (doc.numPages > PDF_LIMITS.maxPages) {
    await doc.destroy();
    throw new DocError("too_many_pages", `PDFs are limited to ${PDF_LIMITS.maxPages} pages in this demo.`);
  }
  const blocks: Block[] = [];
  const warnings: string[] = [];
  let emptyPages = 0;
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    const items = (content.items as TextItem[]).filter((i) => typeof i.str === "string" && i.str.length > 0);
    if (!items.some((i) => i.str.trim())) emptyPages++;
    // Group items into lines by their baseline, then order each line left to right.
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
      for (const it of line.items) {
        const x = it.transform[4] ?? 0;
        if (lastEnd !== null && x - lastEnd > 1.5 && !text.endsWith(" ") && !it.str.startsWith(" ")) text += x - lastEnd > 18 ? "   " : " ";
        text += it.str;
        lastEnd = x + (it.width ?? 0);
      }
      text = text.replace(/\s+$/, "");
      if (!text.trim()) continue;
      blocks.push({ id: `page${n}:l${i++}`, kind: "paragraph", part: `page-${n}`, text });
    }
    page.cleanup();
  }
  await doc.destroy();
  if (blocks.length > PDF_LIMITS.maxBlocks) throw new DocError("too_many_blocks", "The PDF is too long for this demo.");
  if (emptyPages) warnings.push(`${emptyPages} page${emptyPages === 1 ? " has" : "s have"} no text layer (scanned?). Those pages were not analysed: scanned PDFs need OCR, which this demo does not do.`);
  warnings.push("Text read from the PDF line by line; the preview is not the page image.");
  return {
    documentId,
    fileName,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    blocks,
    generationBlockers: [PDF_ANALYSIS_ONLY],
    warnings,
    parts: [...new Set(blocks.map((b) => b.part))],
  };
}
