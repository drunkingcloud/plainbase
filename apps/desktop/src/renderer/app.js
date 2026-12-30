// 渲染层：三栏（来源勾选 / 对话 / 原文抽屉）。引用点击跳原文并高亮命中片。
const $ = (id) => document.getElementById(id);
let conversationId = null;
let currentRequestId = null;
let streamingEl = null;
let streamingBodyEl = null;
let streamingStageEl = null;
let streamingReasoningBox = null;
let streamingReasoningPre = null;
let streamingCitations = new Map();

function escapeHtml(text) {
  return String(text ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function trimLeading(text) {
  return String(text ?? "").replace(/^\s+/, "");
}

function closeDrawer() {
  document.body.classList.remove("drawer-open");
  $("drawer-body").innerHTML = "";
  $("drawer-meta").textContent = "点击回答中的引用编号查看原文片段。";
}

// 容忍 [1] / [1, 2] / [N1] / [N]1 / 【1】漂移写法，先转义再渲染可点击引用角标。
function renderAnswer(el, text, citationsByNo) {
  const safe = escapeHtml(trimLeading(text));
  el.innerHTML = safe.replace(
    /\[(?:N)?(\d+(?:\s*[,，]\s*\d+)*)\]|\[N\](\d+)|【(\d+(?:\s*[,，]\s*\d+)*)】/g,
    (match, a, b, c) => {
      const raw = a ?? b ?? c;
      if (!raw) return match;
      const parts = raw.split(/[,，]/).map((s) => Number(s.trim())).filter((n) => n > 0);
      const valid = parts.filter((n) => citationsByNo.has(n));
      if (!valid.length) return match;
      return parts.map((n) => (
        citationsByNo.has(n)
          ? `<button type="button" class="cite-badge" data-no="${n}">${n}</button>`
          : `[${n}]`
      )).join("");
    },
  );
  el.querySelectorAll(".cite-badge").forEach((chip) => {
    chip.addEventListener("click", () => showCitation(Number(chip.dataset.no), citationsByNo));
  });
}

async function showCitation(no, citationsByNo) {
  const citation = citationsByNo.get(no);
  if (!citation) return;
  const { locator } = citation;
  document.body.classList.add("drawer-open");
  $("drawer-meta").textContent = `[${no}] ${locator.file}${locator.heading ? " > " + locator.heading : ""} · L${locator.startLine}-L${locator.endLine}`;
  const chunks = locator.chunkId > 0 ? await window.kb.readSource(locator.chunkId, 1) : [];
  if (!chunks.length) {
    // chunk 已被重索引删除：用引用快照还原当时依据
    $("drawer-body").innerHTML = `<div class="chunk hit">
      <div class="loc">${escapeHtml(locator.file)} · L${locator.startLine}-L${locator.endLine}（引用快照）</div>
      <pre>${escapeHtml(locator.text)}</pre></div>`;
    return;
  }
  $("drawer-body").innerHTML = chunks.map((chunk) => `
    <div class="chunk ${chunk.chunkId === locator.chunkId ? "hit" : ""}">
      <div class="loc">${escapeHtml(chunk.file)} · L${chunk.startLine}-L${chunk.endLine}</div>
      <pre>${escapeHtml(chunk.text)}</pre>
    </div>`).join("");
}

function getCheckedFileIds() {
  return [...document.querySelectorAll("#source-list input:checked")].map((i) => Number(i.value));
}

function modeLabel(mode, estimatedTokens, threshold, checkedCount) {
  if (mode === "none") return "未勾选来源";
  if (mode === "full-read") return `全文直读（约 ${estimatedTokens} / ${threshold} tokens）`;
  const countPart = typeof checkedCount === "number" ? `已选 ${checkedCount} 篇 · ` : "";
  if (mode === "agentic") return `多步翻书（${countPart}上限 ${threshold} tokens）`;
  return `混合检索（${countPart}上限 ${threshold} tokens）`;
}

const MODE_TAGS = { "full-read": "全文直读", agentic: "多步翻书", retrieval: "混合检索" };

function syncAskButtonState() {
  const askBtn = $("ask-button");
  const questionEl = $("question");
  if (currentRequestId) {
    askBtn.textContent = "停止";
    askBtn.classList.add("stop-btn");
    askBtn.type = "button";
    askBtn.disabled = false;
    return;
  }
  askBtn.textContent = "提问";
  askBtn.classList.remove("stop-btn");
  askBtn.type = "submit";
  const count = getCheckedFileIds().length;
  askBtn.disabled = count === 0;
  questionEl.placeholder = count === 0
    ? "请先在左侧勾选至少一个来源文件"
    : "向选中的资料提问…（Enter 发送，Shift+Enter 换行）";
}

async function refreshModeBadge() {
  const allowedFileIds = getCheckedFileIds();
  syncAskButtonState();
  if (allowedFileIds.length === 0) {
    $("mode-badge").textContent = "未勾选来源";
    return;
  }
  try {
    const plan = await window.kb.chatMode(allowedFileIds);
    $("mode-badge").textContent = "模式：" + modeLabel(plan.mode, plan.estimatedTokens, plan.threshold, allowedFileIds.length)
      + (plan.reason ? `（${plan.reason}）` : "");
  } catch { $("mode-badge").textContent = "模式：—"; }
}

function appendMessageActions(el, question, answer, citations, citationsByNo) {
  const bar = document.createElement("div");
  bar.className = "msg-actions";

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.textContent = "复制";
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(trimLeading(answer));
      copyBtn.textContent = "已复制";
      setTimeout(() => { copyBtn.textContent = "复制"; }, 1200);
    } catch {
      copyBtn.textContent = "复制失败";
    }
  });
  bar.appendChild(copyBtn);

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.textContent = "存为笔记";
  saveBtn.addEventListener("click", async () => {
    saveBtn.disabled = true;
    try {
      const note = await window.kb.saveNote(question ?? "", answer, citations ?? []);
      saveBtn.textContent = `已存入 ${note.relPath}，默认不勾选`;
      await refreshSources();
    } catch (err) {
      saveBtn.textContent = String(err.message ?? err);
      saveBtn.disabled = false;
    }
  });
  bar.appendChild(saveBtn);

  const refCount = citations?.length ?? 0;
  const refBtn = document.createElement("button");
  refBtn.type = "button";
  refBtn.textContent = `参考来源 (${refCount})`;
  refBtn.disabled = refCount === 0;
  refBtn.addEventListener("click", () => {
    const first = citations?.[0];
    if (first) showCitation(first.displayNo, citationsByNo);
  });
  bar.appendChild(refBtn);

  el.appendChild(bar);
}

