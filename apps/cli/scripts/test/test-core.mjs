// 核心引擎离线测试：假嵌入（bigram 哈希向量），不联网、不花钱。
// 运行: node apps/cli/scripts/test/test-core.mjs
import assert from "node:assert";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KnowledgeBase, scanNotebook, KnowledgeTools, chunkText, tokenize,
  CitationRegistry, estimateTokens, estimateFullReadTokens, decideChatMode,
  buildFullReadMessages, parseCitationNumbers, hybridSearch,
} from "../../../../packages/core/src/index.ts";

const DIM = 256;
async function fakeEmbed(texts) {
  return texts.map((text) => {
    const vec = new Float32Array(DIM);
    for (const tok of tokenize(text)) {
      let h = 0;
      for (const ch of tok) h = (h * 31 + ch.codePointAt(0)) >>> 0;
      vec[h % DIM] += 1;
    }
    return vec;
  });
}

const root = mkdtempSync(join(tmpdir(), "kb-corpus-"));
writeFileSync(join(root, "架构.md"), "# 架构\n\n## 混合检索\n\n混合检索由向量召回与 BM25 关键词检索两路组成，融合后用重排模型精排。\n\n## 存储\n\n知识库使用单个 SQLite 文件，FTS5 加中文 bigram 预分词。\n");
writeFileSync(join(root, "生活.txt"), "红烧肉小火慢炖四十分钟，冰糖炒糖色是关键。\n\n京都旅行建议住四条河原町。\n");
// GBK 编码文件（"本地知识库" 的 GBK 字节）
writeFileSync(join(root, "旧笔记.txt"), Buffer.from([0xb1, 0xbe, 0xb5, 0xd8, 0xd6, 0xaa, 0xca, 0xb6, 0xbf, 0xe2, 0x0a]));
writeFileSync(join(root, "秘密.md"), "# 秘密\n\n这份文件被 .kbignore 排除，不应进入索引。\n");
writeFileSync(join(root, ".kbignore"), "秘密.md\n");
mkdirSync(join(root, "子目录"));
writeFileSync(join(root, "子目录", "深层.md"), "# 深层\n\n子目录里的文件也应被扫描，讲的是引用快照与哈希校验。\n");

const kb = new KnowledgeBase(":memory:");
assert.equal(kb.assertFts5(), true, "FTS5 必须可用");
kb.upsertNotebook("nb1", "测试库", root);

// 云端 embedding 未同意 -> 拒绝
await assert.rejects(
  scanNotebook({ kb, notebookId: "nb1", rootPath: root, embed: fakeEmbed, embeddingProfileId: "fake", embeddingIsLocal: false }),
  /显式同意/,
  "未同意时必须拒绝云端索引",
);
kb.setCloudIndexingConsent("nb1", true);

const progressEvents = [];
const result = await scanNotebook({
  kb, notebookId: "nb1", rootPath: root, embed: fakeEmbed, embeddingProfileId: "fake", embeddingIsLocal: false,
  onProgress: (p) => progressEvents.push(p),
});
assert.ok(progressEvents.length > 0, "扫描必须上报进度");
assert.equal(progressEvents[0].phase, "walking");
assert.equal(progressEvents.at(-1).phase, "done");
assert.equal(progressEvents.at(-1).doneFiles, progressEvents.at(-1).totalFiles);
assert.ok(progressEvents.some((p) => p.phase === "embedding" && p.currentFile), "embedding 阶段须带当前文件名");
assert.equal(result.indexed.length, 4, `应索引 4 个文件，实际 ${result.indexed}`);
assert.equal(result.skipped.length, 1, ".kbignore 应排除 1 个文件");
assert.ok(result.embeddedChunks >= 4, "应嵌入全部切片");

// 增量：再扫一次全部 unchanged
const again = await scanNotebook({ kb, notebookId: "nb1", rootPath: root, embed: fakeEmbed, embeddingProfileId: "fake", embeddingIsLocal: false });
assert.equal(again.indexed.length, 0, "哈希未变不应重索引");
assert.equal(again.unchanged.length, 4);

