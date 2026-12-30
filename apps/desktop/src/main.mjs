// Electron 主进程：进程内直调 core（一库三入口的 GUI 入口）。
// Key 开发期经 safeStorage 加密落盘（Windows 上即 DPAPI）；正式版换 @napi-rs/keyring。
import { app, BrowserWindow, dialog, ipcMain, safeStorage } from "electron";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import {
  KnowledgeBase, scanNotebook, hybridSearch, createEmbedder, createReranker,
  CitationRegistry, buildGroundedMessages, buildFullReadMessages,
  estimateFullReadTokens, decideChatMode, decodeText, normalizeNewlines,
  parseCitationNumbers, streamChat, generateInsight, saveAnswerAsNote,
} from "../../../packages/core/src/index.ts";

const DEFAULT_CONFIG = {
  notebookPath: "",
  baseUrl: "https://api.siliconflow.cn/v1",
  embedModel: "Qwen/Qwen3-Embedding-0.6B",
  rerankModel: "Qwen/Qwen3-Reranker-0.6B",
  chatModel: "Qwen/Qwen3-32B",
  // 全文直读阈值（估算 token）；勾选来源不超过它就整篇进上下文，0 = 禁用
  fullReadMaxTokens: 30000,
  cloudConsent: false,
};

let win;
let kb;
let config = { ...DEFAULT_CONFIG };
let apiKey = process.env.KB_API_KEY ?? "";

function configPath() { return join(app.getPath("userData"), "config.json"); }
function dbPath() { return join(app.getPath("userData"), "kb.db"); }

function loadConfig() {
  try {
    const saved = JSON.parse(readFileSync(configPath(), "utf-8"));
    config = { ...DEFAULT_CONFIG, ...saved.config };
    if (saved.keyEncrypted && safeStorage.isEncryptionAvailable()) {
      apiKey = safeStorage.decryptString(Buffer.from(saved.keyEncrypted, "base64"));
    }
  } catch { /* 首次启动无配置 */ }
}

function saveConfig() {
  mkdirSync(app.getPath("userData"), { recursive: true });
  const keyEncrypted = apiKey && safeStorage.isEncryptionAvailable()
    ? safeStorage.encryptString(apiKey).toString("base64")
    : "";
  writeFileSync(configPath(), JSON.stringify({ config, keyEncrypted }, null, 2));
}

function notebookId() {
  return config.notebookPath ? basename(config.notebookPath) : "default";
}

function isLocalUrl(url) { return /127\.0\.0\.1|localhost/.test(url); }

function modelDeps() {
  const resolveSecret = async () => apiKey || undefined;
  const local = isLocalUrl(config.baseUrl);
  const embed = config.embedModel
    ? createEmbedder({
        id: "embed", provider: local ? "ollama" : "openai-compatible",
        baseUrl: config.baseUrl, model: config.embedModel, secretRef: "main",
        dimensions: 0, batchSize: 32, queryPrefix: "", documentPrefix: "", isLocal: local,
      }, resolveSecret)
    : undefined;
  const rerank = config.rerankModel && !local
    ? createReranker({ enabled: true, baseUrl: config.baseUrl, model: config.rerankModel, secretRef: "main" }, resolveSecret)
    : null;
  return { kb, embeddingProfileId: config.embedModel || "none", embed, rerank, isLocal: local, resolveSecret };
}

async function scanCurrent() {
  if (!config.notebookPath) throw new Error("尚未选择笔记本目录");
  const deps = modelDeps();
  kb.upsertNotebook(notebookId(), notebookId(), config.notebookPath);
  kb.setCloudIndexingConsent(notebookId(), config.cloudConsent);
  return scanNotebook({
    kb, notebookId: notebookId(), rootPath: config.notebookPath,
    embed: deps.embed, embeddingProfileId: deps.embeddingProfileId, embeddingIsLocal: deps.isLocal,
  });
}


// 双模式路由：估算勾选来源全文 token，决定全文直读还是混合检索。
// 字符数明显超阈值（按最乐观 4 字符/token 也装不下）时不读盘直接判检索；
// 文件缺失或内容已变（sha 与索引不一致）时退回检索，避免引用坐标对不上原文。
function planChatMode(scope) {
  const threshold = Number(config.fullReadMaxTokens) || 0;
  const files = kb.listFiles(scope);
  const totalChars = files.reduce((s, f) => s + f.charCount, 0);
  if (!files.length || threshold <= 0 || totalChars > threshold * 4) {
    return { mode: "retrieval", estimatedTokens: null, threshold, fullReadFiles: null };
  }
  const chunks = kb.listChunks(scope);
  const chunksByFile = new Map();
  for (const chunk of chunks) {
    const list = chunksByFile.get(chunk.file) ?? [];
    list.push(chunk);
    chunksByFile.set(chunk.file, list);
  }
  const fullReadFiles = [];
  for (const file of files) {
    let bytes;
    try {
      bytes = readFileSync(join(config.notebookPath, file.relPath));
    } catch {
      return { mode: "retrieval", estimatedTokens: null, threshold, fullReadFiles: null, reason: "来源文件读取失败" };
    }
    if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
      return { mode: "retrieval", estimatedTokens: null, threshold, fullReadFiles: null, reason: "来源文件已变更，请重新扫描" };
    }
    fullReadFiles.push({
      relPath: file.relPath,
      text: normalizeNewlines(decodeText(bytes).text),
      chunks: chunksByFile.get(file.relPath) ?? [],
    });
  }
  const estimatedTokens = estimateFullReadTokens(fullReadFiles);
  const mode = decideChatMode(estimatedTokens, threshold);
  return { mode, estimatedTokens, threshold, fullReadFiles: mode === "full-read" ? fullReadFiles : null };
}