function appendMessage(role, content, citations, mode, questionText) {
  const el = document.createElement("div");
  el.className = `msg ${role}`;
  if (role === "assistant") {
    if (mode) {
      const tag = document.createElement("div");
      tag.className = "mode-tag";
      tag.textContent = MODE_TAGS[mode] ?? "混合检索";
      el.appendChild(tag);
    }
    const citationsByNo = new Map((citations ?? []).map((c) => [c.displayNo, c]));
    const body = document.createElement("div");
    body.className = "answer-body";
    renderAnswer(body, content, citationsByNo);
    el.appendChild(body);
    appendMessageActions(el, questionText, content, citations ?? [], citationsByNo);
  } else {
    el.textContent = content;
  }
  $("messages").appendChild(el);
  return el;
}

async function refreshHistorySelect() {
  const select = $("history-select");
  if (!select) return;
  try {
    const list = await window.kb.listConversations();
    select.innerHTML = '<option value="">历史对话</option>' + list.map((c) => {
      const title = c.title || `对话 #${c.id}`;
      const selected = c.id === conversationId ? " selected" : "";
      return `<option value="${c.id}"${selected}>${escapeHtml(title)} (${c.messageCount})</option>`;
    }).join("");
  } catch { /* ignore */ }
}

function renderConversation(conv) {
  $("messages").innerHTML = "";
  conversationId = conv?.id ?? null;
  let lastQuestion = "";
  for (const msg of conv?.messages ?? []) {
    if (msg.role === "user") lastQuestion = msg.content;
    appendMessage(msg.role, msg.content, msg.citations, msg.mode, lastQuestion);
  }
  $("messages").scrollTop = $("messages").scrollHeight;
}

