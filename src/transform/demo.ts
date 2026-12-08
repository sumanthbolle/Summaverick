/**
 * Demonstration workspaces for /transform.
 *
 * POST /api/transform/demo-workspace (signed-in users only): gives the caller a private
 * workspace of their own, marked as a demo (short retention), seeded with synthetic
 * templates and a synthetic source file bundled with the Worker. Nothing is shared between
 * users or with real client workspaces, and no real client data is involved.
 *
 * POST /api/transform/demo (no sign-in, shared firm) is a local development convenience
 * only. It requires DOCINT_POC=1 AND a non-production environment AND a non-production
 * host, so it can never open on summaverick.com even if the flag leaks into production.
 */
import type { Env, RouteDef, RouteMaker } from "../types";
import { error, newId, nowMs, ok } from "../lib/json";
import { getUserById } from "../db/queries";
import { attachUserToSession, claimDeviceForUser, createUser, getUserByEmail } from "../db/queries";
import { blobs, createOrg, orgsForUser, type TemplateDocMeta, type TemplateSchema } from "../docint/store";
import { paths } from "../docint/vault";
import { Session } from "../../services/document-intelligence/src/workspace.ts";
import { DEMO_SOURCE, DEMO_TEMPLATES } from "./demo-assets";

const DEMO_EMAIL = "poc@summaverick.demo";
const DEMO_ORG = "Summaverick POC";

const pocOn = (env: Env, req?: Request) => {
  if (env.DOCINT_POC !== "1" || env.ENVIRONMENT === "production") return false;
  const host = req ? new URL(req.url).hostname : "localhost";
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
};
const DEMO_WS = "Client demonstration workspace";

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
    route("POST", "/api/transform/demo", async (req, ctx) => {
      if (!pocOn(ctx.env, req)) return error(404, "disabled", "Demo mode is not enabled.");
      const u = await ensureUser(ctx.env);
      await attachUserToSession(ctx.env.DB, ctx.session.sessionId, u.id);
      await claimDeviceForUser(ctx.env.DB, ctx.session.deviceId, u.id);
      const org = await ensureOrg(ctx.env, u.id);
      await seedTemplates(ctx.env, org, u.id);
      return ok({ orgId: org, user: { id: u.id, email: u.email }, source: DEMO_SOURCE });
    }),

    // Authenticated, isolated demonstration workspace: one private workspace per signed-in user.
    route("POST", "/api/transform/demo-workspace", async (_req, ctx) => {
      if (!ctx.session.userId) return error(401, "unauthorized", "Sign in to open the demonstration workspace.");
      const u = await getUserById(ctx.env.DB, ctx.session.userId);
      if (!u?.email) return error(401, "unauthorized", "Sign in to open the demonstration workspace.");
      const mine = await ctx.env.DB.prepare(`SELECT o.id FROM orgs o JOIN org_members m ON m.org_id = o.id WHERE m.user_id = ? AND o.demo = 1 AND m.role = 'owner' LIMIT 1`).bind(u.id).first<{ id: string }>();
      let org = mine?.id;
      if (!org) {
        org = (await createOrg(ctx.env, DEMO_WS, u.id)).id;
        await ctx.env.DB.prepare(`UPDATE orgs SET demo = 1 WHERE id = ?`).bind(org).run();
      }
      await seedTemplates(ctx.env, org, u.id);
      return ok({ orgId: org, demo: true, source: DEMO_SOURCE, note: "Synthetic data only. This workspace is private to you and expires automatically." });
    }),
  ];
}