// chunker 行号与标题路径
const chunks = chunkText("# 一级\n\n段落甲。\n\n## 二级\n\n段落乙。\n");
assert.equal(chunks[0].heading, "一级");
assert.equal(chunks[1].heading, "一级 > 二级");
assert.equal(chunks[1].startLine, 7);

const tools = new KnowledgeTools(
  { kb, embeddingProfileId: "fake", embed: fakeEmbed, rerank: null },
  { notebookId: "nb1" },
);

const sources = await tools.call("list_sources", {});
assert.ok(sources.content[0].text.includes("架构.md"));
assert.ok(!sources.content[0].text.includes("秘密.md"), "被忽略文件不应出现在来源列表");

const outline = await tools.call("get_outline", {});
assert.ok(outline.content[0].text.includes("混合检索"));

const search = await tools.call("search_knowledge", { query: "混合检索怎么融合重排", top_k: 3 });
assert.ok(search.structuredContent.locators.length > 0, "检索应有结果");
assert.equal(search.structuredContent.locators[0].file, "架构.md", "第一名应是架构.md");
assert.ok(search.structuredContent.locators[0].startLine >= 1);
assert.ok(search.structuredContent.locators[0].fileSha256.length === 64);

const gbkSearch = await tools.call("search_knowledge", { query: "本地知识库", top_k: 3 });
assert.ok(gbkSearch.structuredContent.locators.some((l) => l.file === "旧笔记.txt"), "GBK 文件应可被检索");

const topId = search.structuredContent.locators[0].chunkId;
const read = await tools.call("read_source", { chunk_id: topId, neighbor_radius: 1 });
assert.ok(read.structuredContent.locators.length >= 1);

// scope 隔离：只允许生活.txt 时，架构内容不可见
const files = kb.listFiles({ notebookId: "nb1" });
const lifeId = files.find((f) => f.relPath === "生活.txt").id;
const scopedTools = new KnowledgeTools(
  { kb, embeddingProfileId: "fake", embed: fakeEmbed, rerank: null },
  { notebookId: "nb1", allowedFileIds: [lifeId] },
);
const scopedSearch = await scopedTools.call("search_knowledge", { query: "混合检索 SQLite", top_k: 5 });
assert.ok(scopedSearch.structuredContent.locators.every((l) => l.file === "生活.txt"), "scope 外文件不得出现");
const scopedRead = await scopedTools.call("read_source", { chunk_id: topId });
assert.equal(scopedRead.isError, true, "scope 外 chunk 读取必须拒绝");


// ---- 全文直读双模式路由 ----
// 估算保守性：中文 1 字≈1 token，英文约 3 字符/token（均高于真实值）
assert.equal(estimateTokens("本地知识库"), 5);
assert.ok(estimateTokens("hello world this is plain text") >= 8);

// 阈值两侧：等于上限走全文，超 1 走检索，0 禁用
assert.equal(decideChatMode(30000, 30000), "full-read");
assert.equal(decideChatMode(30001, 30000), "retrieval");
assert.equal(decideChatMode(10, 0), "retrieval");

// 全文拼装：段首引用号、逐行 L 标记、标题/空行间隙不丢行
const archChunks = kb.listChunks({ notebookId: "nb1" }).filter((c) => c.file === "架构.md");
assert.ok(archChunks.length >= 2, "架构.md 应有多个切片");
const archText = "# 架构\n\n## 混合检索\n\n混合检索由向量召回与 BM25 关键词检索两路组成，融合后用重排模型精排。\n\n## 存储\n\n知识库使用单个 SQLite 文件，FTS5 加中文 bigram 预分词。\n";
const fullReadFiles = [{ relPath: "架构.md", text: archText, chunks: archChunks }];
const registry = new CitationRegistry();
const fullCitations = registry.register(archChunks);
const fullMsgs = buildFullReadMessages(fullCitations, fullReadFiles, "混合检索怎么组成？");
const fullBody = fullMsgs[fullMsgs.length - 1].content;
assert.ok(fullBody.includes("[1] 文件: 架构.md"), "段首应有引用编号");
assert.ok(fullBody.includes("L1 # 架构"), "标题行应带行号标记并入首段");
assert.ok(fullBody.includes("L5 混合检索由向量召回"), "正文行号应与原文一致");
assert.ok(fullBody.includes("问题：混合检索怎么组成？"));
const est = estimateFullReadTokens(fullReadFiles);
assert.ok(est > estimateTokens(archText), "估算应含行号/段头开销");
assert.equal(decideChatMode(est, est), "full-read", "小文件在阈值内走全文");
assert.equal(decideChatMode(est, est - 1), "retrieval", "超阈值走检索");