async function restoreConversation() {
  const conv = await window.kb.latestConversation();
  renderConversation(conv);
  await refreshHistorySelect();
}

async function refreshSources() {
  const files = await window.kb.listSources();
  $("source-list").innerHTML = files.map((f) => `
    <li><label><input type="checkbox" value="${f.id}" data-ai="${f.isAiNote ? "1" : "0"}" ${f.isAiNote ? "" : "checked"}>
    ${escapeHtml(f.relPath)}</label>
    <div class="meta">${f.charCount} 字符 · ${escapeHtml(f.encoding)}${f.isAiNote ? " · AI 笔记（默认不选）" : ""}</div>
    ${f.summary ? `<div class="summary">${escapeHtml(f.summary)}</div>` : ""}
    ${(f.suggestedQuestions ?? []).map((q) => `<button class="suggest" data-q="${escapeHtml(q)}">${escapeHtml(q)}</button>`).join("")}
    </li>`).join("")
    || '<li class="muted">暂无来源，先选择笔记本目录。</li>';
  document.querySelectorAll("#source-list input[type=checkbox]").forEach((box) => {
    box.addEventListener("change", refreshModeBadge);
  });
  await refreshModeBadge();
  document.querySelectorAll(".suggest").forEach((chip) => {
    chip.addEventListener("click", () => {
      $("question").value = chip.dataset.q;
      $("ask-form").requestSubmit();
    });
  });
}

async function refreshConfig() {
  const config = await window.kb.getConfig();
  const displayPath = config.notebookPath || "尚未选择目录";
  $("notebook-path").textContent = displayPath;
  $("notebook-path").title = displayPath;
  if (!config.fts5) $("scan-status").textContent = "警告：当前 Electron 的 SQLite 未编译 FTS5。";
  return config;
}

const PHASE_LABEL = {
  walking: "正在扫描目录", indexing: "正在索引", embedding: "正在生成向量（调用 embedding 模型）",
  unchanged: "未变更，跳过", skipped: "已跳过", done: "完成",
};
let scanStartedAt = 0;
window.kb.onScanProgress((p) => {
  if (!scanStartedAt) scanStartedAt = Date.now();
  const secs = Math.round((Date.now() - scanStartedAt) / 1000);
  const file = p.currentFile ? `：${p.currentFile}` : "";
  $("scan-status").textContent =
    `${PHASE_LABEL[p.phase] ?? p.phase} ${p.doneFiles}/${p.totalFiles} 个文件，已嵌入 ${p.embeddedChunks} 片（已用 ${secs} 秒）${file}`;
  if (p.phase === "done") scanStartedAt = 0;
});
window.kb.onScanError((message) => {
  scanStartedAt = 0;
  $("scan-status").textContent = `扫描失败：${message}`;
});
function beginScan() {
  scanStartedAt = Date.now();
  $("scan-status").textContent = "正在扫描目录…";
}
function reportScan(scan) {
  scanStartedAt = 0;
  $("scan-status").textContent =
    `已索引 ${scan.indexed.length} 个文件，未变 ${scan.unchanged.length}，跳过 ${scan.skipped.length}，嵌入 ${scan.embeddedChunks} 片。`;
}

$("pick-notebook").addEventListener("click", async () => {
  beginScan();
  try {
    const result = await window.kb.pickNotebook();
    if (!result) return;
    reportScan(result.scan);
    await refreshConfig();
    await refreshSources();
    await restoreConversation();
  } catch (err) { scanStartedAt = 0; $("scan-status").textContent = `失败：${err.message ?? err}`; }
});

$("rescan").addEventListener("click", async () => {
  beginScan();
  try {
    reportScan(await window.kb.scan());
    await refreshSources();
  } catch (err) { scanStartedAt = 0; $("scan-status").textContent = `失败：${err.message ?? err}`; }
});

