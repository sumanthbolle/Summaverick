/**
 * Router entry. One origin serves both the API (/api/*, /admin/*) and static
 * assets (everything else, via the ASSETS binding). No CORS — same origin.
 */
import type { Ctx, Env, Handler, RouteDef } from "./types";
import { enforceSameOrigin, securityHeaders } from "./lib/cors";
import { notFound, ok, serverError } from "./lib/json";
import { resolveSession } from "./lib/session";
import { pingDb } from "./db/queries";
import { authRoutes } from "./routes/auth";
import { contentRoutes } from "./routes/content";
import { toolsRoutes } from "./routes/tools";
import { upscRoutes } from "./routes/upsc";
import { adminRoutes } from "./routes/admin";
import { researchRoutes } from "./routes/research";
import { chatRoutes } from "./routes/chat";
import { contactRoutes } from "./routes/contact";
import { documentIntelligence } from "./routes/document-intelligence";
import { docintRoutes } from "./docint/api";
import { publicRoutes as docintPublicRoutes } from "./docint/public";
import { transformRoutes } from "./transform/api";
import { transformDemoRoutes } from "./transform/demo";
import { runScheduled } from "./scheduled";
import { RETIRED_ARTICLE_SLUGS } from "./retired-articles";

/** Pretty paths → static HTML files in /public. */
const PAGES: Record<string, string> = {
  "/": "/index.html",
  "/products": "/products.html",
  "/products/everyday": "/everyday.html",
  "/products/transform": "/transform-product",
  "/enterprise": "/enterprise.html",
  "/technology": "/technology.html",
  "/technology/connectors": "/technology.html",
  "/company": "/company.html",
  "/contact": "/contact.html",
  "/insights": "/insights.html",
  "/privacy": "/privacy.html",
  "/terms": "/terms.html",
  "/research": "/research.html",
  "/ask-summaverick": "/ask-summaverick.html",
  "/learn": "/learn.html",
  "/document-intelligence": "/document-intelligence.html",
  "/document-intelligence/app": "/docint-app",
  "/transform": "/transform-app",
};

/** Retired paths → their permanent home. The query string is kept, so an old
 *  /ask?q=… link still arrives with its question. */
const REDIRECTS: Record<string, string> = {
  "/ask": "/research",
  "/ask.html": "/research",
  ...retired(["/interviews", "/search"], "/learn"),
  ...retired(["/quiz", "/tools", "/flights", "/metals", "/upsc", "/advocate", "/signin"], "/"),
};

function retired(paths: string[], to: string): Record<string, string> {
  return Object.fromEntries(paths.flatMap((p) => [[p, to], [`${p}.html`, to]]));
}

function route(method: string, pattern: string, handler: Handler): RouteDef {
  return { method, pattern, handler };
}

// ---- Route table ----------------------------------------------------------
const ROUTES: RouteDef[] = [
  // /api/health is handled directly in fetch() before session resolution.
  ...authRoutes(route),
  ...contentRoutes(route),
  ...toolsRoutes(route),
  ...upscRoutes(route),
  ...adminRoutes(route),
  ...researchRoutes(route),
  ...chatRoutes(route),
  ...contactRoutes(route),
  ...docintRoutes(route),
  ...docintPublicRoutes(route),
  ...transformRoutes(route),
  ...transformDemoRoutes(route),
];

/** Match a path against a pattern, capturing :params. */
function match(
  pattern: string,
  path: string
): Record<string, string> | null {
  const pp = pattern.split("/");
  const ap = path.split("/");
  if (pp.length !== ap.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pp.length; i++) {
    const seg = pp[i]!;
    const val = ap[i]!;
    if (seg.startsWith(":")) {
      params[seg.slice(1)] = decodeURIComponent(val);
    } else if (seg !== val) {
      return null;
    }
  }
  return params;
}

function withHeaders(res: Response, setCookies: string[]): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(securityHeaders())) headers.set(k, v);
  for (const c of setCookies) headers.append("set-cookie", c);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

