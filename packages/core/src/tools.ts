// MCP 工具逻辑（与传输层解耦）：scope 在构造时锁死，工具参数里不接受 scope，
// 外部模型无法通过参数扩大可见范围。返回稳定定位对象，不分配展示引用编号。
import type { KnowledgeBase } from "./db.ts";
import { hybridSearch, type RetrieverDeps } from "./retrieval.ts";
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
    description: "获取来源文件的标题大纲与起始行号。file_id 省略时返回全部文件大纲。",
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
        neighbor_radius: { type: "integer", description: "前后各带几片，默认 1，最大 3" },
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
        const text = outline.map((o) => `${o.file} > ${o.heading || "(无标题)"} (L${o.startLine}, ${o.chunkCount} 片)`).join("\n");
        return ok(text || "无大纲。", { outline });
      }
      case "search_knowledge": {
        const query = String(args.query ?? "").trim();
        if (!query) return { content: [{ type: "text", text: "query 不能为空。" }], structuredContent: {}, isError: true };
        const topK = Math.min(Math.max(Number(args.top_k ?? 8) || 8, 1), 20);
        const locators = await hybridSearch(this.deps, this.scope, query, { topK });
        return ok(formatLocators(locators), { locators });
      }
      case "read_source": {
        const chunkId = Number(args.chunk_id);
        const radius = Math.min(Math.max(Number(args.neighbor_radius ?? 1) || 0, 0), 3);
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
}
