/*
 * model.ts — the only place that talks to a model. Two providers, chosen by
 * server configuration (never by the client), never a silent fallback:
 *   - Ollama on this machine (local demo, development, evaluation)
 *   - Cloudflare Workers AI (hosted product), zero data retention
 * Structured JSON output only; no tools; one bounded retry on invalid JSON.
 */

export interface OllamaConfig {
  kind?: "ollama";
  baseUrl: string; // e.g. http://127.0.0.1:11434
  model: string; // e.g. gemma4:26b
  timeoutMs: number;
  /** Self-hosted model server behind an authenticated tunnel: headers sent with every call (e.g. Cloudflare Access service token). */
  headers?: Record<string, string>;
  /** Shown to the firm's admins, never to clients. */
  where?: string;
}

/** Minimal shape of the Workers AI binding used here (env.AI). */
export interface AiBinding {
  run(model: string, input: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}

export interface WorkersAiConfig {
  kind: "workers-ai";
  ai: AiBinding;
  model: string; // e.g. @cf/google/gemma-4-26b-a4b-it
  timeoutMs: number;
}

export type ModelConfig = OllamaConfig | WorkersAiConfig;

export const WORKERS_AI_MODEL = "@cf/google/gemma-4-26b-a4b-it";

export function modelConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ModelConfig {
  const baseUrl = env.OLLAMA_BASE_URL || "http://127.0.0.1:11434";
  const u = new URL(baseUrl);
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(u.hostname)) {
    throw new Error("OLLAMA_BASE_URL must point at this machine (loopback) for the local demo.");
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ""), model: env.DOCUMENT_MODEL || "gemma4:26b", timeoutMs: Number(env.MODEL_TIMEOUT_MS || 180000) };
}

export interface ProviderStatus {
  provider: "ollama" | "workers-ai";
  model: string;
  online: boolean;
  installed: boolean;
  where: string;
}

export async function providerStatus(cfg: ModelConfig): Promise<ProviderStatus> {
  if (cfg.kind === "workers-ai") return { provider: "workers-ai", model: cfg.model, where: "Cloudflare Workers AI", online: true, installed: true };
  const base = { provider: "ollama" as const, model: cfg.model, where: cfg.where ?? "On this computer (Ollama)" };
  try {
    const res = await fetch(`${cfg.baseUrl}/api/tags`, { signal: AbortSignal.timeout(4000), headers: cfg.headers });
    if (!res.ok) return { ...base, online: false, installed: false };
    const tags = (await res.json()) as { models?: { name: string }[] };
    const installed = (tags.models ?? []).some((m) => m.name === cfg.model || m.name === `${cfg.model}:latest`);
    return { ...base, online: true, installed };
  } catch {
    return { ...base, online: false, installed: false };
  }
}

export class ModelError extends Error {
  code: "offline" | "timeout" | "invalid_output" | "http";
  constructor(code: "offline" | "timeout" | "invalid_output" | "http", message: string) {
    super(message);
    this.code = code;
  }
}

/** One chat call with a JSON schema; returns the parsed object. Retries once on invalid JSON. */
export async function chatJson<T>(
  cfg: ModelConfig,
  system: string,
  user: string,
  schema: object,
  opts: { signal?: AbortSignal; maxTokens?: number } = {},
): Promise<{ value: T; ms: number; attempts: number; tokensIn?: number; tokensOut?: number }> {
  if (cfg.kind === "workers-ai") return chatJsonWorkersAi<T>(cfg, system, user, schema, opts);
  const started = Date.now();
  for (let attempt = 1; attempt <= 2; attempt++) {
    const signal = AbortSignal.any([AbortSignal.timeout(cfg.timeoutMs), ...(opts.signal ? [opts.signal] : [])]);
    let res: Response;
    try {
      res = await fetch(`${cfg.baseUrl}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(cfg.headers ?? {}) },
        signal,
        body: JSON.stringify({
          model: cfg.model,
          stream: false,
          think: false,
          format: schema,
          options: { temperature: 0.1, num_ctx: 16384, num_predict: opts.maxTokens ?? 4096 },
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
      });
    } catch (e) {
      const name = (e as Error).name;
      if (name === "TimeoutError") throw new ModelError("timeout", "The model took too long to answer.");
      if (name === "AbortError") throw e;
      throw new ModelError("offline", "The local model is not reachable.");
    }
    if (!res.ok) throw new ModelError("http", `The model returned an error (${res.status}).`);
    const body = (await res.json()) as { message?: { content?: string }; prompt_eval_count?: number; eval_count?: number };
    const content = body.message?.content ?? "";
    try {
      return { value: JSON.parse(content) as T, ms: Date.now() - started, attempts: attempt, tokensIn: body.prompt_eval_count, tokensOut: body.eval_count };
    } catch {
      if (attempt === 2) throw new ModelError("invalid_output", "The model did not return valid structured output.");
    }
  }
  throw new ModelError("invalid_output", "The model did not return valid structured output.");
}

/** Parse a model reply that may arrive as an object, a JSON string, or JSON wrapped in a code fence. */
export function parseModelJson<T>(raw: unknown): T {
  if (raw && typeof raw === "object") return raw as T;
  const text = String(raw ?? "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  return JSON.parse(text) as T;
}

async function chatJsonWorkersAi<T>(
  cfg: WorkersAiConfig,
  system: string,
  user: string,
  schema: object,
  opts: { signal?: AbortSignal; maxTokens?: number },
): Promise<{ value: T; ms: number; attempts: number }> {
  const started = Date.now();
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (opts.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    let out: unknown;
    try {
      const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new ModelError("timeout", "The model took too long to answer.")), cfg.timeoutMs));
      out = await Promise.race([
        cfg.ai.run(cfg.model, {
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          response_format: { type: "json_schema", json_schema: schema },
          temperature: 0.1,
          max_tokens: opts.maxTokens ?? 4096,
          chat_template_kwargs: { enable_thinking: false },
        }),
        timeout,
      ]);
    } catch (e) {
      if (e instanceof ModelError) throw e;
      const msg = (e as Error).message || "";
      if (/JSON Mode couldn't be met/i.test(msg) && attempt === 1) continue;
      throw new ModelError("http", "The model service returned an error.");
    }
    const o = out as { response?: unknown; choices?: { message?: { content?: unknown } }[] };
    const raw = o?.response ?? o?.choices?.[0]?.message?.content;
    try {
      return { value: parseModelJson<T>(raw), ms: Date.now() - started, attempts: attempt };
    } catch {
      if (attempt === 2) throw new ModelError("invalid_output", "The model did not return valid structured output.");
    }
  }
  throw new ModelError("invalid_output", "The model did not return valid structured output.");
}