export default {
  async fetch(
    req: Request,
    env: Env,
    exec: ExecutionContext
  ): Promise<Response> {
    const url = new URL(req.url);
    const isApi =
      url.pathname.startsWith("/api/") || url.pathname.startsWith("/admin/");

    if (!isApi) {
      const path = url.pathname.replace(/\/+$/, "") || "/";
      const moved = REDIRECTS[path];
      if (moved) {
        return Response.redirect(new URL(moved + url.search, url.origin).toString(), 301);
      }
      if (path.startsWith("/article/") && path.length > "/article/".length) {
        // The library builder pre-renders every essay to /article/<slug>.html.
        // Serve the static page when it exists so an article never depends on
        // the D1/R2 seed; fall back to the API-driven article page for anything
        // added after the last build. Assets are requested by their pretty
        // path: asking for "<name>.html" gets a redirect to the pretty URL.
        const slug = path.slice("/article/".length).split("/")[0] ?? "";
        if (RETIRED_ARTICLE_SLUGS.has(slug.replace(/\.html$/, ""))) {
          return Response.redirect(new URL("/learn", url.origin).toString(), 301);
        }
        const staticRes = await env.ASSETS.fetch(req);
        if (staticRes.status !== 404) return staticRes;
        return env.ASSETS.fetch(new Request(new URL("/article", url.origin), req));
      }
      // Client questionnaire and signing pages: /document-intelligence/{q,sign}/<token>.
      if (/^\/document-intelligence\/(q|sign)\/[\w-]{20,100}$/.test(path)) {
        const page = path.includes("/sign/") ? "/docint-sign" : "/docint-q"; // asset path without .html: the .html form redirects and drops the token
        const res = await env.ASSETS.fetch(new Request(new URL(page, url.origin), req));
        const headers = new Headers(res.headers);
        headers.set("referrer-policy", "no-referrer"); // the token never leaves in a Referer
        headers.set("x-robots-tag", "noindex, nofollow");
        headers.set("cache-control", "no-store");
        return new Response(res.body, { status: res.status, headers });
      }
      const asset = PAGES[path];
      if (asset) {
        const assetUrl = new URL(asset, url.origin);
        return env.ASSETS.fetch(new Request(assetUrl, req));
      }
      return env.ASSETS.fetch(req);
    }

    // Health check must not depend on session/app tables (it runs before any
    // migration during bring-up) — answer it directly.
    if (url.pathname.startsWith("/api/document-intelligence/")) {
      return documentIntelligence(req, env);
    }

    if (url.pathname === "/api/health" && req.method === "GET") {
      let db = "unknown";
      try {
        db = (await pingDb(env.DB)) ? "ok" : "error";
      } catch {
        db = "error";
      }
      return withHeaders(ok({ ts: Date.now(), db, env: env.ENVIRONMENT }), []);
    }

    // Same-origin guard for mutations (CSRF defence, not CORS).
    const originBlock = enforceSameOrigin(req, env);
    if (originBlock) return originBlock;

    let setCookies: string[] = [];
    try {
      const { info, setCookies: sc } = await resolveSession(req, env);
      setCookies = sc;

      for (const r of ROUTES) {
        if (r.method !== req.method) continue;
        const params = match(r.pattern, url.pathname);
        if (!params) continue;
        const ctx: Ctx = { env, exec, url, session: info, params };
        const res = await r.handler(req, ctx);
        return withHeaders(res, setCookies);
      }
      return withHeaders(notFound("no such route"), setCookies);
    } catch (err) {
      console.error("unhandled error", err);
      return withHeaders(serverError(), setCookies);
    }
  },

  async scheduled(
    event: ScheduledController,
    env: Env,
    exec: ExecutionContext
  ): Promise<void> {
    exec.waitUntil(runScheduled(event.cron, env));
  },

  // Transform work queue consumer: runs leased, retried, idempotent executions.
  async queue(batch: MessageBatch<{ executionId: string }>, env: Env): Promise<void> {
    const { consumeTransformBatch } = await import("./transform/api");
    await consumeTransformBatch(batch, env);
  },
};
