// 泛用章节导览：把文件按真实标题或等距虚拟分节切开，逐节调用对话模型生成摘要。
// 摘要只描述本节原文，不引入外部知识；文件内容变更重索引时由 db 层清空旧摘要。
import { completeChat, type ChatProfileLike, type SecretResolver } from "./chat.ts";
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

function buildSampleText(chunks: SourceLocator[], maxChars = 6000): string {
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

const PLAIN_CHAPTER_RE = /^(?:第[零一二三四五六七八九十百千万两0-9]+[卷部篇章回节集话](?:[\s:：、.\-—]+.*)?|卷[零一二三四五六七八九十0-9]+(?:[\s:：、.\-—]+.*)?|Chapter\s+[0-9IVX]+(?:[\s:：.\-—]+.*)?|Part\s+[0-9IVX]+(?:[\s:：.\-—]+.*)?)$/i;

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
  return {
    sectionIndex,
    heading,
    startChunkId: first.chunkId,
    startLine: first.startLine,
    endLine: last.endLine,
    chunkCount: chunks.length,
    sampleText: buildSampleText(chunks),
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
  "你为本地资料库生成高信息密度的章节导览摘要（用于长文本全书检索地图）。",
  "请用 3-5 句中文概括本节实质内容：",
  "- 若是哲学、人文社科或技术著作：列出核心概念/术语、主要论点与论证推进、关键反驳或结论；",
  "- 若是叙事或文学文本：列出关键事件与时间地点、主要人物关系变化、重要物件/线索/伏笔与情节转折。",
  "要求：严格忠于原文，保留具体人名、专名与关键细节（切忌空泛套话），不要添加序号前缀，直接输出摘要。",
].join("\n");

function cleanSummary(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "（无摘要）";
  const stripped = trimmed.replace(/^(?:\[\d+\]|\d+[.、)]|第\s*\d+\s*节[:：]?)\s*/, "").trim();
  return stripped || trimmed;
}

export async function generateSectionSummaries(
  options: GenerateSectionSummariesOptions,
): Promise<GenerateSectionSummariesResult> {
  const { kb, scope, profile, resolveSecret, force = false } = options;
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
    const summaries: SectionSummaryInput[] = [];
    for (let i = 0; i < item.sections.length; i++) {
      options.signal?.throwIfAborted();
      const section = item.sections[i];
      const answer = await completeChat(
        profile,
        resolveSecret,
        [
          { role: "system", content: SECTION_SUMMARY_SYSTEM_PROMPT },
          {
            role: "user",
            content: `文件：${item.file.relPath}\n章节：${section.heading || `第 ${section.sectionIndex + 1} 节`}\n\n${section.sampleText}`,
          },
        ],
        { signal: options.signal },
      );
      options.signal?.throwIfAborted();
      summaries.push({
        sectionIndex: section.sectionIndex,
        heading: section.heading,
        startChunkId: section.startChunkId,
        startLine: section.startLine,
        endLine: section.endLine,
        chunkCount: section.chunkCount,
        summary: cleanSummary(answer),
      });
      doneSections += 1;
      // 最后一个节留到文件落库后再上报，保证「写完文件」的进度事件真实发生。
      if (i < item.sections.length - 1) {
        options.onProgress?.({
          doneSections,
          totalSections,
          currentFile: item.file.relPath,
        });
      }
    }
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
