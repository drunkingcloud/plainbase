// 泛用多步翻书引擎：模型用 get_outline / search_knowledge / read_source 逐步定位并精读原文，
// 每步读到的切片立即注册进 CitationRegistry 统一编号，终答引用 [N]；
// 接口不支持 tool calling 时自动降级为单次混合检索 + 源锚定流式作答。
import {
  buildGroundedMessages,
  sanitizeHistory,
  streamChat,
  type ChatProfileLike,
  type Citation,
  type CitationRegistry,
  type SecretResolver,
} from "./chat.ts";
import { TOOL_DEFINITIONS, type KnowledgeTools, type ToolResult } from "./tools.ts";
import type { SourceLocator } from "./types.ts";

export interface AgentStepEvent {
  step: number; // 工具执行序号，从 1 开始
  tool: string;
  summary: string; // 简洁中文进度，如「查看目录」「检索「…」」「精读片段 #123」
}

export interface AgenticChatResult {
  answer: string;
  mode: "agentic" | "retrieval"; // retrieval = 接口不支持 tool calling 的降级
  steps: AgentStepEvent[];
  fallbackReason?: string;
}

export interface AgenticChatOptions {
  profile: ChatProfileLike;
  resolveSecret: SecretResolver;
  tools: KnowledgeTools; // scope 已在构造时锁死，工具参数无法扩大可见范围
  question: string;
  history?: { role: "user" | "assistant"; content: string }[];
  citations: CitationRegistry;
  onToken: (token: string) => void;
  onReasoning?: (token: string) => void;
  onStep?: (step: AgentStepEvent) => void;
  signal?: AbortSignal;
  maxSteps?: number; // 工具执行步数预算，默认 4
  maxToolChars?: number; // 单条工具结果进上下文的字符预算，默认 24000
  fallbackSearch: () => Promise<SourceLocator[]>; // 接口不支持 tool calling 时的降级检索回调
}

// OpenAI 兼容消息体：工具轮非流式使用；多余字段原样透传给 streamChat。
interface AgentMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: RawToolCall[];
  tool_call_id?: string;
}

interface RawToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

const AGENT_SYSTEM_PROMPT = [
  "You are a rigorous research assistant that reads long texts step by step with tools over a local knowledge base. The corpus may be philosophy classics, humanities and social science works, long novels, technical long-form documents, or any other long text. / 你是一个借助工具逐步翻阅本地资料库的严谨研究助手，语料可以是哲学经典、人文社科著作、长篇小说、技术长文等一切长文本。",
  "1. LANGUAGE: Always answer in the exact same language as the user's question.",
  "2. STRATEGY: For broad or cross-chapter questions, first call get_outline to see the structure, then search_knowledge to find leads, then read_source on the returned chunk_id to read the key original text continuously (neighbor_radius extends context). Do not call tools you do not need.",
  "3. GROUNDING: Every factual claim must come strictly from the original text you actually read via tools. Cite inline as [1], [2] using the numbers marked in tool results (format: [N] 文件: ... | 行号: L...). Never invent facts, never fabricate citation numbers, never use outside knowledge. If the same paragraph or section contains a turn, rebuttal, or narrator self-correction, read the complete paragraph before drawing conclusions; never judge from the first clause alone. / 若同一段落或章节内存在转折、反驳或叙述者自我纠正，必须通读完整段落后再下结论，不得仅凭前半句断章取义。",
  "4. REFUSAL: If the tools do not surface the answer, say so plainly in the user's language instead of guessing.",
  "5. STYLE: Paraphrase concisely instead of copying large verbatim blocks. Once you have enough evidence, stop calling tools and give the final answer directly.",
].join("\n");

// 步数预算用尽后的综合作答指令。
const SYNTHESIS_PROMPT =
  "工具调用步数已达上限。请基于以上已读原文直接综合作答用户问题，引用继续使用工具结果中的 [N] 编号，不要编造未读到的内容。";

// 带 HTTP 状态与响应体的错误：调用方据此判断能否降级；消息不含任何密钥信息。
class ChatHttpError extends Error {
  status: number;
  body: string;
  constructor(status: number, body: string) {
    super(`chat HTTP ${status}: ${body.slice(0, 300)}`);
    this.status = status;
    this.body = body;
  }
}

// 接口不支持 tool calling 的判定：HTTP 400/422，或错误文本含 tool/function 不支持字样。
function toolCallingUnsupported(status: number, body: string): boolean {
  if (status === 400 || status === 422) return true;
  const mentionsTool = /tool|function|工具/i.test(body);
  const saysUnsupported = /not\s*support|unsupport|不支持/i.test(body);
  return mentionsTool && saysUnsupported;
}

