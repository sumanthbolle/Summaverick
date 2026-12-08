/**
 * Summaverick Transform API (/api/transform/orgs/:org/applications/...).
 *
 * Application Engine: server-side state machine, revision checks, idempotent
 * executions (unique key per input version), audit. Virtual Data Engine and
 * Transform Engine: services/document-intelligence/src/transform.ts (pure).
 * Template Engine: generateDocuments() from the document engine.
 *
 * Work runs when the client calls POST .../process: queued executions are
 * claimed and run; a refresh resumes by calling process again. A stale execution
 * (its input revision is no longer current) never replaces newer state.
 */
import type { Ctx, Env, RouteDef, RouteMaker } from "../types";
import { error, json, newId, nowMs, ok, readJson } from "../lib/json";
import { getUserById } from "../db/queries";
import { atLeast, audit, blobs, getTemplate, loadAliases, recordAlias, roleIn, StoreError, templateDocuments, type Role, type TemplateSchema } from "../docint/store";
import { paths } from "../docint/vault";
import { modelConfig, toPdf } from "../docint/api";
import { zipSync, strToU8 } from "fflate";
import { Session } from "../../services/document-intelligence/src/workspace.ts";
import { generateDocuments } from "../../services/document-intelligence/src/workspace.ts";
import { discover } from "../../services/document-intelligence/src/discovery.ts";
import { DocError, LIMITS } from "../../services/document-intelligence/src/docx.ts";
import {
  applyDataOps,
  bindValues,
  buildDataset,
  csvSource,
  dataProblems,
  fromDiscovery,
  jsonSource,
  mapHash,
  resolveMap,
  schemaFingerprint,
  TransformError,
  type DataOp,
  type Dataset,
  type FieldMap,
  type SourceResult,
  type TransformMapDef,
} from "../../services/document-intelligence/src/transform.ts";

const P = "/api/transform";
const DAY = 86_400_000;
const RETENTION = { openDays: 30, closedDays: 14, cancelledDays: 1 };
const MAX_SOURCES = 10;

type State = "CREATED" | "PROCESSING" | "REVIEW" | "TEMPLATE_SELECTION" | "GENERATING" | "GENERATED" | "APPROVED" | "CLOSED_COMPLETE" | "FAILED" | "CANCELLED";

interface AppRow {
  id: string;
  org_id: string;
  title: string;
  state: State;
  failed_stage: string | null;
  data_revision: number;
  confirmed_revision: number | null;
  selection_json: string | null;
  mappings_json: string | null;
  outputs_json: string | null;
  approval_json: string | null;
  options_json: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
  receipt_ack_at: number | null;
  expires_at: number;
}

interface Output {
  id: string;
  templateId: string;
  version: number;
  name: string;
  mime: string;
  sha256: string;
  bytes: number;
  kind: "draft" | "final";
  dataRevision: number;
  mapHash: string;
}

/** Allowed transitions. Edits move back to REVIEW / TEMPLATE_SELECTION and invalidate later stages. */
const NEXT: Record<State, State[]> = {
  CREATED: ["PROCESSING", "CANCELLED"],
  PROCESSING: ["REVIEW", "FAILED", "CANCELLED"],
  REVIEW: ["TEMPLATE_SELECTION", "REVIEW", "CANCELLED"],
  TEMPLATE_SELECTION: ["GENERATING", "REVIEW", "TEMPLATE_SELECTION", "CANCELLED"],
  GENERATING: ["GENERATED", "FAILED", "TEMPLATE_SELECTION", "REVIEW"],
  GENERATED: ["APPROVED", "GENERATING", "TEMPLATE_SELECTION", "REVIEW", "CANCELLED"],
  APPROVED: ["CLOSED_COMPLETE", "REVIEW", "TEMPLATE_SELECTION", "GENERATING"],
  CLOSED_COMPLETE: [],
  FAILED: ["PROCESSING", "GENERATING", "CANCELLED", "REVIEW"],
  CANCELLED: [],
};

class Conflict extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function fail(e: unknown): Response {
  if (e instanceof Conflict) return error(e.status, e.code, e.message);
  if (e instanceof StoreError) return error(e.status, e.code, e.message);
  if (e instanceof TransformError) return error(e.code === "stale" ? 409 : 422, e.code, e.message);
  if (e instanceof DocError) return error(422, e.code, e.message);
  console.error("transform error", (e as Error)?.name, String((e as Error)?.message ?? "").slice(0, 160));
  return error(500, "server_error", "Something went wrong.");
}

async function member(ctx: Ctx, need: Role = "member") {
  if (!ctx.session.userId) throw new Conflict(401, "unauthorized", "Sign in to continue.");
  const u = await getUserById(ctx.env.DB, ctx.session.userId);
  if (!u?.email) throw new Conflict(401, "unauthorized", "Sign in to continue.");
  const org = ctx.params.org ?? "";
  const role = await roleIn(ctx.env, org, u.id);
  if (!role) throw new Conflict(404, "not_found", "No such workspace.");
  if (!atLeast(role, need)) throw new Conflict(403, "forbidden", "Your role does not allow this.");
  return { userId: u.id, org, role };
}

