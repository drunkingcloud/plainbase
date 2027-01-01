// 对话层：源锚定提示词、CitationRegistry 统一编号、容错引用解析、流式 chat。
// 引用编号归客户端：检索片段先注册拿展示号，模型只引用展示号；
// 解析端容忍 [N1]、[N] 等小模型格式漂移（Spike 3 与真实语料实测）。
import { coreFetch, isContextLengthError } from "./http.ts";
import type { SourceLocator } from "./types.ts";

export interface Citation {
  displayNo: number;
  locator: SourceLocator;
}

export class CitationRegistry {
  private byChunkId = new Map<number, Citation>();
  private list: Citation[] = [];

  register(locators: SourceLocator[]): Citation[] {
    return locators.map((locator) => {
      const existing = this.byChunkId.get(locator.chunkId);
      if (existing) return existing;
      const citation: Citation = { displayNo: this.list.length + 1, locator };
      this.byChunkId.set(locator.chunkId, citation);
      this.list.push(citation);
      return citation;
    });
  }

  all(): Citation[] {
    return [...this.list];
  }

  get(displayNo: number): Citation | undefined {
    return this.list[displayNo - 1];
  }
}

// 容忍 [1]、[1, 2]、[1,2]、[N1]、[N]1、【1】等漂移写法，忽略裸 [N]，可选过滤越界编号。
export function parseCitationNumbers(text: string, maxValidNo?: number): number[] {
  const numbers = new Set<number>();
  const regex = /\[(?:N)?(\d+(?:\s*[,，]\s*\d+)*)\]|\[N\](\d+)|【(\d+(?:\s*[,，]\s*\d+)*)】/g;
  for (const match of text.matchAll(regex)) {
    const raw = match[1] ?? match[2] ?? match[3];
    if (!raw) continue;
    for (const part of raw.split(/[,，]/)) {
      const n = Number(part.trim());
      if (n > 0 && (maxValidNo === undefined || n <= maxValidNo)) numbers.add(n);
    }
  }
  return [...numbers].sort((a, b) => a - b);
}

const SYSTEM_PROMPT = [
  "You are a rigorous local knowledge base research assistant. / 你是一个严谨的本地资料库研究助手。",
  "1. LANGUAGE: Always reply in the exact same language as the user's question (English question -> English answer; Chinese question -> Chinese answer).",
  "2. GROUNDING: Every factual claim must come strictly from the provided sources in the current turn. Cite sources inline as [1], [2] matching the given numbers. Never invent facts from external knowledge.",
  "3. REFUSAL: If the provided sources do not contain the answer, clearly state so in the user's language (e.g., 'Not found in the currently selected sources.' / '当前选中的资料中未找到相关内容。').",
  "4. GREETINGS: If the user only sends a brief greeting (e.g., 'hi', '你好'), reply briefly and invite them to ask about the selected documents without fabricating facts.",
  "5. STYLE: Paraphrase concisely instead of copying large verbatim blocks.",
].join("\n");

export function sanitizeHistory(
  history: { role: "user" | "assistant"; content: string }[],
): { role: "user" | "assistant"; content: string }[] {
  return history.map((msg) => {
    if (msg.role !== "assistant") return msg;
    const cleaned = msg.content.replace(
      /\[(?:N)?\d+(?:\s*[,，]\s*\d+)*\]|\[N\]\d+|【\d+(?:\s*[,，]\s*\d+)*】/g,
      "",
    );
    return { role: msg.role, content: cleaned };
  });
}

export function buildGroundedMessages(
  citations: Citation[],
  question: string,
  history: { role: "user" | "assistant"; content: string }[] = [],
): { role: string; content: string }[] {
  const sources = citations
    .map(({ displayNo, locator }) =>
      `[${displayNo}] 文件: ${locator.file}${locator.heading ? " > " + locator.heading : ""} | 行号: L${locator.startLine}-L${locator.endLine}\n${locator.text}`)
    .join("\n\n");
  return [
    {
      role: "system",
      content: SYSTEM_PROMPT,
    },
    ...sanitizeHistory(history),
    // 检索片段紧贴当轮用户消息，不进系统提示词，保住 prompt cache 前缀稳定
    { role: "user", content: `来源片段：\n\n${sources}\n\n问题：${question}` },
  ];
}


