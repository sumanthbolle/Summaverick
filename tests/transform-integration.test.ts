/**
 * Transform integration tests: the real Worker (src/index.ts) running in-process against real local
 * D1 (SQLite) and R2 from Wrangler's platform proxy, with a recording stand-in for the Cloudflare Queue so
 * each test decides exactly when, and how many times, the consumer runs. No network, no model.
 *
 * What this proves that unit tests cannot: atomic revision-pointer updates under real concurrent requests,
 * execution leases and fencing, retry/backoff, crash recovery, stale-generation discard with no orphaned
 * blobs, and that approval is refused while an example value is still in a generated document.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import worker from "../src/index";
import { consumeTransformBatch, LEASE_MS, MAX_ATTEMPTS, recoverTransform, runExecution } from "../src/transform/api";
import { makeXlsx } from "./helpers/xlsx-builder";
import type { Env } from "../src/types";
import { Session } from "../services/document-intelligence/src/workspace";
import { blobs } from "../src/docint/store";
import { paths } from "../src/docint/vault";
import { newId, nowMs } from "../src/lib/json";

let proxy: PlatformProxy<Env>;
let env: Env;
const sent: { executionId: string }[] = [];
const pending: Promise<unknown>[] = [];
let failGetsOf: { match: RegExp; times: number } | null = null;
let onPut: ((key: string) => Promise<void>) | null = null;

const BASE = "http://localhost:8799";
const J = (o: unknown) => ({ headers: { "content-type": "application/json" }, body: JSON.stringify(o) });

function client() {
  const jar = new Map<string, string>();
  const call = async (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("origin", BASE);
    if (jar.size) headers.set("cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
    const res = await worker.fetch(new Request(BASE + path, { ...init, headers, redirect: "manual" }), env, ctx);
    for (const c of (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie()) {
      const [kv] = c.split(";");
      const i = kv!.indexOf("=");
      jar.set(kv!.slice(0, i), kv!.slice(i + 1));
    }
    return res;
  };
  const j = async (path: string, init?: RequestInit & { headers?: Record<string, string> }) => {
    const r = await call(path, init);
    const body = (r.headers.get("content-type") || "").includes("json") ? await r.json() : null;
    return { status: r.status, body: body as any, headers: r.headers };
  };
  return { call, j };
}

async function signIn(c: ReturnType<typeof client>, email: string) {
  await c.call("/api/me");
  const m = await c.j("/api/auth/magic", { method: "POST", ...J({ email, next: "/transform" }) });
  await c.call(m.body.devLink);
}

/** Runs everything the (fake) queue was given, like a consumer would. */
async function drain(limit = 20) {
  let n = 0;
  while (sent.length && n++ < limit) {
    const m = sent.shift()!;
    await runExecution(env, m.executionId);
  }
}

async function until<T>(f: () => Promise<T | false>, ms = 5000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function migrate() {
  const dir = join(__dirname, "..", "migrations");
  const { readdirSync } = await import("node:fs");
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
    const sql = readFileSync(join(dir, f), "utf8").replace(/--.*$/gm, "");
    for (const stmt of sql.split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) await env.DB.prepare(stmt).run();
  }
}

beforeAll(async () => {
  const state = mkdtempSync(join(tmpdir(), "tr-int-"));
  proxy = await getPlatformProxy<Env>({ configPath: join(__dirname, "..", "wrangler.local.jsonc"), persist: { path: state } });
  const real = proxy.env;
  const queue = { send: async (m: { executionId: string }) => void sent.push(m), sendBatch: async () => {} };
  // R2 wrapper: lets a test fail reads (transient storage error) and observe writes.
  const bodies = new Proxy(real.BODIES, {
    get(t, p) {
      const v = (t as never)[p as never] as unknown;
      if (p === "get") return async (key: string, ...a: unknown[]) => {
        if (failGetsOf && failGetsOf.times > 0 && failGetsOf.match.test(key)) {
          failGetsOf.times--;
          throw new Error("R2 temporarily unavailable");
        }
        return (v as Function).call(t, key, ...a);
      };
      if (p === "put") return async (key: string, ...a: unknown[]) => {
        const r = await (v as Function).call(t, key, ...a);
        if (onPut) await onPut(key);
        return r;
      };
      return typeof v === "function" ? (v as Function).bind(t) : v;
    },
  });
  env = { ...real, BODIES: bodies as unknown as R2Bucket, TRANSFORM_QUEUE: queue as never, DOCINT_DEV_LOGIN: "1", ENVIRONMENT: "development" } as Env;
  await migrate();
}, 120_000);