// 非流式一轮对话（工具轮）：带 tools 请求模型的下一步动作。
async function chatRound(
  profile: ChatProfileLike,
  resolveSecret: SecretResolver,
  messages: AgentMessage[],
  options: { signal?: AbortSignal; tools?: unknown[] },
): Promise<{ content: string; reasoning: string; toolCalls: RawToolCall[] }> {
  const apiKey = profile.secretRef ? await resolveSecret(profile.secretRef) : undefined;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const body: Record<string, unknown> = { model: profile.model, messages, temperature: 0.2, stream: false };
  if (options.tools?.length) body.tools = options.tools;
  const resp = await fetch(`${profile.baseUrl}/chat/completions`, {
    method: "POST",
    headers,
    signal: options.signal,
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new ChatHttpError(resp.status, await resp.text());
  const data = (await resp.json()) as {
    choices?: { message?: { content?: string | null; reasoning_content?: string | null; tool_calls?: RawToolCall[] } }[];
  };
  const message = data.choices?.[0]?.message;
  return {
    content: message?.content ?? "",
    reasoning: message?.reasoning_content ?? "",
    toolCalls: Array.isArray(message?.tool_calls) ? message.tool_calls : [],
  };
}

function parseToolArgs(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function describeStep(tool: string, args: Record<string, unknown>): string {
  if (tool === "get_outline") return "查看目录";
  if (tool === "list_sources") return "查看来源列表";
  if (tool === "search_knowledge") {
    const query = String(args.query ?? "").trim();
    return `检索「${query.slice(0, 24)}」`;
  }
  if (tool === "read_source") {
    const chunkId = Number(args.chunk_id);
    return Number.isFinite(chunkId) ? `精读片段 #${chunkId}` : "精读片段";
  }
  return `调用 ${tool}`;
}

// 工具结果进上下文：按 CitationRegistry 分配的展示编号标注文件与行号，超出预算截断并提示综合作答。
function formatToolCitations(citations: Citation[], maxToolChars: number): string {
  const body = citations
    .map((c) =>
      `[${c.displayNo}] 文件: ${c.locator.file}${c.locator.heading ? " > " + c.locator.heading : ""} | 行号: L${c.locator.startLine}-L${c.locator.endLine}\n${c.locator.text}`,
    )
    .join("\n\n");
  if (body.length <= maxToolChars) return body;
  return `${body.slice(0, maxToolChars)}\n\n(工具结果已超出字符预算，此处截断；预算已满，请直接基于已读内容综合作答。)`;
}

function extractLocators(result: ToolResult): SourceLocator[] {
  const raw = result.structuredContent?.locators;
  return Array.isArray(raw) ? (raw as SourceLocator[]) : [];
}

export async function runAgenticChat(options: AgenticChatOptions): Promise<AgenticChatResult> {
  const maxSteps = Math.max(1, options.maxSteps ?? 4);
  const maxToolChars = options.maxToolChars ?? 24000;
  const openaiTools = TOOL_DEFINITIONS.map((d) => ({
    type: "function",
    function: { name: d.name, description: d.description, parameters: d.inputSchema },
  }));
  const messages: AgentMessage[] = [
    { role: "system", content: AGENT_SYSTEM_PROMPT },
    ...sanitizeHistory(options.history ?? []),
    { role: "user", content: options.question },
  ];
  const steps: AgentStepEvent[] = [];

  for (let round = 0; ; round++) {
    let reply: { content: string; reasoning: string; toolCalls: RawToolCall[] };
    try {
      reply = await chatRound(options.profile, options.resolveSecret, messages, {
        signal: options.signal,
        tools: openaiTools,
      });
    } catch (err) {
      // 仅第 1 轮带 tools 的请求检测不支持并自动降级；后续轮失败按原样抛出
      if (round === 0 && err instanceof ChatHttpError && toolCallingUnsupported(err.status, err.body)) {
        return runRetrievalFallback(options, err);
      }
      throw err;
    }
    if (reply.reasoning) options.onReasoning?.(reply.reasoning);
    if (!reply.toolCalls.length) {
      // 模型直接作答：reasoning 已先回调，正文整段经 onToken 输出
      const answer = reply.content.trimStart();
      options.onToken(answer);
      return { answer, mode: "agentic", steps };
    }
    messages.push({ role: "assistant", content: reply.content, tool_calls: reply.toolCalls });
    for (const call of reply.toolCalls) {
      const name = call.function?.name ?? "";
      const args = parseToolArgs(call.function?.arguments);
      const result = await options.tools.call(name, args);
      const stepEvent: AgentStepEvent = { step: steps.length + 1, tool: name, summary: describeStep(name, args) };
      steps.push(stepEvent);
      options.onStep?.(stepEvent);
      const locators = extractLocators(result);
      const content = locators.length
        ? // search_knowledge / read_source：立即注册引用，按展示编号回填给模型
          formatToolCitations(options.citations.register(locators), maxToolChars)
        : result.content.map((p) => p.text).join("\n") || "(工具无返回内容)";
      messages.push({ role: "tool", tool_call_id: call.id ?? "", content });
    }
    if (steps.length >= maxSteps) {
      // 步数预算用尽且仍有待综合作答的工具结果：追加综合作答指令，流式收尾
      messages.push({ role: "user", content: SYNTHESIS_PROMPT });
      const answer = await streamChat(options.profile, options.resolveSecret, messages, options.onToken, {
        signal: options.signal,
        onReasoning: options.onReasoning,
      });
      return { answer, mode: "agentic", steps };
    }
  }
}

// 接口不支持 tool calling：单次混合检索 -> 注册引用 -> 源锚定提示词 -> 流式作答。
async function runRetrievalFallback(options: AgenticChatOptions, err: ChatHttpError): Promise<AgenticChatResult> {
  const locators = await options.fallbackSearch();
  const registered = options.citations.register(locators);
  const messages = buildGroundedMessages(registered, options.question, options.history ?? []);
  const answer = await streamChat(options.profile, options.resolveSecret, messages, options.onToken, {
    signal: options.signal,
    onReasoning: options.onReasoning,
  });
  return {
    answer,
    mode: "retrieval",
    steps: [],
    fallbackReason: `接口不支持 tool calling（HTTP ${err.status}），已自动降级为单次混合检索作答`,
  };
}