// ---- 全文直读 / 分段精读 / 多步翻书路由 ----
// 勾选来源估算 token <= 有效全文直读预算时走全文直读（整篇带行号标记置入前缀以命中缓存），
// 超出则默认走分段精读（全书地图 + 1-3 段连续原文 + 零散切片），深度模式走多步翻书。
// token 估算：CJK 字符按 1 token/字，其余字符按 3.8 字符/token；另加每行行号标记与段头开销。
export type ChatMode = "full-read" | "segmented" | "agentic" | "retrieval";

export interface FullReadBudgetOptions {
  contextWindow?: number;
  outputReserveTokens?: number;
  fullReadMaxTokens?: number;
  systemTokens?: number;
  historyTokens?: number;
}

export function computeEffectiveFullReadBudget(opts: FullReadBudgetOptions): number {
  const userCap = opts.fullReadMaxTokens;
  if (userCap !== undefined && userCap <= 0) return 0;
  const ctxWindow = Math.max(0, Number(opts.contextWindow) || 0);
  const outputReserve = Math.max(1024, Number(opts.outputReserveTokens) || 8192);
  const overhead = (opts.systemTokens ?? 600) + (opts.historyTokens ?? 2000) + outputReserve;
  const modelBudget = ctxWindow > 0 ? Math.max(0, Math.floor(ctxWindow * 0.75) - overhead) : Infinity;
  const cap = userCap && userCap > 0 ? userCap : Infinity;
  const effective = Math.min(modelBudget, cap);
  return Number.isFinite(effective) ? effective : 30000;
}

export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xac00 && cp <= 0xd7af) ||
      (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0x20000 && cp <= 0x2fa1f) ||
      (cp >= 0x3040 && cp <= 0x30ff)
    ) cjk++;
    else other++;
  }
  return Math.ceil(cjk + other / 3.8);
}

export interface FullReadFile {
  relPath: string;
  text: string; // 原文件全文（已解码、换行已归一化），行号与 chunk 坐标一致
  chunks: SourceLocator[]; // 该文件全部切片，按 seq 顺序；引用单位
}

export function estimateFullReadTokens(files: FullReadFile[]): number {
  let total = 0;
  for (const file of files) {
    const lineCount = file.text === "" ? 0 : file.text.split("\n").length;
    total += estimateTokens(file.text) + lineCount * 2 + file.chunks.length * 16 + 64;
  }
  return total;
}

// fullReadMaxTokens <= 0 表示禁用全文直读。
export function decideChatMode(
  estimatedTokens: number,
  fullReadMaxTokens: number,
  overLimitMode: "segmented" | "agentic" | "retrieval" = "retrieval",
): ChatMode {
  return fullReadMaxTokens > 0 && estimatedTokens <= fullReadMaxTokens ? "full-read" : overLimitMode;
}

// 确定性排序：保证同一组选中来源每次渲染字节完全一致，以命中 DeepSeek 等严格前缀缓存。
export function sortFullReadFiles(files: FullReadFile[]): FullReadFile[] {
  return [...files]
    .sort((a, b) => a.relPath.localeCompare(b.relPath))
    .map((f) => ({
      ...f,
      chunks: [...f.chunks].sort((a, b) => a.startLine - b.startLine || a.chunkId - b.chunkId),
    }));
}

// 全文直读切片渲染：按 chunk 切段覆盖文件全部行（标题/空行等 chunk 间隙并入其后一片），
// 每行带 L<行号> 标记，每段以 CitationRegistry 分配的 [N] 开头。
export function renderFullReadFiles(citations: Citation[], files: FullReadFile[]): string {
  const displayNoByChunk = new Map(citations.map((c) => [c.locator.chunkId, c.displayNo]));
  const ordered = sortFullReadFiles(files);
  return ordered.map((file) => {
    const lines = file.text.split("\n");
    const segments: string[] = [];
    let cursor = 1; // 下一段起始行（1-based）
    file.chunks.forEach((chunk, i) => {
      const prev = i > 0 ? file.chunks[i - 1] : undefined;
      const next = i < file.chunks.length - 1 ? file.chunks[i + 1] : undefined;
      const isSharedSingleLine =
        chunk.startLine === chunk.endLine &&
        (prev?.endLine === chunk.startLine || next?.startLine === chunk.endLine);
      const body: string[] = [];
      // 补齐当前片之前的间隙行（标题/空行等）
      for (let ln = cursor; ln < chunk.startLine; ln++) {
        body.push(`L${ln} ${lines[ln - 1] ?? ""}`);
      }
      if (isSharedSingleLine) {
        body.push(`L${chunk.startLine} (片段) ${chunk.text}`);
      } else {
        const segStart = Math.max(cursor, chunk.startLine);
        for (let ln = segStart; ln <= chunk.endLine; ln++) {
          body.push(`L${ln} ${lines[ln - 1] ?? ""}`);
        }
        if (body.length === 0 && chunk.text) {
          body.push(`L${chunk.startLine} (片段) ${chunk.text}`);
        }
      }
      cursor = Math.max(cursor, chunk.endLine + 1);
      const isLast = i === file.chunks.length - 1;
      if (isLast && cursor <= lines.length) {
        for (let ln = cursor; ln <= lines.length; ln++) {
          body.push(`L${ln} ${lines[ln - 1] ?? ""}`);
        }
        cursor = lines.length + 1;
      }
      const no = displayNoByChunk.get(chunk.chunkId);
      segments.push(
        `[${no}] 文件: ${file.relPath}${chunk.heading ? " > " + chunk.heading : ""} | 行号: L${chunk.startLine}-L${chunk.endLine}\n${body.join("\n")}`,
      );
    });
    if (!file.chunks.length) {
      segments.push(lines.map((line, i) => `L${i + 1} ${line}`).join("\n"));
    }
    return segments.join("\n\n");
  }).join("\n\n");
}

