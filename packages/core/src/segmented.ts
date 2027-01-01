// 虚拟分段与三层组装引擎（分段精读模式）：
// 书超出全文直读预算时，不手动拆文件，而是在内部沿章节边界动态打包为连续原文段：
//   [第 0 层] 全书地图（优先用章节导览摘要，无摘要时自动降级为章节标题+行号目录）
//   [第 1 层] 1-3 个命中最密集的完整连续原文段（跨全书问题自动补首尾段）
//   [第 2 层] 段外高分零散切片 + 前后邻片
import { estimateTokens } from "./chat.ts";
import type { KnowledgeBase } from "./db.ts";
import { hybridSearchDetailed, type RetrieverDeps } from "./retrieval.ts";
import { planFileSections } from "./sections.ts";
import type { Scope, SourceLocator } from "./types.ts";

export interface VirtualSegment {
  segmentIndex: number; // 0-based 全局段号
  fileId: number;
  file: string;
  heading: string;
  startLine: number;
  endLine: number;
  chunks: SourceLocator[];
  estimatedTokens: number;
}

export interface BookMapResult {
  text: string;
  hasSummaries: boolean;
  estimatedTokens: number;
}

export interface SegmentedReadPlan {
  mapText: string;
  hasSummaries: boolean;
  totalSegments: number;
  selectedSegments: VirtualSegment[];
  segmentChunks: SourceLocator[];
  scatteredChunks: SourceLocator[];
  distribution: string;
}

export interface SegmentedReadOptions {
  budgetTokens: number; // 本轮可用上下文预算（扣除系统提示、历史与输出预留）
  targetSegments?: number; // 目标精读段数，默认 2（范围 1-3）
  scatteredTopK?: number; // 段外零散切片补充数，默认 6
  maxMapChars?: number; // 全书地图最大字符数，默认 24000
}

function estimateChunksTokens(chunks: SourceLocator[]): number {
  let total = 0;
  for (const c of chunks) {
    total += estimateTokens(c.text) + 24;
  }
  return total;
}

function makeSegment(
  segmentIndex: number,
  fileId: number,
  file: string,
  heading: string,
  chunks: SourceLocator[],
): VirtualSegment {
  return {
    segmentIndex,
    fileId,
    file,
    heading,
    startLine: chunks[0].startLine,
    endLine: chunks[chunks.length - 1].endLine,
    chunks,
    estimatedTokens: estimateChunksTokens(chunks),
  };
}

// 沿章节/分节边界在运行时动态打包连续原文段，不建新表、不改导入流程。
export function buildVirtualSegments(
  kb: KnowledgeBase,
  scope: Scope,
  targetSegmentTokens: number,
): VirtualSegment[] {
  const target = Math.max(4000, Math.floor(targetSegmentTokens));
  const files = [...kb.listFiles(scope)].sort((a, b) => a.relPath.localeCompare(b.relPath));
  const segments: VirtualSegment[] = [];

  for (const file of files) {
    const sections = planFileSections(kb, scope, file.id);
    if (!sections.length) continue;

    let accChunks: SourceLocator[] = [];
    let accTokens = 0;
    let firstHeading = "";
    let lastHeading = "";

    const flush = () => {
      if (!accChunks.length) return;
      const heading = firstHeading && lastHeading && firstHeading !== lastHeading
        ? `${firstHeading} ～ ${lastHeading}`
        : (firstHeading || lastHeading || "");
      segments.push(makeSegment(segments.length, file.id, file.relPath, heading, accChunks));
      accChunks = [];
      accTokens = 0;
      firstHeading = "";
      lastHeading = "";
    };

    for (const sec of sections) {
      const secTokens = estimateChunksTokens(sec.chunks);
      // 单个章节本身过大：沿切片边界拆分，绝不切在切片中间
      if (secTokens > target * 1.4) {
        flush();
        let part: SourceLocator[] = [];
        let partTokens = 0;
        let partNo = 1;
        for (const chunk of sec.chunks) {
          const ct = estimateTokens(chunk.text) + 24;
          if (part.length && partTokens + ct > target) {
            const label = sec.heading ? `${sec.heading}（续${partNo++}）` : "";
            segments.push(makeSegment(segments.length, file.id, file.relPath, label, part));
            part = [];
            partTokens = 0;
          }
          part.push(chunk);
          partTokens += ct;
        }
        if (part.length) {
          const label = sec.heading ? (partNo > 1 ? `${sec.heading}（续${partNo}）` : sec.heading) : "";
          segments.push(makeSegment(segments.length, file.id, file.relPath, label, part));
        }
        continue;
      }

      if (accChunks.length && accTokens + secTokens > target) {
        flush();
      }
      if (!accChunks.length) firstHeading = sec.heading;
      if (sec.heading) lastHeading = sec.heading;
      accChunks.push(...sec.chunks);
      accTokens += secTokens;
    }
    flush();
  }

  return segments;
}

