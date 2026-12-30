// 渲染层：三栏（来源勾选 / 对话 / 原文抽屉）。引用点击跳原文并高亮命中片。
const $ = (id) => document.getElementById(id);
let conversationId = null;
let streamingEl = null;
let streamingCitations = new Map();

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// 容忍 [1] / [N1] / [N]1 / 【1】漂移写法，渲染为可点击引用角标。
// 每条回答自带引用表，历史消息的引用不被新回答覆盖。
function renderAnswer(el, text, citationsByNo) {
  el.innerHTML = escapeHtml(text).replace(
    /\[(?:N)?(\d+)\]|\[N\](\d+)|【(\d+)】/g,
    (match, a, b, c) => {
      const no = Number(a ?? b ?? c);
      return citationsByNo.has(no) ? `<span class="cite" data-no="${no}">${no}</span>` : match;
    },
  );
  el.querySelectorAll(".cite").forEach((chip) => {
    chip.addEventListener("click", () => showCitation(Number(chip.dataset.no), citationsByNo));
  });
}

async function showCitation(no, citationsByNo) {
  const citation = citationsByNo.get(no);
  if (!citation) return;
  const { locator } = citation;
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


function modeLabel(mode, estimatedTokens, threshold) {
  if (mode === "full-read") return `全文直读（估算 ${estimatedTokens} / 上限 ${threshold} tokens）`;
  return estimatedTokens === null || estimatedTokens === undefined
    ? "混合检索"
    : `混合检索（全文估算 ${estimatedTokens} > 上限 ${threshold} tokens）`;
}

async function refreshModeBadge() {
  const allowedFileIds = [...document.querySelectorAll("#source-list input:checked")].map((i) => Number(i.value));
  try {
    const plan = await window.kb.chatMode(allowedFileIds);
    $("mode-badge").textContent = "模式：" + modeLabel(plan.mode, plan.estimatedTokens, plan.threshold)
      + (plan.reason ? `（${plan.reason}）` : "");
  } catch { $("mode-badge").textContent = "模式：—"; }
}

function appendMessage(role, content, citations, mode) {
  const el = document.createElement("div");
  el.className = `msg ${role}`;
  if (role === "assistant") {
    if (mode) {
      const tag = document.createElement("div");
      tag.className = "mode-tag";
      tag.textContent = mode === "full-read" ? "全文直读" : "混合检索";
      el.appendChild(tag);
    }
    const body = document.createElement("div");
    renderAnswer(body, content, new Map((citations ?? []).map((c) => [c.displayNo, c])));
    el.appendChild(body);
  } else {
    el.textContent = content;
  }
  $("messages").appendChild(el);
  return el;
}

async function restoreConversation() {
  const conv = await window.kb.latestConversation();
  $("messages").innerHTML = "";
  conversationId = conv?.id ?? null;
  for (const msg of conv?.messages ?? []) appendMessage(msg.role, msg.content, msg.citations, msg.mode);
  $("messages").scrollTop = $("messages").scrollHeight;
}

async function refreshSources() {
  const files = await window.kb.listSources();
  $("source-list").innerHTML = files.map((f) => `
    <li><label><input type="checkbox" value="${f.id}" ${f.isAiNote ? "" : "checked"}>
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
  $("notebook-path").textContent = config.notebookPath || "尚未选择目录";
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

$("close-drawer").addEventListener("click", () => {
  $("drawer-body").innerHTML = "";
  $("drawer-meta").textContent = "点击回答中的引用编号查看原文片段。";
});

const dialog = $("settings-dialog");
$("open-settings").addEventListener("click", async () => {
  const config = await refreshConfig();
  const form = $("settings-form");
  form.baseUrl.value = config.baseUrl;
  form.embedModel.value = config.embedModel;
  form.rerankModel.value = config.rerankModel;
  form.chatModel.value = config.chatModel;
  form.fullReadMaxTokens.value = config.fullReadMaxTokens;
  form.apiKey.value = "";
  form.cloudConsent.checked = config.cloudConsent;
  $("settings-note").textContent = config.hasKey ? `已保存 API Key。${config.secretNote ?? ""}` : `尚未保存 API Key。${config.secretNote ?? ""}`;
  dialog.showModal();
});

$("save-settings").addEventListener("click", async (event) => {
  event.preventDefault();
  const form = $("settings-form");
  await window.kb.setConfig({
    baseUrl: form.baseUrl.value.trim(),
    embedModel: form.embedModel.value.trim(),
    rerankModel: form.rerankModel.value.trim(),
    chatModel: form.chatModel.value.trim(),
    fullReadMaxTokens: Math.max(0, Number(form.fullReadMaxTokens.value) || 0),
    apiKey: form.apiKey.value.trim(),
    cloudConsent: form.cloudConsent.checked,
  });
  dialog.close();
  beginScan();
  try {
    reportScan(await window.kb.scan());
    await refreshSources();
  } catch (err) { $("scan-status").textContent = String(err.message ?? err); }
});

window.kb.onToken((token) => {
  if (streamingEl) {
    streamingEl.dataset.raw += token;
    renderAnswer(streamingEl, streamingEl.dataset.raw, streamingCitations);
    $("messages").scrollTop = $("messages").scrollHeight;
  }
});

$("ask-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const question = $("question").value.trim();
  if (!question) return;
  $("question").value = "";
  $("ask-button").disabled = true;

  const userEl = document.createElement("div");
  userEl.className = "msg user";
  userEl.textContent = question;
  $("messages").appendChild(userEl);

  const answerEl = document.createElement("div");
  answerEl.className = "msg assistant";
  answerEl.dataset.raw = "";
  $("messages").appendChild(answerEl);
  streamingEl = answerEl;

  const allowedFileIds = [...document.querySelectorAll("#source-list input:checked")].map((i) => Number(i.value));
  try {
    const result = await window.kb.ask(question, allowedFileIds, conversationId);
    conversationId = result.conversationId;
    streamingCitations = new Map(result.citations.map((c) => [c.displayNo, c]));
    const tag = document.createElement("div");
    tag.className = "mode-tag";
    tag.textContent = modeLabel(result.mode, result.estimatedTokens, result.threshold);
    const body = document.createElement("div");
    renderAnswer(body, result.answer, streamingCitations);
    answerEl.innerHTML = "";
    answerEl.appendChild(tag);
    answerEl.appendChild(body);
    $("mode-badge").textContent = "模式：" + tag.textContent;
    const saveBtn = document.createElement("button");
    saveBtn.textContent = "存为笔记";
    saveBtn.addEventListener("click", async () => {
      saveBtn.disabled = true;
      try {
        const note = await window.kb.saveNote(question, result.answer, result.citations);
        saveBtn.textContent = `已存为 ${note.relPath}（默认不参与检索）`;
        await refreshSources();
      } catch (err) {
        saveBtn.textContent = String(err.message ?? err);
        saveBtn.disabled = false;
      }
    });
    answerEl.appendChild(document.createElement("br"));
    answerEl.appendChild(saveBtn);
  } catch (err) {
    answerEl.className = "msg error";
    answerEl.textContent = String(err.message ?? err);
  } finally {
    streamingEl = null;
    $("ask-button").disabled = false;
    $("messages").scrollTop = $("messages").scrollHeight;
  }
});

$("question").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    $("ask-form").requestSubmit();
  }
});

$("new-chat").addEventListener("click", async () => {
  const conv = await window.kb.newConversation();
  conversationId = conv.id;
  $("messages").innerHTML = "";
});

refreshConfig().then(refreshSources).then(restoreConversation);
