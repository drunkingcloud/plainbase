// Spike 1：编码探测 + 中文 bigram FTS5 召回（零依赖，node:sqlite）
// 用法：node spike1-encoding-fts.mjs [语料目录]  不传则用内置合成样本
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, extname } from "node:path";
import { decodeText, normalizeNewlines, toFtsText, toFtsQuery } from "../../../../packages/core/src/index.ts";

const db = new DatabaseSync(":memory:");
const opts = db.prepare("PRAGMA compile_options").all().map((r) => Object.values(r)[0]);
console.log("node", process.version, "| ENABLE_FTS5:", opts.includes("ENABLE_FTS5"));
db.exec("CREATE VIRTUAL TABLE chunks_fts USING fts5(chunk_id UNINDEXED, bigram_text, tokenize='unicode61')");

let docs = [];
const dir = process.argv[2];
if (dir) {
  const walk = (d) => readdirSync(d).flatMap((n) => {
    const p = join(d, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
  for (const p of walk(dir).filter((p) => [".md", ".txt"].includes(extname(p).toLowerCase()))) {
    const { text, encoding } = decodeText(readFileSync(p));
    docs.push({ file: p, encoding, text: normalizeNewlines(text) });
  }
} else {
  // 合成样本：含一段真实 GBK 字节（“本地知识库架构设计与重排策略”）
  const gbk = Buffer.from("b1beb5d8d6aacab6bfe2bcdcb9b9c9e8bcc6d3ebd6d8c5c5b2dfc2d4", "hex");
  const decoded = decodeText(gbk);
  console.log("GBK 解码:", decoded.encoding, "->", decoded.text);
  docs = [
    { file: "架构.md", encoding: "utf-8", text: "本地知识库采用混合检索：向量召回加 BM25 关键词检索，再用重排模型精排。引用必须带行号坐标。" },
    { file: "模型配置.md", encoding: "utf-8", text: "硅基流动提供 bge-m3 嵌入与 bge-reranker-v2-m3 重排；Ollama 本地没有原生重排端点。" },
    { file: "排障.txt", encoding: decoded.encoding, text: decoded.text + "。Windows 下老文本常为 GBK 编码，导入需自动探测。" },
    { file: "烹饪.md", encoding: "utf-8", text: "红烧肉的做法：五花肉切块，冰糖炒糖色，小火慢炖四十分钟。" },
  ];
}

const ins = db.prepare("INSERT INTO chunks_fts(chunk_id, bigram_text) VALUES (?, ?)");
docs.forEach((d, i) => ins.run(i, toFtsText(d.text)));
console.log(`索引文档: ${docs.length}，编码分布:`, [...new Set(docs.map((d) => d.encoding))].join(", "));

const queries = dir ? ["架构", "重排", "引用"] : ["混合检索", "重排", "GBK 编码", "bge-m3", "红烧肉", "量子计算"];
for (const q of queries) {
  const rows = db.prepare(
    "SELECT chunk_id, bm25(chunks_fts) AS score FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY score LIMIT 3",
  ).all(toFtsQuery(q));
  console.log(`查询「${q}」->`, rows.length ? rows.map((r) => `${docs[r.chunk_id].file}(${r.score.toFixed(2)})`).join(", ") : "无命中");
}
