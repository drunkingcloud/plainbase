// 泛用章节导览：把文件按真实标题或等距虚拟分节切开，批量读取完整章节内容生成高密度导览摘要。
// 摘要只描述本节原文，不引入外部知识；文件内容变更重索引时由 db 层清空旧摘要。
import { completeChat, type ChatProfileLike, type SecretResolver } from "./chat.ts";
import { PLAIN_CHAPTER_RE } from "./chunker.ts";
import type { KnowledgeBase } from "./db.ts";
import type { Scope, SourceLocator } from "./types.ts";

export interface PlannedSection {
  sectionIndex: number;
  heading: string;
  startChunkId: number;
  startLine: number;
  endLine: number;
  chunkCount: number;
  sampleText: string;
  fullText: string;
  chunks: SourceLocator[];
}

export interface SectionSummaryInput {
  sectionIndex: number;
  heading: string;
  startChunkId: number;
  startLine: number;
  endLine: number;
  chunkCount: number;
  summary: string;
}

export interface GenerateSectionSummariesOptions {
  kb: KnowledgeBase;
  scope: Scope;
  fileId?: number;
  profile: ChatProfileLike;
  resolveSecret: SecretResolver;
  force?: boolean;
  signal?: AbortSignal;
  batchMaxChars?: number; // 批量生成单批最大字符数，默认 45000
  batchMaxSections?: number; // 单批最多章节数，默认 10
  concurrency?: number; // 批次并发数，默认 3
  onProgress?: (p: { doneSections: number; totalSections: number; currentFile: string }) => void;
}

export interface GenerateSectionSummariesResult {
  generatedFiles: number;
  generatedSections: number;
  skippedFiles: number;
}

const SAMPLE_MAX_CHARS = 3500;

function normalizeGroup(group: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of group) {
    if (typeof item !== "string") continue;
    const term = item.trim();
    if (!term || seen.has(term)) continue;
    seen.add(term);
    out.push(term);
  }
  return out;
}

// 按行解析别名组：每行一组，支持中英文逗号、顿号、分号分隔，去重且仅保留 >=2 项的组。
export function parseAliasGroups(raw: string): string[][] {
  const groups: string[][] = [];
  for (const line of raw.split(/\r?\n/)) {
    const group = normalizeGroup(line.split(/[,，、;；]/));
    if (group.length >= 2) groups.push(group);
  }
  return groups;
}

export function formatAliasGroups(groups: string[][]): string {
  return groups
    .map((group) => normalizeGroup(group))
    .filter((group) => group.length >= 2)
    .map((group) => group.join(", "))
    .join("\n");
}

function buildSampleText(chunks: SourceLocator[], maxChars = SAMPLE_MAX_CHARS): string {
  if (!chunks.length) return "";
  const full = chunks.map((c) => c.text.trim()).join("\n\n");
  if (full.length <= maxChars) return full;
  // 均匀多点采样（最多取 6 片，覆盖首/中/尾各段，避免大节只抽头尾丢掉中间大部分内容）
  const sampleCount = Math.min(6, chunks.length);
  const indices: number[] = [];
  for (let i = 0; i < sampleCount; i++) {
    const idx = Math.min(chunks.length - 1, Math.round((i * (chunks.length - 1)) / (sampleCount - 1)));
    if (!indices.includes(idx)) indices.push(idx);
  }
  const separators = Math.max(0, indices.length - 1) * 5;
  const budgetPerPart = Math.max(200, Math.floor((maxChars - separators) / indices.length));
  const parts = indices.map((idx) => {
    const text = chunks[idx].text.trim();
    return text.length > budgetPerPart ? text.slice(0, budgetPerPart) : text;
  });
  const joined = parts.join("\n...\n");
  return joined.length > maxChars ? joined.slice(0, maxChars) : joined;
}

function detectPlainChapterHeading(text: string): string {
  for (const raw of text.split("\n").slice(0, 3)) {
    const line = raw.trim();
    if (!line || line.length > 48) continue;
    if (PLAIN_CHAPTER_RE.test(line)) return line;
  }
  return "";
}

