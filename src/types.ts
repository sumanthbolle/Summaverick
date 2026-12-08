/// <reference types="@cloudflare/workers-types" />

/**
 * Bindings and secrets available on the Worker. Mirrors wrangler.jsonc plus the
 * secrets set via `wrangler secret put`. Secrets are optional at the type level
 * because local dev may run without them; routes that need one must check.
 */
export interface Env {
  // Bindings
  ASSETS: Fetcher;
  DB: D1Database;
  CONFIG: KVNamespace;
  BODIES: R2Bucket;
  /** Workers AI (Document Intelligence model). Absent in plain local dev. */
  AI?: Ai;
  /** Browser Run (PDF copies of generated documents). */
  BROWSER?: { quickAction(action: "pdf", options: { html: string; pdfOptions?: Record<string, unknown> }): Promise<Response> };

  // Plain vars (wrangler.jsonc `vars`)
  ENVIRONMENT: string;
  PUBLIC_ORIGIN: string;
  MAGIC_LINK_FROM: string;
  /** Answer service used by /ask-summaverick when PERPLEXITY_API_KEY is unset (see lib/fallback.ts). */
  ASK_FALLBACK_URL?: string;

  // Secrets (wrangler secret put)
  PERPLEXITY_API_KEY?: string;
  /** Optional Perplexity model for research answers (default "sonar"). */
  RESEARCH_MODEL?: string;
  /** Which Perplexity API to call: "agent", "sonar", or unset for auto (see lib/perplexity.ts). */
  PERPLEXITY_WIRE?: string;
  UPSC_PUBLISH_TOKEN?: string;
  SESSION_SECRET?: string;
  /** Local live document demo only (.dev.vars): the presenter-hosted service and its proxy secret. */
  DOCINT_SERVICE_URL?: string;
  DOCINT_SHARED_SECRET?: string;
  /** Hosted Document Intelligence: base64 key (32+ random bytes) that encrypts every stored document. */
  DOCINT_DATA_KEY?: string;
  /** Optional model override (default @cf/google/gemma-4-26b-a4b-it on Workers AI). */
  DOCINT_MODEL?: string;
  /** Self-hosted model server (Ollama behind Cloudflare Tunnel + Access): HTTPS URL and Access service token. */
  DOCINT_MODEL_URL?: string;
  /** Local development only: "1" returns the sign-in link to the page instead of emailing it. */
  DOCINT_DEV_LOGIN?: string;
  /** POC demo only (never production): "1" enables no-sign-in demo mode at /transform. */
  DOCINT_POC?: string;
  /** Transform work queue (producer). Absent in plain local dev: work then runs in the request that created it. */
  TRANSFORM_QUEUE?: Queue<{ executionId: string }>;
  DOCINT_MODEL_ACCESS_ID?: string;
  DOCINT_MODEL_ACCESS_SECRET?: string;
  /** Local development only: loopback Ollama URL used when no AI binding is present. */
  DOCINT_OLLAMA_URL?: string;
  /** Sender for Document Intelligence emails (defaults to MAGIC_LINK_FROM). */
  DOCINT_MAIL_FROM?: string;
  RESEND_API_KEY?: string;
}

/** Per-request context threaded to route handlers. */
export interface Ctx {
  env: Env;
  /** ExecutionContext for waitUntil / passThroughOnException. */
  exec: ExecutionContext;
  url: URL;
  /** Resolved session (anonymous or authenticated) — always present. */
  session: SessionInfo;
  /** Path params captured by the router, e.g. { id: "abc" }. */
  params: Record<string, string>;
}

export interface SessionInfo {
  sessionId: string;
  deviceId: string;
  userId: string | null;
  /** True when a fresh session/device cookie must be written on the response. */
  isNew: boolean;
  expiresAt: number;
}

export type Handler = (req: Request, ctx: Ctx) => Promise<Response> | Response;

export interface RouteDef {
  method: string;
  pattern: string;
  handler: Handler;
}

/** Factory injected into each route module so all routes share one matcher. */
export type RouteMaker = (
  method: string,
  pattern: string,
  handler: Handler
) => RouteDef;
