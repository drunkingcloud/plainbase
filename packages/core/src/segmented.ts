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

interface BookMapEntry {
  fileRelPath: string;
  sectionIndex: number;
  heading: string;
  startLine: number;
  endLine: number;
  summary: string;
  hasSummary: boolean;
  chunkCount: number;
}

function formatMapEntry(e: BookMapEntry, bodyMaxChars?: number): string {
  const headingPart = e.heading ? ` · ${e.heading}` : "";
  const header = `${e.fileRelPath} > [第 ${e.sectionIndex + 1} 节${headingPart}] (L${e.startLine}-L${e.endLine})`;
  const body = e.hasSummary ? e.summary : `${e.chunkCount} 片，未生成摘要`;
  if (bodyMaxChars === undefined || body.length <= bodyMaxChars) {
    return e.hasSummary ? `${header} ${body}` : `${header.slice(0, -1)}，${body})`;
  }
  const clipped = bodyMaxChars > 1 ? `${body.slice(0, bodyMaxChars - 1)}…` : "";
  return clipped ? `${header} ${clipped}` : header;
}

function foldMapEntries(entries: BookMapEntry[], targetCount: number, maxMapChars: number): string[] {
  const byFile = new Map<string, BookMapEntry[]>();
  for (const e of entries) {
    const list = byFile.get(e.fileRelPath) ?? [];
    list.push(e);
    byFile.set(e.fileRelPath, list);
  }
  const groupSize = Math.max(2, Math.ceil(entries.length / Math.max(1, targetCount)));
  const folded: { header: string; body: string }[] = [];
  for (const [fileRelPath, list] of byFile.entries()) {
    for (let i = 0; i < list.length; i += groupSize) {
      const slice = list.slice(i, i + groupSize);
      const first = slice[0];
      const last = slice[slice.length - 1];
      const secSpan = slice.length === 1
        ? `第 ${first.sectionIndex + 1} 节`
        : `第 ${first.sectionIndex + 1}～${last.sectionIndex + 1} 节`;
      const h1 = first.heading;
      const h2 = last.heading;
      const headingPart = h1 && h2 && h1 !== h2
        ? ` · ${h1} ～ ${h2}`
        : (h1 || h2 ? ` · ${h1 || h2}` : "");
      const header = `${fileRelPath} > [${secSpan}${headingPart}] (L${first.startLine}-L${last.endLine})`;
      const body = slice
        .map((s) => (s.hasSummary ? s.summary.split("｜")[0].replace(/^核心[:：]\s*/, "") : s.heading || `第${s.sectionIndex + 1}节`))
        .filter(Boolean)
        .join("；");
      folded.push({ header, body });
    }
  }
  const perGroup = Math.max(40, Math.floor((maxMapChars - folded.length) / Math.max(1, folded.length)));
  return folded.map(({ header, body }) => {
    const bodyBudget = Math.max(12, perGroup - header.length - 1);
    if (!body) return header;
    if (body.length <= bodyBudget) return `${header} ${body}`;
    return `${header} ${body.slice(0, bodyBudget - 1)}…`;
  });
}

// 构建第 0 层全书地图：优先使用已生成的章节导览摘要；未生成时自动降级为章节标题+行号目录。
// 超出 maxMapChars 预算时绝不截断丢弃后半本书，而是按比例压缩每条摘要或自动折叠相邻章节，确保首尾全覆盖。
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

  const entries: BookMapEntry[] = [];
  let hasSummaries = false;
  for (const file of files) {
    const summaries = byFileId.get(file.id);
    if (summaries?.length) {
      hasSummaries = true;
      for (const s of summaries) {
        entries.push({
          fileRelPath: file.relPath,
          sectionIndex: s.sectionIndex,
          heading: s.heading,
          startLine: s.startLine,
          endLine: s.endLine,
          summary: s.summary,
          hasSummary: true,
          chunkCount: 0,
        });
      }
    } else {
      const planned = planFileSections(kb, scope, file.id);
      for (const p of planned) {
        entries.push({
          fileRelPath: file.relPath,
          sectionIndex: p.sectionIndex,
          heading: p.heading,
          startLine: p.startLine,
          endLine: p.endLine,
          summary: "",
          hasSummary: false,
          chunkCount: p.chunkCount,
        });
      }
    }
  }

  if (!entries.length) {
    return { text: "", hasSummaries: false, estimatedTokens: 0 };
  }

  const fullLines = entries.map((e) => formatMapEntry(e));
  let text = fullLines.join("\n");
  if (text.length > maxMapChars) {
    const perEntry = Math.floor((maxMapChars - entries.length) / entries.length);
    if (perEntry >= 72) {
      text = entries.map((e) => {
        const headingPart = e.heading ? ` · ${e.heading}` : "";
        const headerLen = `${e.fileRelPath} > [第 ${e.sectionIndex + 1} 节${headingPart}] (L${e.startLine}-L${e.endLine}) `.length;
        const bodyBudget = Math.max(16, perEntry - headerLen);
        return formatMapEntry(e, bodyBudget);
      }).join("\n");
    } else {
      const targetGroups = Math.max(1, Math.floor(maxMapChars / 110));
      text = foldMapEntries(entries, targetGroups, maxMapChars).join("\n");
    }
  }
  return { text, hasSummaries, estimatedTokens: estimateTokens(text) };
}

function extractQueryTerms(question: string, aliasGroups: string[][]): string[] {
  const terms = new Set<string>();
  const qLower = question.toLowerCase();
  for (const m of qLower.matchAll(/[a-z0-9_.-]{2,}/g)) {
    terms.add(m[0]);
  }
  for (const m of question.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = m[0];
    if (run.length <= 6) terms.add(run);
    for (let i = 0; i + 2 <= run.length; i++) {
      terms.add(run.slice(i, i + 2));
      if (terms.size >= 60) break;
    }
    if (terms.size >= 60) break;
  }
  for (const group of aliasGroups) {
    if (group.some((alias) => alias && qLower.includes(alias.toLowerCase()))) {
      for (const alias of group) {
        if (alias && alias.length >= 2) terms.add(alias.toLowerCase());
      }
    }
  }
  return [...terms].slice(0, 64);
}

function scoreSummaryAgainstTerms(text: string, terms: string[]): number {
  if (!text || !terms.length) return 0;
  const hay = text.toLowerCase();
  let weight = 0;
  for (const t of terms) {
    if (hay.includes(t)) {
      weight += t.length >= 3 ? 1.5 : 1.0;
    }
  }
  return weight > 0 ? weight / Math.sqrt(terms.length) : 0;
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

  // 叠加章节导览匹配分：让宏观/概念/转折类问题也能把导览命中的章节原文拉进第 1 层精读
  const sectionSummaries = deps.kb.listSectionSummaries(scope);
  if (sectionSummaries.length > 0) {
    const aliasGroups = deps.kb.getNotebookAliases(scope.notebookId);
    const queryTerms = extractQueryTerms(question, aliasGroups);
    if (queryTerms.length > 0) {
      for (const s of sectionSummaries) {
        const score = scoreSummaryAgainstTerms(`${s.heading} ${s.summary}`, queryTerms);
        if (score <= 0) continue;
        const bonus = Math.min(1.6, score * 0.45);
        for (const seg of segments) {
          if (seg.fileId === s.fileId && seg.startLine <= s.endLine && seg.endLine >= s.startLine) {
            segScore.set(seg.segmentIndex, (segScore.get(seg.segmentIndex) ?? 0) + bonus);
          }
        }
      }
    }
  }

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
