// Electron 主进程：进程内直调 core（一库三入口的 GUI 入口）。
// API Key 优先存系统凭据管理器（@napi-rs/keyring），不可用时回退 safeStorage 加密落盘。
import { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, shell } from "electron";
import updaterPkg from "electron-updater";
import {
  readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync,
  copyFileSync, unlinkSync, rmSync, statSync, readdirSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { basename, extname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createSecretStore, loadKeyringEntry } from "./secret-store.mjs";
import { createUpdater } from "./updater.mjs";
import { createLiveBridge } from "./bridge.mjs";

// core 定位：开发期用仓库内 packages/core；打包后 core 经 extraResources 放在 resources/core。
// .ts 靠 Node 24 type stripping 直接运行（core 只用 erasable 语法）。
const coreEntry = app.isPackaged
  ? join(process.resourcesPath, "core", "src", "index.ts")
  : join(import.meta.dirname, "../../../packages/core/src/index.ts");
const {
  KnowledgeBase, scanNotebook, hybridSearch, createEmbedder, createReranker,
  CitationRegistry, buildGroundedMessages, buildFullReadMessages,
  estimateFullReadTokens, decideChatMode, decodeText, normalizeNewlines,
  parseCitationNumbers, streamChat, generateInsight, saveAnswerAsNote,
  KnowledgeTools, runAgenticChat, generateSectionSummaries,
  parseAliasGroups, formatAliasGroups,
} = await import(pathToFileURL(coreEntry).href);

const DEFAULT_CONFIG = {
  activeNotebookId: "",
  notebookPath: "",
  baseUrl: "https://api.siliconflow.cn/v1",
  embedModel: "Qwen/Qwen3-Embedding-0.6B",
  rerankModel: "Qwen/Qwen3-Reranker-0.6B",
  chatModel: "Qwen/Qwen3-32B",
  // 全文直读阈值（估算 token）；勾选来源不超过它就整篇进上下文，0 = 禁用
  fullReadMaxTokens: 30000,
  cloudConsent: false,
  autoCheckUpdates: true,
};

let win;
let kb;
let updater;
let bridge;
const runtimeLogs = [];
const pendingBridgeCalls = new Map();
let bridgeSeq = 0;

function pushRuntimeLog(level, source, message) {
  runtimeLogs.push({ ts: new Date().toISOString(), level, source, message: String(message ?? "") });
  if (runtimeLogs.length > 200) runtimeLogs.shift();
}

function callRenderer(action, payload = {}) {
  if (!win || win.isDestroyed()) return Promise.reject(new Error("桌面端窗口不可用"));
  const callId = `b_${++bridgeSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingBridgeCalls.delete(callId);
      reject(new Error(`渲染层响应超时: ${action}`));
    }, 5000);
    pendingBridgeCalls.set(callId, { resolve, reject, timer });
    win.webContents.send("bridge:command", { callId, action, payload });
  });
}
let config = { ...DEFAULT_CONFIG };
let apiKey = process.env.KB_API_KEY ?? "";
const secretStore = createSecretStore({ keyringEntry: loadKeyringEntry(), safeStorage });
// 旧版 safeStorage 密文（base64）；keyring 可用时迁移后清空，仅回退模式保留
let legacyKeyEncrypted = "";

function configPath() { return join(app.getPath("userData"), "config.json"); }
function logPath() { return join(app.getPath("userData"), "plainotebooklm.log"); }
// 错误落盘：界面只显示摘要，完整堆栈进日志，用户可把日志发给开发者排查。
function logError(context, err) {
  const detail = err?.stack ?? err;
  const line = `[${new Date().toISOString()}] ${context}: ${detail}\n`;
  pushRuntimeLog("error", "main", `${context}: ${detail}`);
  try { appendFileSync(logPath(), line); } catch { /* 日志写失败不掩盖原错误 */ }
  console.error(context, err);
}
function dbPath() { return join(app.getPath("userData"), "kb.db"); }

function loadConfig() {
  let saved = null;
  try {
    saved = JSON.parse(readFileSync(configPath(), "utf-8"));
    config = { ...DEFAULT_CONFIG, ...saved.config };
  } catch { /* 首次启动无配置 */ }
  legacyKeyEncrypted = saved?.keyEncrypted ?? "";
  if (apiKey) { // 环境变量优先（开发期），不触碰已存凭据
    secretStore.markEnv();
    return;
  }
  const loaded = secretStore.load(legacyKeyEncrypted);
  apiKey = loaded.apiKey;
  if (loaded.legacyEncrypted !== legacyKeyEncrypted) {
    legacyKeyEncrypted = loaded.legacyEncrypted;
    saveConfig(); // 迁移到凭据管理器后清掉 config 里的旧密文
  }
  console.info(`[secret-store] 后端=${secretStore.backend}，${secretStore.note}`);
}

function saveConfig() {
  mkdirSync(app.getPath("userData"), { recursive: true });
  // config.json 只存非敏感配置；keyEncrypted 仅在 safeStorage 回退模式下非空（密文）
  writeFileSync(configPath(), JSON.stringify({ config, keyEncrypted: legacyKeyEncrypted }, null, 2));
}

const activeChats = new Map();

function managedNotebooksDir() {
  return join(app.getPath("userData"), "notebooks");
}

function isManagedPath(targetPath) {
  if (!targetPath) return false;
  const base = resolve(managedNotebooksDir()).toLowerCase();
  const target = resolve(targetPath).toLowerCase();
  return target.startsWith(base + sep);
}

function notebookId() {
  if (config.activeNotebookId && kb?.getNotebook?.(config.activeNotebookId)) {
    return config.activeNotebookId;
  }
  if (config.notebookPath) {
    const normalized = resolve(config.notebookPath);
    const existing = kb?.findNotebookIdByRootPath?.(normalized);
    if (existing) return existing;
    return createHash("sha256").update(normalized.toLowerCase()).digest("hex").slice(0, 12);
  }
  const list = kb?.listNotebooks?.() ?? [];
  if (list.length > 0) return list[0].id;
  return "default";
}

function activeNotebookPath() {
  const nb = kb?.getNotebook?.(notebookId());
  return nb?.rootPath || config.notebookPath || "";
}

function notebookName() {
  const nb = kb?.getNotebook?.(notebookId());
  if (nb?.name) return nb.name;
  const root = activeNotebookPath();
  return root ? basename(root) : "default";
}

function ensureManagedNotebook(name = "默认笔记本") {
  const id = `nb-${randomBytes(4).toString("hex")}`;
  const dir = join(managedNotebooksDir(), id);
  mkdirSync(dir, { recursive: true });
  kb.upsertNotebook(id, name.trim() || "新笔记本", dir);
  kb.setCloudIndexingConsent(id, config.cloudConsent);
  config.activeNotebookId = id;
  config.notebookPath = dir;
  saveConfig();
  return { id, name: kb.getNotebook(id)?.name ?? name, rootPath: dir, managed: true };
}

function collectTextFiles(inputPaths) {
  const supported = new Set([".txt", ".md"]);
  const files = [];
  const skipped = [];
  const walk = (p) => {
    let st;
    try { st = statSync(p); } catch { skipped.push({ path: p, reason: "路径不存在" }); return; }
    if (st.isDirectory()) {
      for (const entry of readdirSync(p, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        walk(join(p, entry.name));
      }
      return;
    }
    if (!st.isFile()) return;
    if (supported.has(extname(p).toLowerCase())) {
      files.push(p);
    } else {
      skipped.push({ path: basename(p), reason: "仅支持 .txt / .md" });
    }
  };
  for (const p of inputPaths ?? []) {
    if (typeof p === "string" && p.trim()) walk(p.trim());
  }
  return { files, skipped };
}

function uniqueDestPath(dir, filename) {
  const ext = extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  let candidate = join(dir, filename);
  let idx = 2;
  while (existsSync(candidate)) {
    candidate = join(dir, `${stem} (${idx++})${ext}`);
  }
  return candidate;
}

async function importPathsToActiveNotebook(inputPaths) {
  const { files, skipped } = collectTextFiles(inputPaths);
  if (!files.length) {
    return { imported: [], skipped, scan: null };
  }
  let targetDir = activeNotebookPath();
  if (!targetDir || !kb.getNotebook(notebookId())) {
    const created = ensureManagedNotebook("默认笔记本");
    targetDir = created.rootPath;
  }
  mkdirSync(targetDir, { recursive: true });
  const resolvedTarget = resolve(targetDir).toLowerCase();
  const imported = [];
  for (const src of files) {
    const resolvedSrc = resolve(src);
    if (resolvedSrc.toLowerCase().startsWith(resolvedTarget + sep)) {
      imported.push(basename(src));
      continue;
    }
    const dest = uniqueDestPath(targetDir, basename(src));
    copyFileSync(resolvedSrc, dest);
    imported.push(basename(dest));
  }
  const scan = await scanCurrent();
  return { imported, skipped, scan };
}

function isLocalUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function assertCloudConsent() {
  if (!isLocalUrl(config.baseUrl) && !config.cloudConsent) {
    throw new Error("当前使用云端 API，请先在「模型设置」中勾选同意将笔记内容发送至云端接口。");
  }
}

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
  const rootPath = activeNotebookPath();
  if (!rootPath) throw new Error("尚未选择或创建笔记本");
  const deps = modelDeps();
  const id = notebookId();
  kb.upsertNotebook(id, notebookName(), rootPath);
  kb.setCloudIndexingConsent(id, config.cloudConsent);
  try {
    return await scanNotebook({
      kb, notebookId: id, rootPath,
      embed: deps.embed, embeddingProfileId: deps.embeddingProfileId, embeddingIsLocal: deps.isLocal,
      onProgress: (progress) => win?.webContents.send("scan:progress", progress),
    });
  } catch (err) {
    logError("扫描/索引失败", err);
    throw new Error(`${err.message ?? err}（详细日志：${logPath()}）`);
  }
}


// 双模式路由：估算勾选来源全文 token，决定全文直读还是混合检索。
// 字符数明显超阈值（按最乐观 4 字符/token 也装不下）时不读盘直接判检索；
// 文件缺失或内容已变（sha 与索引不一致）时退回检索，避免引用坐标对不上原文。
function planChatMode(scope) {
  const threshold = Number(config.fullReadMaxTokens) || 0;
  const files = kb.listFiles(scope);
  const totalChars = files.reduce((s, f) => s + f.charCount, 0);
  if (!files.length || threshold <= 0 || totalChars > threshold * 4) {
    return { mode: "agentic", estimatedTokens: null, threshold, fullReadFiles: null };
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
      bytes = readFileSync(join(activeNotebookPath(), file.relPath));
    } catch {
      return { mode: "agentic", estimatedTokens: null, threshold, fullReadFiles: null, reason: "来源文件读取失败" };
    }
    if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
      return { mode: "agentic", estimatedTokens: null, threshold, fullReadFiles: null, reason: "来源文件已变更，请重新扫描" };
    }
    fullReadFiles.push({
      relPath: file.relPath,
      text: normalizeNewlines(decodeText(bytes).text),
      chunks: chunksByFile.get(file.relPath) ?? [],
    });
  }
  const estimatedTokens = estimateFullReadTokens(fullReadFiles);
  const mode = decideChatMode(estimatedTokens, threshold) === "full-read" ? "full-read" : "agentic";
  return { mode, estimatedTokens, threshold, fullReadFiles: mode === "full-read" ? fullReadFiles : null };
}

function registerIpc() {
  const configView = () => {
    const id = notebookId();
    const rootPath = activeNotebookPath();
    return {
      ...config,
      activeNotebookId: id,
      notebookPath: rootPath,
      activeNotebookManaged: isManagedPath(rootPath),
      hasKey: Boolean(apiKey), fts5: kb.assertFts5(),
      secretBackend: secretStore.backend, secretNote: secretStore.note,
      aliasesText: formatAliasGroups(kb.getNotebookAliases(id)),
    };
  };
  ipcMain.handle("config:get", configView);
  ipcMain.handle("config:set", (_e, next) => {
    const { apiKey: newKey, aliasesText, ...rest } = next;
    config = { ...config, ...rest };
    if (typeof newKey === "string" && newKey) {
      apiKey = newKey;
      legacyKeyEncrypted = secretStore.save(newKey);
    }
    if (typeof aliasesText === "string") {
      kb.setNotebookAliases(notebookId(), parseAliasGroups(aliasesText));
    }
    saveConfig();
    return configView();
  });
  ipcMain.handle("config:test", async (_e, draft = {}) => {
    const baseUrl = String(draft.baseUrl ?? config.baseUrl ?? "").trim().replace(/\/+$/, "");
    const embedModel = String(draft.embedModel ?? "").trim();
    const rerankModel = String(draft.rerankModel ?? "").trim();
    const chatModel = String(draft.chatModel ?? "").trim();
    const draftKey = String(draft.apiKey ?? "").trim();
    const effectiveKey = draftKey || apiKey || "";
    const local = isLocalUrl(baseUrl);
    const resolveSecret = async () => effectiveKey || undefined;
    if (!baseUrl) {
      return { ok: false, results: [{ slot: "api", ok: false, ms: 0, detail: "请先填写 API Base URL" }] };
    }
    const runProbe = async (slot, fn) => {
      const start = Date.now();
      try {
        const detail = await fn();
        return { slot, ok: true, ms: Date.now() - start, detail };
      } catch (err) {
        const msg = String(err?.message ?? err).slice(0, 180);
        return { slot, ok: false, ms: Date.now() - start, detail: msg };
      }
    };
    const tasks = [];
    if (embedModel) {
      tasks.push(runProbe("embedding", async () => {
        const embed = createEmbedder({
          id: "probe", provider: local ? "ollama" : "openai-compatible",
          baseUrl, model: embedModel, secretRef: "main",
          dimensions: 0, batchSize: 1, queryPrefix: "", documentPrefix: "", isLocal: local,
        }, resolveSecret);
        const vecs = await embed(["ping"], "query");
        return `可用（${vecs[0]?.length ?? 0} 维）`;
      }));
    } else {
      tasks.push(Promise.resolve({ slot: "embedding", ok: true, skipped: true, ms: 0, detail: "未填写，将退化为纯 FTS 检索" }));
    }
    if (rerankModel) {
      if (local) {
        tasks.push(Promise.resolve({ slot: "rerank", ok: true, skipped: true, ms: 0, detail: "本地模式自动跳过 rerank" }));
      } else {
        tasks.push(runProbe("rerank", async () => {
          const rerank = createReranker({ enabled: true, baseUrl, model: rerankModel, secretRef: "main" }, resolveSecret);
          const ranked = await rerank("ping", ["ping"]);
          return `可用（返回 ${ranked.length} 条）`;
        }));
      }
    } else {
      tasks.push(Promise.resolve({ slot: "rerank", ok: true, skipped: true, ms: 0, detail: "已关闭" }));
    }
    if (chatModel) {
      tasks.push(runProbe("chat", async () => {
        const endpoint = local ? `${baseUrl}/api/chat` : `${baseUrl}/chat/completions`;
        const headers = { "content-type": "application/json" };
        if (!local && effectiveKey) headers.authorization = `Bearer ${effectiveKey}`;
        const body = local
          ? { model: chatModel, messages: [{ role: "user", content: "hi" }], stream: false, options: { num_predict: 8 } }
          : { model: chatModel, messages: [{ role: "user", content: "hi" }], stream: false, max_tokens: 8 };
        const res = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ""}`);
        }
        return "可用";
      }));
    } else {
      tasks.push(Promise.resolve({ slot: "chat", ok: false, ms: 0, detail: "未填写 Chat 模型" }));
    }
    const results = await Promise.all(tasks);
    return { ok: results.every((r) => r.ok), results };
  });
  ipcMain.handle("notebooks:list", () => {
    const currentId = notebookId();
    return kb.listNotebooks().map((nb) => ({
      ...nb,
      managed: isManagedPath(nb.rootPath),
      active: nb.id === currentId,
    }));
  });
  ipcMain.handle("notebooks:create", async (_e, opts = {}) => {
    const mode = opts.mode === "folder" ? "folder" : "managed";
    const rawName = String(opts.name ?? "").trim();
    if (mode === "managed") {
      return ensureManagedNotebook(rawName || "新笔记本");
    }
    let folderPath = String(opts.folderPath ?? "").trim();
    if (!folderPath) {
      const picked = await dialog.showOpenDialog(win, { properties: ["openDirectory"] });
      if (picked.canceled || !picked.filePaths[0]) return null;
      folderPath = picked.filePaths[0];
    }
    const normalized = resolve(folderPath);
    const existingId = kb.findNotebookIdByRootPath(normalized);
    const id = existingId || createHash("sha256").update(normalized.toLowerCase()).digest("hex").slice(0, 12);
    kb.upsertNotebook(id, rawName || basename(normalized), normalized);
    kb.setCloudIndexingConsent(id, config.cloudConsent);
    config.activeNotebookId = id;
    config.notebookPath = normalized;
    saveConfig();
    const scan = await scanCurrent();
    return { id, name: kb.getNotebook(id)?.name ?? basename(normalized), rootPath: normalized, managed: false, scan };
  });
  ipcMain.handle("notebooks:switch", (_e, id) => {
    const nb = kb.getNotebook(String(id ?? ""));
    if (!nb) throw new Error("目标笔记本不存在");
    config.activeNotebookId = nb.id;
    config.notebookPath = nb.rootPath;
    saveConfig();
    return { ...nb, managed: isManagedPath(nb.rootPath) };
  });
  ipcMain.handle("notebooks:rename", (_e, id, newName) => {
    const name = kb.renameNotebook(String(id ?? ""), String(newName ?? ""));
    return { id: String(id), name };
  });
  ipcMain.handle("notebooks:delete", (_e, id, removeManagedFiles = false) => {
    const targetId = String(id ?? "");
    const deleted = kb.deleteNotebook(targetId);
    if (!deleted) return { deleted: false };
    if (removeManagedFiles && isManagedPath(deleted.rootPath)) {
      try { rmSync(deleted.rootPath, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    if (config.activeNotebookId === targetId || resolve(config.notebookPath || "") === resolve(deleted.rootPath || "")) {
      const next = kb.listNotebooks()[0] ?? null;
      config.activeNotebookId = next?.id ?? "";
      config.notebookPath = next?.rootPath ?? "";
      saveConfig();
    }
    return { deleted: true, activeNotebookId: config.activeNotebookId };
  });
  ipcMain.handle("notebook:pick", async () => {
    const result = await dialog.showOpenDialog(win, { properties: ["openDirectory"] });
    if (result.canceled) return null;
    const normalized = resolve(result.filePaths[0]);
    const existingId = kb.findNotebookIdByRootPath(normalized);
    const id = existingId || createHash("sha256").update(normalized.toLowerCase()).digest("hex").slice(0, 12);
    config.activeNotebookId = id;
    config.notebookPath = normalized;
    saveConfig();
    const scan = await scanCurrent();
    return { path: normalized, scan };
  });
  ipcMain.handle("notebook:scan", async () => scanCurrent());
  ipcMain.handle("sources:list", () => kb.listFiles({ notebookId: notebookId() }));
  ipcMain.handle("sources:importDialog", async () => {
    const picked = await dialog.showOpenDialog(win, {
      properties: ["openFile", "multiSelections"],
      filters: [{ name: "纯文本文档 (.txt / .md)", extensions: ["txt", "md"] }],
    });
    if (picked.canceled || !picked.filePaths.length) {
      return { imported: [], skipped: [], scan: null };
    }
    return importPathsToActiveNotebook(picked.filePaths);
  });
  ipcMain.handle("sources:importPaths", async (_e, paths) => importPathsToActiveNotebook(paths));
  ipcMain.handle("sources:remove", (_e, fileId) => {
    const id = notebookId();
    const rootPath = activeNotebookPath();
    const removed = kb.deleteFile(id, Number(fileId));
    if (!removed) return { removed: false, managedDeleted: false };
    let managedDeleted = false;
    if (isManagedPath(rootPath)) {
      try {
        unlinkSync(join(rootPath, removed.relPath));
        managedDeleted = true;
      } catch { /* ignore */ }
    }
    return { removed: true, relPath: removed.relPath, managedDeleted };
  });
  ipcMain.handle("insights:generate", async () => {
    assertCloudConsent();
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
  ipcMain.handle("sections:list", () => kb.listSectionSummaries({ notebookId: notebookId() }));
  ipcMain.handle("sections:generate", async (event, opts = {}) => {
    assertCloudConsent();
    const deps = modelDeps();
    const nbId = notebookId();
    const nonAiIds = kb.listFiles({ notebookId: nbId }).filter((f) => !f.isAiNote).map((f) => f.id);
    if (!nonAiIds.length) return { generatedFiles: 0, generatedSections: 0, skippedFiles: 0 };
    return generateSectionSummaries({
      kb,
      scope: { notebookId: nbId, allowedFileIds: nonAiIds },
      profile: { baseUrl: config.baseUrl, model: config.chatModel, secretRef: "main" },
      resolveSecret: deps.resolveSecret,
      force: Boolean(opts?.force),
      onProgress: (progress) => event.sender.send("sections:progress", progress),
    });
  });
  ipcMain.handle("sections:update", (_e, { fileId, sectionIndex, summary }) => ({
    updated: kb.updateSectionSummary({ notebookId: notebookId() }, Number(fileId), Number(sectionIndex), String(summary ?? "")),
  }));
  ipcMain.handle("note:save", async (_e, question, answer, citations) =>
    saveAnswerAsNote(kb, notebookId(), activeNotebookPath(), question, answer, citations));
  ipcMain.handle("source:read", (_e, chunkId, radius) =>
    kb.readChunk({ notebookId: notebookId() }, chunkId, radius ?? 1));
  ipcMain.handle("chat:mode", (_e, allowedFileIds) => {
    if (!Array.isArray(allowedFileIds) || allowedFileIds.length === 0) {
      return { mode: "none", estimatedTokens: 0, threshold: Number(config.fullReadMaxTokens) || 0, reason: "未勾选来源" };
    }
    const scope = { notebookId: notebookId(), allowedFileIds };
    const plan = planChatMode(scope);
    return { mode: plan.mode, estimatedTokens: plan.estimatedTokens, threshold: plan.threshold, reason: plan.reason ?? null };
  });
  ipcMain.handle("chat:list", () => kb.listConversations(notebookId()));
  ipcMain.handle("chat:get", (_e, id) => kb.getConversation(id));
  ipcMain.handle("chat:delete", (_e, id) => ({ deleted: kb.deleteConversation(Number(id)) }));
  ipcMain.handle("chat:abort", (_e, requestId) => {
    activeChats.get(requestId)?.abort();
    return true;
  });
  ipcMain.handle("chat:latest", () => {
    const id = kb.latestConversationId(notebookId());
    return id === null ? null : kb.getConversation(id);
  });
  ipcMain.handle("chat:new", () => {
    const id = kb.createConversation(notebookId());
    return kb.getConversation(id);
  });
  ipcMain.handle("chat:ask", async (event, question, allowedFileIds, conversationId, requestId) => {
    assertCloudConsent();
    if (!Array.isArray(allowedFileIds) || allowedFileIds.length === 0) {
      throw new Error("请先在左侧勾选至少一个来源文件后再提问。");
    }
    const controller = new AbortController();
    if (requestId) activeChats.set(requestId, controller);
    try {
      const deps = modelDeps();
      const scope = { notebookId: notebookId(), allowedFileIds };
      const plan = planChatMode(scope);
      const registry = new CitationRegistry();
      // 历史从库里取最近 3 轮，与渲染层状态解耦，重启后追问仍有上下文
      const existing = conversationId ? kb.getConversation(conversationId) : null;
      const history = (existing?.messages ?? []).slice(-6).map((m) => ({ role: m.role, content: m.content }));
      const profile = { baseUrl: config.baseUrl, model: config.chatModel, secretRef: "main" };
      const onToken = (token) => event.sender.send("chat:token", { requestId, token });
      const onReasoning = (token) => event.sender.send("chat:reasoning", { requestId, token });
      let answer;
      let mode;
      let steps = [];
      let reason = plan.reason ?? null;
      if (plan.mode === "full-read") {
        const citations = registry.register(plan.fullReadFiles.flatMap((f) => f.chunks));
        const messages = buildFullReadMessages(citations, plan.fullReadFiles, question, history);
        answer = await streamChat(
          profile,
          deps.resolveSecret,
          messages,
          onToken,
          { signal: controller.signal, onReasoning },
        );
        mode = plan.mode;
      } else {
        const tools = new KnowledgeTools(deps, scope);
        const result = await runAgenticChat({
          profile,
          resolveSecret: deps.resolveSecret,
          tools,
          question,
          history,
          citations: registry,
          onToken,
          onReasoning,
          onStep: (step) => event.sender.send("chat:step", { requestId, step }),
          signal: controller.signal,
          maxSteps: 10,
          maxToolChars: 32000,
          fallbackSearch: () => hybridSearch(deps, scope, question, { topK: 8, neighborRadius: 1 }),
        });
        answer = result.answer;
        mode = result.mode;
        steps = result.steps;
        if (result.fallbackReason) {
          pushRuntimeLog("warn", "chat", `多步翻书降级为混合检索：${result.fallbackReason}`);
          reason = `降级为混合检索：${result.fallbackReason}`;
        }
      }
      const citations = registry.all();
      const citedNumbers = parseCitationNumbers(answer, citations.length);
      // 持久化：只存被引用的引用快照（全文模式注册的片可能很多，全存无意义）
      const convId = existing ? existing.id : kb.createConversation(notebookId());
      const cited = citations.filter((c) => citedNumbers.includes(c.displayNo));
      kb.appendExchange(convId, question, answer, cited, mode);
      return {
        answer,
        citedNumbers,
        citations: citations.map((c) => ({ displayNo: c.displayNo, locator: c.locator })),
        mode,
        steps,
        estimatedTokens: plan.estimatedTokens,
        threshold: plan.threshold,
        reason,
        conversationId: convId,
      };
    } finally {
      if (requestId) activeChats.delete(requestId);
    }
  });
  ipcMain.handle("update:state", () => updater.getState());
  ipcMain.handle("update:check", () => updater.check({ silent: false }));
  ipcMain.handle("update:download", () => updater.download());
  ipcMain.handle("update:install", () => updater.install());
  ipcMain.handle("update:open", () => updater.openReleases());
  ipcMain.on("bridge:reply", (_e, { callId, result, error }) => {
    const pending = pendingBridgeCalls.get(callId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingBridgeCalls.delete(callId);
    if (error) pending.reject(new Error(error));
    else pending.resolve(result);
  });
}

app.whenReady().then(() => {
  loadConfig();
  kb = new KnowledgeBase(dbPath());
  updater = createUpdater({
    app,
    shell,
    autoUpdater: updaterPkg.autoUpdater,
    onStatus: (state) => win?.webContents.send("update:status", state),
  });
  registerIpc();
  Menu.setApplicationMenu(null);
  const iconPath = join(import.meta.dirname, "../build/icon.png");
  win = new BrowserWindow({
    width: 1400, height: 900,
    ...(existsSync(iconPath) ? { icon: iconPath } : {}),
    webPreferences: {
      preload: join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.webContents.on("console-message", (_e, level, message, line, sourceId) => {
    if (level >= 2) {
      pushRuntimeLog(level >= 3 ? "error" : "warn", "renderer", `${message} (${sourceId}:${line})`);
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith("file://")) e.preventDefault();
  });
  win.loadFile(join(import.meta.dirname, "renderer", "index.html"));
  if (config.notebookPath && existsSync(config.notebookPath)) {
    win.webContents.once("did-finish-load", () => {
      scanCurrent().catch((err) => win?.webContents.send("scan:error", String(err.message ?? err)));
    });
  }
  if (app.isPackaged && config.autoCheckUpdates) {
    win.webContents.once("did-finish-load", () => {
      updater.check({ silent: true });
    });
  }
  const bridgePort = Number(process.env.PLAINOTEBOOKLM_BRIDGE_PORT ?? process.env.PLAINBASE_BRIDGE_PORT ?? 18769) || 18769;
  bridge = createLiveBridge({
    userDataDir: app.getPath("userData"),
    port: bridgePort,
    getState: async () => {
      let ui = null;
      try { ui = await callRenderer("get_ui_state"); } catch { /* 页面未就绪 */ }
      return {
        pid: process.pid,
        isPackaged: app.isPackaged,
        notebookId: notebookId(),
        notebookPath: config.notebookPath,
        baseUrl: config.baseUrl,
        embedModel: config.embedModel,
        rerankModel: config.rerankModel,
        chatModel: config.chatModel,
        cloudConsent: config.cloudConsent,
        hasKey: Boolean(apiKey),
        fts5: kb.assertFts5(),
        activeChatCount: activeChats.size,
        uptimeSec: Math.round(process.uptime()),
        dbPath: dbPath(),
        logPath: logPath(),
        ui,
      };
    },
    getLogs: async (limit) => {
      const merged = runtimeLogs.slice(-limit);
      return merged;
    },
    onAction: async (action, body) => {
      if (action === "scan") {
        const scan = await scanCurrent();
        try { await callRenderer("refresh"); } catch { /* ignore */ }
        return scan;
      }
      if (action === "abort") {
        const reqId = body?.requestId;
        if (reqId && activeChats.has(reqId)) {
          activeChats.get(reqId)?.abort();
          return { aborted: true, requestId: reqId };
        }
        for (const [id, ctrl] of activeChats.entries()) ctrl.abort();
        return { aborted: true, count: activeChats.size };
      }
      return callRenderer(action, body);
    },
  });
  bridge.start().then(({ port }) => {
    console.info(`[bridge] listening on http://127.0.0.1:${port}`);
  }).catch((err) => logError("Live Bridge 启动失败", err));
});

app.on("before-quit", () => {
  bridge?.close().catch(() => {});
});

app.on("window-all-closed", () => {
  bridge?.close().catch(() => {});
  kb?.close();
  if (process.platform !== "darwin") app.quit();
});
