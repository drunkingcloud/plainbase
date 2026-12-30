// 混合检索编排：向量路 + FTS 路各自召回，RRF 融合，可选重排精排。
// scope 白名单在 db 层 SQL 先过滤；本层不做任何越界放行。
import type { KnowledgeBase } from "./db.ts";
import type { EmbedFn, RerankFn } from "./providers.ts";
import type { Scope, SourceLocator } from "./types.ts";

export interface SearchOptions {
  topK?: number; // 最终返回数，默认 8
  candidateK?: number; // 每路召回数，默认 30
  neighborRadius?: number; // 命中片前后各带几片上下文，默认 0
  maxPerFile?: number; // 多文件检索时单文件第一轮最大占槽数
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

  const uniqueFileCount = new Set(candidates.map((c) => c.locator.file)).size;
  let selected: SourceLocator[] = [];
  if (uniqueFileCount > 1) {
    const cap = options.maxPerFile ?? Math.max(3, Math.ceil(topK / 2));
    const perFile = new Map<string, number>();
    const overflow: SourceLocator[] = [];
    for (const { locator } of candidates) {
      if (selected.length >= topK) break;
      const used = perFile.get(locator.file) ?? 0;
      if (used < cap) {
        perFile.set(locator.file, used + 1);
        selected.push(locator);
      } else {
        overflow.push(locator);
      }
    }
    for (const locator of overflow) {
      if (selected.length >= topK) break;
      selected.push(locator);
    }
  } else {
    selected = candidates.slice(0, topK).map((c) => c.locator);
  }

  const radius = options.neighborRadius ?? 0;
  let finalList: SourceLocator[];
  if (radius <= 0) {
    finalList = selected;
  } else {
    const byChunkId = new Map<number, SourceLocator>();
    for (const hit of selected) {
      byChunkId.set(hit.chunkId, hit);
    }
    for (const hit of selected) {
      for (const neighbor of deps.kb.readChunk(scope, hit.chunkId, radius)) {
        if (!byChunkId.has(neighbor.chunkId)) {
          byChunkId.set(neighbor.chunkId, neighbor);
        }
      }
    }
    finalList = [...byChunkId.values()];
  }
  return finalList.sort((a, b) =>
    a.file.localeCompare(b.file) || a.startLine - b.startLine || a.chunkId - b.chunkId,
  );
}