// 全文直读消息拼装：全文置于最前方的稳定前缀消息中，历史对话与当轮问题接在后面，
// 满足 DeepSeek 等 0-token 左前缀缓存规则，连续追问可命中 95%+ 缓存。
export function buildFullReadMessages(
  citations: Citation[],
  files: FullReadFile[],
  question: string,
  history: { role: "user" | "assistant"; content: string }[] = [],
): { role: string; content: string }[] {
  const rendered = renderFullReadFiles(citations, files);
  return [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `选中来源全文（每行带行号标记，引用时用段首的 [N] 编号）：\n\n${rendered}` },
    { role: "assistant", content: "已阅读上述选中来源全文，请提出你的问题。" },
    ...sanitizeHistory(history),
    { role: "user", content: `问题：${question}` },
  ];
}

const SEGMENTED_SYSTEM_PROMPT = [
  SYSTEM_PROMPT,
  "6. BOOK MAP RULE: The 'Book Chapter Map' (全书章节导览) provided below is strictly for global navigation, timeline/character awareness, and locating context—it has NO [N] numbers and MUST NOT be cited as evidence. Every factual claim must still be grounded in and cited from the numbered original passages [1], [2], ... provided below.",
].join("\n");

export interface SegmentedReadMessageInput {
  mapText: string;
  segmentCitations: Citation[];
  scatteredCitations: Citation[];
  question: string;
  history?: { role: "user" | "assistant"; content: string }[];
}

// 分段精读三层拼装：
// [第 0 层] 全书地图置入稳定前缀（便于多轮追问命中缓存，无 [N] 编号，只导航不作证）；
// [第 1 层] 1-3 个精选连续原文段（带 [N] 编号，保留完整剧情连贯性）；
// [第 2 层] 段外高分零散切片及邻片（补全跨章细节）+ 用户问题。
export function buildSegmentedReadMessages(
  input: SegmentedReadMessageInput,
): { role: string; content: string }[] {
  const formatCite = ({ displayNo, locator }: Citation) =>
    `[${displayNo}] 文件: ${locator.file}${locator.heading ? " > " + locator.heading : ""} | 行号: L${locator.startLine}-L${locator.endLine}\n${locator.text}`;

  const messages: { role: string; content: string }[] = [
    { role: "system", content: SEGMENTED_SYSTEM_PROMPT },
  ];
  if (input.mapText.trim()) {
    messages.push(
      { role: "user", content: `全书章节导览（仅用于全局脉络把握，无编号，不可直接引用）：\n\n${input.mapText.trim()}` },
      { role: "assistant", content: "已了解全书章节结构，请提供本轮精读原文与问题。" },
    );
  }
  messages.push(...sanitizeHistory(input.history ?? []));

  const parts: string[] = [];
  if (input.segmentCitations.length) {
    parts.push(`【精读连续原文段】\n\n${input.segmentCitations.map(formatCite).join("\n\n")}`);
  }
  if (input.scatteredCitations.length) {
    parts.push(`【补充跨章检索切片】\n\n${input.scatteredCitations.map(formatCite).join("\n\n")}`);
  }
  parts.push(`问题：${input.question}`);
  messages.push({ role: "user", content: parts.join("\n\n") });
  return messages;
}