$("gen-insights").addEventListener("click", async () => {
  $("gen-insights").disabled = true;
  $("scan-status").textContent = "正在生成摘要与建议问题…";
  try {
    const { generated } = await window.kb.generateInsights();
    $("scan-status").textContent = generated ? `已为 ${generated} 个来源生成摘要。` : "所有来源已有摘要。";
    await refreshSources();
  } catch (err) { $("scan-status").textContent = String(err.message ?? err); }
  $("gen-insights").disabled = false;
});

window.kb.onSectionsProgress?.((p) => {
  $("scan-status").textContent = `正在生成章节导览 ${p.doneSections}/${p.totalSections} 节：${p.currentFile}`;
});

$("gen-sections").addEventListener("click", async () => {
  $("gen-sections").disabled = true;
  $("scan-status").textContent = "正在规划并生成章节导览…";
  try {
    const res = await window.kb.generateSections();
    $("scan-status").textContent = res.generatedSections
      ? `已为 ${res.generatedFiles} 个文件生成 ${res.generatedSections} 节导览（跳过 ${res.skippedFiles} 个）。`
      : "所有来源已有章节导览（或无可用来源）。";
  } catch (err) { $("scan-status").textContent = String(err.message ?? err); }
  $("gen-sections").disabled = false;
});

$("close-drawer").addEventListener("click", closeDrawer);

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && document.body.classList.contains("drawer-open") && !$("settings-dialog").open) {
    closeDrawer();
  }
});

$("select-non-ai").addEventListener("click", () => {
  document.querySelectorAll("#source-list input[type=checkbox]").forEach((box) => {
    box.checked = box.dataset.ai !== "1";
  });
  refreshModeBadge();
});

$("clear-sources").addEventListener("click", () => {
  document.querySelectorAll("#source-list input[type=checkbox]").forEach((box) => {
    box.checked = false;
  });
  refreshModeBadge();
});

$("history-select").addEventListener("change", async () => {
  const id = Number($("history-select").value);
  if (!id) return;
  if (currentRequestId) {
    window.kb.chatAbort(currentRequestId).catch(() => {});
    currentRequestId = null;
    syncAskButtonState();
  }
  const conv = await window.kb.getConversation(id);
  if (conv) renderConversation(conv);
});

let lastUpdateState = null;

function renderUpdateState(state) {
  if (!state) return;
  lastUpdateState = state;
  const btn = $("update-action");
  const status = $("update-status");
  if (!btn || !status) return;
  const isPortable = state.mode === "portable";
  if (state.phase === "unsupported") {
    btn.textContent = "检查更新";
    btn.disabled = true;
  } else if (state.phase === "checking" || state.phase === "downloading") {
    btn.textContent = state.phase === "checking" ? "检查中…" : `下载中 ${state.percent}%`;
    btn.disabled = true;
  } else if (state.phase === "available") {
    btn.textContent = isPortable ? "打开下载页" : "下载更新";
    btn.disabled = false;
  } else if (state.phase === "downloaded") {
    btn.textContent = "重启并更新";
    btn.disabled = false;
  } else {
    btn.textContent = "检查更新";
    btn.disabled = false;
  }
  status.textContent = state.message || `当前版本 v${state.currentVersion}`;
}

window.kb.onUpdateStatus(renderUpdateState);

$("update-action").addEventListener("click", async () => {
  const phase = lastUpdateState?.phase;
  if (phase === "downloaded") {
    await window.kb.installUpdate();
  } else if (phase === "available") {
    await window.kb.downloadUpdate();
  } else {
    renderUpdateState(await window.kb.checkUpdate());
  }
});