async function load(env: Env, org: string, id: string): Promise<AppRow> {
  // Every lookup is scoped to the firm: an id from another firm is simply not found.
  const r = await env.DB.prepare(`SELECT * FROM tr_applications WHERE id = ? AND org_id = ?`).bind(id, org).first<AppRow>();
  if (!r) throw new Conflict(404, "not_found", "No such application.");
  return r;
}

async function setState(env: Env, app: AppRow, to: State, extra: Partial<AppRow> = {}, actor = "system") {
  if (app.state !== to && !NEXT[app.state].includes(to)) throw new Conflict(409, "bad_transition", `Cannot move from ${app.state} to ${to}.`);
  const now = Math.max(nowMs(), app.updated_at + 1);
  const cols = Object.keys(extra) as (keyof AppRow)[];
  const sets = ["state = ?", "updated_at = ?", ...cols.map((c) => `${c} = ?`)].join(", ");
  // Optimistic: the row must not have changed since it was read.
  const r = await env.DB.prepare(`UPDATE tr_applications SET ${sets} WHERE id = ? AND updated_at = ?`)
    .bind(to, now, ...cols.map((c) => (extra[c] ?? null) as never), app.id, app.updated_at)
    .run();
  if (!r.meta.changes) throw new Conflict(409, "stale", "The application changed in another window. Reload and try again.");
  if (app.state !== to) await audit(env, app.org_id, actor, `application.${to.toLowerCase()}`, app.id);
  Object.assign(app, extra, { state: to, updated_at: now });
}

async function getData(env: Env, app: AppRow): Promise<Dataset | null> {
  const b = await blobs(env).get(app.org_id, paths.appData(app.org_id, app.id));
  return b ? (JSON.parse(new TextDecoder().decode(b)) as Dataset) : null;
}
async function putData(env: Env, app: AppRow, ds: Dataset) {
  await blobs(env).put(app.org_id, paths.appData(app.org_id, app.id), new TextEncoder().encode(JSON.stringify(ds)));
}

const outputsOf = (app: AppRow): Output[] => (app.outputs_json ? JSON.parse(app.outputs_json) : []);
const selectionOf = (app: AppRow): { templateId: string; version: number }[] => (app.selection_json ? JSON.parse(app.selection_json) : []);
const mappingsOf = (app: AppRow): Record<string, TransformMapDef> => (app.mappings_json ? JSON.parse(app.mappings_json) : {});

async function sha256(b: Uint8Array) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Drop generated files and approval (values, mappings or templates changed). */
async function invalidateOutputs(env: Env, app: AppRow): Promise<Partial<AppRow>> {
  for (const o of outputsOf(app)) await env.BODIES.delete(paths.appOutput(app.org_id, app.id, o.id));
  await env.DB.prepare(`UPDATE tr_executions SET status = 'superseded', updated_at = ? WHERE application_id = ? AND kind IN ('generate','finalise') AND status IN ('queued','succeeded')`).bind(nowMs(), app.id).run();
  return { outputs_json: "[]", approval_json: null };
}

async function enqueue(env: Env, app: AppRow, kind: "retrieve" | "generate" | "finalise", key: string, revision: number): Promise<{ id: string; created: boolean }> {
  const id = newId("exe");
  const r = await env.DB.prepare(`INSERT OR IGNORE INTO tr_executions (id, application_id, org_id, kind, idem_key, input_revision, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`)
    .bind(id, app.id, app.org_id, kind, key, revision, nowMs(), nowMs())
    .run();
  if (r.meta.changes) return { id, created: true };
  const existing = await env.DB.prepare(`SELECT id FROM tr_executions WHERE idem_key = ?`).bind(key).first<{ id: string }>();
  return { id: existing!.id, created: false };
}

// ---------------------------------------------------------------- execution handlers

async function runRetrieve(env: Env, app: AppRow, exe: { id: string; input_revision: number }) {
  const atts = (await env.DB.prepare(`SELECT * FROM tr_attachments WHERE application_id = ? ORDER BY created_at`).bind(app.id).all<{ id: string; file_name: string; format: string }>()).results ?? [];
  const useModel = !!(app.options_json && JSON.parse(app.options_json).useModel);
  const cfg = useModel ? modelConfig(env) : null;
  const results: SourceResult[] = [];
  const perFile: Record<string, unknown> = {};
  let modelCalls = 0;
  const t0 = Date.now();
  for (const a of atts) {
    const bytes = await blobs(env).get(app.org_id, paths.appSource(app.org_id, app.id, a.id));
    if (!bytes) throw new Error("source missing");
    try {
      if (a.format === "csv") results.push(csvSource(a.id, a.file_name, new TextDecoder().decode(bytes)));
      else if (a.format === "json") results.push(jsonSource(a.id, a.file_name, new TextDecoder().decode(bytes)));
      else {
        const s = new Session();
        const d = await s.addDocument(a.file_name, bytes, "template");
        const r = await discover(d.ir, cfg, () => {}, undefined, cfg ? "hybrid" : "deterministic");
        modelCalls += r.stats.modelCalls ?? 0;
        results.push(fromDiscovery(a.id, a.file_name, r.fields));
        perFile[a.id] = { status: "ok", fields: r.fields.length, warnings: d.ir.warnings, blockers: d.ir.generationBlockers, modelCalls: r.stats.modelCalls ?? 0 };
        continue;
      }
      perFile[a.id] = { status: "ok", fields: results[results.length - 1]!.fields.length };
    } catch (e) {
      perFile[a.id] = { status: "failed", error: (e as Error).message.slice(0, 200) };
    }
  }
  for (const [id, r] of Object.entries(perFile)) await env.DB.prepare(`UPDATE tr_attachments SET result_json = ? WHERE id = ?`).bind(JSON.stringify(r), id).run();
  if (!results.length) throw new Error("No source could be read. Check the files and retry.");
  const ds = buildDataset(results, 1);
  await putData(env, app, ds);
  return { metrics: { ms: Date.now() - t0, modelCalls, sources: atts.length, fields: ds.fields.length, model: cfg ? cfg.model : null }, next: { state: "REVIEW" as State, extra: { data_revision: 1 } } };
}

