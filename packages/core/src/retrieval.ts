// 混合检索编排：向量路 + FTS 路各自召回，RRF 融合，可选重排精排。
// scope 白名单在 db 层 SQL 先过滤；本层不做任何越界放行。
import type { KnowledgeBase } from "./db.ts";
import type { EmbedFn, RerankFn } from "./providers.ts";
import type { Scope, SourceLocator } from "./types.ts";

export interface SearchOptions {
  topK?: number; // 最终返回数，默认 8
  candidateK?: number; // 每路召回数，默认 30
  neighborRadius?: number; // 命中片前后各带几片上下文，默认 0
}

export interface RetrieverDeps {
  kb: KnowledgeBase;
  embeddingProfileId: string;
  embed?: EmbedFn; // 缺省时退化为纯 FTS 检索（无模型配置的降级模式）
  rerank?: RerankFn | null;
}

export async function hybridSearch(
  deps: RetrieverDeps,
  scope: Scope,
  query: string,
  options: SearchOptions = {},
): Promise<SourceLocator[]> {
  const topK = options.topK ?? 8;
  const candidateK = options.candidateK ?? 30;

  const vectorHits = deps.embed
    ? deps.kb.vectorSearch(scope, deps.embeddingProfileId, (await deps.embed([query], "query"))[0], candidateK)
    : [];
  const ftsHits = deps.kb.ftsSearch(scope, query, candidateK);

  const fused = new Map<number, { locator: SourceLocator; rrf: number }>();
  for (const hits of [vectorHits, ftsHits]) {
    hits.forEach((locator, rank) => {
      const entry = fused.get(locator.chunkId) ?? { locator, rrf: 0 };
      entry.rrf += 1 / (60 + rank + 1);
      fused.set(locator.chunkId, entry);
    });
  }
  let candidates = [...fused.values()].sort((a, b) => b.rrf - a.rrf).slice(0, candidateK);

  if (deps.rerank && candidates.length > 1) {
    const ranked = await deps.rerank(query, candidates.map((c) => c.locator.text));
    candidates = ranked.map(({ index, score }) => ({
      locator: { ...candidates[index].locator, score },
      rrf: candidates[index].rrf,
    }));
  }

  const results = candidates.slice(0, topK).map((c) => c.locator);
  const radius = options.neighborRadius ?? 0;
  if (radius <= 0) return results;

  const seen = new Set(results.map((r) => r.chunkId));
  const expanded: SourceLocator[] = [];
  for (const hit of results) {
    for (const neighbor of deps.kb.readChunk(scope, hit.chunkId, radius)) {
      if (!seen.has(neighbor.chunkId)) {
        seen.add(neighbor.chunkId);
        expanded.push(neighbor);
      } else if (neighbor.chunkId === hit.chunkId) {
        expanded.push(hit);
      }
    }
  }
  return expanded;
}
