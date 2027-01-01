// 模型提供方适配器：OpenAI 兼容 API（硅基流动等）与 Ollama 本地。
// Key 不进 core：由调用方通过 secretResolver 按 secretRef 注入（Windows 凭据管理器）。
import { coreFetch } from "./http.ts";
import type { EmbeddingProfile, RerankProfile } from "./types.ts";

export type SecretResolver = (secretRef: string) => Promise<string | undefined>;
export type EmbedFn = (texts: string[], kind: "query" | "document") => Promise<Float32Array[]>;
export type RerankFn = (query: string, documents: string[]) => Promise<{ index: number; score: number }[]>;

const REQUEST_TIMEOUT_MS = 60_000;

async function postJson(url: string, body: unknown, apiKey?: string): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await coreFetch(url, {
        method: "POST", headers, body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (resp.status === 429 || resp.status >= 500) {
        lastError = new Error(`HTTP ${resp.status} from ${url}`);
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        continue;
      }
      if (!resp.ok) {
        const err = new Error(`HTTP ${resp.status} from ${url}: ${(await resp.text()).slice(0, 300)}`);
        (err as { nonRetryable?: boolean }).nonRetryable = true;
        throw err;
      }
      return (await resp.json()) as Record<string, unknown>;
    } catch (err) {
      if ((err as { nonRetryable?: boolean })?.nonRetryable) throw err;
      lastError = (err as { name?: string })?.name === "TimeoutError"
        ? new Error(`请求超时（${REQUEST_TIMEOUT_MS / 1000} 秒无响应）：${url}。请检查网络、baseUrl 与模型服务状态。`)
        : err;
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
  }
  throw lastError;
}

export function createEmbedder(profile: EmbeddingProfile, resolveSecret: SecretResolver): EmbedFn {
  return async (texts, kind) => {
    const prefix = kind === "query" ? profile.queryPrefix : profile.documentPrefix;
    const inputs = texts.map((t) => prefix + t);
    const apiKey = profile.secretRef ? await resolveSecret(profile.secretRef) : undefined;
    const out: Float32Array[] = [];
    for (let i = 0; i < inputs.length; i += profile.batchSize) {
      const batch = inputs.slice(i, i + profile.batchSize);
      if (profile.provider === "ollama") {
        const resp = await postJson(`${profile.baseUrl}/api/embed`, { model: profile.model, input: batch });
        for (const vec of resp.embeddings as number[][]) out.push(new Float32Array(vec));
      } else {
        const resp = await postJson(`${profile.baseUrl}/embeddings`, { model: profile.model, input: batch }, apiKey);
        const data = (resp.data as { index: number; embedding: number[] }[]).sort((a, b) => a.index - b.index);
        for (const d of data) out.push(new Float32Array(d.embedding));
      }
    }
    return out;
  };
}

export function createReranker(profile: RerankProfile, resolveSecret: SecretResolver): RerankFn | null {
  if (!profile.enabled) return null;
  return async (query, documents) => {
    const apiKey = profile.secretRef ? await resolveSecret(profile.secretRef) : undefined;
    const resp = await postJson(
      `${profile.baseUrl}/rerank`,
      { model: profile.model, query, documents, top_n: documents.length },
      apiKey,
    );
    const results = resp.results as { index: number; relevance_score: number }[];
    return results
      .map((r) => ({ index: r.index, score: r.relevance_score }))
      .filter((r) => profile.minScoreThreshold === undefined || r.score >= profile.minScoreThreshold)
      .sort((a, b) => b.score - a.score);
  };
}