function registerIpc() {
  ipcMain.handle("config:get", () => ({ ...config, hasKey: Boolean(apiKey), fts5: kb.assertFts5() }));
  ipcMain.handle("config:set", (_e, next) => {
    const { apiKey: newKey, ...rest } = next;
    config = { ...config, ...rest };
    if (typeof newKey === "string" && newKey) apiKey = newKey;
    saveConfig();
    return { ...config, hasKey: Boolean(apiKey) };
  });
  ipcMain.handle("notebook:pick", async () => {
    const result = await dialog.showOpenDialog(win, { properties: ["openDirectory"] });
    if (result.canceled) return null;
    config.notebookPath = result.filePaths[0];
    saveConfig();
    const scan = await scanCurrent();
    return { path: config.notebookPath, scan };
  });
  ipcMain.handle("notebook:scan", async () => scanCurrent());
  ipcMain.handle("sources:list", () => kb.listFiles({ notebookId: notebookId() }));
  ipcMain.handle("insights:generate", async () => {
    const deps = modelDeps();
    const files = kb.listFiles({ notebookId: notebookId() }).filter((f) => !f.summary && !f.isAiNote);
    let done = 0;
    for (const file of files) {
      const insight = await generateInsight(
        { baseUrl: config.baseUrl, model: config.chatModel, secretRef: "main" },
        deps.resolveSecret,
        file.relPath,
        kb.fileTextSample(file.id),
      );
      kb.setInsight(file.id, insight.summary, insight.suggestedQuestions);
      done++;
    }
    return { generated: done };
  });
  ipcMain.handle("note:save", async (_e, question, answer, citations) =>
    saveAnswerAsNote(kb, notebookId(), config.notebookPath, question, answer, citations));
  ipcMain.handle("source:read", (_e, chunkId, radius) =>
    kb.readChunk({ notebookId: notebookId() }, chunkId, radius ?? 1));
  ipcMain.handle("chat:mode", (_e, allowedFileIds) => {
    const scope = { notebookId: notebookId(), allowedFileIds: allowedFileIds?.length ? allowedFileIds : undefined };
    const plan = planChatMode(scope);
    return { mode: plan.mode, estimatedTokens: plan.estimatedTokens, threshold: plan.threshold, reason: plan.reason ?? null };
  });
  ipcMain.handle("chat:latest", () => {
    const id = kb.latestConversationId(notebookId());
    return id === null ? null : kb.getConversation(id);
  });
  ipcMain.handle("chat:new", () => {
    const id = kb.createConversation(notebookId());
    return kb.getConversation(id);
  });
  ipcMain.handle("chat:ask", async (event, question, allowedFileIds, conversationId) => {
    const deps = modelDeps();
    const scope = { notebookId: notebookId(), allowedFileIds: allowedFileIds?.length ? allowedFileIds : undefined };
    const plan = planChatMode(scope);
    const registry = new CitationRegistry();
    let citations;
    let messages;
    // 历史从库里取最近 3 轮，与渲染层状态解耦，重启后追问仍有上下文
    const existing = conversationId ? kb.getConversation(conversationId) : null;
    const history = (existing?.messages ?? []).slice(-6).map((m) => ({ role: m.role, content: m.content }));
    if (plan.mode === "full-read") {
      citations = registry.register(plan.fullReadFiles.flatMap((f) => f.chunks));
      messages = buildFullReadMessages(citations, plan.fullReadFiles, question, history);
    } else {
      const hits = await hybridSearch(deps, scope, question, { topK: 8 });
      citations = registry.register(hits);
      messages = buildGroundedMessages(citations, question, history);
    }
    const answer = await streamChat(
      { baseUrl: config.baseUrl, model: config.chatModel, secretRef: "main" },
      deps.resolveSecret,
      messages,
      (token) => event.sender.send("chat:token", token),
    );
    const citedNumbers = parseCitationNumbers(answer);
    // 持久化：只存被引用的引用快照（全文模式注册的片可能很多，全存无意义）
    const convId = existing ? existing.id : kb.createConversation(notebookId());
    const cited = citations.filter((c) => citedNumbers.includes(c.displayNo));
    kb.appendExchange(convId, question, answer, cited, plan.mode);
    return {
      answer,
      citedNumbers,
      citations: citations.map((c) => ({ displayNo: c.displayNo, locator: c.locator })),
      mode: plan.mode,
      estimatedTokens: plan.estimatedTokens,
      threshold: plan.threshold,
      reason: plan.reason ?? null,
      conversationId: convId,
    };
  });
}

app.whenReady().then(() => {
  loadConfig();
  kb = new KnowledgeBase(dbPath());
  registerIpc();
  win = new BrowserWindow({
    width: 1400, height: 900,
    webPreferences: {
      preload: join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(join(import.meta.dirname, "renderer", "index.html"));
  if (config.notebookPath && existsSync(config.notebookPath)) {
    scanCurrent().catch((err) => console.error("启动扫描失败:", err.message));
  }
});

app.on("window-all-closed", () => {
  kb?.close();
  if (process.platform !== "darwin") app.quit();
});
