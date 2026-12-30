#!/usr/bin/env node
// kb CLI：scan 建索引 / search 调试检索 / --mcp stdio 服务（notebook 启动锁死）。
// 模型配置走环境变量（开发期）；正式版 Key 进 Windows 凭据管理器，配置只存 secretRef。
//   KB_DB=./kb.db
//   KB_EMBED_BASE_URL=https://api.siliconflow.cn/v1  KB_EMBED_MODEL=Qwen/Qwen3-Embedding-0.6B
//   KB_RERANK_MODEL=Qwen/Qwen3-Reranker-0.6B         KB_API_KEY_ENV=SILICONFLOW_API_KEY
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  KnowledgeBase, scanNotebook, KnowledgeTools,
  createEmbedder, createReranker, hybridSearch,
} from "../../../packages/core/src/index.ts";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};

const dbPath = process.env.KB_DB ?? "./kb.db";
const notebookName = flag("--notebook", "default");
const notebookId = notebookName;

function modelDeps(kb) {
  const baseUrl = process.env.KB_EMBED_BASE_URL;
  const model = process.env.KB_EMBED_MODEL;
  const keyEnv = process.env.KB_API_KEY_ENV ?? "KB_API_KEY";
  const resolveSecret = async () => process.env[keyEnv];
  const isLocal = baseUrl ? /127\.0\.0\.1|localhost/.test(baseUrl) : true;
  const embed = baseUrl && model
    ? createEmbedder({
        id: "embed", provider: isLocal ? "ollama" : "openai-compatible",
        baseUrl, model, secretRef: "env", dimensions: 0, batchSize: 32,
        queryPrefix: process.env.KB_EMBED_QUERY_PREFIX ?? "", documentPrefix: "", isLocal,
      }, resolveSecret)
    : undefined;
  const rerankModel = process.env.KB_RERANK_MODEL;
  const rerank = baseUrl && rerankModel && !isLocal
    ? createReranker({ enabled: true, baseUrl, model: rerankModel, secretRef: "env" }, resolveSecret)
    : null;
  return { kb, embeddingProfileId: model ?? "none", embed, rerank, isLocal };
}

async function main() {
  const kb = new KnowledgeBase(dbPath);
  if (!kb.assertFts5()) {
    console.error("警告: 当前 Node 的 SQLite 未编译 ENABLE_FTS5，关键词检索不可用。需要 Node 24 LTS 线。");
  }
  const deps = modelDeps(kb);
  const scope = { notebookId };

  if (args[0] === "scan") {
    const rootPath = args[1];
    if (!rootPath) throw new Error("用法: kb scan <目录> --notebook <名称> [--allow-cloud]");
    kb.upsertNotebook(notebookId, notebookName, rootPath);
    if (args.includes("--allow-cloud")) kb.setCloudIndexingConsent(notebookId, true);
    const result = await scanNotebook({
      kb, notebookId, rootPath,
      embed: deps.embed, embeddingProfileId: deps.embeddingProfileId, embeddingIsLocal: deps.isLocal,
    });
    console.log(JSON.stringify(result, null, 2));
  } else if (args[0] === "search") {
    const query = args.slice(1).filter((a) => !a.startsWith("--")).join(" ");
    const hits = await hybridSearch(deps, scope, query, { topK: 8 });
    for (const h of hits) {
      console.log(`[chunk_id=${h.chunkId}] ${h.file}${h.heading ? " > " + h.heading : ""} L${h.startLine}-L${h.endLine} score=${h.score?.toFixed(4) ?? "-"}`);
      console.log(h.text.slice(0, 200) + "\n");
    }
    if (!hits.length) console.log("未找到相关片段。");
  } else if (args.includes("--mcp")) {
    await serveMcp(new KnowledgeTools(deps, scope)); // 传输关闭后才返回
  } else {
    console.log("用法:\n  kb scan <目录> --notebook <名称> [--allow-cloud]\n  kb search <问题> --notebook <名称>\n  kb --mcp --notebook <名称>");
  }
  kb.close();
}

// MCP stdio 服务：传输层用官方 SDK（握手/版本协商/校验/错误格式由 SDK 负责），
// 工具逻辑在 core 的 KnowledgeTools，scope 构造时锁死，参数不接受 scope。
async function serveMcp(tools) {
  const server = new McpServer({ name: "plainbase", version: "0.1.0" });
  const run = (name) => async (args) => tools.call(name, args ?? {});
  server.registerTool("list_sources", {
    description: "列出当前知识库中可检索的来源文件（相对路径、字符数、是否 AI 笔记、摘要）。",
    inputSchema: {},
  }, run("list_sources"));
  server.registerTool("get_outline", {
    description: "获取来源文件的标题大纲与起始行号。file_id 省略时返回全部文件大纲。",
    inputSchema: { file_id: z.number().int().optional().describe("list_sources 返回的文件 id") },
  }, run("get_outline"));
  server.registerTool("search_knowledge", {
    description: "在当前知识库中混合检索（向量+关键词+重排），返回带文件、标题、行号与原文的片段定位对象。引用时使用片段的定位信息，不要自创来源。",
    inputSchema: {
      query: z.string().describe("检索问题或关键词"),
      top_k: z.number().int().optional().describe("返回片段数，默认 8，最大 20"),
    },
  }, run("search_knowledge"));
  server.registerTool("read_source", {
    description: "按 chunk_id 读取片段原文，可带前后相邻片段扩展上下文。",
    inputSchema: {
      chunk_id: z.number().int(),
      neighbor_radius: z.number().int().optional().describe("前后各带几片，默认 1，最大 3"),
    },
  }, run("read_source"));
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise((resolve) => { transport.onclose = resolve; });
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