// ---- 对话持久化：落库 -> 关库重开 -> 读回引用快照 ----
const dbFile = join(root, "persist-test.db");
const kb2 = new KnowledgeBase(dbFile);
kb2.upsertNotebook("nb1", "测试库", root);
const convId = kb2.createConversation("nb1");
const citedLocator = search.structuredContent.locators[0];
kb2.appendExchange(convId, "混合检索怎么融合？", "向量与 BM25 两路融合后重排[1]。", [{ displayNo: 1, locator: citedLocator }], "full-read");
kb2.appendExchange(convId, "存储用什么？", "单个 SQLite 文件[1]。", [{ displayNo: 1, locator: citedLocator }], "retrieval");
const conv2Id = kb2.createConversation("nb1");
assert.notEqual(conv2Id, convId, "新建对话应是独立会话");
assert.equal(kb2.latestConversationId("nb1"), conv2Id);
kb2.close();

const kb3 = new KnowledgeBase(dbFile);
const restored = kb3.getConversation(convId);
assert.equal(restored.messages.length, 4, "两轮问答应全部恢复");
assert.equal(restored.messages[0].role, "user");
assert.equal(restored.messages[1].mode, "full-read");
assert.equal(restored.messages[3].mode, "retrieval");
assert.equal(restored.title, "混合检索怎么融合？", "标题取首问");
const snap = restored.messages[1].citations[0];
assert.equal(snap.displayNo, 1);
assert.equal(snap.locator.file, "架构.md");
assert.equal(snap.locator.fileSha256, citedLocator.fileSha256);
assert.equal(snap.locator.startLine, citedLocator.startLine);
assert.ok(snap.locator.text.includes("混合检索"), "引用快照应含原文片段");
assert.equal(kb3.getConversation(conv2Id).messages.length, 0, "新对话为空");
assert.equal(kb3.listConversations("nb1").length, 2);
kb3.close();

// ---- 回归测试（FIX-PLAN Phase 4） ----
// 1. 跳级标题不拼出前导 ">"
const skipHeadingChunks = chunkText("## 子标题\n内容");
assert.equal(skipHeadingChunks[0].heading, "子标题", "跳级标题不应有前导 >");

// 2. 超长单行（2500 字符无换行）硬切后 buildFullReadMessages 每段正文均非空
const longLine = "长".repeat(2500);
const longChunks = chunkText(longLine);
assert.ok(longChunks.length >= 2, "超长单行应被硬切为多片");
const longLocators = longChunks.map((c, idx) => ({
  chunkId: 9000 + idx,
  notebookId: "nb1",
  file: "长行.txt",
  fileSha256: "0".repeat(64),
  heading: c.heading,
  startLine: c.startLine,
  endLine: c.endLine,
  text: c.text,
}));
const longReg = new CitationRegistry();
const longCites = longReg.register(longLocators);
const longMsgs = buildFullReadMessages(longCites, [{ relPath: "长行.txt", text: longLine, chunks: longLocators }], "内容是什么？");
const longPrompt = longMsgs[longMsgs.length - 1].content;
for (let i = 1; i <= longLocators.length; i++) {
  const segMatch = longPrompt.match(new RegExp(`\\[${i}\\] 文件: 长行\\.txt[^\\n]*\\n([^\\n]+)`));
  assert.ok(segMatch && segMatch[1].trim().length > 0, `超长单行第 [${i}] 段正文不应为空`);
}