function makeSection(sectionIndex: number, heading: string, chunks: SourceLocator[]): PlannedSection {
  const first = chunks[0];
  const last = chunks[chunks.length - 1];
  const fullText = chunks.map((c) => c.text.trim()).filter(Boolean).join("\n\n");
  return {
    sectionIndex,
    heading,
    startChunkId: first.chunkId,
    startLine: first.startLine,
    endLine: last.endLine,
    chunkCount: chunks.length,
    sampleText: buildSampleText(chunks, SAMPLE_MAX_CHARS),
    fullText,
    chunks,
  };
}

export function planFileSections(kb: KnowledgeBase, scope: Scope, fileId: number): PlannedSection[] {
  const chunks = kb.listFileChunksOrdered(scope, fileId);
  if (!chunks.length) return [];
  const headingSet = new Set(chunks.map((c) => c.heading.trim()).filter(Boolean));

  if (headingSet.size >= 2) {
    const groups: { heading: string; chunks: SourceLocator[] }[] = [];
    let current: SourceLocator[] = [];
    let currentHeading = chunks[0].heading.trim();
    for (const chunk of chunks) {
      const heading = chunk.heading.trim();
      if (current.length && heading !== currentHeading) {
        groups.push({ heading: currentHeading, chunks: current });
        current = [];
      }
      if (!current.length) currentHeading = heading;
      current.push(chunk);
    }
    if (current.length) groups.push({ heading: currentHeading, chunks: current });
    return groups.map((group, index) => makeSection(index, group.heading, group.chunks));
  }

  // 纯文本章节识别（如「第二十二章：事后药」「Chapter 3」「第一篇」等）
  const plainChapters: { heading: string; chunks: SourceLocator[] }[] = [];
  for (const chunk of chunks) {
    const detected = detectPlainChapterHeading(chunk.text);
    if (detected) {
      plainChapters.push({ heading: detected, chunks: [chunk] });
    } else if (plainChapters.length > 0) {
      plainChapters[plainChapters.length - 1].chunks.push(chunk);
    } else {
      plainChapters.push({ heading: "开篇", chunks: [chunk] });
    }
  }
  if (plainChapters.length >= 2) {
    if (plainChapters.length <= 50) {
      return plainChapters.map((g, index) => makeSection(index, g.heading, g.chunks));
    }
    const perGroup = Math.ceil(plainChapters.length / 40);
    const merged: { heading: string; chunks: SourceLocator[] }[] = [];
    for (let i = 0; i < plainChapters.length; i += perGroup) {
      const slice = plainChapters.slice(i, i + perGroup);
      const heading = slice.length === 1
        ? slice[0].heading
        : `${slice[0].heading} ～ ${slice[slice.length - 1].heading}`;
      merged.push({ heading, chunks: slice.flatMap((x) => x.chunks) });
    }
    return merged.map((g, index) => makeSection(index, g.heading, g.chunks));
  }

  const singleHeading = headingSet.size === 1 ? [...headingSet][0] : "";
  if (chunks.length <= 4) return [makeSection(0, singleHeading, chunks)];

  const count = Math.min(30, Math.max(4, Math.ceil(chunks.length / 15)));
  const result: PlannedSection[] = [];
  for (let i = 0; i < count; i++) {
    const start = Math.floor((i * chunks.length) / count);
    const end = Math.floor(((i + 1) * chunks.length) / count);
    const part = chunks.slice(start, end);
    if (!part.length) continue;
    result.push(makeSection(result.length, singleHeading, part));
  }
  return result;
}

const SECTION_SUMMARY_SYSTEM_PROMPT = [
  "你为本地资料库生成通用、高信息密度的章节导览摘要（适用于小说、哲学社科、技术文档、历史传记与研究笔记等各类长文本）。",
  "请严格按以下三段紧凑格式输出单段中文（不要加序号前缀，不要输出多余说明）：",
  "核心：<2-4 句实质概括：本节发生了什么、论证了什么、或定义/解决了什么问题，切忌空泛套话>｜实体：<本节关键专名、人名、核心概念、术语、时间地点或模块/接口名，逗号分隔，保留原名；无则写“无”>｜推进：<1 句概括相比前文的新进展、关键结论、状态/立场变化、转折或待解问题>",
  "要求：严格忠于原文，禁止编造原文未出现的信息。",
].join("\n");

