// Electron 主进程：进程内直调 core（一库三入口的 GUI 入口）。
// Key 开发期经 safeStorage 加密落盘（Windows 上即 DPAPI）；正式版换 @napi-rs/keyring。
import { app, BrowserWindow, dialog, ipcMain, safeStorage } from "electron";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import {
  KnowledgeBase, scanNotebook, hybridSearch, createEmbedder, createReranker,
  CitationRegistry, buildGroundedMessages, parseCitationNumbers, streamChat,
  generateInsight, saveAnswerAsNote,
} from "../../../packages/core/src/index.ts";

const DEFAULT_CONFIG = {
  notebookPath: "",
  baseUrl: "https://api.siliconflow.cn/v1",
  embedModel: "Qwen/Qwen3-Embedding-0.6B",
  rerankModel: "Qwen/Qwen3-Reranker-0.6B",
  chatModel: "Qwen/Qwen3-32B",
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
  ipcMain.handle("chat:ask", async (event, question, allowedFileIds, history) => {
    const deps = modelDeps();
    const scope = { notebookId: notebookId(), allowedFileIds: allowedFileIds?.length ? allowedFileIds : undefined };
    const hits = await hybridSearch(deps, scope, question, { topK: 8 });
    const registry = new CitationRegistry();
    const citations = registry.register(hits);
    const messages = buildGroundedMessages(citations, question, history ?? []);
    const answer = await streamChat(
      { baseUrl: config.baseUrl, model: config.chatModel, secretRef: "main" },
      deps.resolveSecret,
      messages,
      (token) => event.sender.send("chat:token", token),
    );
    return {
      answer,
      citedNumbers: parseCitationNumbers(answer),
      citations: citations.map((c) => ({ displayNo: c.displayNo, locator: c.locator })),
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
