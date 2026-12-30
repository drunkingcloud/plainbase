// MCP 工具逻辑（与传输层解耦）：scope 在构造时锁死，工具参数里不接受 scope，
// 外部模型无法通过参数扩大可见范围。返回稳定定位对象，不分配展示引用编号。
import type { KnowledgeBase } from "./db.ts";
import { hybridSearchDetailed, type RetrieverDeps } from "./retrieval.ts";
import type { Scope, SourceLocator } from "./types.ts";

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "list_sources",
    description: "列出当前知识库中可检索的来源文件（相对路径、字符数、是否 AI 笔记、摘要）。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_outline",
    description: "获取来源文件的章节导览摘要、标题大纲与起始行号。file_id 省略时返回全部文件大纲。无标题长文会附带等距虚拟导航锚点。",
    inputSchema: {
      type: "object",
      properties: { file_id: { type: "integer", description: "list_sources 返回的文件 id" } },
      additionalProperties: false,
    },
  },
  {
    name: "search_knowledge",
    description: "在当前知识库中混合检索（向量+关键词+重排），返回带文件、标题、行号与原文的片段定位对象。引用时使用片段的定位信息，不要自创来源。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索问题或关键词" },
        top_k: { type: "integer", description: "返回片段数，默认 8，最大 20" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "read_source",
    description: "按 chunk_id 读取片段原文，可带前后相邻片段扩展上下文。",
    inputSchema: {
      type: "object",
      properties: {
        chunk_id: { type: "integer" },
        neighbor_radius: { type: "integer", description: "前后各带几片，默认 1，最大 5" },
      },
      required: ["chunk_id"],
      additionalProperties: false,
    },
  },
];

export interface ToolResult {
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

// 无标题长文的虚拟导航锚点：等距采样真实切片，模型可直接 read_source 按锚点精读定位。
export interface VirtualOutlineAnchor {
  file: string;
  fileId: number;
  chunkId: number; // 起始 chunk_id
  startLine: number;
  endLine: number;
  preview: string; // 首行前 30 字预览
}

function ok(text: string, structured: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], structuredContent: structured };
}

function formatLocators(locators: SourceLocator[]): string {
  if (!locators.length) return "未找到相关片段。";
  return locators
    .map((l) => `[chunk_id=${l.chunkId}] ${l.file}${l.heading ? " > " + l.heading : ""} (L${l.startLine}-L${l.endLine})\n${l.text}`)
    .join("\n\n");
}

export class KnowledgeTools {
  private deps: RetrieverDeps;
  private scope: Scope;

  constructor(deps: RetrieverDeps, scope: Scope) {
    this.deps = deps;
    this.scope = scope;
  }

