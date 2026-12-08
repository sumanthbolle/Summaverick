/**
 * Summaverick Transform API (/api/transform/orgs/:org/applications/...).
 *
 * Application Engine: server-side state machine, revision checks, idempotent
 * executions (unique key per input version), audit. Virtual Data Engine and
 * Transform Engine: services/document-intelligence/src/transform.ts (pure).
 * Template Engine: generateDocuments() from the document engine.
 *
 * Work runs on the server, never in the browser: committing sources or asking for
 * drafts inserts an idempotent execution row and sends it to the Cloudflare Queue
 * (TRANSFORM_QUEUE). The consumer claims it with a lease, runs it, and commits the
 * result only if it still holds the lease (fencing) and the input revision is still
 * current. Failures retry with backoff up to MAX_ATTEMPTS; a cron sweeper re-queues
 * work whose lease expired (a crashed or timed-out consumer). The browser only
 * observes status (GET). Without a queue binding (plain local dev) the same
 * execution runs in the background of the request that created it.
 *
 * Data is stored as immutable, revision-specific blobs; the application row holds
 * the pointer (data_key + data_revision), moved by one conditional UPDATE, so a
 * rejected concurrent edit can never overwrite the stored dataset.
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
import { docxToHtml } from "../../services/document-intelligence/src/html.ts";
import { findResiduals, type Residual } from "../../services/document-intelligence/src/residual.ts";
import { readWorkbook, summariseWorkbook, xlsxSource, type SheetLayout, type SheetSummary } from "../../services/document-intelligence/src/xlsx.ts";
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
const RETENTION = { openDays: 30, closedDays: 14, cancelledDays: 1, demoDays: 2 };
const MAX_SOURCES = 10;

/** A consumer owns an execution for this long; a crashed one is recovered after it. */
export const LEASE_MS = 4 * 60_000;
/** A handler is abandoned (and retried) when it runs longer than this. */
const EXEC_TIMEOUT_MS = LEASE_MS - 30_000;
export const MAX_ATTEMPTS = 3;
const backoffSeconds = (attempt: number) => Math.min(120, 10 * 2 ** (attempt - 1));

export interface TransformJob {
  executionId: string;
}

type State = "CREATED" | "PROCESSING" | "REVIEW" | "TEMPLATE_SELECTION" | "GENERATING" | "GENERATED" | "APPROVED" | "CLOSED_COMPLETE" | "FAILED" | "CANCELLED";

interface AppRow {
  id: string;
  org_id: string;
  title: string;
  state: State;
  failed_stage: string | null;
  data_revision: number;
  data_key: string | null;
  confirmed_revision: number | null;
  selection_json: string | null;
  mappings_json: string | null;
  outputs_json: string | null;
  approval_json: string | null;
  options_json: string | null;
  residual_ack_json: string | null;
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
  /** Word files: whether a PDF rendition exists. "unavailable" = no converter bound; "failed" = it errored. */
  pdfStatus?: "ok" | "unavailable" | "failed";
  /** Residual example values found in this file (ids only; details live in the encrypted residual report). */
  residualIds?: string[];
}