const BATCH_SUMMARY_SYSTEM_PROMPT = [
  "你为本地资料库批量生成通用、高信息密度的章节导览摘要（适用于小说、哲学社科、技术文档、历史传记与研究笔记等各类长文本）。",
  "对输入中给出的每一个章节，各自按紧凑格式输出单段中文：",
  "核心：<2-4 句实质概括>｜实体：<关键专名、人名、概念、术语、时间地点或模块/接口名，逗号分隔；无则写“无”>｜推进：<1 句概括新进展、结论、状态变化、转折或待解问题>",
  "要求：严格忠于原文，保留具体名词与细节，切忌空泛套话。",
  "严格输出 JSON 数组，不要输出任何额外解释或 Markdown 之外的文字，格式：",
  '[{"sectionIndex": 0, "summary": "核心：...｜实体：...｜推进：..."}, ...]',
].join("\n");

function cleanSummary(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "（无摘要）";
  const stripped = trimmed.replace(/^(?:\[\d+\]|\d+[.、)]|第\s*\d+\s*节[:：]?)\s*/, "").trim();
  return stripped || trimmed;
}

function parseBatchSummaries(raw: string): Map<number, string> {
  const out = new Map<number, string>();
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const tryParse = (s: string): unknown => {
    try { return JSON.parse(s); } catch { return null; }
  };
  let parsed = tryParse(cleaned);
  if (!parsed) {
    const start = cleaned.indexOf("[");
    const end = cleaned.lastIndexOf("]");
    if (start >= 0 && end > start) parsed = tryParse(cleaned.slice(start, end + 1));
  }
  const arr = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === "object" && Array.isArray((parsed as { items?: unknown[] }).items))
      ? (parsed as { items: unknown[] }).items
      : null;
  if (!arr) return out;
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const idx = Number(rec.sectionIndex ?? rec.section_index ?? rec.index);
    const summary = typeof rec.summary === "string" ? cleanSummary(rec.summary) : "";
    if (Number.isInteger(idx) && idx >= 0 && summary && summary !== "（无摘要）") {
      out.set(idx, summary);
    }
  }
  return out;
}

async function summarizeSingleSection(
  fileRelPath: string,
  section: PlannedSection,
  profile: ChatProfileLike,
  resolveSecret: SecretResolver,
  signal?: AbortSignal,
  partMaxChars = 35000,
): Promise<string> {
  const full = section.fullText || section.sampleText;
  const label = section.heading || `第 ${section.sectionIndex + 1} 节`;
  if (full.length <= partMaxChars) {
    const answer = await completeChat(
      profile,
      resolveSecret,
      [
        { role: "system", content: SECTION_SUMMARY_SYSTEM_PROMPT },
        { role: "user", content: `文件：${fileRelPath}\n章节：${label}\n\n${full}` },
      ],
      { signal },
    );
    return cleanSummary(answer);
  }
  // 超长单章：逐段读完再合并，避免采样漏情节
  const partSummaries: string[] = [];
  for (let offset = 0; offset < full.length; offset += partMaxChars) {
    signal?.throwIfAborted();
    const partText = full.slice(offset, offset + partMaxChars);
    const partNo = partSummaries.length + 1;
    const partAns = await completeChat(
      profile,
      resolveSecret,
      [
        { role: "system", content: SECTION_SUMMARY_SYSTEM_PROMPT },
        { role: "user", content: `文件：${fileRelPath}\n章节：${label}（分段 ${partNo}）\n\n${partText}` },
      ],
      { signal },
    );
    partSummaries.push(`【第${partNo}部分】${cleanSummary(partAns)}`);
  }
  signal?.throwIfAborted();
  const merged = await completeChat(
    profile,
    resolveSecret,
    [
      { role: "system", content: SECTION_SUMMARY_SYSTEM_PROMPT },
      { role: "user", content: `文件：${fileRelPath}\n章节：${label}\n请将以下分段要点合并为本节完整的三段紧凑导览摘要（核心：…｜实体：…｜推进：…）：\n\n${partSummaries.join("\n\n")}` },
    ],
    { signal },
  );
  return cleanSummary(merged);
}

