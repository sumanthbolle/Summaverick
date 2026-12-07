/*
 * server.ts — the document-intelligence API for the local live demo.
 *
 * Binds to 127.0.0.1 only and answers only requests that carry the shared
 * secret the website's Worker adds when it proxies /api/document-intelligence/*
 * in local development. Sessions are owned by an HttpOnly, SameSite=Strict
 * cookie; IDs alone grant nothing. Documents, values and outputs live in memory
 * and are wiped on Clear session or after 30 minutes idle / 2 hours. Logs carry
 * the method, route shape, status and time only — never document content.
 *
 *   DOCINT_SHARED_SECRET=... node services/document-intelligence/src/server.ts
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { timingSafeEqual, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Session, SESSION_LIMITS, type Job, type Op } from "./workspace.ts";
import { DocError, LIMITS, isSlot } from "./docx.ts";
import { modelConfigFromEnv, providerStatus, type ModelConfig } from "./model.ts";

const PREFIX = "/api/document-intelligence";
const here = dirname(fileURLToPath(import.meta.url));
const SAMPLES = [
  { file: "A-board-resolution.docx", label: "Board resolution (fictional)" },
  { file: "B-client-letter.docx", label: "Client engagement letter (fictional)" },
];

export interface ServerOptions {
  secret: string;
  model: ModelConfig;
  maxConcurrentAnalyses?: number;
}

function json(res: ServerResponse, status: number, body: unknown) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(data);
}

function fail(res: ServerResponse, status: number, code: string, message: string) {
  json(res, status, { error: code, message });
}

async function readBody(req: IncomingMessage, cap: number): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > cap) throw new DocError("too_large", "The upload is too large.");
    chunks.push(c as Buffer);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

async function readJson<T>(req: IncomingMessage): Promise<T> {
  const b = await readBody(req, 512 * 1024);
  try {
    return JSON.parse(Buffer.from(b).toString("utf8")) as T;
  } catch {
    throw new DocError("bad_json", "The request body is not valid JSON.");
  }
}

function cookie(req: IncomingMessage, name: string): string | null {
  const raw = req.headers.cookie ?? "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function attachmentName(name: string): string {
  const ascii = name.replace(/[^\w .()-]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** What the client sees of a session: the IR subset, fields with evidence, review items and readiness. */
function view(s: Session, provider: object) {
  const docs = [...s.documents.values()].map((d) => ({
    id: d.id,
    fileName: d.fileName,
    role: d.role,
    format: d.format,
    sample: d.sample,
    sha256: d.ir.sha256,
    analysis: d.analysis,
    generationBlockers: d.ir.generationBlockers,
    warnings: d.ir.warnings,
    blocks: d.ir.blocks.map((b) => ({ id: b.id, kind: b.kind, part: b.part, text: b.text, table: b.table, label: b.label, heading: b.heading })),
  }));
  const fieldKeyToId = new Map(s.fields.map((f) => [f.key, f.id]));
  const fields = s.fields.map((f) => {
    const ev = s.fieldEvidence(f);
    return {
      id: f.id,
      key: f.key,
      label: f.label,
      type: f.type,
      group: f.group,
      required: f.required,
      status: f.status,
      provenance: f.provenance,
      note: f.note,
      options: f.options,
      conflict: ev.conflict,
      occurrences: f.occurrences.map((o, i) => ({
        index: i,
        documentId: o.documentId,
        ...(isSlot(o.anchor) ? { blankSlotId: o.anchor.blankSlotId } : { blockId: o.anchor.blockId, start: o.anchor.start, end: o.anchor.end, text: o.anchor.expectedText }),
      })),
    };
  });
  return {
    sessionId: s.id,
    state: s.state,
    version: s.version,
    provider,
    documents: docs,
    fields,
    reviewItems: s.reviewItems.map((r) => ({ ...r, fieldId: r.fieldKey ? fieldKeyToId.get(r.fieldKey) ?? null : null })),
    approvalProblems: s.state === "empty" ? [] : s.approvalProblems(),
    approved: s.approved
      ? { generatable: [...s.documents.values()].some((d) => d.role === "template" && d.format === "docx"), version: s.approved.version, schemaVersion: s.approved.schemaVersion, approvedAt: s.approved.approvedAt, residualWarnings: s.approved.residualWarnings, templateBundleId: s.approved.templateBundle.id, fields: s.approved.fields.map((f) => ({ key: f.key, label: f.label, type: f.type, group: f.group, required: f.required, options: f.options, example: f.occurrences.map((o) => (isSlot(o.anchor) ? "" : o.anchor.expectedText)).find(Boolean) ?? "" })) }
      : null,
    outputs: [...s.outputs.values()].map((o) => ({ id: o.id, name: o.name, bytes: o.bytes.length })),
    manifest: s.manifest,
    limits: { maxFiles: SESSION_LIMITS.maxFiles, maxFileMiB: LIMITS.maxFileBytes / 1048576, idleMinutes: SESSION_LIMITS.idleMs / 60000 },
  };
}

