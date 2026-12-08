/**
 * Hosted Document Intelligence API (/api/docint/*).
 *
 * Every route needs a signed-in user; every firm route checks membership and
 * role. Drafts mirror the demo workspace API so the same client drives both.
 * Model: Workers AI (env.AI) in production; DOCINT_OLLAMA_URL (loopback) only
 * in local development. Never a silent fallback between them.
 */
import type { Ctx, Env, RouteDef, RouteMaker } from "../types";
import { error, json, newId, nowMs, ok, readJson } from "../lib/json";
import { randomToken, sha256Hex } from "../lib/crypto";
import { rateLimit, clientKey } from "../lib/ratelimit";
import { getUserById } from "../db/queries";
import {
  atLeast,
  audit,
  blobs,
  createDraft,
  createOrg,
  deleteDraft,
  deleteJob,
  expiryFor,
  getJob,
  getOrg,
  getTemplate,
  jobValues,
  listDrafts,
  listTemplates,
  loadDraft,
  memberCount,
  orgsForUser,
  putDraftDocument,
  putJobValues,
  roleIn,
  saveDraft,
  StoreError,
  templateDocuments,
  type JobOutput,
  type JobRow,
  type Role,
  type TemplateDocMeta,
  type TemplateSchema,
} from "./store";
import { paths } from "./vault";
import { sendEmail } from "./email";
import { view } from "../../services/document-intelligence/src/view.ts";
import { generateDocuments, type Job, type Op, type Field } from "../../services/document-intelligence/src/workspace.ts";
import { DocError, LIMITS, isSlot } from "../../services/document-intelligence/src/docx.ts";
import { docxToHtml } from "../../services/document-intelligence/src/html.ts";
import { ModelError, providerStatus, WORKERS_AI_MODEL, type ModelConfig } from "../../services/document-intelligence/src/model.ts";

const P = "/api/docint";
const DAY = 86_400_000;

// ---- helpers -------------------------------------------------------------

export function modelConfig(env: Env): ModelConfig | null {
  // Production: the firm-controlled model server (Ollama) behind Cloudflare Access. HTTPS + service token only.
  if (env.DOCINT_MODEL_URL) {
    const u = new URL(env.DOCINT_MODEL_URL);
    if (u.protocol !== "https:" || !env.DOCINT_MODEL_ACCESS_ID || !env.DOCINT_MODEL_ACCESS_SECRET) return null;
    return {
      kind: "ollama",
      baseUrl: env.DOCINT_MODEL_URL.replace(/\/+$/, ""),
      model: env.DOCINT_MODEL || "gemma4:e4b",
      timeoutMs: 180_000,
      headers: { "CF-Access-Client-Id": env.DOCINT_MODEL_ACCESS_ID, "CF-Access-Client-Secret": env.DOCINT_MODEL_ACCESS_SECRET },
      where: "Summaverick model server",
    };
  }
  // DOCINT_OLLAMA_URL is a .dev.vars-only setting (local development); it must be loopback.
  if (env.DOCINT_OLLAMA_URL) {
    const u = new URL(env.DOCINT_OLLAMA_URL);
    if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(u.hostname)) return null;
    return { kind: "ollama", baseUrl: env.DOCINT_OLLAMA_URL.replace(/\/+$/, ""), model: env.DOCINT_MODEL || "gemma4:26b", timeoutMs: 180_000 };
  }
  if (env.AI) return { kind: "workers-ai", ai: env.AI as never, model: env.DOCINT_MODEL || WORKERS_AI_MODEL, timeoutMs: 120_000 };
  return null;
}

async function provider(env: Env) {
  const cfg = modelConfig(env);
  return cfg ? providerStatus(cfg) : { provider: "none", model: "", online: false, installed: false, where: "" };
}

function fail(e: unknown): Response {
  if (e instanceof StoreError) return error(e.status, e.code, e.message);
  if (e instanceof DocError) return error(e.code === "stale" ? 409 : e.code === "not_found" ? 404 : 422, e.code, e.message);
  if (e instanceof ModelError) return error(503, "model_offline", "Analysis is unavailable right now. Try again shortly.");
  console.error("docint error", (e as Error)?.name, (e as Error)?.message?.slice(0, 200));
  return error(500, "server_error", "Something went wrong.");
}

interface Authed {
  userId: string;
  email: string;
}

async function user(ctx: Ctx): Promise<Authed | Response> {
  if (!ctx.session.userId) return error(401, "unauthorized", "Sign in to continue.");
  const u = await getUserById(ctx.env.DB, ctx.session.userId);
  if (!u || !u.email) return error(401, "unauthorized", "Sign in to continue.");
  return { userId: u.id, email: u.email };
}