async function renderFor(env: Env, app: AppRow, ds: Dataset, final: boolean) {
  const outs: Output[] = [];
  const problems: string[] = [];
  const maps = mappingsOf(app);
  for (const sel of selectionOf(app)) {
    const t = await getTemplate(env, app.org_id, sel.templateId, sel.version);
    const schema = JSON.parse(t.schema_json) as TemplateSchema;
    const map = maps[sel.templateId];
    if (!map) {
      problems.push(`${t.name}: no mapping.`);
      continue;
    }
    const bound = bindValues(ds, map, { fields: schema.fields, repeats: schema.repeats });
    if (bound.errors.length || bound.missing.length || bound.pending.length) {
      problems.push(`${t.name}: ${[...bound.errors, ...bound.missing.map((m) => `${m} has no value`), ...bound.pending.map((p) => `${p} mapping not approved`)].join("; ")}`);
      continue;
    }
    const docs = await templateDocuments(env, t);
    try {
      const g = await generateDocuments({ fields: schema.fields, schemaVersion: schema.schemaVersion, version: schema.mappingVersion, repeats: schema.repeats ?? [] }, docs, bound.values, { draftMarker: !final });
      for (const o of g.outputs) {
        if (o.name.endsWith(".zip")) continue;
        const id = newId("art");
        await blobs(env).put(app.org_id, paths.appOutput(app.org_id, app.id, id), o.bytes);
        outs.push({ id, templateId: t.id, version: t.version, name: o.name, mime: o.mime, sha256: await sha256(o.bytes), bytes: o.bytes.length, kind: final ? "final" : "draft", dataRevision: ds.revision, mapHash: mapHash(map) });
        // PDF copy of each Word document (Browser Run). The Word file stays authoritative; if PDF is unavailable it is simply skipped.
        if (!o.name.endsWith(".docx")) continue;
        const pdf = await toPdf(env, o.bytes, o.name);
        if (!pdf) continue;
        const pid = newId("art");
        const pdfName = o.name.replace(/\.docx$/i, ".pdf");
        await blobs(env).put(app.org_id, paths.appOutput(app.org_id, app.id, pid), pdf);
        outs.push({ id: pid, templateId: t.id, version: t.version, name: pdfName, mime: "application/pdf", sha256: await sha256(pdf), bytes: pdf.length, kind: final ? "final" : "draft", dataRevision: ds.revision, mapHash: mapHash(map) });
      }
    } catch (e) {
      problems.push(`${t.name}: ${(e as Error).message}`);
    }
  }
  return { outs, problems };
}

async function runGenerate(env: Env, app: AppRow, exe: { input_revision: number }) {
  const ds = await getData(env, app);
  if (!ds) throw new Error("No data.");
  const t0 = Date.now();
  const { outs, problems } = await renderFor(env, app, ds, false);
  // Per-template status: partial success is shown; approval requires every selected template.
  return { metrics: { ms: Date.now() - t0, artifacts: outs.length, problems, modelCalls: 0 }, outs, problems, next: { state: "GENERATED" as State } };
}

