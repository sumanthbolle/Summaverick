/*
 * /api/document-intelligence/* — the live document demo runs on the presenter's
 * computer (local Node service + local Ollama/Gemma). This Worker only forwards
 * to it in local development, when DOCINT_SERVICE_URL and DOCINT_SHARED_SECRET
 * are set in .dev.vars (never as production secrets). On the deployed site they
 * are absent and it answers "local demo only"; the service itself listens on
 * 127.0.0.1 only, so a deployed Worker could not reach it in any case.
 * (wrangler dev rewrites the request host to the production route, so the host
 * cannot be used to tell local from deployed.)
 */
import type { Env } from "../types";

const FORWARD_HEADERS = ["content-type", "cookie", "x-file-name"];

export async function documentIntelligence(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const target = env.DOCINT_SERVICE_URL;
  const secret = env.DOCINT_SHARED_SECRET;
  if (!target || !secret || !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(target)) {
    return Response.json(
      { error: "local_only", message: "The live document demo runs on the presenter's computer. It is not available on the public site." },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
  const upstream = new URL(url.pathname + url.search, target);
  const headers = new Headers({ "x-docint-proxy": secret });
  for (const h of FORWARD_HEADERS) {
    const v = req.headers.get(h);
    if (v) headers.set(h, v);
  }
  const res = await fetch(upstream, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer(),
    redirect: "manual",
  });
  const out = new Headers();
  for (const h of ["content-type", "content-disposition", "content-length", "set-cookie", "cache-control"]) {
    const v = res.headers.get(h);
    if (v) out.set(h, v);
  }
  out.set("x-content-type-options", "nosniff");
  out.set("cache-control", "no-store");
  return new Response(res.body, { status: res.status, headers: out });
}
