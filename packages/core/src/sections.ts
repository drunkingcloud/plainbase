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

function buildSampleText(chunks: SourceLocator[], maxChars = SAMPLE_MAX_CHARS): string {
  if (!chunks.length) return "";
  const indices = [...new Set([0, Math.floor((chunks.length - 1) / 2), chunks.length - 1])];
  const separators = Math.max(0, indices.length - 1) * 5; // "\n...\n"
  const budgetPerPart = Math.max(1, Math.floor((maxChars - separators) / indices.length));
  const parts = indices.map((idx) => {
    const text = chunks[idx].text.trim();
    return text.length > budgetPerPart ? text.slice(0, budgetPerPart) : text;
  });
  const joined = parts.join("\n...\n");
  return joined.length > maxChars ? joined.slice(0, maxChars) : joined;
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

  const singleHeading = headingSet.size === 1 ? [...headingSet][0] : "";
  if (chunks.length <= 4) return [makeSection(0, singleHeading, chunks)];

  const count = Math.min(20, Math.max(4, Math.ceil(chunks.length / 25)));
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
  "你为本地资料库生成章节导览摘要。",
  "请用 1-2 句中文概括本节核心内容：若是哲学、人文或技术著作，提炼核心概念、论点与论证推进；若是叙事文本，提炼关键事件、人物关系与转折。",
  "严禁编造原文没有的内容，不要添加前缀编号、标题或“本节讲了”之类的套话，直接给出摘要本身。",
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