async function process(env: Env, app: AppRow, actor: string): Promise<{ ran: number }> {
  let ran = 0;
  for (;;) {
    const exe = await env.DB.prepare(`SELECT * FROM tr_executions WHERE application_id = ? AND status = 'queued' ORDER BY created_at LIMIT 1`).bind(app.id).first<{ id: string; kind: string; input_revision: number; attempts: number }>();
    if (!exe) break;
    // Claim it (another tab may be processing too).
    const claim = await env.DB.prepare(`UPDATE tr_executions SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'queued'`).bind(nowMs(), exe.id).run();
    if (!claim.meta.changes) continue;
    ran++;
    try {
      if (exe.kind === "retrieve") {
        const r = await runRetrieve(env, app, exe);
        await env.DB.prepare(`UPDATE tr_executions SET status = 'succeeded', metrics_json = ?, updated_at = ? WHERE id = ?`).bind(JSON.stringify(r.metrics), nowMs(), exe.id).run();
        Object.assign(app, await load(env, app.org_id, app.id));
        await setState(env, app, r.next.state, r.next.extra, actor);
      } else if (exe.kind === "generate") {
        const r = await runGenerate(env, app, exe);
        Object.assign(app, await load(env, app.org_id, app.id));
        // A stale completion (data changed meanwhile) is discarded.
        if (app.data_revision !== exe.input_revision || app.state !== "GENERATING") {
          for (const o of r.outs) await env.BODIES.delete(paths.appOutput(app.org_id, app.id, o.id));
          await env.DB.prepare(`UPDATE tr_executions SET status = 'superseded', updated_at = ? WHERE id = ?`).bind(nowMs(), exe.id).run();
          continue;
        }
        await env.DB.prepare(`UPDATE tr_executions SET status = ?, metrics_json = ?, error = ?, updated_at = ? WHERE id = ?`).bind(r.problems.length && !r.outs.length ? "failed" : "succeeded", JSON.stringify(r.metrics), r.problems.join(" | ") || null, nowMs(), exe.id).run();
        if (!r.outs.length) await setState(env, app, "FAILED", { failed_stage: "generate" }, actor);
        else await setState(env, app, "GENERATED", { outputs_json: JSON.stringify(r.outs) }, actor);
      }
    } catch (e) {
      await env.DB.prepare(`UPDATE tr_executions SET status = 'failed', error = ?, updated_at = ? WHERE id = ?`).bind(String((e as Error).message).slice(0, 300), nowMs(), exe.id).run();
      Object.assign(app, await load(env, app.org_id, app.id));
      if (app.state === "PROCESSING" || app.state === "GENERATING") await setState(env, app, "FAILED", { failed_stage: exe.kind }, actor);
    }
  }
  return { ran };
}

// ---------------------------------------------------------------- view

async function view(env: Env, app: AppRow, withData = true) {
  // A short, stable per-firm number for display (1-based, by creation order).
  const seq = await env.DB.prepare(`SELECT COUNT(*) AS n FROM tr_applications WHERE org_id = ? AND state != 'CANCELLED' AND created_at <= ?`).bind(app.org_id, app.created_at).first<{ n: number }>();
  const number = seq?.n ?? 1;
  const atts = (await env.DB.prepare(`SELECT id, file_name, format, bytes, sha256, result_json, created_at FROM tr_attachments WHERE application_id = ? ORDER BY created_at`).bind(app.id).all()).results ?? [];
  const exes = (await env.DB.prepare(`SELECT id, kind, status, attempts, error, metrics_json, input_revision, created_at, updated_at FROM tr_executions WHERE application_id = ? ORDER BY created_at`).bind(app.id).all()).results ?? [];
  const ds = withData ? await getData(env, app) : null;
  const sel = selectionOf(app);
  const templates = await Promise.all(
    sel.map(async (s) => {
      const t = await getTemplate(env, app.org_id, s.templateId, s.version).catch(() => null);
      if (!t) return null;
      const schema = JSON.parse(t.schema_json) as TemplateSchema;
      const map = mappingsOf(app)[s.templateId];
      const bound = ds && map ? bindValues(ds, map, { fields: schema.fields, repeats: schema.repeats }) : null;
      return {
        id: t.id,
        version: t.version,
        name: t.name,
        fields: schema.fields.map((f) => ({ key: f.key, label: f.label, type: f.type, required: f.required, list: (schema.repeats ?? []).find((g) => g.fieldKeys.includes(f.key))?.key ?? null })),
        lists: (schema.repeats ?? []).map((g) => ({ key: g.key, label: g.label, fieldKeys: g.fieldKeys })),
        map: map ?? null,
        readiness: bound ? { missing: bound.missing, errors: bound.errors, pending: bound.pending, ready: !bound.missing.length && !bound.errors.length && !bound.pending.length } : null,
      };
    }),
  );
  return {
    application: {
      id: app.id,
      number,
      title: app.title,
      state: app.state,
      failedStage: app.failed_stage,
      dataRevision: app.data_revision,
      confirmedRevision: app.confirmed_revision,
      createdAt: app.created_at,
      updatedAt: app.updated_at,
      closedAt: app.closed_at,
      receiptAcknowledgedAt: app.receipt_ack_at,
      expiresAt: app.expires_at,
      options: app.options_json ? JSON.parse(app.options_json) : {},
    },
    attachments: atts.map((a: Record<string, unknown>) => ({ ...a, result: a.result_json ? JSON.parse(String(a.result_json)) : null, result_json: undefined })),
    executions: exes.map((x: Record<string, unknown>) => ({ ...x, metrics: x.metrics_json ? JSON.parse(String(x.metrics_json)) : null, metrics_json: undefined })),
    data: ds,
    dataProblems: ds ? dataProblems(ds) : [],
    templates: templates.filter(Boolean),
    outputs: outputsOf(app),
    approval: app.approval_json ? JSON.parse(app.approval_json) : null,
  };
}