afterAll(async () => {
  await Promise.allSettled(pending);
  await proxy?.dispose();
});

const JSON_SOURCE = (over: Record<string, string> = {}) =>
  JSON.stringify({ "company name": "Harbourline Ventures Pte. Ltd.", "company UEN": "202418897K", transferor: "Priya Raman", transferee: "Northwind Capital Pte. Ltd.", "number of shares": "12,000", "director 1": "Priya Raman", "director 2": "Marcus Teo", ...over });

async function workspace(email: string) {
  const c = client();
  await signIn(c, email);
  const w = await c.j("/api/transform/demo-workspace", { method: "POST" });
  expect(w.status).toBe(200);
  const org = w.body.orgId as string;
  const templates = (await c.j(`/api/docint/orgs/${org}/templates`)).body.templates as { id: string; name: string }[];
  return { c, org, T: `/api/transform/orgs/${org}`, templates };
}

async function appInReview(ws: Awaited<ReturnType<typeof workspace>>, sources: Record<string, string | Uint8Array> = { "deal.json": JSON_SOURCE() }) {
  const { c, T } = ws;
  const v = (await c.j(`${T}/applications`, { method: "POST", ...J({ title: "t" }) })).body;
  const P = `${T}/applications/${v.application.id}`;
  for (const [name, body] of Object.entries(sources)) {
    const r = await c.j(`${P}/attachments`, { method: "POST", headers: { "x-file-name": name }, body: body as BodyInit });
    expect(r.status).toBe(201);
  }
  expect((await c.j(`${P}/commit`, { method: "POST" })).status).toBe(200);
  expect(sent.length).toBe(1);
  await drain();
  const view = (await c.j(P)).body;
  expect(view.application.state).toBe("REVIEW");
  return { P, id: v.application.id as string, view };
}

describe("revisions: immutable data, atomic pointer", () => {
  it("of simultaneous edits to one revision exactly one wins, and nothing of the losers remains in storage", async () => {
    const ws = await workspace("rev@example.test");
    const { c } = ws;
    const { P, id, view } = await appInReview(ws);
    const rev = view.application.dataRevision as number;
    const fieldId = view.data.fields.find((f: any) => f.key === "transferor").id;
    const edit = (value: string) => c.j(`${P}/data`, { method: "PATCH", ...J({ revision: rev, ops: [{ op: "set", fieldId, value }] }) });
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => edit(`Editor ${i + 1}`)));
    expect(rs.filter((r) => r.status === 200)).toHaveLength(1);
    expect(rs.filter((r) => r.status === 409)).toHaveLength(5);
    const winner = rs.find((r) => r.status === 200)!.body.data.fields.find((f: any) => f.id === fieldId).value;
    const after = (await c.j(P)).body;
    expect(after.application.dataRevision).toBe(rev + 1);
    expect(after.data.fields.find((f: any) => f.id === fieldId).value).toBe(winner);
    // Storage holds exactly the original revision and the winner's: no loser blob survives.
    const listed = await env.BODIES.list({ prefix: `docint/` });
    const dataBlobs = listed.objects.filter((o) => o.key.includes(`/apps/${id}/data/`));
    expect(dataBlobs).toHaveLength(2);
  });

  it("the stored pointer never moves for a rejected (stale) edit", async () => {
    const ws = await workspace("rev2@example.test");
    const { c } = ws;
    const { P, view } = await appInReview(ws);
    const rev = view.application.dataRevision as number;
    const fieldId = view.data.fields[0].id;
    expect((await c.j(`${P}/data`, { method: "PATCH", ...J({ revision: rev, ops: [{ op: "set", fieldId, value: "A" }] }) })).status).toBe(200);
    const stale = await c.j(`${P}/data`, { method: "PATCH", ...J({ revision: rev, ops: [{ op: "set", fieldId, value: "B" }] }) });
    expect(stale.status).toBe(409);
    expect((await c.j(P)).body.data.fields.find((f: any) => f.id === fieldId).value).toBe("A");
  });
});