// 3. parseCitationNumbers 支持逗号分隔、忽略裸 [N]、过滤越界编号
assert.deepEqual(
  parseCitationNumbers("见 [1, 2] 和 [N]3 及 [N] 和 [99]", 5),
  [1, 2, 3],
  "parseCitationNumbers 应返回 [1, 2, 3]",
);

// 4. hybridSearch 返回的多条同文件切片严格按 startLine 升序排列
const orderedHits = await hybridSearch(
  { kb, embeddingProfileId: "fake", embed: fakeEmbed, rerank: null },
  { notebookId: "nb1" },
  "混合检索 SQLite",
  { topK: 8, neighborRadius: 1 },
);
const archOrdered = orderedHits.filter((h) => h.file === "架构.md");
for (let i = 1; i < archOrdered.length; i++) {
  assert.ok(archOrdered[i].startLine >= archOrdered[i - 1].startLine, "同文件切片应按 startLine 升序");
}

// 5. allowedFileIds: [] 返回空数组；更新已存在文件后 summary 重置为 null
assert.deepEqual(kb.listFiles({ notebookId: "nb1", allowedFileIds: [] }), [], "空 allowedFileIds 必须返回 []");
const archFile = kb.listFiles({ notebookId: "nb1" }).find((f) => f.relPath === "架构.md");
kb.setInsight(archFile.id, "旧摘要", ["旧问题"]);
assert.equal(kb.listFiles({ notebookId: "nb1" }).find((f) => f.id === archFile.id).summary, "旧摘要");
kb.indexFile("nb1", "架构.md", "new-sha-for-reset-test", "utf-8", chunkText("# 新架构\n\n更新内容。\n"));
assert.equal(kb.listFiles({ notebookId: "nb1" }).find((f) => f.id === archFile.id).summary, null, "更新文件后旧摘要必须清空");

// 6. 旧笔记本路径兼容复用 + 同名不同目录防 UNIQUE 冲突
assert.equal(kb.findNotebookIdByRootPath(`${root.toUpperCase()}/`), "nb1", "findNotebookIdByRootPath 应忽略大小写与尾部斜杠");
assert.equal(kb.findNotebookIdByRootPath("/nonexistent/path"), null, "未知路径应返回 null");
kb.upsertNotebook("abc123def456", "测试库", `${root}-other`);
const allNbs = kb.listNotebooks();
const otherNb = allNbs.find((n) => n.id === "abc123def456");
assert.ok(otherNb, "同名不同 id 笔记本应成功写入且不撞 UNIQUE");
assert.notEqual(otherNb.name, "测试库", "重名时应自动追加区分后缀");

// 7. 哈希未变但缺失向量时，重新扫描应自动补算缺失向量
const backfillKb = new KnowledgeBase(":memory:");
backfillKb.upsertNotebook("bf", "补算测试", root);
backfillKb.setCloudIndexingConsent("bf", true);
const firstScan = await scanNotebook({ kb: backfillKb, notebookId: "bf", rootPath: root });
assert.equal(firstScan.embeddedChunks, 0, "首次无 embed 扫描不应生成向量");
assert.ok(firstScan.indexed.length > 0, "首次扫描应建立切片");
const secondScan = await scanNotebook({
  kb: backfillKb, notebookId: "bf", rootPath: root, embed: fakeEmbed, embeddingProfileId: "fake-bf", embeddingIsLocal: true,
});
assert.ok(secondScan.embeddedChunks > 0, "哈希未变但缺向量时，重新扫描应自动补算向量");
const thirdScan = await scanNotebook({
  kb: backfillKb, notebookId: "bf", rootPath: root, embed: fakeEmbed, embeddingProfileId: "fake-bf", embeddingIsLocal: true,
});
assert.equal(thirdScan.embeddedChunks, 0, "向量补齐后再次扫描应跳过");
backfillKb.close();

kb.close();
console.log("全部测试通过: FTS5 / 同意门禁 / .kbignore / GBK / 增量 / chunker 行号 / 4 工具 / scope 隔离 / 双模式路由 / 全文拼装 / 对话持久化 / 回归用例");
