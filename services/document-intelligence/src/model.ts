/*
 * model.ts — the only place that talks to a model. Local Ollama, fixed by
 * server configuration (never by the client). Structured JSON output only; no
 * tools; one bounded retry on invalid JSON.
 */

export interface ModelConfig {
  baseUrl: string; // e.g. http://127.0.0.1:11434
  model: string; // e.g. gemma4:26b
  timeoutMs: number;
}

export function modelConfigFromEnv(env: NodeJS.ProcessEnv = process.env): ModelConfig {
  const baseUrl = env.OLLAMA_BASE_URL || "http://127.0.0.1:11434";
  const u = new URL(baseUrl);
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(u.hostname)) {
    throw new Error("OLLAMA_BASE_URL must point at this machine (loopback) for the local demo.");
  }
  return { baseUrl: baseUrl.replace(/\/+$/, ""), model: env.DOCUMENT_MODEL || "gemma4:26b", timeoutMs: Number(env.MODEL_TIMEOUT_MS || 180000) };
}

export interface ProviderStatus {
  provider: "ollama";
  model: string;
  online: boolean;
  installed: boolean;
  where: string;
}

export async function providerStatus(cfg: ModelConfig): Promise<ProviderStatus> {
  const base = { provider: "ollama" as const, model: cfg.model, where: "On this computer (Ollama)" };
  try {
    const res = await fetch(`${cfg.baseUrl}/api/tags`, { signal: AbortSignal.timeout(4000) });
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
): Promise<{ value: T; ms: number; attempts: number }> {
  const started = Date.now();
  for (let attempt = 1; attempt <= 2; attempt++) {
    const signal = AbortSignal.any([AbortSignal.timeout(cfg.timeoutMs), ...(opts.signal ? [opts.signal] : [])]);
    let res: Response;
    try {
      res = await fetch(`${cfg.baseUrl}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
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
    const body = (await res.json()) as { message?: { content?: string } };
    const content = body.message?.content ?? "";
    try {
      return { value: JSON.parse(content) as T, ms: Date.now() - started, attempts: attempt };
    } catch {
      if (attempt === 2) throw new ModelError("invalid_output", "The model did not return valid structured output.");
    }
  }
  throw new ModelError("invalid_output", "The model did not return valid structured output.");
}