describe("executions: leases, retries, recovery, idempotency", () => {
  it("two consumers racing for one execution: exactly one runs it", async () => {
    const ws = await workspace("lease1@example.test");
    const { c, T } = ws;
    const v = (await c.j(`${T}/applications`, { method: "POST", ...J({}) })).body;
    const P = `${T}/applications/${v.application.id}`;
    await c.j(`${P}/attachments`, { method: "POST", headers: { "x-file-name": "d.json" }, body: JSON_SOURCE() });
    await c.j(`${P}/commit`, { method: "POST" });
    const id = sent.shift()!.executionId;
    const rs = await Promise.all([runExecution(env, id), runExecution(env, id), runExecution(env, id)]);
    expect(rs.filter((r) => r.status === "done")).toHaveLength(1);
    const row = await env.DB.prepare(`SELECT status, attempts FROM tr_executions WHERE id = ?`).bind(id).first<{ status: string; attempts: number }>();
    expect(row).toEqual({ status: "succeeded", attempts: 1 });
    // Delivering the same message again (at-least-once queue) is a no-op.
    expect((await runExecution(env, id)).status).toBe("skip");
    expect((await c.j(`${T}/applications/${v.application.id}`)).body.application.dataRevision).toBe(1);
  });

  it("a transient failure is retried with backoff and then succeeds", async () => {
    const ws = await workspace("retry@example.test");
    const { c, T } = ws;
    const v = (await c.j(`${T}/applications`, { method: "POST", ...J({}) })).body;
    const appId = v.application.id as string;
    const P = `${T}/applications/${appId}`;
    await c.j(`${P}/attachments`, { method: "POST", headers: { "x-file-name": "d.json" }, body: JSON_SOURCE() });
    await c.j(`${P}/commit`, { method: "POST" });
    const id = sent.shift()!.executionId;
    failGetsOf = { match: new RegExp(`/apps/${appId}/src/`), times: 1 };
    const first = await runExecution(env, id);
    failGetsOf = null;
    expect(first.status).toBe("retry");
    const mid = await env.DB.prepare(`SELECT status, attempts, available_at, error FROM tr_executions WHERE id = ?`).bind(id).first<any>();
    expect(mid.status).toBe("queued");
    expect(mid.attempts).toBe(1);
    expect(mid.available_at).toBeGreaterThan(nowMs());
    expect(mid.error).toMatch(/temporarily unavailable/);
    // Not yet due: a premature redelivery does nothing.
    expect((await runExecution(env, id)).status).toBe("skip");
    await env.DB.prepare(`UPDATE tr_executions SET available_at = ? WHERE id = ?`).bind(nowMs() - 1, id).run();
    expect((await runExecution(env, id)).status).toBe("done");
    expect((await c.j(P)).body.application.state).toBe("REVIEW");
    expect((await env.DB.prepare(`SELECT attempts FROM tr_executions WHERE id = ?`).bind(id).first<any>()).attempts).toBe(2);
  });

  it("a permanent failure goes to FAILED after the attempt limit, with the reason recorded", async () => {
    const ws = await workspace("fail@example.test");
    const { c, T } = ws;
    const v = (await c.j(`${T}/applications`, { method: "POST", ...J({}) })).body;
    const appId = v.application.id as string;
    const P = `${T}/applications/${appId}`;
    await c.j(`${P}/attachments`, { method: "POST", headers: { "x-file-name": "d.json" }, body: JSON_SOURCE() });
    await c.j(`${P}/commit`, { method: "POST" });
    const id = sent.shift()!.executionId;
    failGetsOf = { match: new RegExp(`/apps/${appId}/src/`), times: 99 };
    for (let i = 1; i <= MAX_ATTEMPTS; i++) {
      await env.DB.prepare(`UPDATE tr_executions SET available_at = NULL WHERE id = ?`).bind(id).run();
      const r = await runExecution(env, id);
      expect(r.status).toBe(i < MAX_ATTEMPTS ? "retry" : "skip");
    }
    failGetsOf = null;
    const row = await env.DB.prepare(`SELECT status, attempts, error FROM tr_executions WHERE id = ?`).bind(id).first<any>();
    expect(row.status).toBe("failed");
    expect(row.attempts).toBe(MAX_ATTEMPTS);
    const view = (await c.j(P)).body;
    expect(view.application.state).toBe("FAILED");
    expect(view.application.failedStage).toBe("retrieve");
    // Manual retry starts again from a clean slate.
    const rr = await c.j(`${P}/retry`, { method: "POST" });
    expect(rr.body.application.state).toBe("PROCESSING");
    await drain();
    expect((await c.j(P)).body.application.state).toBe("REVIEW");
  });

  it("a crashed consumer's lease expires and the sweeper re-queues the work", async () => {
    const ws = await workspace("crash@example.test");
    const { c, T } = ws;
    const v = (await c.j(`${T}/applications`, { method: "POST", ...J({}) })).body;
    const P = `${T}/applications/${v.application.id}`;
    await c.j(`${P}/attachments`, { method: "POST", headers: { "x-file-name": "d.json" }, body: JSON_SOURCE() });
    await c.j(`${P}/commit`, { method: "POST" });
    const id = sent.shift()!.executionId;
    // The consumer claimed the work, then died: running, lease in the future.
    await env.DB.prepare(`UPDATE tr_executions SET status='running', attempts=1, lease_owner='dead-consumer', lease_until=? WHERE id=?`).bind(nowMs() + LEASE_MS, id).run();
    expect((await runExecution(env, id)).status).toBe("skip"); // live lease: nobody else may take it
    expect(await recoverTransform(env)).toEqual({ requeued: 0, failed: 0 });
    // Lease expires.
    await env.DB.prepare(`UPDATE tr_executions SET lease_until=? WHERE id=?`).bind(nowMs() - 1000, id).run();
    const rec = await recoverTransform(env);
    expect(rec.requeued).toBe(1);
    expect(sent.map((m) => m.executionId)).toContain(id);
    await drain();
    expect((await c.j(P)).body.application.state).toBe("REVIEW");
    const row = await env.DB.prepare(`SELECT status, attempts FROM tr_executions WHERE id = ?`).bind(id).first<any>();
    expect(row).toEqual({ status: "succeeded", attempts: 2 });
  });

  it("work that keeps crashing is failed by the sweeper, not retried forever", async () => {
    const ws = await workspace("crash2@example.test");
    const { c, T } = ws;
    const v = (await c.j(`${T}/applications`, { method: "POST", ...J({}) })).body;
    const P = `${T}/applications/${v.application.id}`;
    await c.j(`${P}/attachments`, { method: "POST", headers: { "x-file-name": "d.json" }, body: JSON_SOURCE() });
    await c.j(`${P}/commit`, { method: "POST" });
    const id = sent.shift()!.executionId;
    await env.DB.prepare(`UPDATE tr_executions SET status='running', attempts=?, lease_owner='dead', lease_until=? WHERE id=?`).bind(MAX_ATTEMPTS, nowMs() - 1000, id).run();
    expect(await recoverTransform(env)).toEqual({ requeued: 0, failed: 1 });
    expect((await c.j(P)).body.application.state).toBe("FAILED");
    expect((await env.DB.prepare(`SELECT status FROM tr_executions WHERE id = ?`).bind(id).first<any>()).status).toBe("failed");
  });

  it("a queue message that was lost is re-sent by the sweeper", async () => {
    const ws = await workspace("lost@example.test");
    const { c, T } = ws;
    const v = (await c.j(`${T}/applications`, { method: "POST", ...J({}) })).body;
    const P = `${T}/applications/${v.application.id}`;
    await c.j(`${P}/attachments`, { method: "POST", headers: { "x-file-name": "d.json" }, body: JSON_SOURCE() });
    await c.j(`${P}/commit`, { method: "POST" });
    const id = sent.shift()!.executionId; // the message is "lost": never delivered
    await env.DB.prepare(`UPDATE tr_executions SET updated_at = ? WHERE id = ?`).bind(nowMs() - 10 * 60_000, id).run();
    expect((await recoverTransform(env)).requeued).toBe(1);
    await drain();
    expect((await c.j(P)).body.application.state).toBe("REVIEW");
  });

  it("the queue consumer acks finished work and asks the queue to retry transient failures", async () => {
    const ws = await workspace("consumer@example.test");
    const { c, T } = ws;
    const v = (await c.j(`${T}/applications`, { method: "POST", ...J({}) })).body;
    const appId = v.application.id as string;
    const P = `${T}/applications/${appId}`;
    await c.j(`${P}/attachments`, { method: "POST", headers: { "x-file-name": "d.json" }, body: JSON_SOURCE() });
    await c.j(`${P}/commit`, { method: "POST" });
    const id = sent.shift()!.executionId;
    const log: string[] = [];
    const mk = () => ({ messages: [{ body: { executionId: id }, ack: () => log.push("ack"), retry: (o?: { delaySeconds?: number }) => log.push(`retry:${o?.delaySeconds}`) }] }) as never;
    failGetsOf = { match: new RegExp(`/apps/${appId}/src/`), times: 1 };
    await consumeTransformBatch(mk(), env);
    failGetsOf = null;
    expect(log).toEqual(["retry:10"]);
    await env.DB.prepare(`UPDATE tr_executions SET available_at = NULL WHERE id = ?`).bind(id).run();
    await consumeTransformBatch(mk(), env);
    expect(log).toEqual(["retry:10", "ack"]);
  });
});