// 构建第 0 层全书地图：优先使用已生成的章节导览摘要；未生成时自动降级为章节标题+行号目录。
export function buildBookMap(
  kb: KnowledgeBase,
  scope: Scope,
  maxMapChars = 24000,
): BookMapResult {
  const files = [...kb.listFiles(scope)].sort((a, b) => a.relPath.localeCompare(b.relPath));
  const allSummaries = kb.listSectionSummaries(scope);
  const byFileId = new Map<number, typeof allSummaries>();
  for (const s of allSummaries) {
    const list = byFileId.get(s.fileId) ?? [];
    list.push(s);
    byFileId.set(s.fileId, list);
  }

  const lines: string[] = [];
  let hasSummaries = false;
  for (const file of files) {
    const summaries = byFileId.get(file.id);
    if (summaries?.length) {
      hasSummaries = true;
      for (const s of summaries) {
        const headingPart = s.heading ? ` · ${s.heading}` : "";
        lines.push(`${file.relPath} > [第 ${s.sectionIndex + 1} 节${headingPart}] (L${s.startLine}-L${s.endLine}) ${s.summary}`);
      }
    } else {
      const planned = planFileSections(kb, scope, file.id);
      for (const p of planned) {
        const headingPart = p.heading ? ` · ${p.heading}` : "";
        lines.push(`${file.relPath} > [第 ${p.sectionIndex + 1} 节${headingPart}] (L${p.startLine}-L${p.endLine}，${p.chunkCount} 片，未生成摘要)`);
      }
    }
  }

  let text = lines.join("\n");
  if (text.length > maxMapChars) {
    text = `${text.slice(0, maxMapChars)}\n…（目录过长，已按预算截断）`;
  }
  return { text, hasSummaries, estimatedTokens: estimateTokens(text) };
}

export async function planSegmentedRead(
  deps: RetrieverDeps,
  scope: Scope,
  question: string,
  options: SegmentedReadOptions,
): Promise<SegmentedReadPlan> {
  const budget = Math.max(8000, Math.floor(options.budgetTokens));
  const targetSegments = Math.max(1, Math.min(3, options.targetSegments ?? 2));
  const scatteredTopK = Math.max(2, Math.min(12, options.scatteredTopK ?? 6));

  const map = buildBookMap(deps.kb, scope, options.maxMapChars ?? 24000);
  const scatteredReserve = Math.min(8000, Math.floor(budget * 0.15));
  const layer1Budget = Math.max(6000, budget - map.estimatedTokens - scatteredReserve);
  const targetSegmentTokens = Math.max(4000, Math.floor(layer1Budget / targetSegments));

  const segments = buildVirtualSegments(deps.kb, scope, targetSegmentTokens);
  if (!segments.length) {
    return {
      mapText: map.text,
      hasSummaries: map.hasSummaries,
      totalSegments: 0,
      selectedSegments: [],
      segmentChunks: [],
      scatteredChunks: [],
      distribution: "",
    };
  }

  // 建立 chunkId -> segmentIndex 映射
  const segByChunk = new Map<number, number>();
  for (const seg of segments) {
    for (const c of seg.chunks) segByChunk.set(c.chunkId, seg.segmentIndex);
  }

  const search = await hybridSearchDetailed(deps, scope, question, {
    topK: 24,
    candidateK: 48,
    diversity: true,
    neighborRadius: 0,
  });

  // 统计每段命中密度（按排名加权）
  const segScore = new Map<number, number>();
  search.locators.forEach((loc, idx) => {
    const segIdx = segByChunk.get(loc.chunkId);
    if (segIdx === undefined) return;
    segScore.set(segIdx, (segScore.get(segIdx) ?? 0) + 1 / (1 + idx * 0.15));
  });

  const rankedSegIndices = [...segScore.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .map(([idx]) => idx);

  const chosen = new Set<number>();
  let usedTokens = 0;
  const tryAdd = (idx: number) => {
    if (chosen.has(idx) || chosen.size >= targetSegments) return;
    const seg = segments[idx];
    if (!seg) return;
    if (chosen.size > 0 && usedTokens + seg.estimatedTokens > layer1Budget * 1.1) return;
    chosen.add(idx);
    usedTokens += seg.estimatedTokens;
  };

  // 跨全书问题（命中分散在 >=60% 的段）：取最高分 + 首段 + 尾段
  const spreadRatio = segments.length > 0 ? segScore.size / segments.length : 0;
  if (spreadRatio >= 0.6 && segments.length >= 3 && rankedSegIndices.length > 0) {
    tryAdd(rankedSegIndices[0]);
    tryAdd(0);
    tryAdd(segments.length - 1);
  }
  for (const idx of rankedSegIndices) {
    if (chosen.size >= targetSegments) break;
    tryAdd(idx);
  }
  if (chosen.size === 0) {
    tryAdd(0);
  }

  const selectedSegments = [...chosen]
    .sort((a, b) => a - b)
    .map((idx) => segments[idx]);
  const segmentChunks = selectedSegments.flatMap((s) => s.chunks);
  const inLayer1 = new Set(segmentChunks.map((c) => c.chunkId));

  // 第 2 层：段外高分零散切片 + 前后 1 片邻片
  const scatteredById = new Map<number, SourceLocator>();
  let picked = 0;
  for (const hit of search.locators) {
    if (picked >= scatteredTopK) break;
    if (inLayer1.has(hit.chunkId)) continue;
    picked += 1;
    for (const neighbor of deps.kb.readChunk(scope, hit.chunkId, 1)) {
      if (!inLayer1.has(neighbor.chunkId) && !scatteredById.has(neighbor.chunkId)) {
        scatteredById.set(neighbor.chunkId, neighbor);
      }
    }
  }
  const scatteredChunks = [...scatteredById.values()].sort(
    (a, b) => a.file.localeCompare(b.file) || a.startLine - b.startLine || a.chunkId - b.chunkId,
  );

  return {
    mapText: map.text,
    hasSummaries: map.hasSummaries,
    totalSegments: segments.length,
    selectedSegments,
    segmentChunks,
    scatteredChunks,
    distribution: search.distribution,
  };
}