export interface ChatProfileLike {
  baseUrl: string;
  model: string;
  secretRef?: string;
}

export type SecretResolver = (secretRef: string) => Promise<string | undefined>;

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
}

export interface StreamChatOptions {
  signal?: AbortSignal;
  onReasoning?: (token: string) => void;
  onUsage?: (usage: ChatUsage) => void;
  includeUsage?: boolean;
}

function parseUsage(raw: Record<string, unknown> | undefined): ChatUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const promptTokens = Number(raw.prompt_tokens);
  const completionTokens = Number(raw.completion_tokens);
  if (!Number.isFinite(promptTokens) && !Number.isFinite(completionTokens)) return null;
  const details = raw.prompt_tokens_details as Record<string, unknown> | undefined;
  const hit = raw.prompt_cache_hit_tokens ?? details?.cached_tokens;
  const miss = raw.prompt_cache_miss_tokens;
  return {
    promptTokens: Number.isFinite(promptTokens) ? promptTokens : 0,
    completionTokens: Number.isFinite(completionTokens) ? completionTokens : 0,
    totalTokens: Number(raw.total_tokens) || (Number(promptTokens || 0) + Number(completionTokens || 0)),
    ...(Number.isFinite(Number(hit)) ? { cacheHitTokens: Number(hit) } : {}),
    ...(Number.isFinite(Number(miss)) ? { cacheMissTokens: Number(miss) } : {}),
  };
}

// OpenAI 兼容流式对话；onToken 逐段回调，支持中断、reasoning_content 与 usage/缓存命中上报。
export async function streamChat(
  profile: ChatProfileLike,
  resolveSecret: SecretResolver,
  messages: { role: string; content: string }[],
  onToken: (token: string) => void,
  options?: StreamChatOptions,
): Promise<string> {
  const apiKey = profile.secretRef ? await resolveSecret(profile.secretRef) : undefined;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const wantUsage = options?.includeUsage !== false;
  const send = (withUsage: boolean) => {
    const payload: Record<string, unknown> = {
      model: profile.model,
      messages,
      temperature: 0.2,
      stream: true,
    };
    if (withUsage) payload.stream_options = { include_usage: true };
    return coreFetch(`${profile.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      signal: options?.signal,
      body: JSON.stringify(payload),
    });
  };
  let resp = await send(wantUsage);
  if (!resp.ok && wantUsage && (resp.status === 400 || resp.status === 422)) {
    const text = await resp.text();
    if (/stream_options|include_usage/i.test(text)) {
      resp = await send(false);
    } else {
      const err = new Error(`chat HTTP ${resp.status}: ${text.slice(0, 300)}`) as Error & {
        status?: number;
        isContextOverflow?: boolean;
      };
      err.status = resp.status;
      err.isContextOverflow = isContextLengthError(resp.status, text);
      throw err;
    }
  }
  if (!resp.ok || !resp.body) {
    const text = resp.body ? await resp.text().catch(() => "") : "";
    const err = new Error(`chat HTTP ${resp.status}: ${text.slice(0, 300)}`) as Error & {
      status?: number;
      isContextOverflow?: boolean;
    };
    err.status = resp.status;
    err.isContextOverflow = isContextLengthError(resp.status, text);
    throw err;
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      try {
        const parsed = JSON.parse(data);
        const usage = parseUsage(parsed.usage);
        if (usage) options?.onUsage?.(usage);
        const delta = parsed.choices?.[0]?.delta;
        const reasoning = delta?.reasoning_content ?? "";
        if (reasoning) options?.onReasoning?.(reasoning);
        const token = delta?.content ?? "";
        if (token) {
          full += token;
          onToken(token);
        }
      } catch { /* 半行 JSON 等下一块 */ }
    }
  }
  return full.trimStart();
}

// 非流式对话（摘要/建议问题等后台任务用）。
export async function completeChat(
  profile: ChatProfileLike,
  resolveSecret: SecretResolver,
  messages: { role: string; content: string }[],
  options?: { signal?: AbortSignal },
): Promise<string> {
  const apiKey = profile.secretRef ? await resolveSecret(profile.secretRef) : undefined;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const resp = await coreFetch(`${profile.baseUrl}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: profile.model, messages, temperature: 0.2 }),
    signal: options?.signal,
  });
  if (!resp.ok) throw new Error(`chat HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
  const data = (await resp.json()) as { choices: { message: { content: string } }[] };
  return data.choices[0]?.message?.content ?? "";
}