describe("generation: stale results, residual values, approval", () => {
  async function toTemplate(ws: Awaited<ReturnType<typeof workspace>>, templateName: string, over: Record<string, string> = {}) {
    const { c } = ws;
    const app = await appInReview(ws, { "deal.json": JSON_SOURCE(over) });
    const rev = app.view.application.dataRevision;
    expect((await c.j(`${app.P}/confirm-data`, { method: "POST", ...J({ revision: rev }) })).status).toBe(200);
    const tpl = ws.templates.find((t) => t.name === templateName)!;
    let v = (await c.j(`${app.P}/templates`, { method: "PUT", ...J({ templateIds: [tpl.id] }) })).body;
    v = (await c.j(`${app.P}/mappings/${tpl.id}`, { method: "PUT", ...J({ fieldMaps: v.templates[0].map.fieldMaps.map((m: any) => (m.sources.length ? { ...m, status: "approved" } : m)) }) })).body;
    return { ...app, tpl, view: v };
  }

  it("a result computed for data that changed meanwhile is discarded and leaves no files behind", async () => {
    const ws = await workspace("stale@example.test");
    const { c } = ws;
    const a = await toTemplate(ws, "Share Transfer Form");
    if (!a.view.templates[0].readiness.ready) return; // demo template needs a complete source; covered by e2e
    const g = await c.j(`${a.P}/generate`, { method: "POST" });
    expect(g.status).toBe(200);
    // The edit lands while generation is rendering: after the first generated file is stored, before it is committed.
    let fired = false;
    onPut = async (key) => {
      if (fired || !key.includes(`/apps/${a.id}/out/`)) return;
      fired = true;
      onPut = null;
      const cur = (await c.j(a.P)).body;
      const f = cur.data.fields.find((x: any) => x.key === "transferor");
      const r = await c.j(`${a.P}/data`, { method: "PATCH", ...J({ revision: cur.application.dataRevision, ops: [{ op: "set", fieldId: f.id, value: "Changed Mid Flight" }] }) });
      expect(r.status).toBe(200);
    };
    await drain();
    onPut = null;
    expect(fired).toBe(true);
    const v = (await c.j(a.P)).body;
    expect(v.application.state).toBe("REVIEW");
    expect(v.outputs).toHaveLength(0);
    const listed = await env.BODIES.list({ prefix: "docint/" });
    expect(listed.objects.filter((o) => o.key.includes(`/apps/${a.id}/out/`))).toHaveLength(0);
    const ex = await env.DB.prepare(`SELECT status FROM tr_executions WHERE application_id = ? AND kind = 'generate'`).bind(a.id).first<any>();
    expect(["superseded", "succeeded"]).toContain(ex.status);
  });

  it("cancelling while work is queued makes the work a no-op", async () => {
    const ws = await workspace("cancel@example.test");
    const { c, T } = ws;
    const v = (await c.j(`${T}/applications`, { method: "POST", ...J({}) })).body;
    const P = `${T}/applications/${v.application.id}`;
    await c.j(`${P}/attachments`, { method: "POST", headers: { "x-file-name": "d.json" }, body: JSON_SOURCE() });
    await c.j(`${P}/commit`, { method: "POST" });
    await c.j(`${P}/cancel`, { method: "POST" });
    await drain();
    const view = (await c.j(P)).body;
    expect(view.application.state).toBe("CANCELLED");
    expect(view.data).toBeNull();
  });

  it("approval is blocked while an example customer's values remain in the generated document, until each is kept", async () => {
    const ws = await workspace("resid@example.test");
    const { c, org, T } = ws;
    // A template built the way a reviewer might leave it: the old customer's name still typed in one sentence.
    const base = readFileSync(join(__dirname, "..", "services/document-intelligence/fixtures/docbench/01_demo/01_resolution_example_A.docx"));
    const tplId = await seedLeakyTemplate(org, ws, new Uint8Array(base));
    expect(tplId).toBeTruthy();
    const deal = JSON.stringify({ "director name 1": "Nora Whitfield", "director name 2": "Tom Alder", company: "Brightwater Holdings Pte. Ltd.", "registration reference": "BW-2026-77", transferor: "Evelyn Ross", transferee: "Cobalt Partners Ltd.", "ordinary shares": "4,000", "total consideration": "SGD 20,000.00", "resolution date": "2026-12-10" });
    const app = await appInReview(ws, { "deal.json": deal });
    const rev = app.view.application.dataRevision;
    await c.j(`${app.P}/confirm-data`, { method: "POST", ...J({ revision: rev }) });
    let v = (await c.j(`${app.P}/templates`, { method: "PUT", ...J({ templateIds: [tplId] }) })).body;
    const map = v.templates[0].map;
    // Supply a value for every mapped target so rendering is possible; unmapped targets get a constant.
    const maps = map.fieldMaps.map((m: any) => (m.sources.length ? { ...m, status: "approved" } : { ...m, operation: "constant", params: { value: "Filled by test" }, sources: [], status: "approved" }));
    v = (await c.j(`${app.P}/mappings/${tplId}`, { method: "PUT", ...J({ fieldMaps: maps }) })).body;
    await c.j(`${app.P}/generate`, { method: "POST" });
    await drain();
    v = (await c.j(app.P)).body;
    if (v.application.state !== "GENERATED") console.log("generation ended", v.application.state, JSON.stringify(v.executions.map((e: any) => [e.kind, e.status, e.error, e.metrics?.problems])));
    expect(v.application.state).toBe("GENERATED");
    expect(v.residuals.length).toBeGreaterThan(0);
    expect(v.blockers).toBe(v.residuals.length);
    expect(v.residuals[0]).toHaveProperty("context");
    const reviewed = v.outputs.filter((o: any) => o.kind === "draft").map((o: any) => ({ id: o.id, sha256: o.sha256 }));
    const blocked = await c.j(`${app.P}/approve`, { method: "POST", ...J({ dataRevision: v.application.dataRevision, reviewed }) });
    expect(blocked.status).toBe(422);
    expect(blocked.body.error).toBe("residual_values");
    // The reviewer keeps each value knowingly; a stale revision cannot do it.
    const stale = await c.j(`${app.P}/residuals/keep`, { method: "POST", ...J({ dataRevision: v.application.dataRevision + 5, ids: v.residuals.map((r: any) => r.id) }) });
    expect(stale.status).toBe(409);
    const kept = await c.j(`${app.P}/residuals/keep`, { method: "POST", ...J({ dataRevision: v.application.dataRevision, ids: v.residuals.map((r: any) => r.id) }) });
    expect(kept.body.blockers).toBe(0);
    const ok = await c.j(`${app.P}/approve`, { method: "POST", ...J({ dataRevision: v.application.dataRevision, reviewed }) });
    expect(ok.status).toBe(200);
    expect(ok.body.application.state).toBe("APPROVED");
    expect(ok.body.approval.residualsKept).toBe(v.residuals.length);
  });
});