const dialog = $("settings-dialog");
let lastOpenedConfig = null;
$("open-settings").addEventListener("click", async () => {
  const config = await refreshConfig();
  lastOpenedConfig = { ...config };
  const form = $("settings-form");
  form.baseUrl.value = config.baseUrl;
  form.embedModel.value = config.embedModel;
  form.rerankModel.value = config.rerankModel;
  form.chatModel.value = config.chatModel;
  form.fullReadMaxTokens.value = config.fullReadMaxTokens;
  form.apiKey.value = "";
  form.cloudConsent.checked = config.cloudConsent;
  form.autoCheckUpdates.checked = config.autoCheckUpdates !== false;
  form.aliasesText.value = config.aliasesText ?? "";
  $("settings-note").textContent = config.hasKey ? `已保存 API Key。${config.secretNote ?? ""}` : `尚未保存 API Key。${config.secretNote ?? ""}`;
  $("settings-test-result").textContent = "";
  $("settings-test-summary").textContent = '仅发送 "ping"/"hi"，不上传笔记内容';
  renderUpdateState(await window.kb.getUpdateState());
  dialog.showModal();
});

$("test-connection").addEventListener("click", async () => {
  const form = $("settings-form");
  const btn = $("test-connection");
  const box = $("settings-test-result");
  const summary = $("settings-test-summary");
  btn.disabled = true;
  summary.textContent = "正在检测…";
  box.textContent = "";
  try {
    const res = await window.kb.testConfig({
      baseUrl: form.baseUrl.value.trim(),
      embedModel: form.embedModel.value.trim(),
      rerankModel: form.rerankModel.value.trim(),
      chatModel: form.chatModel.value.trim(),
      apiKey: form.apiKey.value.trim(),
    });
    summary.textContent = res.ok ? "全部可用" : "部分或全部不可用";
    for (const r of res.results ?? []) {
      const line = document.createElement("div");
      const icon = r.skipped ? "⏭" : r.ok ? "✅" : "❌";
      const time = r.ms ? ` · ${r.ms}ms` : "";
      line.textContent = `${icon} ${r.slot}: ${r.detail}${time}`;
      box.appendChild(line);
    }
  } catch (err) {
    summary.textContent = "检测失败";
    box.textContent = String(err?.message ?? err);
  } finally {
    btn.disabled = false;
  }
});

$("save-settings").addEventListener("click", async (event) => {
  event.preventDefault();
  const form = $("settings-form");
  const nextBaseUrl = form.baseUrl.value.trim();
  const nextEmbedModel = form.embedModel.value.trim();
  const nextRerankModel = form.rerankModel.value.trim();
  const nextChatModel = form.chatModel.value.trim();
  const nextFullReadMaxTokens = Math.max(0, Number(form.fullReadMaxTokens.value) || 0);
  const nextApiKey = form.apiKey.value.trim();
  const nextCloudConsent = form.cloudConsent.checked;
  const nextAutoCheckUpdates = form.autoCheckUpdates.checked;
  const needsScan = !lastOpenedConfig
    || nextBaseUrl !== lastOpenedConfig.baseUrl
    || nextEmbedModel !== lastOpenedConfig.embedModel
    || (!lastOpenedConfig.cloudConsent && nextCloudConsent)
    || (!lastOpenedConfig.hasKey && Boolean(nextApiKey));
  await window.kb.setConfig({
    baseUrl: nextBaseUrl,
    embedModel: nextEmbedModel,
    rerankModel: nextRerankModel,
    chatModel: nextChatModel,
    fullReadMaxTokens: nextFullReadMaxTokens,
    apiKey: nextApiKey,
    cloudConsent: nextCloudConsent,
    autoCheckUpdates: nextAutoCheckUpdates,
    aliasesText: form.aliasesText.value,
  });
  dialog.close();
  if (!needsScan) {
    await refreshModeBadge();
    $("scan-status").textContent = "设置已保存（无需重新扫描）";
    return;
  }
  beginScan();
  try {
    reportScan(await window.kb.scan());
    await refreshSources();
  } catch (err) { $("scan-status").textContent = String(err.message ?? err); }
});

window.kb.onChatReasoning((payload) => {
  if (!payload || payload.requestId !== currentRequestId || !streamingReasoningBox || !streamingReasoningPre) return;
  if (streamingStageEl && !streamingBodyEl?.dataset.raw) streamingStageEl.textContent = "思考中…";
  streamingReasoningBox.hidden = false;
  streamingReasoningPre.textContent += payload.token ?? "";
  $("messages").scrollTop = $("messages").scrollHeight;
});

