/**
 * POC demo bootstrap for /transform. Gated by DOCINT_POC=1 (local .dev.vars only,
 * never production): signs the visitor into a shared demo firm with no email, and
 * seeds the clean demo templates. The live site, with the flag unset, returns 404
 * and keeps normal email sign-in.
 */
import type { Env, RouteDef, RouteMaker } from "../types";
import { error, newId, nowMs, ok } from "../lib/json";
import { attachUserToSession, claimDeviceForUser, createUser, getUserByEmail } from "../db/queries";
import { blobs, createOrg, orgsForUser, type TemplateDocMeta, type TemplateSchema } from "../docint/store";
import { paths } from "../docint/vault";
import { Session } from "../../services/document-intelligence/src/workspace.ts";
import { DEMO_SOURCE, DEMO_TEMPLATES } from "./demo-assets";

const DEMO_EMAIL = "poc@summaverick.demo";
const DEMO_ORG = "Summaverick POC";

const pocOn = (env: Env) => env.DOCINT_POC === "1";

async function ensureUser(env: Env) {
  let u = await getUserByEmail(env.DB, DEMO_EMAIL);
  if (!u) {
    const now = nowMs();
    await createUser(env.DB, { id: newId("usr"), email: DEMO_EMAIL, display_name: "POC demo", created_at: now, last_seen_at: now });
    u = await getUserByEmail(env.DB, DEMO_EMAIL);
  }
  return u!;
}

async function ensureOrg(env: Env, userId: string): Promise<string> {
  const orgs = await orgsForUser(env, userId);
  const existing = orgs.find((o) => o.name === DEMO_ORG);
  if (existing) return existing.id;
  return (await createOrg(env, DEMO_ORG, userId)).id;
}

/** Approve a demo template deterministically (all placeholder fields confirmed) and store it. */
async function seedTemplate(env: Env, org: string, userId: string, t: { name: string; fileName: string; bytes: Uint8Array }) {
  const s = new Session();
  s.mode = "deterministic";
  const d = await s.addDocument(t.fileName, t.bytes, "template");
  await s.analyse(null as never, { id: "seed", stage: "parsing", detail: "", done: false, startedAt: 0, controller: new AbortController(), timings: {} });
  s.applyOps(
    s.version,
    s.fields.map((f) => ({ op: "update" as const, fieldId: f.id, status: "confirmed" as const })),
  );
  const approved = s.approve();
  const tplId = newId("tpl");
  const version = 1;
  const store = blobs(env);
  const docs: TemplateDocMeta[] = [];
  for (const doc of s.documents.values()) {
    if (doc.role !== "template") continue;
    docs.push({ id: doc.id, fileName: doc.fileName, format: doc.format, role: doc.role, sha256: doc.ir.sha256 });
    await store.put(org, paths.templateDoc(org, tplId, version, doc.id), doc.bytes);
    await store.put(org, paths.templateIr(org, tplId, version, doc.id), new TextEncoder().encode(JSON.stringify(doc.ir)));
  }
  await store.put(org, paths.templateBundle(org, tplId, version), approved.templateBundle.bytes);
  const schema: TemplateSchema = { schemaVersion: approved.schemaVersion, mappingVersion: approved.version, fields: approved.fields, repeats: approved.repeats, residualWarnings: approved.residualWarnings };
  await env.DB.prepare(`INSERT INTO di_templates (id, version, org_id, name, description, schema_json, documents_json, approved_by, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(tplId, version, org, t.name, null, JSON.stringify(schema), JSON.stringify(docs), userId, nowMs())
    .run();
}

async function seedTemplates(env: Env, org: string, userId: string) {
  const have = await env.DB.prepare(`SELECT DISTINCT name FROM di_templates WHERE org_id = ? AND archived_at IS NULL`).bind(org).all<{ name: string }>();
  const names = new Set((have.results ?? []).map((r) => r.name));
  for (const t of DEMO_TEMPLATES) if (!names.has(t.name)) await seedTemplate(env, org, userId, t);
}

export function transformDemoRoutes(route: RouteMaker): RouteDef[] {
  return [
    // No sign-in: attach the shared demo firm to this session and seed templates.
    route("POST", "/api/transform/demo", async (_req, ctx) => {
      if (!pocOn(ctx.env)) return error(404, "disabled", "Demo mode is not enabled.");
      const u = await ensureUser(ctx.env);
      await attachUserToSession(ctx.env.DB, ctx.session.sessionId, u.id);
      await claimDeviceForUser(ctx.env.DB, ctx.session.deviceId, u.id);
      const org = await ensureOrg(ctx.env, u.id);
      await seedTemplates(ctx.env, org, u.id);
      return ok({ orgId: org, user: { id: u.id, email: u.email }, source: DEMO_SOURCE });
    }),
  ];
}