const formatOf = (name: string, bytes: Uint8Array): string | null => {
  if (bytes[0] === 0x25 && bytes[1] === 0x50) return "pdf";
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return /\.docx$/i.test(name) ? "docx" : null;
  if ((bytes[0] === 0xff && bytes[1] === 0xd8) || (bytes[0] === 0x89 && bytes[1] === 0x50)) return "image";
  if (/\.csv$/i.test(name)) return "csv";
  if (/\.json$/i.test(name)) return "json";
  if (/\.docx$/i.test(name)) return "docx"; // validated (and rejected) by the parser at retrieval
  return null;
};

// ---------------------------------------------------------------- routes

export function transformRoutes(route: RouteMaker): RouteDef[] {
  const R = (method: string, path: string, fn: (req: Request, ctx: Ctx, m: Awaited<ReturnType<typeof member>>) => Promise<Response>, need: Role = "member") =>
    route(method, `${P}/orgs/:org${path}`, async (req, ctx) => {
      try {
        return await fn(req, ctx, await member(ctx, need));
      } catch (e) {
        return fail(e);
      }
    });

  return [
    R("GET", "/applications", async (_req, ctx, m) => {
      const r = await ctx.env.DB.prepare(
        `SELECT a.id, a.title, a.state, a.created_at, a.updated_at,
           (SELECT COUNT(*) FROM tr_attachments t WHERE t.application_id = a.id) AS attachments,
           (SELECT COUNT(*) FROM tr_applications b WHERE b.org_id = a.org_id AND b.state != 'CANCELLED' AND b.created_at <= a.created_at) AS number
         FROM tr_applications a WHERE a.org_id = ? AND a.state != 'CANCELLED' ORDER BY a.updated_at DESC LIMIT 200`,
      )
        .bind(m.org)
        .all();
      return ok({ applications: r.results ?? [] });
    }),

    // Create the record; files are added next, then committed (retrieval is queued only on commit).
    R("POST", "/applications", async (req, ctx, m) => {
      const body = await readJson<{ title?: string; useModel?: boolean }>(req);
      const id = newId("app");
      const now = nowMs();
      const title = String(body?.title ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 140) || `Application ${new Date(now).toISOString().slice(0, 10)}`;
      await ctx.env.DB.prepare(`INSERT INTO tr_applications (id, org_id, title, state, data_revision, options_json, created_by, created_at, updated_at, expires_at) VALUES (?, ?, ?, 'CREATED', 0, ?, ?, ?, ?, ?)`)
        .bind(id, m.org, title, JSON.stringify({ useModel: body?.useModel !== false }), m.userId, now, now, now + RETENTION.openDays * DAY)
        .run();
      await audit(ctx.env, m.org, m.userId, "application.created", id);
      return json(await view(ctx.env, await load(ctx.env, m.org, id)), { status: 201 });
    }),

    R("POST", "/applications/:id/attachments", async (req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (app.state !== "CREATED") throw new Conflict(409, "committed", "Sources are committed; start a new application to add more.");
      const count = await ctx.env.DB.prepare(`SELECT COUNT(*) AS n FROM tr_attachments WHERE application_id = ?`).bind(app.id).first<{ n: number }>();
      if ((count?.n ?? 0) >= MAX_SOURCES) throw new Conflict(400, "too_many", `At most ${MAX_SOURCES} source files.`);
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (!bytes.length) throw new Conflict(400, "empty", "The file is empty.");
      if (bytes.length > LIMITS.maxFileBytes) throw new Conflict(413, "too_large", "The file is larger than 10 MiB.");
      const name = decodeURIComponent(req.headers.get("x-file-name") ?? "source").replace(/[^\w .()&'-]/g, "_").slice(0, 120);
      const format = formatOf(name, bytes);
      if (!format) throw new Conflict(415, "unsupported", "Supported sources: Word (.docx), PDF, JPEG/PNG scans, CSV and JSON.");
      // Word/PDF/images are validated now (macros, encryption, traversal, active content); the file is refused before storage.
      if (format === "docx" || format === "pdf" || format === "image") await new Session().addDocument(name, bytes, "template");
      if (format === "json") JSON.parse(new TextDecoder().decode(bytes));
      const id = newId("att");
      await blobs(ctx.env).put(m.org, paths.appSource(m.org, app.id, id), bytes);
      await ctx.env.DB.prepare(`INSERT INTO tr_attachments (id, application_id, org_id, kind, file_name, format, sha256, bytes, created_at) VALUES (?, ?, ?, 'source', ?, ?, ?, ?, ?)`)
        .bind(id, app.id, m.org, name, format, await sha256(bytes), bytes.length, nowMs())
        .run();
      return json(await view(ctx.env, app, false), { status: 201 });
    }),

    R("DELETE", "/applications/:id/attachments/:att", async (_req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (app.state !== "CREATED") throw new Conflict(409, "committed", "Sources are committed.");
      await ctx.env.BODIES.delete(paths.appSource(m.org, app.id, ctx.params.att ?? ""));
      await ctx.env.DB.prepare(`DELETE FROM tr_attachments WHERE id = ? AND application_id = ?`).bind(ctx.params.att ?? "", app.id).run();
      return json(await view(ctx.env, app, false));
    }),

    // Commit sources and queue retrieval (idempotent: one retrieval per application).
    R("POST", "/applications/:id/commit", async (_req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      const n = await ctx.env.DB.prepare(`SELECT COUNT(*) AS n FROM tr_attachments WHERE application_id = ?`).bind(app.id).first<{ n: number }>();
      if (!n?.n) throw new Conflict(400, "no_sources", "Add at least one source file.");
      await enqueue(ctx.env, app, "retrieve", `${app.id}:retrieve:0`, 0);
      if (app.state === "CREATED") await setState(ctx.env, app, "PROCESSING", {}, m.userId);
      return json(await view(ctx.env, app, false));
    }),

    R("POST", "/applications/:id/process", async (_req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      const r = await process(ctx.env, app, m.userId);
      return json({ ran: r.ran, ...(await view(ctx.env, await load(ctx.env, m.org, app.id))) });
    }),

    R("POST", "/applications/:id/retry", async (_req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (app.state !== "FAILED") throw new Conflict(409, "not_failed", "Nothing to retry.");
      await ctx.env.DB.prepare(`UPDATE tr_executions SET status = 'queued', updated_at = ? WHERE application_id = ? AND status = 'failed' AND kind = ?`).bind(nowMs(), app.id, app.failed_stage === "generate" ? "generate" : "retrieve").run();
      await setState(ctx.env, app, app.failed_stage === "generate" ? "GENERATING" : "PROCESSING", { failed_stage: null }, m.userId);
      return json(await view(ctx.env, app, false));
    }),

    R("GET", "/applications/:id", async (_req, ctx, m) => json(await view(ctx.env, await load(ctx.env, m.org, ctx.params.id ?? "")))),

    // Review edits (revision-checked). Any edit invalidates mappings' readiness, drafts and approval.
    R("PATCH", "/applications/:id/data", async (req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (["CREATED", "PROCESSING", "CLOSED_COMPLETE", "CANCELLED"].includes(app.state)) throw new Conflict(409, "not_editable", "The information cannot be edited now.");
      const body = await readJson<{ revision?: number; ops?: DataOp[] }>(req);
      const ds = await getData(ctx.env, app);
      if (!ds || !Array.isArray(body?.ops)) throw new Conflict(400, "bad_request", "Invalid change.");
      if (Number(body!.revision) !== app.data_revision) throw new TransformError("stale", "The information changed since you loaded it. Reload and try again.");
      const next = applyDataOps(ds, ds.revision, body!.ops);
      await putData(ctx.env, app, next);
      const extra: Partial<AppRow> = { data_revision: next.revision, confirmed_revision: null, ...(outputsOf(app).length || app.approval_json ? await invalidateOutputs(ctx.env, app) : {}) };
      await setState(ctx.env, app, "REVIEW", extra, m.userId);
      await audit(ctx.env, m.org, m.userId, "application.data_edited", app.id);
      return json(await view(ctx.env, app));
    }),

    R("POST", "/applications/:id/confirm-data", async (req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      const body = await readJson<{ revision?: number }>(req);
      if (Number(body?.revision) !== app.data_revision) throw new TransformError("stale", "The information changed. Review the latest version.");
      const ds = await getData(ctx.env, app);
      const problems = ds ? dataProblems(ds) : ["No information."];
      if (problems.length) throw new Conflict(422, "unresolved", problems.join(" "));
      await setState(ctx.env, app, "TEMPLATE_SELECTION", { confirmed_revision: app.data_revision }, m.userId);
      return json(await view(ctx.env, app));
    }),

    // Select templates: maps are proposed (saved approved maps first) for each.
    R("PUT", "/applications/:id/templates", async (req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (!["TEMPLATE_SELECTION", "GENERATED", "APPROVED", "FAILED"].includes(app.state) || app.confirmed_revision !== app.data_revision) throw new Conflict(409, "confirm_first", "Confirm the retrieved information first.");
      const body = await readJson<{ templateIds?: string[] }>(req);
      const ds = (await getData(ctx.env, app))!;
      const aliases = await loadAliases(ctx.env, m.org);
      const sel: { templateId: string; version: number }[] = [];
      const maps: Record<string, TransformMapDef> = {};
      const drift: Record<string, string[]> = {};
      for (const tid of (body?.templateIds ?? []).slice(0, 10)) {
        const t = await getTemplate(ctx.env, m.org, tid);
        if (t.archived_at) continue;
        const schema = JSON.parse(t.schema_json) as TemplateSchema;
        const saved = await ctx.env.DB.prepare(`SELECT map_json FROM tr_maps WHERE org_id = ? AND template_id = ? ORDER BY approved_at DESC LIMIT 1`).bind(m.org, t.id).first<{ map_json: string }>();
        const r = resolveMap(ds, { id: t.id, version: t.version, fields: schema.fields, repeats: schema.repeats }, saved ? (JSON.parse(saved.map_json) as TransformMapDef) : null, aliases);
        sel.push({ templateId: t.id, version: t.version });
        maps[t.id] = r.map;
        drift[t.id] = r.drift;
      }
      const extra = { selection_json: JSON.stringify(sel), mappings_json: JSON.stringify(maps), ...(await invalidateOutputs(ctx.env, app)) };
      await setState(ctx.env, app, "TEMPLATE_SELECTION", extra, m.userId);
      return json({ drift, ...(await view(ctx.env, app)) });
    }),

    // Edit / approve mappings for one template; optionally save as the firm's reusable map.
    R("PUT", "/applications/:id/mappings/:tpl", async (req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (!["TEMPLATE_SELECTION", "GENERATED", "APPROVED", "FAILED"].includes(app.state)) throw new Conflict(409, "not_editable", "Mappings cannot be edited now.");
      const maps = mappingsOf(app);
      const current = maps[ctx.params.tpl ?? ""];
      if (!current) throw new Conflict(404, "not_found", "That template is not selected.");
      const body = await readJson<{ fieldMaps?: FieldMap[]; save?: boolean }>(req);
      const ds = (await getData(ctx.env, app))!;
      const keys = new Set(ds.fields.map((f) => f.key));
      const targets = new Set(current.fieldMaps.map((f) => f.target));
      const next = (body?.fieldMaps ?? current.fieldMaps)
        .filter((f) => targets.has(f.target))
        .map((f) => {
          if (f.sources.some((k) => !keys.has(k))) throw new Conflict(422, "bad_source", `Unknown source field for ${f.target}.`);
          return { target: f.target, sources: f.sources.slice(0, 5), operation: f.operation, params: f.params, status: f.status === "approved" ? "approved" : f.sources.length || f.operation === "constant" ? "suggested" : "unmapped", provenance: f.provenance ?? "manual", columns: f.columns } as FieldMap;
        });
      // Validate operators now (unknown ones are refused, not stored).
      const { OPERATIONS } = await import("../../services/document-intelligence/src/transform.ts");
      for (const f of next) if (!(OPERATIONS as readonly string[]).includes(f.operation)) throw new Conflict(422, "bad_operation", `Unknown operation “${f.operation}”.`);
      maps[current.templateId] = { ...current, sourceFingerprint: schemaFingerprint(ds), fieldMaps: next };
      if (body?.save) {
        if (!next.every((f) => f.status === "approved" || f.status === "unmapped")) throw new Conflict(422, "not_approved", "Approve every mapping before saving it for reuse.");
        await ctx.env.DB.prepare(`INSERT INTO tr_maps (id, org_id, template_id, template_version, source_fingerprint, map_json, map_hash, approved_by, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .bind(newId("map"), m.org, current.templateId, current.templateVersion, schemaFingerprint(ds), JSON.stringify(maps[current.templateId]), mapHash(maps[current.templateId]!), m.userId, nowMs())
          .run();
        await audit(ctx.env, m.org, m.userId, "map.saved", current.templateId);
        // Learn canonical aliases: a source mapped by hand (not by its exact name) to a target.
        const ds2 = ds.fields;
        for (const f of next) {
          if (f.status !== "approved") continue;
          for (const srcKey of f.sources) {
            const label = ds2.find((x) => x.key === srcKey)?.label ?? srcKey;
            await recordAlias(ctx.env, m.org, f.target, srcKey, label);
          }
        }
      }
      await setState(ctx.env, app, "TEMPLATE_SELECTION", { mappings_json: JSON.stringify(maps), ...(await invalidateOutputs(ctx.env, app)) }, m.userId);
      return json(await view(ctx.env, app));
    }),

    // Generate drafts for the current revision (idempotent per revision + templates + maps).
    R("POST", "/applications/:id/generate", async (_req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (!["TEMPLATE_SELECTION", "FAILED", "GENERATED"].includes(app.state)) throw new Conflict(409, "not_ready", "Select templates and approve mappings first.");
      if (app.confirmed_revision !== app.data_revision) throw new Conflict(409, "confirm_first", "Confirm the latest information first.");
      const sel = selectionOf(app);
      if (!sel.length) throw new Conflict(400, "no_templates", "Select at least one template.");
      const maps = mappingsOf(app);
      const key = `${app.id}:generate:r${app.data_revision}:${sel.map((s) => `${s.templateId}@${s.version}#${maps[s.templateId] ? mapHash(maps[s.templateId]!) : "-"}`).join(",")}`;
      if (app.state === "GENERATED") throw new Conflict(409, "already_generated", "These drafts are current. Change information, templates or mappings to regenerate.");
      const e = await enqueue(ctx.env, app, "generate", key, app.data_revision);
      await setState(ctx.env, app, "GENERATING", {}, m.userId);
      return json({ executionId: e.id, duplicate: !e.created, ...(await view(ctx.env, app, false)) });
    }),

    // Approve: every selected template must have a current draft; finals are produced and bound.
    R("POST", "/applications/:id/approve", async (req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (app.state !== "GENERATED") throw new Conflict(409, "not_generated", "Generate the drafts first.");
      const body = await readJson<{ dataRevision?: number; artifactIds?: string[] }>(req);
      if (Number(body?.dataRevision) !== app.data_revision) throw new Conflict(409, "stale", "The drafts you reviewed are no longer current.");
      const drafts = outputsOf(app).filter((o) => o.kind === "draft");
      const maps = mappingsOf(app);
      const want = new Set(body?.artifactIds ?? []);
      const missing = selectionOf(app).filter((s) => !drafts.some((d) => d.templateId === s.templateId && d.dataRevision === app.data_revision && d.mapHash === mapHash(maps[s.templateId]!) && want.has(d.id)));
      if (missing.length) throw new Conflict(422, "incomplete", "Every selected template needs a current, reviewed draft. Remove failed templates and regenerate, or review the drafts first.");
      const ds = (await getData(ctx.env, app))!;
      const { outs, problems } = await renderFor(ctx.env, app, ds, true);
      if (problems.length) throw new Conflict(422, "render_failed", problems.join(" "));
      const approval = { by: m.userId, at: nowMs(), dataRevision: app.data_revision, items: outs.map((o) => ({ templateId: o.templateId, version: o.version, mapHash: o.mapHash, artifactId: o.id, sha256: o.sha256, approvedDraft: drafts.find((d) => d.templateId === o.templateId)?.sha256 })), note: "Approved by the signed-in user (self-review in V1). Not a signature or independent compliance approval." };
      await setState(ctx.env, app, "APPROVED", { outputs_json: JSON.stringify([...drafts, ...outs]), approval_json: JSON.stringify(approval) }, m.userId);
      return json(await view(ctx.env, app));
    }),

    R("GET", "/applications/:id/artifacts/:art", async (_req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      const o = outputsOf(app).find((x) => x.id === ctx.params.art);
      if (!o) throw new Conflict(404, "not_found", "No such file.");
      const b = await blobs(ctx.env).get(m.org, paths.appOutput(m.org, app.id, o.id));
      if (!b) throw new Conflict(404, "not_found", "No such file.");
      await audit(ctx.env, m.org, m.userId, "application.artifact_downloaded", `${app.id}/${o.id}`);
      const ascii = o.name.replace(/[^\w .()-]/g, "_");
      return new Response(b, { headers: { "content-type": o.mime, "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(o.name)}`, "cache-control": "no-store", "x-content-type-options": "nosniff" } });
    }),

    // ZIP of the approved finals with a non-sensitive manifest.
    R("GET", "/applications/:id/package", async (_req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (app.state !== "APPROVED" && app.state !== "CLOSED_COMPLETE") throw new Conflict(409, "not_approved", "Approve the documents first.");
      const approval = JSON.parse(app.approval_json ?? "null");
      const finals = outputsOf(app).filter((o) => o.kind === "final");
      const files: Record<string, Uint8Array> = {};
      for (const o of finals) {
        const b = await blobs(ctx.env).get(m.org, paths.appOutput(m.org, app.id, o.id));
        if (!b || (await sha256(b)) !== o.sha256) throw new Conflict(500, "integrity", "A stored file failed its integrity check.");
        files[o.name] = b;
      }
      files["manifest.json"] = strToU8(JSON.stringify({ application: app.id, dataRevision: approval?.dataRevision, approvedAt: approval ? new Date(approval.at).toISOString() : null, files: finals.map((o) => ({ name: o.name, sha256: o.sha256, template: o.templateId, templateVersion: o.version, mapHash: o.mapHash })) }, null, 2));
      await audit(ctx.env, m.org, m.userId, "application.package_downloaded", app.id);
      return new Response(zipSync(files, { level: 6 }), { headers: { "content-type": "application/zip", "content-disposition": `attachment; filename="${app.id}.zip"`, "cache-control": "no-store" } });
    }),

    // Closing needs the approved state and an explicit acknowledgement that the files were received.
    R("POST", "/applications/:id/close", async (req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      const body = await readJson<{ acknowledged?: boolean }>(req);
      if (app.state !== "APPROVED") throw new Conflict(409, "not_approved", "Approve the documents first.");
      if (body?.acknowledged !== true) throw new Conflict(422, "acknowledge", "Confirm that you have received and saved the files.");
      const now = nowMs();
      await setState(ctx.env, app, "CLOSED_COMPLETE", { closed_at: now, receipt_ack_at: now, expires_at: now + RETENTION.closedDays * DAY }, m.userId);
      return json(await view(ctx.env, app));
    }),

    R("POST", "/applications/:id/cancel", async (_req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      await setState(ctx.env, app, "CANCELLED", { expires_at: nowMs() + RETENTION.cancelledDays * DAY }, m.userId);
      return json(await view(ctx.env, app, false));
    }),
  ];
}

/** Retention: delete expired applications (encrypted blobs, then rows). */
export async function sweepTransform(env: Env): Promise<number> {
  const r = await env.DB.prepare(`SELECT id, org_id FROM tr_applications WHERE expires_at < ? LIMIT 200`).bind(nowMs()).all<{ id: string; org_id: string }>();
  for (const a of r.results ?? []) {
    await blobs(env).deletePrefix(paths.appPrefix(a.org_id, a.id));
    await env.DB.prepare(`DELETE FROM tr_applications WHERE id = ?`).bind(a.id).run();
    await audit(env, a.org_id, "system", "application.expired_deleted", a.id);
  }
  return r.results?.length ?? 0;
}