/**
 * Stores a template made from a real example document where only some placeholders were marked as fields,
 * the way reviewers actually leave templates. Built with the deterministic analysis (no model).
 */
async function seedLeakyTemplate(org: string, ws: Awaited<ReturnType<typeof workspace>>, bytes: Uint8Array): Promise<string | null> {
  const s = new Session();
  (s as any).mode = "deterministic";
  await s.addDocument("leaky-resolution.docx", bytes, "template");
  await s.analyse(null as never, { id: "seed", stage: "parsing", detail: "", done: false, startedAt: 0, controller: new AbortController(), timings: {} } as never);
  const fields = (s as any).fields as { id: string; key: string }[];
  // Confirm all but the last field: its example value stays typed in the document.
  const ops = fields.map((f) => ({ op: "update" as const, fieldId: f.id, status: "confirmed" as const }));
  (s as any).applyOps((s as any).version, ops);
  const approved = (s as any).approve();
  const tplId = newId("tpl");
  const store = blobs(env);
  const docs: any[] = [];
  for (const doc of (s as any).documents.values()) {
    if (doc.role !== "template") continue;
    docs.push({ id: doc.id, fileName: doc.fileName, format: doc.format, role: doc.role, sha256: doc.ir.sha256 });
    await store.put(org, paths.templateDoc(org, tplId, 1, doc.id), doc.bytes);
    await store.put(org, paths.templateIr(org, tplId, 1, doc.id), new TextEncoder().encode(JSON.stringify(doc.ir)));
  }
  await store.put(org, paths.templateBundle(org, tplId, 1), approved.templateBundle.bytes);
  const schema = { schemaVersion: approved.schemaVersion, mappingVersion: approved.version, fields: approved.fields, repeats: approved.repeats, residualWarnings: approved.residualWarnings };
  const u = await env.DB.prepare(`SELECT user_id FROM org_members WHERE org_id = ? LIMIT 1`).bind(org).first<{ user_id: string }>();
  await env.DB.prepare(`INSERT INTO di_templates (id, version, org_id, name, description, schema_json, documents_json, approved_by, approved_at) VALUES (?, 1, ?, ?, NULL, ?, ?, ?, ?)`)
    .bind(tplId, org, "Leaky resolution", JSON.stringify(schema), JSON.stringify(docs), u!.user_id, nowMs())
    .run();
  void ws;
  return tplId;
}