async function member(ctx: Ctx, need: Role = "member"): Promise<{ u: Authed; org: string; role: Role } | Response> {
  const u = await user(ctx);
  if (u instanceof Response) return u;
  const org = ctx.params.org ?? "";
  const role = await roleIn(ctx.env, org, u.userId);
  if (!role) return error(404, "not_found", "No such workspace.");
  if (!atLeast(role, need)) return error(403, "forbidden", "Your role does not allow this.");
  return { u, org, role };
}

function attachment(name: string): string {
  const ascii = name.replace(/[^\w .()-]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function download(name: string, mime: string, bytes: Uint8Array): Response {
  return new Response(bytes, { headers: { "content-type": mime, "content-disposition": attachment(name), "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function cleanName(s: unknown, max = 120): string {
  return String(s ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
}

/** Field list a form needs: no anchors, plus the first example and which list a column belongs to. */
function formFields(fields: Field[], repeats: TemplateSchema["repeats"] = []) {
  const listOf = new Map((repeats ?? []).flatMap((g) => g.fieldKeys.map((k) => [k, g.key] as const)));
  return fields.map((f) => ({
    list: listOf.get(f.key) ?? null,
    key: f.key,
    label: f.label,
    type: f.type,
    group: f.group,
    required: f.required,
    options: f.options,
    example: f.occurrences.map((o) => (isSlot(o.anchor) ? "" : o.anchor.expectedText)).find(Boolean) ?? "",
  }));
}

// ---- routes --------------------------------------------------------------

export function docintRoutes(route: RouteMaker): RouteDef[] {
  return [
    // Who am I, which firms.
    route("GET", `${P}/me`, async (_req, ctx) => {
      const u = await user(ctx);
      if (u instanceof Response) return u;
      return ok({ user: { id: u.userId, email: u.email }, orgs: await orgsForUser(ctx.env, u.userId), provider: await provider(ctx.env) });
    }),

    route("POST", `${P}/orgs`, async (req, ctx) => {
      const u = await user(ctx);
      if (u instanceof Response) return u;
      const name = cleanName((await readJson<{ name?: string }>(req))?.name, 80);
      if (name.length < 2) return error(400, "bad_request", "Enter the firm's name.");
      const rl = await rateLimit(ctx.env, `docint-org:${u.userId}`, 5, 86400);
      if (!rl.allowed) return error(429, "rate_limited", "Too many workspaces created today.");
      const org = await createOrg(ctx.env, name, u.userId);
      await audit(ctx.env, org.id, u.userId, "org.created", org.id);
      return ok({ org: { id: org.id, name: org.name, role: "owner" } });
    }),

    route("GET", `${P}/orgs/:org/members`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      const r = await ctx.env.DB.prepare(`SELECT u.id, u.email, m.role, m.added_at FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = ? ORDER BY m.added_at`).bind(m.org).all();
      const inv = atLeast(m.role, "admin") ? await ctx.env.DB.prepare(`SELECT email, role, expires_at FROM org_invites WHERE org_id = ? AND accepted_at IS NULL`).bind(m.org).all() : { results: [] };
      const org = await getOrg(ctx.env, m.org);
      return ok({ members: r.results ?? [], invites: inv.results ?? [], role: m.role, org: { id: m.org, name: org?.name, jobRetentionDays: org?.job_retention_days } });
    }),

    route("POST", `${P}/orgs/:org/invites`, async (req, ctx) => {
      const m = await member(ctx, "admin");
      if (m instanceof Response) return m;
      const body = await readJson<{ email?: string; role?: string }>(req);
      const email = String(body?.email ?? "").trim().toLowerCase();
      const role = body?.role === "admin" ? "admin" : "member";
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 200) return error(400, "bad_request", "Enter a valid email address.");
      const rl = await rateLimit(ctx.env, `docint-invite:${m.org}`, 30, 86400);
      if (!rl.allowed) return error(429, "rate_limited", "Too many invitations today.");
      const token = randomToken(32);
      await ctx.env.DB.prepare(`INSERT INTO org_invites (token_hash, org_id, email, role, invited_by, expires_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(await sha256Hex(token), m.org, email, role, m.u.userId, nowMs() + 7 * DAY)
        .run();
      const org = await getOrg(ctx.env, m.org);
      await sendEmail(ctx.env, email, `You're invited to ${org?.name ?? "a workspace"} on Summaverick`, [`${m.u.email} invited you to join ${org?.name ?? "their workspace"} in Summaverick Document Intelligence.`, "The invitation expires in 7 days."], { href: `${ctx.env.PUBLIC_ORIGIN}/document-intelligence/app?invite=${token}`, label: "Accept invitation" });
      await audit(ctx.env, m.org, m.u.userId, "member.invited", role);
      return ok({ invited: true });
    }),

    route("POST", `${P}/invites/accept`, async (req, ctx) => {
      const u = await user(ctx);
      if (u instanceof Response) return u;
      const token = String((await readJson<{ token?: string }>(req))?.token ?? "");
      const hash = await sha256Hex(token);
      const inv = await ctx.env.DB.prepare(`SELECT * FROM org_invites WHERE token_hash = ?`).bind(hash).first<{ org_id: string; email: string; role: Role; expires_at: number; accepted_at: number | null }>();
      if (!inv || inv.accepted_at || inv.expires_at < nowMs()) return error(400, "invalid_invite", "This invitation is invalid or has expired.");
      if (inv.email !== u.email.toLowerCase()) return error(403, "wrong_account", `This invitation was sent to a different email address. Sign in as that address to accept it.`);
      await ctx.env.DB.batch([
        ctx.env.DB.prepare(`INSERT OR IGNORE INTO org_members (org_id, user_id, role, added_at) VALUES (?, ?, ?, ?)`).bind(inv.org_id, u.userId, inv.role, nowMs()),
        ctx.env.DB.prepare(`UPDATE org_invites SET accepted_at = ? WHERE token_hash = ?`).bind(nowMs(), hash),
      ]);
      await audit(ctx.env, inv.org_id, u.userId, "member.joined", inv.role);
      return ok({ orgId: inv.org_id });
    }),

    route("DELETE", `${P}/orgs/:org/members/:user`, async (_req, ctx) => {
      const m = await member(ctx, "admin");
      if (m instanceof Response) return m;
      const target = ctx.params.user ?? "";
      const tRole = await roleIn(ctx.env, m.org, target);
      if (!tRole) return error(404, "not_found", "No such member.");
      if (tRole === "owner") return error(403, "forbidden", "The owner cannot be removed.");
      await ctx.env.DB.prepare(`DELETE FROM org_members WHERE org_id = ? AND user_id = ?`).bind(m.org, target).run();
      await audit(ctx.env, m.org, m.u.userId, "member.removed", target);
      return ok({ removed: true });
    }),

    route("GET", `${P}/orgs/:org/audit`, async (_req, ctx) => {
      const m = await member(ctx, "admin");
      if (m instanceof Response) return m;
      const r = await ctx.env.DB.prepare(`SELECT a.actor, u.email, a.action, a.target, a.at FROM di_audit a LEFT JOIN users u ON u.id = a.actor WHERE a.org_id = ? ORDER BY a.at DESC LIMIT 200`).bind(m.org).all();
      return ok({ events: r.results ?? [] });
    }),

    // ---- drafts (template building) ----
    route("GET", `${P}/orgs/:org/drafts`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      return ok({ drafts: await listDrafts(ctx.env, m.org) });
    }),

    route("POST", `${P}/orgs/:org/drafts`, async (req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      const name = cleanName((await readJson<{ name?: string }>(req))?.name, 100) || "Untitled template";
      const { row, session } = await createDraft(ctx.env, m.org, name, m.u.userId);
      await audit(ctx.env, m.org, m.u.userId, "draft.created", row.id);
      return json(view(session, await provider(ctx.env), { draftName: row.name }), { status: 201 });
    }),

    route("GET", `${P}/orgs/:org/drafts/:id`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const { row, session } = await loadDraft(ctx.env, m.org, ctx.params.id ?? "");
        return json(view(session, await provider(ctx.env), { draftName: row.name, templateId: row.template_id }));
      } catch (e) {
        return fail(e);
      }
    }),
    route("GET", `${P}/orgs/:org/drafts/:id/analysis`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const { row, session } = await loadDraft(ctx.env, m.org, ctx.params.id ?? "");
        return json(view(session, await provider(ctx.env), { draftName: row.name, templateId: row.template_id }));
      } catch (e) {
        return fail(e);
      }
    }),

    route("DELETE", `${P}/orgs/:org/drafts/:id`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      await deleteDraft(ctx.env, m.org, ctx.params.id ?? "");
      await audit(ctx.env, m.org, m.u.userId, "draft.deleted", ctx.params.id ?? null);
      return ok({ deleted: true });
    }),

    route("POST", `${P}/orgs/:org/drafts/:id/documents`, async (req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const len = Number(req.headers.get("content-length") ?? "0");
        if (len > LIMITS.maxFileBytes) return error(413, "too_large", "The file is larger than 10 MiB.");
        const bytes = new Uint8Array(await req.arrayBuffer());
        if (bytes.length > LIMITS.maxFileBytes) return error(413, "too_large", "The file is larger than 10 MiB.");
        const name = decodeURIComponent(req.headers.get("x-file-name") ?? "document.docx");
        const r = ctx.url.searchParams.get("role");
        const role = r === "supporting" || r === "example" ? r : "template";
        const { row, session, state } = await loadDraft(ctx.env, m.org, ctx.params.id ?? "");
        const d = await session.addDocument(name, bytes, role);
        await putDraftDocument(ctx.env, m.org, row.id, d.id, bytes, d.ir);
        await saveDraft(ctx.env, row, session, state.job);
        await audit(ctx.env, m.org, m.u.userId, "draft.document_added", row.id);
        return json({ documentId: d.id, view: view(session, await provider(ctx.env), { draftName: row.name }) }, { status: 201 });
      } catch (e) {
        return fail(e);
      }
    }),

    route("DELETE", `${P}/orgs/:org/drafts/:id/documents/:doc`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const { row, session, state } = await loadDraft(ctx.env, m.org, ctx.params.id ?? "");
        session.removeDocument(ctx.params.doc ?? "");
        await saveDraft(ctx.env, row, session, state.job);
        return json(view(session, await provider(ctx.env), { draftName: row.name }));
      } catch (e) {
        return fail(e);
      }
    }),

    // Analysis runs while the request waits (a Worker has no wall-clock limit for an open request).
    route("POST", `${P}/orgs/:org/drafts/:id/analyse`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      const cfg = modelConfig(ctx.env);
      if (!cfg) return error(503, "model_offline", "Analysis is unavailable right now.");
      const rl = await rateLimit(ctx.env, `docint-analyse:${m.org}`, 120, 86400);
      if (!rl.allowed) return error(429, "rate_limited", "Daily analysis limit reached for this workspace.");
      try {
        const { row, session } = await loadDraft(ctx.env, m.org, ctx.params.id ?? "");
        if (!session.documents.size) return error(400, "no_documents", "Upload a document first.");
        const job: Job = { id: newId("job"), stage: "parsing", detail: "", done: false, startedAt: Date.now(), controller: new AbortController(), timings: {} };
        await session.analyse(cfg, job);
        const summary = { id: job.id, stage: job.stage, detail: job.detail, done: true, error: job.error, timings: job.timings };
        await saveDraft(ctx.env, row, session, summary);
        await audit(ctx.env, m.org, m.u.userId, "draft.analysed", row.id);
        return json({ jobId: job.id, job: summary, view: view(session, await provider(ctx.env), { draftName: row.name }) }, { status: 202 });
      } catch (e) {
        return fail(e);
      }
    }),

    route("GET", `${P}/orgs/:org/drafts/:id/jobs/:job`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const { state } = await loadDraft(ctx.env, m.org, ctx.params.id ?? "");
        if (!state.job || state.job.id !== ctx.params.job) return error(404, "not_found", "No such analysis.");
        return json(state.job);
      } catch (e) {
        return fail(e);
      }
    }),

    route("PATCH", `${P}/orgs/:org/drafts/:id/mapping`, async (req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const body = await readJson<{ version?: number; ops?: Op[] }>(req);
        if (!body || !Array.isArray(body.ops) || body.ops.length > 500) return error(400, "bad_request", "Invalid change.");
        const { row, session, state } = await loadDraft(ctx.env, m.org, ctx.params.id ?? "");
        session.applyOps(Number(body.version), body.ops);
        await saveDraft(ctx.env, row, session, state.job);
        return json(view(session, await provider(ctx.env), { draftName: row.name }));
      } catch (e) {
        return fail(e);
      }
    }),

    // Approval saves a reusable template version for the firm.
    route("POST", `${P}/orgs/:org/drafts/:id/approve-template`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const { row, session, state } = await loadDraft(ctx.env, m.org, ctx.params.id ?? "");
        const approved = session.approve();
        const tplId = row.template_id ?? newId("tpl");
        const prev = row.template_id ? await ctx.env.DB.prepare(`SELECT MAX(version) AS v FROM di_templates WHERE id = ? AND org_id = ?`).bind(tplId, m.org).first<{ v: number | null }>() : null;
        const version = (prev?.v ?? 0) + 1;
        const store = blobs(ctx.env);
        const docs: TemplateDocMeta[] = [];
        for (const d of session.documents.values()) {
          if (d.role !== "template") continue;
          docs.push({ id: d.id, fileName: d.fileName, format: d.format, role: d.role, sha256: d.ir.sha256 });
          await store.put(m.org, paths.templateDoc(m.org, tplId, version, d.id), d.bytes);
          await store.put(m.org, paths.templateIr(m.org, tplId, version, d.id), new TextEncoder().encode(JSON.stringify(d.ir)));
        }
        await store.put(m.org, paths.templateBundle(m.org, tplId, version), approved.templateBundle.bytes);
        const schema: TemplateSchema = { schemaVersion: approved.schemaVersion, mappingVersion: approved.version, fields: approved.fields, repeats: approved.repeats, residualWarnings: approved.residualWarnings };
        await ctx.env.DB.prepare(`INSERT INTO di_templates (id, version, org_id, name, description, schema_json, documents_json, approved_by, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .bind(tplId, version, m.org, row.name, null, JSON.stringify(schema), JSON.stringify(docs), m.u.userId, nowMs())
          .run();
        await ctx.env.DB.prepare(`UPDATE di_drafts SET template_id = ? WHERE id = ?`).bind(tplId, row.id).run();
        row.template_id = tplId;
        await saveDraft(ctx.env, row, session, state.job);
        await audit(ctx.env, m.org, m.u.userId, "template.approved", `${tplId}@v${version}`);
        return json({ templateId: tplId, version, view: view(session, await provider(ctx.env), { draftName: row.name, templateId: tplId }) });
      } catch (e) {
        return fail(e);
      }
    }),

    // ---- template library ----
    route("GET", `${P}/orgs/:org/templates`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      return ok({ templates: await listTemplates(ctx.env, m.org) });
    }),

    route("GET", `${P}/orgs/:org/templates/:tpl`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const t = await getTemplate(ctx.env, m.org, ctx.params.tpl ?? "");
        const schema = JSON.parse(t.schema_json) as TemplateSchema;
        return ok({ template: { id: t.id, version: t.version, name: t.name, approvedAt: t.approved_at, documents: JSON.parse(t.documents_json), fields: formFields(schema.fields, schema.repeats), lists: (schema.repeats ?? []).map((g) => ({ key: g.key, label: g.label, fieldKeys: g.fieldKeys })), residualWarnings: schema.residualWarnings } });
      } catch (e) {
        return fail(e);
      }
    }),

    route("GET", `${P}/orgs/:org/templates/:tpl/bundle`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const t = await getTemplate(ctx.env, m.org, ctx.params.tpl ?? "");
        const b = await blobs(ctx.env).get(m.org, paths.templateBundle(m.org, t.id, t.version));
        if (!b) return error(404, "not_found", "Bundle not found.");
        return download(`${t.name} — template v${t.version}.zip`, "application/zip", b);
      } catch (e) {
        return fail(e);
      }
    }),

    // Revise: a new draft holding the template's documents and approved fields.
    route("POST", `${P}/orgs/:org/templates/:tpl/revise`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const t = await getTemplate(ctx.env, m.org, ctx.params.tpl ?? "");
        const docs = await templateDocuments(ctx.env, t);
        const { row, session } = await createDraft(ctx.env, m.org, t.name, m.u.userId, t.id);
        for (const d of docs) {
          session.documents.set(d.id, { id: d.id, fileName: d.fileName, role: d.role, format: d.format, sample: false, bytes: d.bytes, ir: d.ir, analysis: { status: "done" } });
          await putDraftDocument(ctx.env, m.org, row.id, d.id, d.bytes, d.ir);
        }
        session.fields = (JSON.parse(t.schema_json) as TemplateSchema).fields;
        session.version = 1;
        session.state = "review";
        await saveDraft(ctx.env, row, session, null);
        return json(view(session, await provider(ctx.env), { draftName: row.name, templateId: t.id }), { status: 201 });
      } catch (e) {
        return fail(e);
      }
    }),

    route("DELETE", `${P}/orgs/:org/templates/:tpl`, async (_req, ctx) => {
      const m = await member(ctx, "admin");
      if (m instanceof Response) return m;
      await ctx.env.DB.prepare(`UPDATE di_templates SET archived_at = ? WHERE id = ? AND org_id = ?`).bind(nowMs(), ctx.params.tpl ?? "", m.org).run();
      await audit(ctx.env, m.org, m.u.userId, "template.archived", ctx.params.tpl ?? null);
      return ok({ archived: true });
    }),

    // ---- jobs ----
    route("GET", `${P}/orgs/:org/jobs`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      const r = await ctx.env.DB.prepare(
        `SELECT j.id, j.title, j.status, j.due_at, j.created_at, j.updated_at, j.expires_at, j.template_id, j.template_version, t.name AS template_name
         FROM di_jobs j LEFT JOIN di_templates t ON t.id = j.template_id AND t.version = j.template_version AND t.org_id = j.org_id
         WHERE j.org_id = ? AND j.status != 'cancelled' ORDER BY j.updated_at DESC LIMIT 200`,
      )
        .bind(m.org)
        .all();
      return ok({ jobs: r.results ?? [] });
    }),

    route("POST", `${P}/orgs/:org/jobs`, async (req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const body = await readJson<{ templateId?: string; title?: string; dueAt?: string | null }>(req);
        const t = await getTemplate(ctx.env, m.org, String(body?.templateId ?? ""));
        if (t.archived_at) return error(400, "archived", "This template is archived.");
        const title = cleanName(body?.title, 140) || t.name;
        const dueAt = body?.dueAt ? Date.parse(String(body.dueAt)) : NaN;
        const now = nowMs();
        const id = newId("job");
        const org = await getOrg(ctx.env, m.org);
        const expires = expiryFor({ created_at: now }, null, org?.job_retention_days ?? 14);
        await ctx.env.DB.prepare(
          `INSERT INTO di_jobs (id, org_id, template_id, template_version, title, status, due_at, created_by, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)`,
        )
          .bind(id, m.org, t.id, t.version, title, Number.isFinite(dueAt) ? dueAt : null, m.u.userId, now, now, expires)
          .run();
        await audit(ctx.env, m.org, m.u.userId, "job.created", id);
        return json({ ok: true, jobId: id }, { status: 201 });
      } catch (e) {
        return fail(e);
      }
    }),

    route("GET", `${P}/orgs/:org/jobs/:job`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        return ok(await jobView(ctx.env, m.org, ctx.params.job ?? "", m.role, m.u.userId));
      } catch (e) {
        return fail(e);
      }
    }),

    route("PUT", `${P}/orgs/:org/jobs/:job/values`, async (req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const job = await getJob(ctx.env, m.org, ctx.params.job ?? "");
        if (!["draft", "awaiting_client", "in_review"].includes(job.status)) return error(409, "locked", "This job is approved. Reopen it to change values.");
        const t = await getTemplate(ctx.env, m.org, job.template_id, job.template_version);
        const sch = JSON.parse(t.schema_json) as TemplateSchema;
        const keys = new Set(sch.fields.map((f) => f.key));
        const lists = new Set((sch.repeats ?? []).map((g) => g.key));
        const body = await readJson<{ values?: Record<string, unknown> }>(req);
        const values = await jobValues(ctx.env, job);
        for (const [k, v] of Object.entries(body?.values ?? {})) {
          if (lists.has(k)) values[k] = JSON.stringify(Array.isArray(v) ? v.slice(0, 200) : []).slice(0, 200_000);
          else if (keys.has(k)) values[k] = String(v ?? "").slice(0, 4000);
        }
        await putJobValues(ctx.env, job, values);
        await touchJob(ctx.env, job, job.status === "in_review" ? "draft" : job.status, true);
        return ok(await jobView(ctx.env, m.org, job.id, m.role, m.u.userId));
      } catch (e) {
        return fail(e);
      }
    }),

    // Draft documents (marked DEMO / DRAFT — FOR REVIEW) for checking.
    route("POST", `${P}/orgs/:org/jobs/:job/generate`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const job = await getJob(ctx.env, m.org, ctx.params.job ?? "");
        if (!["draft", "awaiting_client", "in_review"].includes(job.status)) return error(409, "locked", "This job is approved. Reopen it to regenerate.");
        await produce(ctx.env, job, false);
        await touchJob(ctx.env, job, "in_review", false);
        await audit(ctx.env, m.org, m.u.userId, "job.drafts_generated", job.id);
        return ok(await jobView(ctx.env, m.org, job.id, m.role, m.u.userId));
      } catch (e) {
        return fail(e);
      }
    }),

    // Approval: final documents without the draft marker. Four eyes when the firm has more than one member.
    route("POST", `${P}/orgs/:org/jobs/:job/approve`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const job = await getJob(ctx.env, m.org, ctx.params.job ?? "");
        if (job.status !== "in_review") return error(409, "not_ready", "Generate the draft documents and review them first.");
        const canApprove = atLeast(m.role, "admin") || job.reviewer_id === m.u.userId;
        if (!canApprove) return error(403, "forbidden", "Only an admin or the assigned reviewer can approve.");
        if ((await memberCount(ctx.env, m.org)) > 1 && job.created_by === m.u.userId) return error(403, "four_eyes", "Someone other than the preparer must approve.");
        await produce(ctx.env, job, true);
        await touchJob(ctx.env, job, "approved", false);
        await audit(ctx.env, m.org, m.u.userId, "job.approved", job.id);
        return ok(await jobView(ctx.env, m.org, job.id, m.role, m.u.userId));
      } catch (e) {
        return fail(e);
      }
    }),

    route("POST", `${P}/orgs/:org/jobs/:job/reopen`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const job = await getJob(ctx.env, m.org, ctx.params.job ?? "");
        if (!["approved", "signing"].includes(job.status)) return error(409, "not_approved", "Only an approved job can be reopened.");
        await ctx.env.DB.prepare(`DELETE FROM di_links WHERE job_id = ? AND kind = 'signing'`).bind(job.id).run();
        await ctx.env.DB.prepare(`DELETE FROM di_signatures WHERE job_id = ?`).bind(job.id).run();
        await dropOutputs(ctx.env, job, () => true);
        await touchJob(ctx.env, job, "draft", true);
        await audit(ctx.env, m.org, m.u.userId, "job.reopened", job.id);
        return ok(await jobView(ctx.env, m.org, job.id, m.role, m.u.userId));
      } catch (e) {
        return fail(e);
      }
    }),

    route("POST", `${P}/orgs/:org/jobs/:job/complete`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const job = await getJob(ctx.env, m.org, ctx.params.job ?? "");
        if (!["approved", "signing"].includes(job.status)) return error(409, "not_approved", "Approve the documents first.");
        const org = await getOrg(ctx.env, m.org);
        const now = nowMs();
        await ctx.env.DB.prepare(`UPDATE di_jobs SET status = 'completed', completed_at = ?, updated_at = ?, expires_at = ? WHERE id = ?`).bind(now, now, expiryFor(job, now, org?.job_retention_days ?? 14), job.id).run();
        await audit(ctx.env, m.org, m.u.userId, "job.completed", job.id);
        return ok(await jobView(ctx.env, m.org, job.id, m.role, m.u.userId));
      } catch (e) {
        return fail(e);
      }
    }),

    route("PATCH", `${P}/orgs/:org/jobs/:job`, async (req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const job = await getJob(ctx.env, m.org, ctx.params.job ?? "");
        const body = await readJson<{ title?: string; dueAt?: string | null; reviewerId?: string | null }>(req);
        const title = body?.title !== undefined ? cleanName(body.title, 140) || job.title : job.title;
        const due = body?.dueAt === undefined ? job.due_at : body.dueAt ? Date.parse(body.dueAt) : null;
        let reviewer = job.reviewer_id;
        if (body?.reviewerId !== undefined) {
          reviewer = body.reviewerId || null;
          if (reviewer && !(await roleIn(ctx.env, m.org, reviewer))) return error(400, "bad_request", "The reviewer must be a member of this workspace.");
        }
        await ctx.env.DB.prepare(`UPDATE di_jobs SET title = ?, due_at = ?, reviewer_id = ?, reminded_at = NULL, updated_at = ? WHERE id = ?`).bind(title, Number.isFinite(due as number) ? due : null, reviewer, nowMs(), job.id).run();
        return ok(await jobView(ctx.env, m.org, job.id, m.role, m.u.userId));
      } catch (e) {
        return fail(e);
      }
    }),

    route("DELETE", `${P}/orgs/:org/jobs/:job`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        await getJob(ctx.env, m.org, ctx.params.job ?? "");
        await deleteJob(ctx.env, m.org, ctx.params.job ?? "");
        await audit(ctx.env, m.org, m.u.userId, "job.deleted", ctx.params.job ?? null);
        return ok({ deleted: true });
      } catch (e) {
        return fail(e);
      }
    }),

    route("GET", `${P}/orgs/:org/jobs/:job/outputs/:out`, async (_req, ctx) => {
      const m = await member(ctx);
      if (m instanceof Response) return m;
      try {
        const job = await getJob(ctx.env, m.org, ctx.params.job ?? "");
        const out = outputsOf(job).find((o) => o.id === ctx.params.out);
        if (!out) return error(404, "not_found", "No such file.");
        const bytes = await blobs(ctx.env).get(m.org, paths.jobOutput(m.org, job.id, out.id));
        if (!bytes) return error(404, "not_found", "No such file.");
        await audit(ctx.env, m.org, m.u.userId, "job.output_downloaded", `${job.id}/${out.id}`);
        return download(out.name, out.mime, bytes);
      } catch (e) {
        return fail(e);
      }
    }),
  ];
}

// ---- job helpers -----------------------------------------------------------

export function outputsOf(job: JobRow): JobOutput[] {
  return job.outputs_json ? (JSON.parse(job.outputs_json) as JobOutput[]) : [];
}

async function dropOutputs(env: Env, job: JobRow, which: (o: JobOutput) => boolean) {
  const keep: JobOutput[] = [];
  for (const o of outputsOf(job)) {
    if (which(o)) await env.BODIES.delete(paths.jobOutput(job.org_id, job.id, o.id));
    else keep.push(o);
  }
  job.outputs_json = JSON.stringify(keep);
  await env.DB.prepare(`UPDATE di_jobs SET outputs_json = ? WHERE id = ?`).bind(job.outputs_json, job.id).run();
}

async function touchJob(env: Env, job: JobRow, status: JobRow["status"], dropAll: boolean) {
  if (dropAll) await dropOutputs(env, job, () => true);
  job.status = status;
  await env.DB.prepare(`UPDATE di_jobs SET status = ?, updated_at = ? WHERE id = ?`).bind(status, nowMs(), job.id).run();
}

/** Generate documents for a job (draft or final) and store them encrypted. Nothing is stored if validation fails. */
export async function produce(env: Env, job: JobRow, final: boolean): Promise<JobOutput[]> {
  const t = await getTemplate(env, job.org_id, job.template_id, job.template_version);
  const schema = JSON.parse(t.schema_json) as TemplateSchema;
  const docs = await templateDocuments(env, t);
  const values = await jobValues(env, job);
  const result = await generateDocuments({ fields: schema.fields, schemaVersion: schema.schemaVersion, version: schema.mappingVersion, repeats: schema.repeats ?? [] }, docs, values, { draftMarker: !final });
  // A new set replaces the previous one of the same kind; drafts are dropped when finals are made.
  await dropOutputs(env, job, (o) => o.final === final || final);
  const stored: JobOutput[] = [];
  const store = blobs(env);
  const pdfNotes: string[] = [];
  for (const o of result.outputs) {
    const id = newId("out");
    await store.put(job.org_id, paths.jobOutput(job.org_id, job.id, id), o.bytes);
    stored.push({ id, name: o.name, mime: o.mime, sha256: await sha256(o.bytes), bytes: o.bytes.length, final });
    // A PDF copy of each Word document (the Word file stays the source of truth).
    if (!o.name.endsWith(".docx")) continue;
    const pdf = await toPdf(env, o.bytes, o.name);
    if (!pdf) {
      pdfNotes.push(`PDF copy of ${o.name} could not be produced; download the Word file.`);
      continue;
    }
    const pid = newId("out");
    const pdfName = o.name.replace(/\.docx$/i, ".pdf");
    await store.put(job.org_id, paths.jobOutput(job.org_id, job.id, pid), pdf);
    stored.push({ id: pid, name: pdfName, mime: "application/pdf", sha256: await sha256(pdf), bytes: pdf.length, final });
  }
  const manifestBytes = new TextEncoder().encode(JSON.stringify({ job: job.id, title: job.title, template: `${t.name} v${t.version}`, final, ...result.manifest, pdf: pdfNotes.length ? pdfNotes : "PDF copies rendered from the Word files; the Word files are authoritative." }, null, 2));
  const mid = newId("out");
  await store.put(job.org_id, paths.jobOutput(job.org_id, job.id, mid), manifestBytes);
  stored.push({ id: mid, name: final ? "manifest.json" : "manifest — draft.json", mime: "application/json", sha256: await sha256(manifestBytes), bytes: manifestBytes.length, final });
  const all = [...outputsOf(job), ...stored];
  job.outputs_json = JSON.stringify(all);
  await env.DB.prepare(`UPDATE di_jobs SET outputs_json = ?, updated_at = ? WHERE id = ?`).bind(job.outputs_json, nowMs(), job.id).run();
  return stored;
}

/** Renders a generated .docx to PDF with Browser Run. Returns null when unavailable (never fakes a file). */
export async function toPdf(env: Env, docx: Uint8Array, name: string): Promise<Uint8Array | null> {
  if (!env.BROWSER) return null;
  try {
    const res = await env.BROWSER.quickAction("pdf", { html: docxToHtml(docx, name), pdfOptions: { printBackground: true, preferCSSPageSize: true } });
    if (!res.ok) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    return bytes[0] === 0x25 && bytes[1] === 0x50 ? bytes : null;
  } catch (e) {
    console.error("docint pdf", (e as Error).name, String((e as Error).message).slice(0, 160));
    return null;
  }
}

export async function jobView(env: Env, orgId: string, jobId: string, role: Role, userId: string) {
  const job = await getJob(env, orgId, jobId);
  const t = await getTemplate(env, orgId, job.template_id, job.template_version);
  const schema = JSON.parse(t.schema_json) as TemplateSchema;
  const values = await jobValues(env, job);
  const links = await env.DB.prepare(`SELECT kind, email, name, created_at, expires_at, used_at FROM di_links WHERE job_id = ? ORDER BY created_at`).bind(job.id).all();
  const sigs = await env.DB.prepare(`SELECT signer_name, signer_email, signed_at, document_sha256 FROM di_signatures WHERE job_id = ? ORDER BY signed_at`).bind(job.id).all();
  const many = (await memberCount(env, orgId)) > 1;
  return {
    job: {
      id: job.id,
      title: job.title,
      status: job.status,
      dueAt: job.due_at,
      reviewerId: job.reviewer_id,
      createdAt: job.created_at,
      updatedAt: job.updated_at,
      completedAt: job.completed_at,
      expiresAt: job.expires_at,
      template: { id: t.id, version: t.version, name: t.name },
      canApprove: job.status === "in_review" && (atLeast(role, "admin") || job.reviewer_id === userId) && !(many && job.created_by === userId),
    },
    fields: formFields(schema.fields, schema.repeats),
    lists: (schema.repeats ?? []).map((g) => ({ key: g.key, label: g.label, fieldKeys: g.fieldKeys })),
    values,
    outputs: outputsOf(job),
    links: links.results ?? [],
    signatures: sigs.results ?? [],
  };
}

export { DAY };
export type { Ctx };
export const _clientKey = clientKey;
