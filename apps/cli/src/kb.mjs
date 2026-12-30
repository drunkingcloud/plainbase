#!/usr/bin/env node
// kb CLI：scan 建索引 / search 调试检索 / --mcp stdio 服务（notebook 启动锁死）。
// 模型配置走环境变量（开发期）；正式版 Key 进 Windows 凭据管理器，配置只存 secretRef。
//   KB_DB=./kb.db
//   KB_EMBED_BASE_URL=https://api.siliconflow.cn/v1  KB_EMBED_MODEL=Qwen/Qwen3-Embedding-0.6B
//   KB_RERANK_MODEL=Qwen/Qwen3-Reranker-0.6B         KB_API_KEY_ENV=SILICONFLOW_API_KEY
import { createInterface } from "node:readline";
import {
  KnowledgeBase, scanNotebook, KnowledgeTools, TOOL_DEFINITIONS,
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
    await serveMcp(new KnowledgeTools(deps, scope));
  } else {
    console.log("用法:\n  kb scan <目录> --notebook <名称> [--allow-cloud]\n  kb search <问题> --notebook <名称>\n  kb --mcp --notebook <名称>");
  }
  kb.close();
}

// 最小 MCP stdio 服务（JSON-RPC 2.0，逐行）：initialize / tools/list / tools/call / ping。
// 正式版可换官方 SDK，工具逻辑在 core 里与传输层解耦，替换成本只在这一层。
async function serveMcp(tools) {
  const rl = createInterface({ input: process.stdin });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id === undefined) continue; // notification
    try {
      let result;
      if (msg.method === "initialize") {
        result = {
          protocolVersion: msg.params?.protocolVersion ?? "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "local-kb", version: "0.1.0" },
        };
      } else if (msg.method === "tools/list") {
        result = { tools: TOOL_DEFINITIONS };
      } else if (msg.method === "tools/call") {
        result = await tools.call(msg.params.name, msg.params.arguments ?? {});
      } else if (msg.method === "ping") {
        result = {};
      } else {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
        continue;
      }
      send({ jsonrpc: "2.0", id: msg.id, result });
    } catch (err) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err?.message ?? err) } });
    }
  }
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