  async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const kb: KnowledgeBase = this.deps.kb;
    switch (name) {
      case "list_sources": {
        const files = kb.listFiles(this.scope);
        const text = files.map((f) => `[file_id=${f.id}] ${f.relPath} (${f.charCount} 字符${f.isAiNote ? ", AI 笔记" : ""})${f.summary ? "\n  " + f.summary : ""}`).join("\n");
        return ok(text || "知识库为空。", { files });
      }
      case "get_outline": {
        const fileId = typeof args.file_id === "number" ? args.file_id : undefined;
        const outline = kb.outline(this.scope, fileId);
        const sectionSummaries = kb.listSectionSummaries(this.scope, fileId);
        const summariesByFile = new Map<string, typeof sectionSummaries>();
        for (const summary of sectionSummaries) {
          const list = summariesByFile.get(summary.file) ?? [];
          list.push(summary);
          summariesByFile.set(summary.file, list);
        }
        const legacyOutline = outline.filter((o) => !summariesByFile.has(o.file));
        const anchorsByFile = this.virtualAnchors(legacyOutline);
        const lines: string[] = [];
        const emittedSummaryFiles = new Set<string>();
        const pushSummaryLines = (summaries: typeof sectionSummaries) => {
          for (const s of summaries) {
            const headingPart = s.heading ? ` · ${s.heading}` : "";
            lines.push(
              `${s.file} > [第 ${s.sectionIndex + 1} 节${headingPart}] (chunk_id=${s.startChunkId}, L${s.startLine}-L${s.endLine}, ${s.chunkCount} 片) ${s.summary}`,
            );
          }
        };
        for (const o of outline) {
          const summaries = summariesByFile.get(o.file);
          if (summaries) {
            if (emittedSummaryFiles.has(o.file)) continue;
            emittedSummaryFiles.add(o.file);
            pushSummaryLines(summaries);
            continue;
          }
          lines.push(`${o.file} > ${o.heading || "(无标题)"} (L${o.startLine}, ${o.chunkCount} 片)`);
          const fileAnchors = anchorsByFile.get(o.file);
          if (fileAnchors?.length) {
            lines.push("  虚拟导航锚点（无标题长文，等距采样，可用 read_source 按锚点 chunk_id 精读）:");
            for (const a of fileAnchors) {
              lines.push(`  [chunk_id=${a.chunkId}] L${a.startLine}-L${a.endLine} | ${a.preview}`);
            }
          }
        }
        for (const [file, summaries] of summariesByFile) {
          if (emittedSummaryFiles.has(file)) continue;
          pushSummaryLines(summaries);
        }
        const allAnchors = [...anchorsByFile.values()].flat();
        return ok(lines.join("\n") || "无大纲。", { outline, virtualAnchors: allAnchors, sectionSummaries });
      }
      case "search_knowledge": {
        const query = String(args.query ?? "").trim();
        if (!query) return { content: [{ type: "text", text: "query 不能为空。" }], structuredContent: {}, isError: true };
        const topK = Math.min(Math.max(Number(args.top_k ?? 8) || 8, 1), 20);
        const { locators, distribution } = await hybridSearchDetailed(this.deps, this.scope, query, { topK, diversity: true });
        const text = distribution ? `${formatLocators(locators)}\n\n${distribution}` : formatLocators(locators);
        return ok(text, { locators, distribution });
      }
      case "read_source": {
        const chunkId = Number(args.chunk_id);
        const radius = Math.min(Math.max(Number(args.neighbor_radius ?? 1) || 0, 0), 5);
        const locators = kb.readChunk(this.scope, chunkId, radius);
        if (!locators.length) {
          return { content: [{ type: "text", text: "该 chunk 不存在或不在当前知识库范围内。" }], structuredContent: { locators: [] }, isError: true };
        }
        return ok(formatLocators(locators), { locators });
      }
      default:
        return { content: [{ type: "text", text: `未知工具: ${name}` }], structuredContent: {}, isError: true };
    }
  }

  // 无标题长文虚拟分节：某文件大纲只有 1 条且标题为空、切片数 > 20 时，
  // 生成 10~16 个等距锚点（起始 chunk_id + 行号区间 + 首行前 30 字预览），
  // 让无 Markdown 标题的长篇 .txt 也能直接导航定位。
  private virtualAnchors(outline: { file: string; heading: string; chunkCount: number }[]): Map<string, VirtualOutlineAnchor[]> {
    const kb: KnowledgeBase = this.deps.kb;
    const entriesByFile = new Map<string, { heading: string; chunkCount: number }[]>();
    for (const o of outline) {
      const list = entriesByFile.get(o.file) ?? [];
      list.push(o);
      entriesByFile.set(o.file, list);
    }
    const idByPath = new Map(kb.listFiles(this.scope).map((f) => [f.relPath, f.id]));
    const result = new Map<string, VirtualOutlineAnchor[]>();
    for (const [file, entries] of entriesByFile) {
      if (entries.length !== 1 || entries[0].heading !== "" || entries[0].chunkCount <= 20) continue;
      const fileId = idByPath.get(file);
      if (fileId === undefined) continue;
      const digest = kb.chunkDigest(this.scope, fileId);
      if (!digest || digest.length <= 20) continue;
      const count = Math.min(16, Math.max(10, Math.ceil(digest.length / 5)));
      const anchors: VirtualOutlineAnchor[] = [];
      for (let i = 0; i < count; i++) {
        const idx =
          digest.length === 1
            ? 0
            : Math.min(digest.length - 1, Math.round((i * (digest.length - 1)) / (count - 1)));
        const d = digest[idx];
        anchors.push({ file, fileId, chunkId: d.chunkId, startLine: d.startLine, endLine: d.endLine, preview: d.preview });
      }
      result.set(file, anchors);
    }
    return result;
  }
}
