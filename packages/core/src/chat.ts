// 对话层：源锚定提示词、CitationRegistry 统一编号、容错引用解析、流式 chat。
// 引用编号归客户端：检索片段先注册拿展示号，模型只引用展示号；
// 解析端容忍 [N1]、[N] 等小模型格式漂移（Spike 3 与真实语料实测）。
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

// 容忍 [1]、[N1]、[N]1、【1】等漂移写法，统一抽出编号。
export function parseCitationNumbers(text: string): number[] {
  const numbers = new Set<number>();
  for (const match of text.matchAll(/\[(?:N)?(\d+)\]|\[N\](\d+)|【(\d+)】/g)) {
    const n = Number(match[1] ?? match[2] ?? match[3]);
    if (n > 0) numbers.add(n);
  }
  return [...numbers].sort((a, b) => a - b);
}

const SYSTEM_PROMPT =
  "你是一个严谨的本地资料库研究助手。所有事实必须来自给定来源，每个关键论断后用 [N] 标注来源编号，编号必须与来源一致。" +
  "来源未提及则直接说明当前选中的资料中未找到相关内容，禁止用通用知识补充。用与问题相同的语言回答。转述为主，不要大段复制原文。";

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
    ...history,
    // 检索片段紧贴当轮用户消息，不进系统提示词，保住 prompt cache 前缀稳定
    { role: "user", content: `来源片段：\n\n${sources}\n\n问题：${question}` },
  ];
}


// ---- 全文直读双模式路由 ----
// 勾选来源估算 token <= chat profile 的 fullReadMaxTokens 时走全文直读
// （整篇带行号标记进上下文，引用单位仍是 chunk），超过走混合检索。
// token 估算为保守近似（宁可高估、提前切检索，也不撑爆上下文）：
// CJK 字符按 1 token/字（实际多为 0.6~1），其余字符按 3 字符/token
// （英文实际约 4 字符/token）；另加每行行号标记与每片标题头的开销。
export type ChatMode = "full-read" | "retrieval";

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
  return Math.ceil(cjk + other / 3);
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

// fullReadMaxTokens <= 0 表示禁用全文直读，恒走检索。
export function decideChatMode(estimatedTokens: number, fullReadMaxTokens: number): ChatMode {
  return fullReadMaxTokens > 0 && estimatedTokens <= fullReadMaxTokens ? "full-read" : "retrieval";
}

// 全文直读消息拼装：按 chunk 切段覆盖文件全部行（标题/空行等 chunk 间隙
// 并入其后一片，文末余行并入最后一片），每行带 L<行号> 标记，
// 每段以 CitationRegistry 分配的 [N] 开头，模型引用 [N] 即可跳回该片原文。
export function buildFullReadMessages(
  citations: Citation[],
  files: FullReadFile[],
  question: string,
  history: { role: "user" | "assistant"; content: string }[] = [],
): { role: string; content: string }[] {
  const displayNoByChunk = new Map(citations.map((c) => [c.locator.chunkId, c.displayNo]));
  const rendered = files.map((file) => {
    const lines = file.text.split("\n");
    const segments: string[] = [];
    let cursor = 1; // 下一段起始行（1-based）
    file.chunks.forEach((chunk, i) => {
      const isLast = i === file.chunks.length - 1;
      const segEnd = isLast ? lines.length : Math.max(chunk.endLine, cursor - 1);
      const body: string[] = [];
      for (let ln = cursor; ln <= segEnd; ln++) body.push(`L${ln} ${lines[ln - 1] ?? ""}`);
      const no = displayNoByChunk.get(chunk.chunkId);
      segments.push(
        `[${no}] 文件: ${file.relPath}${chunk.heading ? " > " + chunk.heading : ""} | 行号: L${chunk.startLine}-L${chunk.endLine}\n${body.join("\n")}`,
      );
      cursor = segEnd + 1;
    });
    if (!file.chunks.length) {
      segments.push(lines.map((line, i) => `L${i + 1} ${line}`).join("\n"));
    }
    return segments.join("\n\n");
  }).join("\n\n");
  return [
    { role: "system", content: SYSTEM_PROMPT },
    ...history,
    // 全文紧贴当轮用户消息，与检索模式一致，保住 prompt cache 前缀稳定
    { role: "user", content: `选中来源全文（每行带行号标记，引用时用段首的 [N] 编号）：\n\n${rendered}\n\n问题：${question}` },
  ];
}

export interface ChatProfileLike {
  baseUrl: string;
  model: string;
  secretRef?: string;
}

export type SecretResolver = (secretRef: string) => Promise<string | undefined>;

// OpenAI 兼容流式对话；onToken 逐段回调，返回完整文本。
export async function streamChat(
  profile: ChatProfileLike,
  resolveSecret: SecretResolver,
  messages: { role: string; content: string }[],
  onToken: (token: string) => void,
): Promise<string> {
  const apiKey = profile.secretRef ? await resolveSecret(profile.secretRef) : undefined;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const resp = await fetch(`${profile.baseUrl}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: profile.model, messages, temperature: 0.2, stream: true }),
  });
  if (!resp.ok || !resp.body) {
    throw new Error(`chat HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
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
        const token = parsed.choices?.[0]?.delta?.content ?? "";
        if (token) {
          full += token;
          onToken(token);
        }
      } catch { /* 半行 JSON 等下一块 */ }
    }
  }
  return full;
}

// 非流式对话（摘要/建议问题等后台任务用）。
export async function completeChat(
  profile: ChatProfileLike,
  resolveSecret: SecretResolver,
  messages: { role: string; content: string }[],
): Promise<string> {
  const apiKey = profile.secretRef ? await resolveSecret(profile.secretRef) : undefined;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const resp = await fetch(`${profile.baseUrl}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ model: profile.model, messages, temperature: 0.2 }),
  });
  if (!resp.ok) throw new Error(`chat HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
  const data = (await resp.json()) as { choices: { message: { content: string } }[] };
  return data.choices[0]?.message?.content ?? "";
}