/** Allowed transitions. Edits move back to REVIEW / TEMPLATE_SELECTION and invalidate later stages. */
const NEXT: Record<State, State[]> = {
  CREATED: ["CREATED", "PROCESSING", "CANCELLED"],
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

/** A failure retrying cannot fix (bad input, nothing readable). */
class Permanent extends Error {}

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

/**
 * Moves the application to a new state in one conditional UPDATE. The row must be
 * exactly as it was read (updated_at) and still point at the revision it was read
 * with (data_revision): a concurrent writer makes this fail with "stale", never a
 * silent overwrite.
 */
async function setState(env: Env, app: AppRow, to: State, extra: Partial<AppRow> = {}, actor = "system") {
  if (app.state !== to && !NEXT[app.state].includes(to)) throw new Conflict(409, "bad_transition", `Cannot move from ${app.state} to ${to}.`);
  const now = Math.max(nowMs(), app.updated_at + 1);
  const cols = Object.keys(extra) as (keyof AppRow)[];
  const sets = ["state = ?", "updated_at = ?", ...cols.map((c) => `${c} = ?`)].join(", ");
  const r = await env.DB.prepare(`UPDATE tr_applications SET ${sets} WHERE id = ? AND updated_at = ? AND data_revision = ?`)
    .bind(to, now, ...cols.map((c) => (extra[c] ?? null) as never), app.id, app.updated_at, app.data_revision)
    .run();
  if (!r.meta.changes) throw new Conflict(409, "stale", "The application changed in another window. Reload and try again.");
  if (app.state !== to) await audit(env, app.org_id, actor, `application.${to.toLowerCase()}`, app.id);
  Object.assign(app, extra, { state: to, updated_at: now });
}

// ---------------------------------------------------------------- immutable data revisions

async function getData(env: Env, app: AppRow): Promise<Dataset | null> {
  const path = app.data_key ? paths.appDataRev(app.org_id, app.id, app.data_key) : paths.appData(app.org_id, app.id);
  const b = await blobs(env).get(app.org_id, path);
  return b ? (JSON.parse(new TextDecoder().decode(b)) as Dataset) : null;
}

/** Writes a new immutable revision under a unique key and returns the key. Nothing points at it until the pointer moves. */
async function putDataRevision(env: Env, app: AppRow, ds: Dataset): Promise<string> {
  const key = `r${ds.revision}-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  await blobs(env).put(app.org_id, paths.appDataRev(app.org_id, app.id, key), new TextEncoder().encode(JSON.stringify(ds)));
  return key;
}
const dropDataRevision = (env: Env, app: AppRow, key: string) => env.BODIES.delete(paths.appDataRev(app.org_id, app.id, key)).catch(() => {});

const outputsOf = (app: AppRow): Output[] => (app.outputs_json ? JSON.parse(app.outputs_json) : []);
const selectionOf = (app: AppRow): { templateId: string; version: number }[] => (app.selection_json ? JSON.parse(app.selection_json) : []);
const mappingsOf = (app: AppRow): Record<string, TransformMapDef> => (app.mappings_json ? JSON.parse(app.mappings_json) : {});
const optionsOf = (app: AppRow): { useModel: boolean } => {
  const o = app.options_json ? JSON.parse(app.options_json) : {};
  return { useModel: o.useModel === true };
};
const ackOf = (app: AppRow): { id: string; by: string; at: number }[] => (app.residual_ack_json ? JSON.parse(app.residual_ack_json) : []);

async function sha256(b: Uint8Array) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * What an edit invalidates: generated files and the approval. Planned first, applied only
 * after the state change commits, so a rejected (stale) edit never deletes the winner's files.
 */
function planInvalidate(app: AppRow): { extra: Partial<AppRow>; old: Output[] } {
  return { extra: { outputs_json: "[]", approval_json: null }, old: outputsOf(app) };
}
async function applyInvalidate(env: Env, app: AppRow, old: Output[]) {
  for (const o of old) {
    await env.BODIES.delete(paths.appOutput(app.org_id, app.id, o.id));
    await env.BODIES.delete(paths.appResidual(app.org_id, app.id, o.id));
  }
  await env.DB.prepare(`UPDATE tr_executions SET status = 'superseded', updated_at = ? WHERE application_id = ? AND kind IN ('generate','finalise') AND status IN ('queued','succeeded')`).bind(nowMs(), app.id).run();
}

// ---------------------------------------------------------------- executions (queue, leases, retries)

async function enqueue(env: Env, app: AppRow, kind: "retrieve" | "generate" | "finalise", key: string, revision: number): Promise<{ id: string; created: boolean }> {
  const id = newId("exe");
  const r = await env.DB.prepare(`INSERT OR IGNORE INTO tr_executions (id, application_id, org_id, kind, idem_key, input_revision, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`)
    .bind(id, app.id, app.org_id, kind, key, revision, nowMs(), nowMs())
    .run();
  if (r.meta.changes) return { id, created: true };
  const existing = await env.DB.prepare(`SELECT id FROM tr_executions WHERE idem_key = ?`).bind(key).first<{ id: string }>();
  return { id: existing!.id, created: false };
}

/** Hands an execution to the queue; without a queue binding it runs in the background of this request. */
async function kick(env: Env, exec: ExecutionContext | null, executionId: string, delaySeconds = 0) {
  if (env.TRANSFORM_QUEUE) {
    await env.TRANSFORM_QUEUE.send({ executionId } satisfies TransformJob, delaySeconds ? { delaySeconds } : undefined);
    return;
  }
  const run = runExecution(env, executionId).then(() => undefined, (e) => console.error("transform inline run", String((e as Error)?.message ?? "").slice(0, 160)));
  if (exec) exec.waitUntil(run);
  else await run;
}

async function failExecution(env: Env, exe: { id: string; application_id: string; org_id: string; kind: string }, owner: string, message: string) {
  await env.DB.prepare(`UPDATE tr_executions SET status = 'failed', error = ?, lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND lease_owner = ? AND status = 'running'`).bind(message.slice(0, 300), nowMs(), exe.id, owner).run();
  const app = await env.DB.prepare(`SELECT * FROM tr_applications WHERE id = ?`).bind(exe.application_id).first<AppRow>();
  if (app && (app.state === "PROCESSING" || app.state === "GENERATING")) {
    await setState(env, app, "FAILED", { failed_stage: exe.kind }, "system").catch(() => {});
  }
}

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("The step took too long and was stopped.")), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });

export type RunResult = { status: "done" | "skip" } | { status: "retry"; delaySeconds: number };

/**
 * Runs one execution. Safe to call twice, concurrently, or after a crash: the claim is
 * a conditional UPDATE, so exactly one caller owns it; a finished, failed or superseded
 * execution is a no-op; and results are committed only while the lease is still held.
 */
export async function runExecution(env: Env, executionId: string): Promise<RunResult> {
  const exe = await env.DB.prepare(`SELECT * FROM tr_executions WHERE id = ?`).bind(executionId).first<{ id: string; application_id: string; org_id: string; kind: "retrieve" | "generate" | "finalise"; input_revision: number; status: string; attempts: number; lease_until: number | null }>();
  if (!exe) return { status: "skip" };
  const now = nowMs();
  // A previous owner died after exhausting its attempts: fail instead of looping forever.
  if (exe.status === "running" && (exe.lease_until ?? 0) < now && exe.attempts >= MAX_ATTEMPTS) {
    const took = await env.DB.prepare(`UPDATE tr_executions SET lease_owner = 'recovery' WHERE id = ? AND status = 'running' AND lease_until < ?`).bind(exe.id, now).run();
    if (took.meta.changes) await failExecution(env, exe, "recovery", "The step did not finish after several attempts.");
    return { status: "skip" };
  }
  const owner = crypto.randomUUID();
  const claim = await env.DB.prepare(
    `UPDATE tr_executions SET status = 'running', attempts = attempts + 1, lease_owner = ?, lease_until = ?, updated_at = ?
     WHERE id = ? AND ((status = 'queued' AND (available_at IS NULL OR available_at <= ?)) OR (status = 'running' AND lease_until IS NOT NULL AND lease_until < ?))`,
  )
    .bind(owner, now + LEASE_MS, now, exe.id, now, now)
    .run();
  if (!claim.meta.changes) return { status: "skip" };
  const attempt = exe.attempts + 1;

  const app = await env.DB.prepare(`SELECT * FROM tr_applications WHERE id = ? AND org_id = ?`).bind(exe.application_id, exe.org_id).first<AppRow>();
  const settle = (status: "superseded" | "succeeded", extra: { metrics?: unknown; error?: string | null } = {}) =>
    env.DB.prepare(`UPDATE tr_executions SET status = ?, metrics_json = ?, error = ?, lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND lease_owner = ? AND status = 'running'`)
      .bind(status, extra.metrics ? JSON.stringify(extra.metrics) : null, extra.error ?? null, nowMs(), exe.id, owner)
      .run();
  const wanted: State = exe.kind === "retrieve" ? "PROCESSING" : "GENERATING";
  if (!app || app.state !== wanted) {
    // Cancelled, edited or already moved on: nothing to do.
    await settle("superseded");
    return { status: "skip" };
  }

  let produced: { dataKey?: string; outs?: Output[] } = {};
  try {
    if (exe.kind === "retrieve") {
      const r = await withTimeout(runRetrieve(env, app), EXEC_TIMEOUT_MS);
      produced = { dataKey: r.dataKey };
      const fresh = await load(env, app.org_id, app.id);
      if (fresh.state !== "PROCESSING") throw new Conflict(409, "stale", "moved on");
      const fenced = await settle("succeeded", { metrics: r.metrics });
      if (!fenced.meta.changes) throw new Error("lease lost");
      await setState(env, fresh, "REVIEW", { data_revision: 1, data_key: r.dataKey }, "system");
      return { status: "done" };
    }
    if (exe.kind === "generate") {
      const r = await withTimeout(runGenerate(env, app), EXEC_TIMEOUT_MS);
      produced = { outs: r.outs };
      const fresh = await load(env, app.org_id, app.id);
      // A stale completion (data changed meanwhile) is discarded.
      if (fresh.data_revision !== exe.input_revision || fresh.state !== "GENERATING") {
        await discardOutputs(env, app, r.outs);
        await settle("superseded");
        return { status: "skip" };
      }
      const fenced = await settle("succeeded", { metrics: r.metrics, error: r.problems.join(" | ") || null });
      if (!fenced.meta.changes) {
        await discardOutputs(env, app, r.outs);
        return { status: "skip" };
      }
      if (!r.outs.length) {
        await env.DB.prepare(`UPDATE tr_executions SET status = 'failed' WHERE id = ?`).bind(exe.id).run();
        await setState(env, fresh, "FAILED", { failed_stage: "generate" }, "system");
      } else await setState(env, fresh, "GENERATED", { outputs_json: JSON.stringify(r.outs) }, "system");
      return { status: "done" };
    }
    await settle("superseded");
    return { status: "skip" };
  } catch (e) {
    // Anything this attempt wrote that nothing points at is removed.
    if (produced.dataKey) await dropDataRevision(env, app, produced.dataKey);
    if (produced.outs) await discardOutputs(env, app, produced.outs);
    if (e instanceof Conflict && e.code === "stale") {
      await env.DB.prepare(`UPDATE tr_executions SET status = 'superseded', lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND (lease_owner = ? OR lease_owner IS NULL)`).bind(nowMs(), exe.id, owner).run();
      return { status: "skip" };
    }
    const message = String((e as Error)?.message ?? "Failed").slice(0, 300);
    if (message === "lease lost") return { status: "skip" };
    if (e instanceof Permanent || attempt >= MAX_ATTEMPTS) {
      await failExecution(env, { id: exe.id, application_id: exe.application_id, org_id: exe.org_id, kind: exe.kind }, owner, message);
      return { status: "skip" };
    }
    const delay = backoffSeconds(attempt);
    await env.DB.prepare(`UPDATE tr_executions SET status = 'queued', error = ?, available_at = ?, lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND lease_owner = ?`).bind(message, nowMs() + delay * 1000, nowMs(), exe.id, owner).run();
    return { status: "retry", delaySeconds: delay };
  }
}

async function discardOutputs(env: Env, app: AppRow, outs: Output[]) {
  for (const o of outs) {
    await env.BODIES.delete(paths.appOutput(app.org_id, app.id, o.id));
    await env.BODIES.delete(paths.appResidual(app.org_id, app.id, o.id));
  }
}

/** Queue consumer entry point (see src/index.ts `queue`). */
export async function consumeTransformBatch(batch: MessageBatch<TransformJob>, env: Env): Promise<void> {
  for (const msg of batch.messages) {
    try {
      const r = await runExecution(env, msg.body.executionId);
      if (r.status === "retry") msg.retry({ delaySeconds: r.delaySeconds });
      else msg.ack();
    } catch (e) {
      console.error("transform consumer", String((e as Error)?.message ?? "").slice(0, 160));
      msg.retry({ delaySeconds: 30 });
    }
  }
}

/** Cron: re-queue executions whose lease expired or whose message was lost; fail the exhausted ones. */
export async function recoverTransform(env: Env): Promise<{ requeued: number; failed: number }> {
  const now = nowMs();
  let requeued = 0;
  let failed = 0;
  const stale = (await env.DB.prepare(`SELECT id, application_id, org_id, kind, attempts FROM tr_executions WHERE status = 'running' AND lease_until IS NOT NULL AND lease_until < ? LIMIT 100`).bind(now).all<{ id: string; application_id: string; org_id: string; kind: string; attempts: number }>()).results ?? [];
  for (const x of stale) {
    if (x.attempts >= MAX_ATTEMPTS) {
      const r = await env.DB.prepare(`UPDATE tr_executions SET lease_owner = 'recovery' WHERE id = ? AND status = 'running' AND lease_until < ?`).bind(x.id, now).run();
      if (r.meta.changes) {
        await failExecution(env, x, "recovery", "The step did not finish after several attempts.");
        failed++;
      }
      continue;
    }
    const r = await env.DB.prepare(`UPDATE tr_executions SET status = 'queued', available_at = NULL, lease_owner = NULL, lease_until = NULL, error = 'Recovered after a stalled attempt.', updated_at = ? WHERE id = ? AND status = 'running' AND lease_until < ?`).bind(now, x.id, now).run();
    if (r.meta.changes) {
      await kick(env, null, x.id);
      requeued++;
    }
  }
  // Rows that were queued but whose message never arrived (send failed, queue purged).
  const lost = (await env.DB.prepare(`SELECT id FROM tr_executions WHERE status = 'queued' AND updated_at < ? AND (available_at IS NULL OR available_at <= ?) LIMIT 100`).bind(now - 2 * 60_000, now).all<{ id: string }>()).results ?? [];
  for (const x of lost) {
    await kick(env, null, x.id);
    requeued++;
  }
  return { requeued, failed };
}

// ---------------------------------------------------------------- execution handlers

/** Deterministic discovery found too little to trust: nothing, mostly blanks, or low-confidence scanned text. */
function needsAssist(source: SourceResult, ir: { blocks: { ocr?: { confidence: number } }[] }): boolean {
  if (!source.fields.length) return true;
  const withValue = source.fields.filter((f) => f.value !== null).length;
  if (withValue / source.fields.length < 0.5) return true;
  return ir.blocks.some((b) => b.ocr && b.ocr.confidence < 0.7);
}

async function runRetrieve(env: Env, app: AppRow) {
  const atts = (await env.DB.prepare(`SELECT * FROM tr_attachments WHERE application_id = ? ORDER BY created_at`).bind(app.id).all<{ id: string; file_name: string; format: string; options_json: string | null }>()).results ?? [];
  const allowAssist = optionsOf(app).useModel;
  const cfg = allowAssist ? modelConfig(env) : null;
  const results: SourceResult[] = [];
  const perFile: Record<string, unknown> = {};
  let modelCalls = 0;
  let assistedDocs = 0;
  const t0 = Date.now();
  for (const a of atts) {
    const bytes = await blobs(env).get(app.org_id, paths.appSource(app.org_id, app.id, a.id));
    if (!bytes) throw new Permanent("A source file is missing. Start a new application.");
    try {
      if (a.format === "csv") results.push(csvSource(a.id, a.file_name, new TextDecoder().decode(bytes)));
      else if (a.format === "json") results.push(jsonSource(a.id, a.file_name, new TextDecoder().decode(bytes)));
      else if (a.format === "xlsx") {
        const opts = a.options_json ? (JSON.parse(a.options_json) as { sheets?: SheetSummary[]; layouts?: Record<string, SheetLayout> }) : {};
        const chosen = opts.sheets?.filter((s) => s.selected).map((s) => s.name);
        const x = xlsxSource(a.id, a.file_name, bytes, chosen, opts.layouts ?? {});
        results.push(x.result);
        perFile[a.id] = { status: "ok", fields: x.result.fields.length, sheets: x.sheets.filter((s) => s.selected).map((s) => s.name) };
        continue;
      } else {
        // Deterministic first: it is fast, free and repeatable. The model is asked only when that found too little.
        const s = new Session();
        const d = await s.addDocument(a.file_name, bytes, "template");
        let r = await discover(d.ir, null, () => {}, undefined, "deterministic");
        let assist: "off" | "not_needed" | "used" | "unavailable" | "failed" = allowAssist ? "not_needed" : "off";
        let src = fromDiscovery(a.id, a.file_name, r.fields, d.ir);
        if (allowAssist && needsAssist(src, d.ir)) {
          if (!cfg) assist = "unavailable";
          else {
            try {
              const h = await discover(d.ir, cfg, () => {}, undefined, "hybrid");
              modelCalls += h.stats.modelCalls ?? 0;
              r = h;
              src = fromDiscovery(a.id, a.file_name, h.fields, d.ir);
              assist = "used";
              assistedDocs++;
            } catch {
              assist = "failed"; // the model server is down or refused: the deterministic reading stands
            }
          }
        }
        results.push(src);
        perFile[a.id] = { status: "ok", fields: r.fields.length, warnings: d.ir.warnings, blockers: d.ir.generationBlockers, modelCalls: r.stats.modelCalls ?? 0, assist };
        continue;
      }
      perFile[a.id] = { status: "ok", fields: results[results.length - 1]!.fields.length };
    } catch (e) {
      perFile[a.id] = { status: "failed", error: (e as Error).message.slice(0, 200) };
    }
  }
  for (const [id, r] of Object.entries(perFile)) await env.DB.prepare(`UPDATE tr_attachments SET result_json = ? WHERE id = ?`).bind(JSON.stringify(r), id).run();
  if (!results.length) throw new Permanent("No source could be read. Check the files and retry.");
  const ds = buildDataset(results, 1);
  const dataKey = await putDataRevision(env, app, ds);
  return { dataKey, metrics: { ms: Date.now() - t0, modelCalls, assistedDocs, sources: atts.length, fields: ds.fields.length, intelligence: allowAssist ? (cfg ? "deterministic_first_ai_fallback" : "deterministic_ai_unavailable") : "deterministic", model: cfg ? cfg.model : null } };
}

async function renderFor(env: Env, app: AppRow, ds: Dataset, final: boolean) {
  const outs: Output[] = [];
  const problems: string[] = [];
  const pdfNotes: string[] = [];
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
        const out: Output = { id, templateId: t.id, version: t.version, name: o.name, mime: o.mime, sha256: await sha256(o.bytes), bytes: o.bytes.length, kind: final ? "final" : "draft", dataRevision: ds.revision, mapHash: mapHash(map) };
        outs.push(out);
        if (!o.name.endsWith(".docx")) continue;
        // Leftover example values: the old customer's name in a sentence nobody mapped. Reported with context; blocks approval until resolved.
        const residuals = findResiduals(`${t.id}@${t.version}`, o.bytes, schema.fields, bound.values);
        if (residuals.length) {
          out.residualIds = residuals.map((r) => r.id);
          await blobs(env).put(app.org_id, paths.appResidual(app.org_id, app.id, id), new TextEncoder().encode(JSON.stringify({ templateId: t.id, templateName: t.name, version: t.version, residuals })));
        }
        // PDF copy of each Word document (Browser Run). The Word file stays authoritative; its preview falls back to a Word rendering.
        const pdf = await toPdf(env, o.bytes, o.name);
        if (!pdf) {
          out.pdfStatus = env.BROWSER ? "failed" : "unavailable";
          pdfNotes.push(`${o.name}: PDF ${out.pdfStatus}`);
          continue;
        }
        out.pdfStatus = "ok";
        const pid = newId("art");
        const pdfName = o.name.replace(/\.docx$/i, ".pdf");
        await blobs(env).put(app.org_id, paths.appOutput(app.org_id, app.id, pid), pdf);
        outs.push({ id: pid, templateId: t.id, version: t.version, name: pdfName, mime: "application/pdf", sha256: await sha256(pdf), bytes: pdf.length, kind: final ? "final" : "draft", dataRevision: ds.revision, mapHash: mapHash(map) });
      }
    } catch (e) {
      problems.push(`${t.name}: ${(e as Error).message}`);
    }
  }
  return { outs, problems, pdfNotes };
}

async function runGenerate(env: Env, app: AppRow) {
  const ds = await getData(env, app);
  if (!ds) throw new Permanent("No data.");
  const t0 = Date.now();
  const { outs, problems, pdfNotes } = await renderFor(env, app, ds, false);
  // Per-template status: partial success is shown; approval requires every selected template.
  return { metrics: { ms: Date.now() - t0, artifacts: outs.length, problems, pdf: pdfNotes, residuals: outs.reduce((n, o) => n + (o.residualIds?.length ?? 0), 0), modelCalls: 0 }, outs, problems };
}

// ---------------------------------------------------------------- residual findings

interface ResidualReport {
  templateId: string;
  templateName: string;
  version: number;
  residuals: Residual[];
}

/** Residual findings of the current drafts, with whether each was knowingly kept. Details come from the encrypted report. */
async function residualFindings(env: Env, app: AppRow) {
  const acked = new Set(ackOf(app).map((a) => a.id));
  const out: { id: string; outputId: string; fileName: string; templateId: string; templateName: string; fieldLabel: string; fieldKeys: string[]; value: string; context: string; count: number; acknowledged: boolean }[] = [];
  for (const o of outputsOf(app)) {
    if (o.kind !== "draft" || !o.residualIds?.length) continue;
    const b = await blobs(env).get(app.org_id, paths.appResidual(app.org_id, app.id, o.id));
    if (!b) continue;
    const rep = JSON.parse(new TextDecoder().decode(b)) as ResidualReport;
    for (const r of rep.residuals) out.push({ id: r.id, outputId: o.id, fileName: o.name, templateId: rep.templateId, templateName: rep.templateName, fieldLabel: r.fieldLabel, fieldKeys: r.fieldKeys, value: r.value, context: r.context, count: r.count, acknowledged: acked.has(r.id) });
  }
  return out;
}

// ---------------------------------------------------------------- view

async function view(env: Env, app: AppRow, withData = true) {
  // A short, stable per-firm number for display (1-based, by creation order).
  const seq = await env.DB.prepare(`SELECT COUNT(*) AS n FROM tr_applications WHERE org_id = ? AND state != 'CANCELLED' AND created_at <= ?`).bind(app.org_id, app.created_at).first<{ n: number }>();
  const number = seq?.n ?? 1;
  const atts = (await env.DB.prepare(`SELECT id, file_name, format, bytes, sha256, result_json, options_json, created_at FROM tr_attachments WHERE application_id = ? ORDER BY created_at`).bind(app.id).all()).results ?? [];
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
  const residuals = withData && app.state === "GENERATED" ? await residualFindings(env, app) : [];
  const outputs = outputsOf(app).map(({ residualIds, ...o }) => ({ ...o, residualCount: residualIds?.length ?? 0 }));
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
      options: optionsOf(app),
      /** What reading will do: "deterministic" (no model) or "deterministic_first" (model only when that finds too little). */
      intelligence: optionsOf(app).useModel ? "deterministic_first" : "deterministic",
    },
    attachments: atts.map((a: Record<string, unknown>) => ({ ...a, result: a.result_json ? JSON.parse(String(a.result_json)) : null, options: a.options_json ? JSON.parse(String(a.options_json)) : null, result_json: undefined, options_json: undefined })),
    executions: exes.map((x: Record<string, unknown>) => ({ ...x, metrics: x.metrics_json ? JSON.parse(String(x.metrics_json)) : null, metrics_json: undefined })),
    data: ds,
    dataProblems: ds ? dataProblems(ds) : [],
    templates: templates.filter(Boolean),
    outputs,
    residuals,
    blockers: residuals.filter((r) => !r.acknowledged).length,
    approval: app.approval_json ? JSON.parse(app.approval_json) : null,
  };
}

const formatOf = (name: string, bytes: Uint8Array): string | null => {
  if (bytes[0] === 0x25 && bytes[1] === 0x50) return "pdf";
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) return /\.docx$/i.test(name) ? "docx" : /\.xlsx$/i.test(name) ? "xlsx" : null;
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
    // The intelligence preference is saved with the record, before anything is read.
    R("POST", "/applications", async (req, ctx, m) => {
      const body = await readJson<{ title?: string; useModel?: boolean }>(req);
      const id = newId("app");
      const now = nowMs();
      const title = String(body?.title ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 140) || `Application ${new Date(now).toISOString().slice(0, 10)}`;
      const demo = await ctx.env.DB.prepare(`SELECT demo FROM orgs WHERE id = ?`).bind(m.org).first<{ demo: number }>();
      const days = demo?.demo ? RETENTION.demoDays : RETENTION.openDays;
      await ctx.env.DB.prepare(`INSERT INTO tr_applications (id, org_id, title, state, data_revision, options_json, created_by, created_at, updated_at, expires_at) VALUES (?, ?, ?, 'CREATED', 0, ?, ?, ?, ?, ?)`)
        .bind(id, m.org, title, JSON.stringify({ useModel: body?.useModel === true }), m.userId, now, now, now + days * DAY)
        .run();
      await audit(ctx.env, m.org, m.userId, "application.created", id);
      return json(await view(ctx.env, await load(ctx.env, m.org, id)), { status: 201 });
    }),

    // Intelligence preference. Only before reading starts: it decides how the sources are read.
    R("PATCH", "/applications/:id/options", async (req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (app.state !== "CREATED") throw new Conflict(409, "committed", "Sources are already being read; the setting can no longer change.");
      const body = await readJson<{ useModel?: boolean; title?: string }>(req);
      const next = { ...optionsOf(app), ...(typeof body?.useModel === "boolean" ? { useModel: body.useModel } : {}) };
      const title = typeof body?.title === "string" ? body.title.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 140) : undefined;
      await setState(ctx.env, app, "CREATED", { options_json: JSON.stringify(next), ...(title ? { title } : {}) }, m.userId);
      await audit(ctx.env, m.org, m.userId, `application.intelligence_${next.useModel ? "assist" : "deterministic"}`, app.id);
      return json(await view(ctx.env, app, false));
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
      if (/\.xls[mb]?$/i.test(name)) throw new Conflict(415, "unsupported", "Save the workbook as a plain Excel .xlsx file (macro-enabled and legacy formats are not accepted).");
      const format = formatOf(name, bytes);
      if (!format) throw new Conflict(415, "unsupported", "Supported sources: Word (.docx), Excel (.xlsx), PDF, JPEG/PNG scans, CSV and JSON.");
      // Word/PDF/images are validated now (macros, encryption, traversal, active content); the file is refused before storage.
      if (format === "docx" || format === "pdf" || format === "image") await new Session().addDocument(name, bytes, "template");
      if (format === "json") JSON.parse(new TextDecoder().decode(bytes));
      let options: string | null = null;
      if (format === "xlsx") options = JSON.stringify({ sheets: summariseWorkbook(readWorkbook(bytes, name)), layouts: {} });
      const id = newId("att");
      await blobs(ctx.env).put(m.org, paths.appSource(m.org, app.id, id), bytes);
      await ctx.env.DB.prepare(`INSERT INTO tr_attachments (id, application_id, org_id, kind, file_name, format, sha256, bytes, options_json, created_at) VALUES (?, ?, ?, 'source', ?, ?, ?, ?, ?, ?)`)
        .bind(id, app.id, m.org, name, format, await sha256(bytes), bytes.length, options, nowMs())
        .run();
      return json(await view(ctx.env, app, false), { status: 201 });
    }),

    // Worksheet choice for a workbook: which sheets to read, and (optionally) table vs label/value per sheet.
    R("PATCH", "/applications/:id/attachments/:att", async (req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (app.state !== "CREATED") throw new Conflict(409, "committed", "Sources are committed.");
      const att = await ctx.env.DB.prepare(`SELECT id, file_name, format FROM tr_attachments WHERE id = ? AND application_id = ?`).bind(ctx.params.att ?? "", app.id).first<{ id: string; file_name: string; format: string }>();
      if (!att) throw new Conflict(404, "not_found", "No such source.");
      if (att.format !== "xlsx") throw new Conflict(400, "not_workbook", "Only workbooks have worksheets to choose.");
      const body = await readJson<{ sheets?: string[]; layouts?: Record<string, string> }>(req);
      const bytes = await blobs(ctx.env).get(m.org, paths.appSource(m.org, app.id, att.id));
      if (!bytes) throw new Conflict(404, "not_found", "The file is missing.");
      const wb = readWorkbook(bytes, att.file_name);
      const names = new Set(wb.sheets.map((s) => s.name));
      const chosen = Array.isArray(body?.sheets) ? body.sheets.filter((n) => names.has(n)) : undefined;
      if (chosen && !chosen.length) throw new Conflict(422, "no_sheets", "Choose at least one worksheet.");
      const layouts: Record<string, SheetLayout> = {};
      for (const [k, v] of Object.entries(body?.layouts ?? {})) if (names.has(k) && (v === "records" || v === "pairs")) layouts[k] = v;
      await ctx.env.DB.prepare(`UPDATE tr_attachments SET options_json = ? WHERE id = ?`).bind(JSON.stringify({ sheets: summariseWorkbook(wb, chosen, layouts), layouts }), att.id).run();
      return json(await view(ctx.env, app, false));
    }),

    R("DELETE", "/applications/:id/attachments/:att", async (_req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (app.state !== "CREATED") throw new Conflict(409, "committed", "Sources are committed.");
      await ctx.env.BODIES.delete(paths.appSource(m.org, app.id, ctx.params.att ?? ""));
      await ctx.env.DB.prepare(`DELETE FROM tr_attachments WHERE id = ? AND application_id = ?`).bind(ctx.params.att ?? "", app.id).run();
      return json(await view(ctx.env, app, false));
    }),

    // Commit sources and queue retrieval (idempotent: one retrieval per application).
    // The intelligence preference may travel with the commit so it is stored before extraction starts.
    R("POST", "/applications/:id/commit", async (req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      const n = await ctx.env.DB.prepare(`SELECT COUNT(*) AS n FROM tr_attachments WHERE application_id = ?`).bind(app.id).first<{ n: number }>();
      if (!n?.n) throw new Conflict(400, "no_sources", "Add at least one source file.");
      const body = (await readJson<{ useModel?: boolean }>(req).catch(() => null)) ?? {};
      if (app.state === "CREATED" && typeof body.useModel === "boolean") {
        await setState(ctx.env, app, "CREATED", { options_json: JSON.stringify({ ...optionsOf(app), useModel: body.useModel }) }, m.userId);
      }
      const e = await enqueue(ctx.env, app, "retrieve", `${app.id}:retrieve:0`, 0);
      if (app.state === "CREATED") await setState(ctx.env, app, "PROCESSING", {}, m.userId);
      await kick(ctx.env, ctx.exec, e.id);
      return json(await view(ctx.env, app, false));
    }),

    // Status only. Work is done by the queue consumer, never by the browser.
    R("GET", "/applications/:id/status", async (_req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      const exes = (await ctx.env.DB.prepare(`SELECT kind, status, attempts, error, updated_at FROM tr_executions WHERE application_id = ? ORDER BY created_at DESC LIMIT 5`).bind(app.id).all()).results ?? [];
      return ok({ state: app.state, failedStage: app.failed_stage, dataRevision: app.data_revision, updatedAt: app.updated_at, executions: exes });
    }),

    R("POST", "/applications/:id/retry", async (_req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (app.state !== "FAILED") throw new Conflict(409, "not_failed", "Nothing to retry.");
      const kind = app.failed_stage === "generate" ? "generate" : "retrieve";
      const failed = (await ctx.env.DB.prepare(`SELECT id FROM tr_executions WHERE application_id = ? AND status = 'failed' AND kind = ?`).bind(app.id, kind).all<{ id: string }>()).results ?? [];
      await ctx.env.DB.prepare(`UPDATE tr_executions SET status = 'queued', attempts = 0, error = NULL, available_at = NULL, lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE application_id = ? AND status = 'failed' AND kind = ?`).bind(nowMs(), app.id, kind).run();
      await setState(ctx.env, app, kind === "generate" ? "GENERATING" : "PROCESSING", { failed_stage: null }, m.userId);
      for (const f of failed) await kick(ctx.env, ctx.exec, f.id);
      return json(await view(ctx.env, app, false));
    }),

    R("GET", "/applications/:id", async (_req, ctx, m) => json(await view(ctx.env, await load(ctx.env, m.org, ctx.params.id ?? "")))),

    // Review edits (revision-checked). The new dataset is written as an immutable revision and only then
    // does the pointer move, in one conditional UPDATE: of two simultaneous edits exactly one wins and the
    // loser's blob is removed. Any edit invalidates mappings' readiness, drafts and approval.
    R("PATCH", "/applications/:id/data", async (req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (["CREATED", "PROCESSING", "CLOSED_COMPLETE", "CANCELLED"].includes(app.state)) throw new Conflict(409, "not_editable", "The information cannot be edited now.");
      const body = await readJson<{ revision?: number; ops?: DataOp[] }>(req);
      const ds = await getData(ctx.env, app);
      if (!ds || !Array.isArray(body?.ops)) throw new Conflict(400, "bad_request", "Invalid change.");
      if (Number(body!.revision) !== app.data_revision) throw new TransformError("stale", "The information changed since you loaded it. Reload and try again.");
      const next = applyDataOps(ds, ds.revision, body!.ops);
      const key = await putDataRevision(ctx.env, app, next);
      const inv = outputsOf(app).length || app.approval_json ? planInvalidate(app) : null;
      try {
        await setState(ctx.env, app, "REVIEW", { data_revision: next.revision, data_key: key, confirmed_revision: null, ...(inv?.extra ?? {}) }, m.userId);
      } catch (e) {
        await dropDataRevision(ctx.env, app, key); // the loser of a race leaves nothing behind
        throw e;
      }
      if (inv) await applyInvalidate(ctx.env, app, inv.old);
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
      const inv = planInvalidate(app);
      await setState(ctx.env, app, "TEMPLATE_SELECTION", { selection_json: JSON.stringify(sel), mappings_json: JSON.stringify(maps), ...inv.extra }, m.userId);
      await applyInvalidate(ctx.env, app, inv.old);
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
      if (body?.save && !next.every((f) => f.status === "approved" || f.status === "unmapped")) throw new Conflict(422, "not_approved", "Approve every mapping before saving it for reuse.");
      const inv = planInvalidate(app);
      await setState(ctx.env, app, "TEMPLATE_SELECTION", { mappings_json: JSON.stringify(maps), ...inv.extra }, m.userId);
      await applyInvalidate(ctx.env, app, inv.old);
      if (body?.save) {
        await ctx.env.DB.prepare(`INSERT INTO tr_maps (id, org_id, template_id, template_version, source_fingerprint, map_json, map_hash, approved_by, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .bind(newId("map"), m.org, current.templateId, current.templateVersion, schemaFingerprint(ds), JSON.stringify(maps[current.templateId]), mapHash(maps[current.templateId]!), m.userId, nowMs())
          .run();
        await audit(ctx.env, m.org, m.userId, "map.saved", current.templateId);
        // Learn canonical aliases: a source mapped by hand (not by its exact name) to a target.
        for (const f of next) {
          if (f.status !== "approved") continue;
          for (const srcKey of f.sources) {
            const label = ds.fields.find((x) => x.key === srcKey)?.label ?? srcKey;
            await recordAlias(ctx.env, m.org, f.target, srcKey, label);
          }
        }
      }
      return json(await view(ctx.env, app));
    }),

    // Generate drafts for the current revision (idempotent per revision + templates + maps).
    R("POST", "/applications/:id/generate", async (_req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (app.state === "GENERATING") {
        // Already queued or running for these inputs: answer with that execution instead of creating another.
        const cur = await ctx.env.DB.prepare(`SELECT id FROM tr_executions WHERE application_id = ? AND kind = 'generate' AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 1`).bind(app.id).first<{ id: string }>();
        if (cur) return json({ executionId: cur.id, duplicate: true, ...(await view(ctx.env, app, false)) });
      }
      if (!["TEMPLATE_SELECTION", "FAILED", "GENERATED"].includes(app.state)) throw new Conflict(409, "not_ready", "Select templates and approve mappings first.");
      if (app.confirmed_revision !== app.data_revision) throw new Conflict(409, "confirm_first", "Confirm the latest information first.");
      const sel = selectionOf(app);
      if (!sel.length) throw new Conflict(400, "no_templates", "Select at least one template.");
      const maps = mappingsOf(app);
      const key = `${app.id}:generate:r${app.data_revision}:${sel.map((s) => `${s.templateId}@${s.version}#${maps[s.templateId] ? mapHash(maps[s.templateId]!) : "-"}`).join(",")}`;
      if (app.state === "GENERATED") throw new Conflict(409, "already_generated", "These drafts are current. Change information, templates or mappings to regenerate.");
      const e = await enqueue(ctx.env, app, "generate", key, app.data_revision);
      // The same inputs after a failure or a superseded run go back on the queue as the same row (idempotent), not a duplicate.
      if (!e.created) await ctx.env.DB.prepare(`UPDATE tr_executions SET status = 'queued', attempts = 0, error = NULL, available_at = NULL, lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND status IN ('failed','superseded')`).bind(nowMs(), e.id).run();
      await setState(ctx.env, app, "GENERATING", {}, m.userId);
      await kick(ctx.env, ctx.exec, e.id);
      return json({ executionId: e.id, duplicate: !e.created, ...(await view(ctx.env, app, false)) });
    }),

    // Knowingly keep a residual value (it belongs in the document). Findings are blockers until each is kept or fixed.
    R("POST", "/applications/:id/residuals/keep", async (req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (app.state !== "GENERATED") throw new Conflict(409, "not_generated", "Generate the drafts first.");
      const body = await readJson<{ dataRevision?: number; ids?: string[] }>(req);
      if (Number(body?.dataRevision) !== app.data_revision) throw new Conflict(409, "stale", "The drafts you reviewed are no longer current.");
      const findings = await residualFindings(ctx.env, app);
      const valid = new Set(findings.map((f) => f.id));
      const ids = (body?.ids ?? []).filter((i) => valid.has(i));
      if (!ids.length) throw new Conflict(400, "nothing_to_keep", "Those items are not in the current drafts.");
      const have = new Map(ackOf(app).map((a) => [a.id, a]));
      for (const id of ids) if (!have.has(id)) have.set(id, { id, by: m.userId, at: nowMs() });
      await setState(ctx.env, app, "GENERATED", { residual_ack_json: JSON.stringify([...have.values()]) }, m.userId);
      await audit(ctx.env, m.org, m.userId, "application.residual_kept", `${app.id}:${ids.length}`);
      return json(await view(ctx.env, app));
    }),

    // Approve: every selected template must have a current draft the reviewer saw (by checksum); no unresolved
    // residual values; finals are produced from the same data and bound to the approval.
    R("POST", "/applications/:id/approve", async (req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (app.state !== "GENERATED") throw new Conflict(409, "not_generated", "Generate the drafts first.");
      const body = await readJson<{ dataRevision?: number; reviewed?: { id: string; sha256: string }[] }>(req);
      if (Number(body?.dataRevision) !== app.data_revision) throw new Conflict(409, "stale", "The drafts you reviewed are no longer current.");
      const drafts = outputsOf(app).filter((o) => o.kind === "draft");
      const maps = mappingsOf(app);
      // The reviewer acknowledges the exact files (id and checksum), not "whatever is current".
      const seen = new Map((body?.reviewed ?? []).map((r) => [r.id, r.sha256]));
      for (const d of drafts) if (seen.has(d.id) && seen.get(d.id) !== d.sha256) throw new Conflict(409, "stale", "A draft changed after you reviewed it. Review the current version.");
      const missing = selectionOf(app).filter((s) => !drafts.some((d) => d.templateId === s.templateId && d.dataRevision === app.data_revision && d.mapHash === mapHash(maps[s.templateId]!) && seen.has(d.id) && seen.get(d.id) === d.sha256));
      if (missing.length) throw new Conflict(422, "incomplete", "Every selected template needs a current, reviewed draft. Remove failed templates and regenerate, or review the drafts first.");
      const open = (await residualFindings(ctx.env, app)).filter((f) => !f.acknowledged);
      if (open.length) throw new Conflict(422, "residual_values", `${open.length} value${open.length === 1 ? "" : "s"} from the example document ${open.length === 1 ? "is" : "are"} still in the generated text. Fix the template, or keep each one if it belongs.`);
      const ds = (await getData(ctx.env, app))!;
      const { outs, problems } = await renderFor(ctx.env, app, ds, true);
      if (problems.length) {
        await discardOutputs(ctx.env, app, outs);
        throw new Conflict(422, "render_failed", problems.join(" "));
      }
      // The finals come from the same data, so the same findings apply; anything not kept blocks.
      const acked = new Set(ackOf(app).map((a) => a.id));
      const stray = outs.flatMap((o) => o.residualIds ?? []).filter((id) => !acked.has(id));
      if (stray.length) {
        await discardOutputs(ctx.env, app, outs);
        throw new Conflict(422, "residual_values", "The final documents still contain values from the example document. Regenerate the drafts and resolve them.");
      }
      const approval = { by: m.userId, at: nowMs(), dataRevision: app.data_revision, items: outs.map((o) => ({ templateId: o.templateId, version: o.version, mapHash: o.mapHash, artifactId: o.id, sha256: o.sha256, approvedDraft: drafts.find((d) => d.templateId === o.templateId && d.name === o.name)?.sha256 ?? drafts.find((d) => d.templateId === o.templateId)?.sha256 })), residualsKept: ackOf(app).length, note: "Approved by the signed-in user (self-review in V1). Not a signature or independent compliance approval." };
      try {
        await setState(ctx.env, app, "APPROVED", { outputs_json: JSON.stringify([...drafts, ...outs.map(({ residualIds: _r, ...o }) => o)]), approval_json: JSON.stringify(approval) }, m.userId);
      } catch (e) {
        await discardOutputs(ctx.env, app, outs); // lost a race with another window: leave nothing behind
        throw e;
      }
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

    // Word preview for when no PDF rendition exists: the file's own text and tables as sandboxed HTML. Not a download.
    R("GET", "/applications/:id/artifacts/:art/preview", async (_req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      const o = outputsOf(app).find((x) => x.id === ctx.params.art);
      if (!o || !o.name.endsWith(".docx")) throw new Conflict(404, "not_found", "No preview for that file.");
      const b = await blobs(ctx.env).get(m.org, paths.appOutput(m.org, app.id, o.id));
      if (!b) throw new Conflict(404, "not_found", "No such file.");
      let html: string;
      try {
        html = docxToHtml(b, o.name);
      } catch {
        throw new Conflict(422, "preview_failed", "This document could not be previewed. Download it to review it in Word.");
      }
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox", "x-sha256": o.sha256 } });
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
      files["manifest.json"] = strToU8(JSON.stringify({ application: app.id, dataRevision: approval?.dataRevision, approvedAt: approval ? new Date(approval.at).toISOString() : null, residualValuesKept: approval?.residualsKept ?? 0, files: finals.map((o) => ({ name: o.name, sha256: o.sha256, template: o.templateId, templateVersion: o.version, mapHash: o.mapHash })) }, null, 2));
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

    // Delete now: the files and the record, not "after the retention period". Admin/owner, or the person who created it.
    R("DELETE", "/applications/:id", async (_req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      if (m.role === "member" && app.created_by !== m.userId) throw new Conflict(403, "forbidden", "Only the person who created this application, or an admin, can delete it.");
      await blobs(ctx.env).deletePrefix(paths.appPrefix(m.org, app.id));
      await ctx.env.DB.prepare(`DELETE FROM tr_applications WHERE id = ? AND org_id = ?`).bind(app.id, m.org).run();
      await audit(ctx.env, m.org, m.userId, "application.deleted_now", app.id);
      return ok({ deleted: true });
    }),

    R("POST", "/applications/:id/cancel", async (_req, ctx, m) => {
      const app = await load(ctx.env, m.org, ctx.params.id ?? "");
      await setState(ctx.env, app, "CANCELLED", { expires_at: nowMs() + RETENTION.cancelledDays * DAY }, m.userId);
      await ctx.env.DB.prepare(`UPDATE tr_executions SET status = 'superseded', updated_at = ? WHERE application_id = ? AND status IN ('queued','running')`).bind(nowMs(), app.id).run();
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