function packSectionBatches(
  sections: PlannedSection[],
  maxChars: number,
  maxSections: number,
): PlannedSection[][] {
  const batches: PlannedSection[][] = [];
  let cur: PlannedSection[] = [];
  let curChars = 0;
  for (const sec of sections) {
    const len = (sec.fullText || sec.sampleText).length;
    if (len > maxChars) {
      if (cur.length) {
        batches.push(cur);
        cur = [];
        curChars = 0;
      }
      batches.push([sec]);
      continue;
    }
    if (cur.length && (cur.length >= maxSections || curChars + len > maxChars)) {
      batches.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(sec);
    curChars += len;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

export async function generateSectionSummaries(
  options: GenerateSectionSummariesOptions,
): Promise<GenerateSectionSummariesResult> {
  const { kb, scope, profile, resolveSecret, force = false } = options;
  const batchMaxChars = Math.max(4000, options.batchMaxChars ?? 45000);
  const batchMaxSections = Math.max(1, options.batchMaxSections ?? 10);
  const concurrency = Math.max(1, Math.min(6, options.concurrency ?? 3));
  const files = kb.listFiles(scope).filter((f) => options.fileId === undefined || f.id === options.fileId);
  const work: { file: (typeof files)[number]; sections: PlannedSection[] }[] = [];
  let skippedFiles = 0;

  for (const file of files) {
    if (!force && kb.listSectionSummaries(scope, file.id).length > 0) {
      skippedFiles += 1;
      continue;
    }
    const sections = planFileSections(kb, scope, file.id);
    if (!sections.length) {
      skippedFiles += 1;
      continue;
    }
    work.push({ file, sections });
  }

  const totalSections = work.reduce((sum, item) => sum + item.sections.length, 0);
  let doneSections = 0;
  let generatedFiles = 0;
  let generatedSections = 0;

  for (const item of work) {
    options.signal?.throwIfAborted();
    const batches = packSectionBatches(item.sections, batchMaxChars, batchMaxSections);
    const summaryByIndex = new Map<number, string>();
    let nextBatch = 0;

    const runWorker = async () => {
      for (;;) {
        options.signal?.throwIfAborted();
        const bi = nextBatch++;
        if (bi >= batches.length) break;
        const batch = batches[bi];
        if (batch.length === 1) {
          const sec = batch[0];
          const text = await summarizeSingleSection(
            item.file.relPath,
            sec,
            profile,
            resolveSecret,
            options.signal,
            Math.min(35000, batchMaxChars),
          );
          summaryByIndex.set(sec.sectionIndex, text);
          doneSections += 1;
          if (doneSections < totalSections) {
            options.onProgress?.({ doneSections, totalSections, currentFile: item.file.relPath });
          }
          continue;
        }
        const batchPrompt = batch
          .map((sec) => {
            const label = sec.heading || `第 ${sec.sectionIndex + 1} 节`;
            const body = sec.fullText || sec.sampleText;
            return `=== sectionIndex=${sec.sectionIndex} | ${label} (L${sec.startLine}-L${sec.endLine}) ===\n${body}`;
          })
          .join("\n\n");
        const raw = await completeChat(
          profile,
          resolveSecret,
          [
            { role: "system", content: BATCH_SUMMARY_SYSTEM_PROMPT },
            { role: "user", content: `文件：${item.file.relPath}\n\n${batchPrompt}` },
          ],
          { signal: options.signal },
        );
        const parsed = parseBatchSummaries(raw);
        for (const sec of batch) {
          options.signal?.throwIfAborted();
          let text = parsed.get(sec.sectionIndex);
          if (!text) {
            text = await summarizeSingleSection(
              item.file.relPath,
              sec,
              profile,
              resolveSecret,
              options.signal,
              Math.min(35000, batchMaxChars),
            );
          }
          summaryByIndex.set(sec.sectionIndex, text);
          doneSections += 1;
        }
        if (doneSections < totalSections) {
          options.onProgress?.({ doneSections, totalSections, currentFile: item.file.relPath });
        }
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, batches.length) }, () => runWorker());
    await Promise.all(workers);

    const summaries: SectionSummaryInput[] = item.sections.map((section) => ({
      sectionIndex: section.sectionIndex,
      heading: section.heading,
      startChunkId: section.startChunkId,
      startLine: section.startLine,
      endLine: section.endLine,
      chunkCount: section.chunkCount,
      summary: summaryByIndex.get(section.sectionIndex) ?? "（无摘要）",
    }));
    kb.replaceSectionSummaries(item.file.id, summaries);
    generatedFiles += 1;
    generatedSections += summaries.length;
    options.onProgress?.({
      doneSections,
      totalSections,
      currentFile: item.file.relPath,
    });
  }

  return { generatedFiles, generatedSections, skippedFiles };
}
