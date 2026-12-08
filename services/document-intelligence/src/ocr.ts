/*
 * ocr.ts — OCR for raster pages (scanned PDFs, photographs), used only where a
 * page has no text layer. Local engine: Apple Vision via the compiled
 * `ocr/bin/vision-ocr` helper (macOS model server / development machine).
 * Where no engine is available (for example inside a Worker), callers get
 * `null` and report the page as not analysed — never invented text.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export interface OcrLine {
  text: string;
  confidence: number;
  box: [number, number, number, number];
}
export interface OcrPage {
  page: number;
  width: number;
  height: number;
  lines: OcrLine[];
}
export interface OcrResult {
  engine: string;
  pages: OcrPage[];
  ms: number;
}

function binary(): string | null {
  const env = typeof process !== "undefined" ? process.env.DOCINT_OCR_BIN : undefined;
  if (env && existsSync(env)) return env;
  try {
    const local = fileURLToPath(new URL("../ocr/bin/vision-ocr", import.meta.url));
    return existsSync(local) ? local : null;
  } catch {
    return null;
  }
}

// An OCR service (the PaddleOCR sidecar, or any engine) reachable over HTTP. Set
// DOCINT_OCR_URL to its endpoint; it takes the raw image/PDF bytes and returns the
// same { engine, pages } shape as the local binary. Used in local dev and in
// production, where the engine runs on the self-hosted model server, not the Worker.
function serviceUrl(): string | null {
  const u = typeof process !== "undefined" ? process.env.DOCINT_OCR_URL : undefined;
  return u && /^https?:\/\//.test(u) ? u : null;
}

export function ocrAvailable(): boolean {
  try {
    if (serviceUrl()) return true;
    return typeof process !== "undefined" && process.platform === "darwin" && !!binary();
  } catch {
    return false;
  }
}

async function runOcrHttp(url: string, bytes: Uint8Array, kind: "pdf" | "jpg" | "png", pages?: number[]): Promise<OcrResult | null> {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120_000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/octet-stream", "x-file-kind": kind, ...(pages?.length ? { "x-pages": pages.join(",") } : {}) },
      body: bytes as unknown as BodyInit,
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`OCR service ${res.status}`);
    const parsed = (await res.json()) as { engine: string; pages: OcrPage[] };
    if (!Array.isArray(parsed.pages)) throw new Error("OCR service returned no pages");
    return { engine: parsed.engine || "http", pages: parsed.pages, ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

/** OCR the given pages (1-based) of a PDF, or the whole image. Returns null when no engine is available. */
export async function runOcr(bytes: Uint8Array, kind: "pdf" | "jpg" | "png", pages?: number[]): Promise<OcrResult | null> {
  const url = serviceUrl();
  if (url) return runOcrHttp(url, bytes, kind, pages);
  if (!ocrAvailable()) return null;
  const bin = binary()!;
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFile } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "docint-ocr-"));
  const file = join(dir, `input.${kind}`);
  try {
    writeFileSync(file, bytes, { mode: 0o600 });
    const started = Date.now();
    const out = await new Promise<string>((resolve, reject) =>
      execFile(bin, pages?.length ? [file, pages.join(",")] : [file], { maxBuffer: 16 * 1024 * 1024, timeout: 60_000 }, (err, stdout) => (err ? reject(err) : resolve(stdout))),
    );
    const parsed = JSON.parse(out) as { engine: string; pages: OcrPage[] };
    return { ...parsed, ms: Date.now() - started };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