window.kb.onToken((payload) => {
  if (!payload || payload.requestId !== currentRequestId || !streamingBodyEl) return;
  if (streamingStageEl) streamingStageEl.textContent = "生成中…";
  streamingBodyEl.dataset.raw += payload.token ?? "";
  renderAnswer(streamingBodyEl, streamingBodyEl.dataset.raw, streamingCitations);
  $("messages").scrollTop = $("messages").scrollHeight;
});

$("ask-button").addEventListener("click", () => {
  if (currentRequestId) {
    window.kb.chatAbort(currentRequestId).catch(() => {});
  }
});

$("ask-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (currentRequestId) return;
  const question = $("question").value.trim();
  if (!question) return;
  const allowedFileIds = getCheckedFileIds();
  if (allowedFileIds.length === 0) {
    syncAskButtonState();
    return;
  }
  const requestId = crypto.randomUUID();
  currentRequestId = requestId;
  syncAskButtonState();

  const userEl = document.createElement("div");
  userEl.className = "msg user";
  userEl.textContent = question;
  $("messages").appendChild(userEl);

  const answerEl = document.createElement("div");
  answerEl.className = "msg assistant";
  const stageEl = document.createElement("div");
  stageEl.className = "stage-status";
  stageEl.textContent = "检索中…";
  const reasoningBox = document.createElement("details");
  reasoningBox.className = "reasoning-box";
  reasoningBox.hidden = true;
  reasoningBox.innerHTML = "<summary>思考过程</summary><pre></pre>";
  const reasoningPre = reasoningBox.querySelector("pre");
  const bodyEl = document.createElement("div");
  bodyEl.className = "answer-body";
  bodyEl.dataset.raw = "";
  answerEl.appendChild(stageEl);
  answerEl.appendChild(reasoningBox);
  answerEl.appendChild(bodyEl);
  $("messages").appendChild(answerEl);

  streamingEl = answerEl;
  streamingBodyEl = bodyEl;
  streamingStageEl = stageEl;
  streamingReasoningBox = reasoningBox;
  streamingReasoningPre = reasoningPre;
  streamingCitations = new Map();

  let stepsBox = null;
  let stepsSummary = null;
  let stepsList = null;
  let stepCount = 0;
  const addStep = (step) => {
    if (!step) return;
    if (!stepsBox) {
      stepsBox = document.createElement("details");
      stepsBox.className = "agent-steps";
      stepsBox.open = true;
      stepsSummary = document.createElement("summary");
      stepsSummary.textContent = "翻书轨迹（0 步）· 正在…";
      stepsList = document.createElement("ul");
      stepsList.className = "agent-steps-list";
      stepsBox.appendChild(stepsSummary);
      stepsBox.appendChild(stepsList);
      answerEl.insertBefore(stepsBox, answerEl.firstChild);
    }
    stepCount += 1;
    const item = document.createElement("li");
    const no = step.step ?? stepCount;
    const text = step.summary || step.tool || "执行工具";
    item.textContent = `${no}. ${text}`;
    stepsList.appendChild(item);
    stepsSummary.textContent = `翻书轨迹（${stepCount} 步）· 正在…`;
  };
  const finalizeSteps = () => {
    if (!stepsBox) return;
    stepsBox.open = false;
    stepsSummary.textContent = `翻书轨迹（${stepCount} 步）`;
  };
  const unsubscribeStep = window.kb.onChatStep?.((payload) => {
    const step = payload && typeof payload === "object" && "step" in payload && "requestId" in payload
      ? (payload.requestId === requestId ? payload.step : null)
      : payload;
    if (!step || requestId !== currentRequestId) return;
    if (stageEl.isConnected) stageEl.textContent = "翻书中…";
    addStep(step);
    $("messages").scrollTop = $("messages").scrollHeight;
  });

  try {
    const result = await window.kb.ask(question, allowedFileIds, conversationId, requestId);
    if (requestId !== currentRequestId) return;
    $("question").value = "";
    conversationId = result.conversationId;
    streamingCitations = new Map(result.citations.map((c) => [c.displayNo, c]));
    if (Array.isArray(result.steps) && result.steps.length && !stepsBox) {
      result.steps.forEach(addStep);
    }
    stageEl.remove();
    const tag = document.createElement("div");
    tag.className = "mode-tag";
    tag.textContent = modeLabel(result.mode, result.estimatedTokens, result.threshold, allowedFileIds.length);
    answerEl.insertBefore(tag, answerEl.firstChild);
    renderAnswer(bodyEl, result.answer, streamingCitations);
    const citedOnly = result.citations.filter((c) => (result.citedNumbers ?? []).includes(c.displayNo));
    appendMessageActions(answerEl, question, result.answer, citedOnly, streamingCitations);
    $("mode-badge").textContent = "模式：" + tag.textContent;
    await refreshHistorySelect();
  } catch (err) {
    if (requestId !== currentRequestId) return;
    const msg = String(err?.message ?? err);
    if (err?.name === "AbortError" || /abort/i.test(msg)) {
      stageEl.remove();
      const stopped = document.createElement("div");
      stopped.className = "stopped";
      stopped.textContent = "已停止生成";
      answerEl.appendChild(stopped);
    } else {
      answerEl.className = "msg error";
      answerEl.textContent = msg;
    }
  } finally {
    finalizeSteps();
    unsubscribeStep?.();
    if (requestId === currentRequestId) {
      currentRequestId = null;
      streamingEl = null;
      streamingBodyEl = null;
      streamingStageEl = null;
      streamingReasoningBox = null;
      streamingReasoningPre = null;
      syncAskButtonState();
    }
    $("messages").scrollTop = $("messages").scrollHeight;
  }
});

