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
      content:
        "你是一个严谨的本地资料库研究助手。所有事实必须来自给定来源，每个关键论断后用 [N] 标注来源编号，编号必须与来源一致。" +
        "来源未提及则直接说明当前选中的资料中未找到相关内容，禁止用通用知识补充。用与问题相同的语言回答。转述为主，不要大段复制原文。",
    },
    ...history,
    // 检索片段紧贴当轮用户消息，不进系统提示词，保住 prompt cache 前缀稳定
    { role: "user", content: `来源片段：\n\n${sources}\n\n问题：${question}` },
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