export function createDocintServer(opts: ServerOptions) {
  if (!opts.secret || opts.secret.length < 24) throw new Error("DOCINT_SHARED_SECRET must be set (24+ characters).");
  const sessions = new Map<string, Session>();
  let running = 0;
  const maxRunning = opts.maxConcurrentAnalyses ?? 1;

  const sweep = setInterval(() => {
    for (const [id, s] of sessions) if (s.expired()) {
      s.wipe();
      sessions.delete(id);
    }
  }, 60_000);
  sweep.unref();

  const server = createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url ?? "/", "http://local");
    let route = "unknown";
    // Non-sensitive audit line: method, route shape, status and time.
    res.once("finish", () => {
      if (process.env.DOCINT_QUIET !== "1") console.log(`[docint] ${req.method} ${route} ${res.statusCode} ${Date.now() - started}ms`);
    });
    try {
      // Only the website's proxy may call: it adds the shared secret. No CORS is ever granted.
      const given = String(req.headers["x-docint-proxy"] ?? "");
      if (!safeEqual(given, opts.secret)) return fail(res, 403, "forbidden", "Not available.");
      if (!url.pathname.startsWith(PREFIX)) return fail(res, 404, "not_found", "Not found.");
      const path = url.pathname.slice(PREFIX.length).replace(/\/+$/, "") || "/";
      const seg = path.split("/").filter(Boolean);
      const method = req.method ?? "GET";

      if (seg[0] === "status" && method === "GET") {
        route = "status";
        return json(res, 200, { provider: await providerStatus(opts.model) });
      }
      if (seg[0] === "sessions" && seg.length === 1 && method === "POST") {
        route = "sessions.create";
        if (sessions.size >= 20) return fail(res, 429, "busy", "Too many open sessions. Try again shortly.");
        const s = new Session();
        sessions.set(s.id, s);
        res.setHeader("set-cookie", `docint_sid=${s.token}; HttpOnly; SameSite=Strict; Path=${PREFIX}; Max-Age=${SESSION_LIMITS.maxAgeMs / 1000}`);
        return json(res, 201, view(s, await providerStatus(opts.model)));
      }
      if (seg[0] !== "sessions" || !seg[1]) return fail(res, 404, "not_found", "Not found.");

      // Ownership: the cookie's token must match this session. Unknown and foreign sessions look the same.
      const s = sessions.get(seg[1]);
      const token = cookie(req, "docint_sid") ?? "";
      if (!s || !safeEqual(token, s.token)) return fail(res, 404, "not_found", "This session has ended or belongs to someone else.");
      if (s.expired()) {
        s.wipe();
        sessions.delete(s.id);
        return fail(res, 410, "expired", "This session expired and its documents were deleted.");
      }
      s.touch();
      const rest = seg.slice(2);

      if (!rest.length && method === "GET") {
        route = "session.get";
        return json(res, 200, view(s, await providerStatus(opts.model)));
      }
      if (!rest.length && method === "DELETE") {
        route = "session.delete";
        s.wipe();
        sessions.delete(s.id);
        res.setHeader("set-cookie", `docint_sid=; HttpOnly; SameSite=Strict; Path=${PREFIX}; Max-Age=0`);
        return json(res, 200, { deleted: true });
      }
      if (rest[0] === "documents" && rest.length === 1 && method === "POST") {
        route = "documents.upload";
        if (s.state === "analysing") return fail(res, 409, "busy", "Wait for the analysis to finish.");
        const role = url.searchParams.get("role") === "supporting" ? "supporting" : "template";
        const rawName = String(req.headers["x-file-name"] ?? "document.docx");
        let name = rawName;
        try {
          name = decodeURIComponent(rawName);
        } catch {}
        const bytes = await readBody(req, LIMITS.maxFileBytes + 1024);
        const d = await s.addDocument(name, bytes, role);
        return json(res, 201, { documentId: d.id, view: view(s, await providerStatus(opts.model)) });
      }
      if (rest[0] === "samples" && method === "POST") {
        route = "documents.samples";
        if (s.state === "analysing") return fail(res, 409, "busy", "Wait for the analysis to finish.");
        for (const sample of SAMPLES) {
          if ([...s.documents.values()].some((d) => d.fileName === sample.file)) continue;
          await s.addDocument(sample.file, new Uint8Array(readFileSync(join(here, "..", "fixtures", sample.file))), "template", true);
        }
        return json(res, 201, view(s, await providerStatus(opts.model)));
      }
      if (rest[0] === "documents" && rest[1] && method === "DELETE") {
        route = "documents.delete";
        if (s.state === "analysing") return fail(res, 409, "busy", "Wait for the analysis to finish.");
        s.removeDocument(rest[1]);
        return json(res, 200, view(s, await providerStatus(opts.model)));
      }
      if (rest[0] === "analyse" && method === "POST") {
        route = "analyse";
        if (![...s.documents.values()].some((d) => d.role === "template")) return fail(res, 400, "no_documents", "Add a template source document first.");
        if ([...s.jobs.values()].some((j) => !j.done)) return fail(res, 409, "busy", "An analysis is already running.");
        const status = await providerStatus(opts.model);
        if (!status.online || !status.installed) return fail(res, 503, "model_offline", `Model offline: ${opts.model.model} is not available on this computer. Start Ollama, or map fields manually.`);
        if (running >= maxRunning) return fail(res, 429, "busy", "Another analysis is running on this computer. Try again in a moment.");
        const job: Job = { id: `j_${randomBytes(6).toString("hex")}`, stage: "parsing", detail: "Reading the documents", done: false, startedAt: Date.now(), controller: new AbortController(), timings: {} };
        s.jobs.set(job.id, job);
        running++;
        s.analyse(opts.model, job)
          .catch(() => {
            job.stage = "error";
            job.error = "Analysis failed.";
            job.done = true;
          })
          .finally(() => {
            running--;
            job.done = true;
            job.finishedAt ??= Date.now();
          });
        return json(res, 202, { jobId: job.id });
      }
      if (rest[0] === "jobs" && rest[1] && method === "GET") {
        route = "jobs.get";
        const job = s.jobs.get(rest[1]);
        if (!job) return fail(res, 404, "not_found", "No such job.");
        return json(res, 200, { id: job.id, stage: job.stage, detail: job.detail, done: job.done, error: job.error ?? null, elapsedMs: (job.finishedAt ?? Date.now()) - job.startedAt, timings: job.timings });
      }
      if (rest[0] === "analysis" && method === "GET") {
        route = "analysis";
        return json(res, 200, view(s, await providerStatus(opts.model)));
      }
      if (rest[0] === "mapping" && method === "PATCH") {
        route = "mapping";
        const body = await readJson<{ version: number; ops: Op[] }>(req);
        if (!Array.isArray(body.ops)) return fail(res, 400, "bad_ops", "No changes supplied.");
        s.applyOps(Number(body.version), body.ops);
        return json(res, 200, view(s, await providerStatus(opts.model)));
      }
      if (rest[0] === "approve-template" && method === "POST") {
        route = "approve";
        s.approve();
        return json(res, 200, view(s, await providerStatus(opts.model)));
      }
      if (rest[0] === "generate" && method === "POST") {
        route = "generate";
        const body = await readJson<{ approvedVersion: number; values: Record<string, unknown> }>(req);
        const t = Date.now();
        s.generate(Number(body.approvedVersion), body.values ?? {});
        return json(res, 200, { renderMs: Date.now() - t, view: view(s, await providerStatus(opts.model)) });
      }
      if (rest[0] === "outputs" && rest[1] && method === "GET") {
        route = "outputs.get";
        const o = s.outputs.get(rest[1]);
        if (!o) return fail(res, 404, "not_found", "That file is no longer available. Generate it again.");
        res.writeHead(200, {
          "content-type": o.mime,
          "content-length": o.bytes.length,
          "content-disposition": attachmentName(o.name),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        return res.end(Buffer.from(o.bytes));
      }
      return fail(res, 404, "not_found", "Not found.");
    } catch (e) {
      if (e instanceof DocError) {
        const status = e.code === "stale" ? 409 : e.code === "not_found" ? 404 : e.code === "too_large" ? 413 : 400;
        return fail(res, status, e.code, e.message);
      }
      return fail(res, 500, "internal", "Something went wrong. Nothing was saved.");
    }
  });
  return { server, sessions, close: () => { clearInterval(sweep); for (const s of sessions.values()) s.wipe(); sessions.clear(); server.close(); } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const secret = process.env.DOCINT_SHARED_SECRET ?? "";
  const port = Number(process.env.DOCINT_PORT || 8790);
  const { server } = createDocintServer({ secret, model: modelConfigFromEnv() });
  server.listen(port, "127.0.0.1", () => console.log(`[docint] listening on http://127.0.0.1:${port} (model ${modelConfigFromEnv().model})`));
}