$("question").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $("ask-form").requestSubmit();
  }
});

$("new-chat").addEventListener("click", async () => {
  if (currentRequestId) {
    window.kb.chatAbort(currentRequestId).catch(() => {});
    currentRequestId = null;
    syncAskButtonState();
  }
  const conv = await window.kb.newConversation();
  conversationId = conv.id;
  $("messages").innerHTML = "";
  await refreshHistorySelect();
});

window.kb.onBridgeCommand?.(async ({ callId, action, payload }) => {
  try {
    let result = { ok: true };
    if (action === "get_ui_state") {
      result = {
        conversationId,
        currentRequestId,
        checkedFileIds: getCheckedFileIds(),
        modeBadge: $("mode-badge").textContent,
        scanStatus: $("scan-status").textContent,
        drawerOpen: document.body.classList.contains("drawer-open"),
        messageCount: document.querySelectorAll("#messages .msg").length,
        lastError: document.querySelector("#messages .msg.error:last-of-type")?.textContent ?? null,
      };
    } else if (action === "refresh") {
      await refreshConfig();
      await refreshSources();
      await refreshHistorySelect();
      result = { refreshed: true };
    } else if (action === "new_chat") {
      $("new-chat").click();
      result = { triggered: true };
    } else if (action === "switch_conversation") {
      const id = Number(payload?.conversation_id ?? payload?.id);
      if (!id) throw new Error("缺少 conversation_id");
      const conv = await window.kb.getConversation(id);
      if (!conv) throw new Error(`对话 ${id} 不存在`);
      renderConversation(conv);
      await refreshHistorySelect();
      result = { conversationId: id, messageCount: conv.messages.length };
    } else if (action === "ask") {
      const q = String(payload?.question ?? "").trim();
      if (!q) throw new Error("缺少 question");
      $("question").value = q;
      $("ask-form").requestSubmit();
      result = { submitted: true, question: q };
    } else if (action === "close_drawer") {
      closeDrawer();
      result = { closed: true };
    } else {
      throw new Error(`未知渲染层动作: ${action}`);
    }
    window.kb.replyBridgeResult(callId, result, null);
  } catch (err) {
    window.kb.replyBridgeResult(callId, null, String(err?.message ?? err));
  }
});

refreshConfig().then(refreshSources).then(restoreConversation);
