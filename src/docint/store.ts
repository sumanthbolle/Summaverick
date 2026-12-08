/**
 * Document Intelligence persistence: firms and roles, drafts (templates being
 * built), approved templates, jobs. D1 holds metadata and small JSON; document
 * bytes, IRs, values and outputs are encrypted blobs (see vault.ts).
 */
import type { Env } from "../types";
import { newId, nowMs } from "../lib/json";
import { paths, r2Store, type BlobStore } from "./vault";
import { Session, type SessionSnapshot, type Field, type ApprovedRepeat } from "../../services/document-intelligence/src/workspace.ts";
import { normKey } from "../../services/document-intelligence/src/transform.ts";
import type { DocumentIR } from "../../services/document-intelligence/src/docx.ts";

export type Role = "owner" | "admin" | "member";
const RANK: Record<Role, number> = { member: 1, admin: 2, owner: 3 };
export const atLeast = (have: Role, need: Role) => RANK[have] >= RANK[need];

export const RETENTION = {
  draftDays: 30,
  jobNeverCompletedDays: 30,
  defaultCompletedDays: 14,
};
const DAY = 86_400_000;

export class StoreError extends Error {
  code: string;
  status: number;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function blobs(env: Env): BlobStore {
  return r2Store(env.BODIES, env.DOCINT_DATA_KEY);
}

// ---- audit ---------------------------------------------------------------

export async function audit(env: Env, org: string, actor: string, action: string, target: string | null = null): Promise<void> {
  await env.DB.prepare(`INSERT INTO di_audit (org_id, actor, action, target, at) VALUES (?, ?, ?, ?, ?)`).bind(org, actor, action, target, nowMs()).run();
}

// ---- firms ---------------------------------------------------------------

export interface OrgRow {
  id: string;
  name: string;
  created_at: number;
  created_by: string;
  job_retention_days: number;
}

export async function orgsForUser(env: Env, userId: string) {
  const r = await env.DB.prepare(
    `SELECT o.id, o.name, m.role, o.demo FROM org_members m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = ? ORDER BY o.name`,
  )
    .bind(userId)
    .all<{ id: string; name: string; role: Role; demo: number }>();
  return (r.results ?? []).map((o) => ({ ...o, demo: o.demo === 1 }));
}

export async function roleIn(env: Env, orgId: string, userId: string): Promise<Role | null> {
  const r = await env.DB.prepare(`SELECT role FROM org_members WHERE org_id = ? AND user_id = ?`).bind(orgId, userId).first<{ role: Role }>();
  return r?.role ?? null;
}

export async function createOrg(env: Env, name: string, userId: string): Promise<OrgRow> {
  const org: OrgRow = { id: newId("org"), name, created_at: nowMs(), created_by: userId, job_retention_days: RETENTION.defaultCompletedDays };
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO orgs (id, name, created_at, created_by, job_retention_days) VALUES (?, ?, ?, ?, ?)`).bind(org.id, org.name, org.created_at, org.created_by, org.job_retention_days),
    env.DB.prepare(`INSERT INTO org_members (org_id, user_id, role, added_at) VALUES (?, ?, 'owner', ?)`).bind(org.id, userId, org.created_at),
  ]);
  return org;
}

export async function getOrg(env: Env, orgId: string): Promise<OrgRow | null> {
  return env.DB.prepare(`SELECT * FROM orgs WHERE id = ?`).bind(orgId).first<OrgRow>();
}

export async function memberCount(env: Env, orgId: string): Promise<number> {
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM org_members WHERE org_id = ?`).bind(orgId).first<{ n: number }>();
  return r?.n ?? 0;
}

// ---- drafts --------------------------------------------------------------

export interface DraftRow {
  id: string;
  org_id: string;
  name: string;
  state_json: string;
  template_id: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

export interface DraftState {
  snap: SessionSnapshot;
  job: { id: string; stage: string; detail: string; done: boolean; error?: string; timings: Record<string, number> } | null;
}

export async function createDraft(env: Env, orgId: string, name: string, userId: string, templateId: string | null = null): Promise<{ row: DraftRow; session: Session }> {
  const session = new Session();
  const now = nowMs();
  session.id = newId("drf");
  const row: DraftRow = {
    id: session.id,
    org_id: orgId,
    name,
    state_json: JSON.stringify({ snap: session.snapshot(), job: null } satisfies DraftState),
    template_id: templateId,
    created_by: userId,
    created_at: now,
    updated_at: now,
    expires_at: now + RETENTION.draftDays * DAY,
  };
  await env.DB.prepare(
    `INSERT INTO di_drafts (id, org_id, name, state_json, template_id, created_by, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(row.id, row.org_id, row.name, row.state_json, row.template_id, row.created_by, row.created_at, row.updated_at, row.expires_at)
    .run();
  return { row, session };
}

export async function listDrafts(env: Env, orgId: string) {
  const r = await env.DB.prepare(`SELECT id, name, template_id, created_by, created_at, updated_at, expires_at FROM di_drafts WHERE org_id = ? ORDER BY updated_at DESC LIMIT 100`).bind(orgId).all();
  return r.results ?? [];
}

export async function loadDraft(env: Env, orgId: string, draftId: string): Promise<{ row: DraftRow; session: Session; state: DraftState }> {
  const row = await env.DB.prepare(`SELECT * FROM di_drafts WHERE id = ? AND org_id = ?`).bind(draftId, orgId).first<DraftRow>();
  if (!row) throw new StoreError(404, "not_found", "No such draft.");
  const state = JSON.parse(row.state_json) as DraftState;
  const store = blobs(env);
  const docs = new Map<string, { bytes: Uint8Array; ir: DocumentIR }>();
  await Promise.all(
    state.snap.documents.map(async (d) => {
      const [bytes, ir] = await Promise.all([store.get(orgId, paths.draftDoc(orgId, draftId, d.id)), store.get(orgId, paths.draftIr(orgId, draftId, d.id))]);
      if (bytes && ir) docs.set(d.id, { bytes, ir: JSON.parse(new TextDecoder().decode(ir)) as DocumentIR });
    }),
  );
  return { row, session: Session.restore(state.snap, docs), state };
}

/** Optimistic save: fails with 409 when someone else saved the draft since it was loaded. */
export async function saveDraft(env: Env, row: DraftRow, session: Session, job: DraftState["job"]): Promise<number> {
  const now = Math.max(nowMs(), row.updated_at + 1);
  const state: DraftState = { snap: session.snapshot(), job };
  const r = await env.DB.prepare(`UPDATE di_drafts SET state_json = ?, updated_at = ?, expires_at = ? WHERE id = ? AND org_id = ? AND updated_at = ?`)
    .bind(JSON.stringify(state), now, now + RETENTION.draftDays * DAY, row.id, row.org_id, row.updated_at)
    .run();
  if (!r.meta.changes) throw new StoreError(409, "stale", "Someone else changed this draft. Reload to see the latest version.");
  row.updated_at = now;
  return now;
}

export async function putDraftDocument(env: Env, orgId: string, draftId: string, docId: string, bytes: Uint8Array, ir: DocumentIR) {
  const store = blobs(env);
  await Promise.all([store.put(orgId, paths.draftDoc(orgId, draftId, docId), bytes), store.put(orgId, paths.draftIr(orgId, draftId, docId), new TextEncoder().encode(JSON.stringify(ir)))]);
}

export async function deleteDraft(env: Env, orgId: string, draftId: string) {
  await blobs(env).deletePrefix(paths.draftPrefix(orgId, draftId));
  await env.DB.prepare(`DELETE FROM di_drafts WHERE id = ? AND org_id = ?`).bind(draftId, orgId).run();
}

// ---- templates -----------------------------------------------------------

export interface TemplateRow {
  id: string;
  version: number;
  org_id: string;
  name: string;
  description: string | null;
  schema_json: string;
  documents_json: string;
  approved_by: string;
  approved_at: number;
  archived_at: number | null;
}

export interface TemplateSchema {
  schemaVersion: string;
  mappingVersion: number;
  fields: Field[];
  repeats?: ApprovedRepeat[];
  residualWarnings: string[];
}

export interface TemplateDocMeta {
  id: string;
  fileName: string;
  format: "docx" | "pdf" | "image";
  role: "template" | "example" | "supporting";
  sha256: string;
}

export async function listTemplates(env: Env, orgId: string) {
  const r = await env.DB.prepare(
    `SELECT t.id, t.version, t.name, t.description, t.approved_at, t.approved_by, t.documents_json, t.schema_json FROM di_templates t
     WHERE t.org_id = ? AND t.archived_at IS NULL AND t.version = (SELECT MAX(version) FROM di_templates x WHERE x.id = t.id AND x.org_id = t.org_id)
     ORDER BY t.name`,
  )
    .bind(orgId)
    .all<TemplateRow>();
  return (r.results ?? []).map((t) => {
    const schema = JSON.parse(t.schema_json) as TemplateSchema;
    const docs = JSON.parse(t.documents_json) as TemplateDocMeta[];
    return { id: t.id, version: t.version, name: t.name, description: t.description, approvedAt: t.approved_at, fieldCount: schema.fields.length, documents: docs.map((d) => ({ fileName: d.fileName, format: d.format })) };
  });
}

export async function getTemplate(env: Env, orgId: string, id: string, version?: number): Promise<TemplateRow> {
  const row = version
    ? await env.DB.prepare(`SELECT * FROM di_templates WHERE id = ? AND org_id = ? AND version = ?`).bind(id, orgId, version).first<TemplateRow>()
    : await env.DB.prepare(`SELECT * FROM di_templates WHERE id = ? AND org_id = ? ORDER BY version DESC LIMIT 1`).bind(id, orgId).first<TemplateRow>();
  if (!row) throw new StoreError(404, "not_found", "No such template.");
  return row;
}

/** Load a template version's documents (bytes + IR) for generation. */
export async function templateDocuments(env: Env, t: TemplateRow) {
  const store = blobs(env);
  const docs = JSON.parse(t.documents_json) as TemplateDocMeta[];
  return Promise.all(
    docs.map(async (d) => {
      const [bytes, ir] = await Promise.all([store.get(t.org_id, paths.templateDoc(t.org_id, t.id, t.version, d.id)), store.get(t.org_id, paths.templateIr(t.org_id, t.id, t.version, d.id))]);
      if (!bytes || !ir) throw new StoreError(500, "missing_blob", "A template file is missing from storage.");
      return { id: d.id, fileName: d.fileName, role: d.role, format: d.format, bytes, ir: JSON.parse(new TextDecoder().decode(ir)) as DocumentIR };
    }),
  );
}

// ---- canonical field aliases (Transform) ---------------------------------

/** Firm aliases: { normalised target key -> [normalised source keys] }. */
export async function loadAliases(env: Env, orgId: string): Promise<Record<string, string[]>> {
  const r = await env.DB.prepare(`SELECT target_key, source_norm FROM tr_aliases WHERE org_id = ?`).bind(orgId).all<{ target_key: string; source_norm: string }>();
  const out: Record<string, string[]> = {};
  for (const a of r.results ?? []) (out[a.target_key] ??= []).push(a.source_norm);
  return out;
}

/** Learn an alias: a source field the user mapped by hand to a target (not an exact name). */
export async function recordAlias(env: Env, orgId: string, targetKey: string, sourceKey: string, label: string) {
  const tk = normKey(targetKey);
  const sn = normKey(sourceKey);
  if (!tk || !sn || tk === sn) return; // exact matches need no alias
  await env.DB.prepare(`INSERT OR IGNORE INTO tr_aliases (org_id, target_key, source_norm, label, created_at) VALUES (?, ?, ?, ?, ?)`).bind(orgId, tk, sn, label.slice(0, 80), nowMs()).run();
}

// ---- jobs ----------------------------------------------------------------

export type JobStatus = "draft" | "awaiting_client" | "in_review" | "approved" | "signing" | "completed" | "cancelled";

export interface JobOutput {
  id: string;
  name: string;
  mime: string;
  sha256: string;
  bytes: number;
  final: boolean;
}

export interface JobRow {
  id: string;
  org_id: string;
  template_id: string;
  template_version: number;
  title: string;
  status: JobStatus;
  due_at: number | null;
  reviewer_id: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  expires_at: number;
  reminded_at: number | null;
  outputs_json: string | null;
}

export async function getJob(env: Env, orgId: string, jobId: string): Promise<JobRow> {
  const row = await env.DB.prepare(`SELECT * FROM di_jobs WHERE id = ? AND org_id = ?`).bind(jobId, orgId).first<JobRow>();
  if (!row) throw new StoreError(404, "not_found", "No such job.");
  return row;
}

export async function jobValues(env: Env, job: JobRow): Promise<Record<string, string>> {
  const raw = await blobs(env).get(job.org_id, paths.jobValues(job.org_id, job.id));
  return raw ? (JSON.parse(new TextDecoder().decode(raw)) as Record<string, string>) : {};
}

export async function putJobValues(env: Env, job: JobRow, values: Record<string, string>) {
  await blobs(env).put(job.org_id, paths.jobValues(job.org_id, job.id), new TextEncoder().encode(JSON.stringify(values)));
}

export async function deleteJob(env: Env, orgId: string, jobId: string) {
  await blobs(env).deletePrefix(paths.jobPrefix(orgId, jobId));
  await env.DB.prepare(`DELETE FROM di_jobs WHERE id = ? AND org_id = ?`).bind(jobId, orgId).run();
}

export function expiryFor(job: Pick<JobRow, "created_at">, completedAt: number | null, retentionDays: number): number {
  return completedAt ? completedAt + retentionDays * DAY : job.created_at + RETENTION.jobNeverCompletedDays * DAY;
}

// ---- retention sweep (cron) ---------------------------------------------

export async function sweepDocint(env: Env): Promise<{ drafts: number; jobs: number }> {
  const now = nowMs();
  const drafts = await env.DB.prepare(`SELECT id, org_id FROM di_drafts WHERE expires_at < ? LIMIT 200`).bind(now).all<{ id: string; org_id: string }>();
  for (const d of drafts.results ?? []) await deleteDraft(env, d.org_id, d.id);
  const jobs = await env.DB.prepare(`SELECT id, org_id FROM di_jobs WHERE expires_at < ? LIMIT 200`).bind(now).all<{ id: string; org_id: string }>();
  for (const j of jobs.results ?? []) {
    await deleteJob(env, j.org_id, j.id);
    await audit(env, j.org_id, "system", "job.expired_deleted", j.id);
  }
  await env.DB.prepare(`DELETE FROM org_invites WHERE expires_at < ? AND accepted_at IS NULL`).bind(now).run();
  await env.DB.prepare(`DELETE FROM di_links WHERE expires_at < ?`).bind(now - 7 * DAY).run();
  return { drafts: drafts.results?.length ?? 0, jobs: jobs.results?.length ?? 0 };
}
