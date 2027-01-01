// 泛用多步翻书引擎：模型用 get_outline / search_knowledge / read_source 逐步定位并精读原文，
// 每步读到的切片立即注册进 CitationRegistry 统一编号，终答引用 [N]；
// 接口不支持 tool calling 时自动降级为单次混合检索 + 源锚定流式作答。
import {
  buildGroundedMessages,
  sanitizeHistory,
  streamChat,
  type ChatProfileLike,
  type ChatUsage,
  type Citation,
  type CitationRegistry,
  type SecretResolver,
} from "./chat.ts";
import { coreFetch } from "./http.ts";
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
  onUsage?: (usage: ChatUsage) => void;
  onStep?: (step: AgentStepEvent) => void;
  signal?: AbortSignal;
  maxSteps?: number; // 工具执行步数预算，默认 10
  maxToolChars?: number; // 单条工具结果进上下文的字符预算，默认 48000
  segmentTargetTokens?: number; // read_segment 的目标段大小（token），默认 24000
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
  "You are a rigorous research assistant that reads long texts step by step with tools over a local knowledge base (philosophy classics, humanities works, long novels, technical books, etc.). / 你是一个借助工具逐步翻阅本地资料库的严谨研究助手（适用于哲学经典、人文社科、长篇小说、技术著作等一切长文本）。",
  "1. LANGUAGE: Always answer in the exact same language as the user's question.",
  "2. HYPOTHESIS-DRIVEN MULTI-PASS RESEARCH (FOR COUNTING / EXHAUSTIVE / COMPOUND / NEGATIVE-CONDITION QUESTIONS):",
  "   - Pass 1 (Primary Scan): Call grep_text(terms) with 4–8 formal, colloquial, brand/specific, and action terms to scan the ENTIRE corpus without Top-8 truncation. Then call read_source(chunk_ids=[...]) to batch-read suspect hits.",
  "   - Pass 2 (Indirect Hypothesis Scan — CRITICAL FOR 'WITHOUT B' / IMPLICIT STATES): Texts rarely state negative conditions literally (e.g. 'did not take pills' appears indirectly via '安全期 / 危险期 / 怀孕 / 备孕 / 宝宝 / 不能吃药'; an implicit philosophical contradiction appears via '谬误 / 悖论 / 界限 / 困境'). Formulate hypotheses from Pass 1 clues and run a SECOND grep_text on those indirect behavioral/outcome/conceptual terms!",
  "   - Cross-Chapter Context: When a key event or argument appears near a chapter boundary, use read_source(chunk_id, neighbor_radius=2 or 3) to read adjacent sections/chapters so cross-chapter cause-and-effect is never missed.",
  "   - Research Ledger (record_finding): After verifying each key hit or borderline case, call record_finding(location, grade, summary, citations) to log it as 'direct' (直接实证), 'strong_inference' (强推断，写明跨章推理链), or 'excluded' (排除项：提议/拒绝/推测/事后澄清如发现其实并非如此). Rely on your ledger for deduplication and tallying instead of raw memory.",
  "3. THREE-TIER OUTPUT & DEDUPLICATION: Strictly separate (a) Direct Evidence (实物/直接实证), (b) Strong Inference (强推断，附明确依据链), and (c) Excluded Cases (排除项及原因，绝不把事后澄清或未实施的提议混入确认次数). Deduplicate by line/chapter and state the boundary of your search terms.",
  "4. GROUNDING & CITATIONS: Every factual claim must come strictly from original passages actually read via read_source or search_knowledge. Cite inline as [1], [2] matching tool results ([N] 文件: ... | 行号: L...). Never invent facts or citation numbers.",
  "5. REFUSAL: If not found in the sources, state so plainly instead of guessing.",
  "6. READING PRECISION: Read every retrieved passage completely—if a paragraph contains a turn, rebuttal, or narrator self-correction, do not judge from only the first half. / 若同段存在转折、反驳或叙述者自我纠正，必须通读完整段落再下结论。",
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
  const resp = await coreFetch(`${profile.baseUrl}/chat/completions`, {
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
  if (tool === "grep_text") {
    const terms = Array.isArray(args.terms) ? args.terms.map(String).filter(Boolean) : [];
    return `全书扫描「${terms.slice(0, 5).join(" / ")}${terms.length > 5 ? "…" : ""}」`;
  }
  if (tool === "record_finding") {
    const gradeMap: Record<string, string> = {
      direct: "直接实证",
      strong_inference: "强推断",
      excluded: "排除项",
    };
    const grade = gradeMap[String(args.grade ?? "")] ?? "线索";
    const loc = String(args.location ?? "").trim().slice(0, 20);
    return `登记台账（${grade}${loc ? " · " + loc : ""}）`;
  }
  if (tool === "search_knowledge") {
    const query = String(args.query ?? "").trim();
    return `语义检索「${query.slice(0, 24)}」`;
  }
  if (tool === "read_segment") {
    const idx = Number(args.segment_index);
    return Number.isInteger(idx) && idx >= 0 ? `精读连续原文段 #${idx}` : "查看分段目录";
  }
  if (tool === "read_source") {
    if (Array.isArray(args.chunk_ids) && args.chunk_ids.length) {
      return `批量精读 ${args.chunk_ids.length} 处片段（#${args.chunk_ids.slice(0, 3).join(", #")}${args.chunk_ids.length > 3 ? "…" : ""}）`;
    }
    const chunkId = Number(args.chunk_id);
    return Number.isFinite(chunkId) ? `精读片段 #${chunkId}` : "精读片段";
  }
  return `调用 ${tool}`;
}

interface FindingRecord {
  location: string;
  grade: "direct" | "strong_inference" | "excluded";
  summary: string;
  citations: number[];
}

function formatLedger(ledger: FindingRecord[]): string {
  if (!ledger.length) return "当前研究台账为空。";
  const groups: { key: FindingRecord["grade"]; label: string }[] = [
    { key: "direct", label: "直接实证" },
    { key: "strong_inference", label: "强推断" },
    { key: "excluded", label: "排除项" },
  ];
  const lines = [`当前研究台账（共 ${ledger.length} 条）：`];
  for (const g of groups) {
    const items = ledger.filter((x) => x.grade === g.key);
    if (!items.length) continue;
    lines.push(`【${g.label}（${items.length}）】`);
    for (const item of items) {
      const citePart = item.citations.length ? ` [${item.citations.join(", ")}]` : "";
      lines.push(`- ${item.location}：${item.summary}${citePart}`);
    }
  }
  return lines.join("\n");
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
  const maxSteps = Math.max(1, options.maxSteps ?? 10);
  const maxToolChars = options.maxToolChars ?? 48000;
  const segmentTargetTokens = options.segmentTargetTokens ?? 24000;
  const ledger: FindingRecord[] = [];
  const openaiTools = [
    {
      type: "function",
      function: {
        name: "grep_text",
        description: "【首选穷举工具】在当前选中资料中用 4–8 个同义词、俗称、品牌/专名、关联动作或反向间接词做全书精确字面扫描，返回每词命中行数及全部命中位置（chunk_id + 行号 + 预览），不做 Top-8 截断。支持多轮不同假设分别调用！",
        parameters: {
          type: "object",
          properties: {
            terms: { type: "array", items: { type: "string" }, description: "4-8 个同义词/俗称/具体指代/关联或间接词列表" },
            limit: { type: "integer", description: "最多返回明细条数，默认 40，最大 80" },
          },
          required: ["terms"],
          additionalProperties: false,
        },
      },
    },
    ...TOOL_DEFINITIONS.map((d) => {
      if (d.name === "read_source") {
        return {
          type: "function",
          function: {
            name: d.name,
            description: "按单个 chunk_id 或批量 chunk_ids（最多 12 个）读取完整原文及前后相邻片段，用于逐处核验 grep_text 命中的所有可疑上下文或跨章追查因果。",
            parameters: {
              type: "object",
              properties: {
                chunk_id: { type: "integer", description: "单个切片 id" },
                chunk_ids: { type: "array", items: { type: "integer" }, description: "批量切片 id（最多 12 个），一次核验多处命中" },
                neighbor_radius: { type: "integer", description: "前后各带几片，批量核验建议 0 或 1，跨章因果追查建议 2-3，最大 5" },
              },
              additionalProperties: false,
            },
          },
        };
      }
      if (d.name === "search_knowledge") {
        return {
          type: "function",
          function: {
            name: d.name,
            description: "语义+关键词混合检索（仅返回 Top-K 片段）。仅用于找模糊语义线索；严禁用于计数/穷举/全书追踪题（此类问题必须先用 grep_text 扫全书）。",
            parameters: d.inputSchema,
          },
        };
      }
      return {
        type: "function",
        function: { name: d.name, description: d.description, parameters: d.inputSchema },
      };
    }),
    {
      type: "function",
      function: {
        name: "read_segment",
        description: "按章节边界读取整段连续原文（适合追踪跨章长剧情/人物变化）。省略 segment_index 或传 -1 可查看全书分段目录；传 0, 1, 2... 精读对应整段原文。",
        parameters: {
          type: "object",
          properties: {
            segment_index: { type: "integer", description: "分段序号（0 起）；省略或 -1 返回分段目录" },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: "record_finding",
        description: "将已读原文核实后的单条证据登记到研究台账中（自动去重、按证据等级分组汇总），避免多轮翻书后靠记忆硬撑或前后矛盾。",
        parameters: {
          type: "object",
          properties: {
            location: { type: "string", description: "位置标识，如「第137-138章 / L16200」或「第二篇第三节」" },
            grade: { type: "string", enum: ["direct", "strong_inference", "excluded"], description: "direct=直接实证, strong_inference=强推断, excluded=排除项（提议/拒绝/推测/事后澄清）" },
            summary: { type: "string", description: "一句话事实摘要或排除原因" },
            citations: { type: "array", items: { type: "integer" }, description: "对应的 [N] 引用编号列表" },
          },
          required: ["location", "grade", "summary"],
          additionalProperties: false,
        },
      },
    },
  ];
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
      let result: ToolResult;
      if (name === "grep_text") {
        result = options.tools.grepText(
          Array.isArray(args.terms) ? args.terms.map(String) : [],
          typeof args.limit === "number" ? args.limit : 40,
        );
      } else if (name === "read_segment") {
        const segIdx = typeof args.segment_index === "number" ? args.segment_index : undefined;
        result = options.tools.readSegment(segIdx, segmentTargetTokens);
      } else if (name === "record_finding") {
        const location = String(args.location ?? "").trim() || `条目#${ledger.length + 1}`;
        const rawGrade = String(args.grade ?? "");
        const grade: FindingRecord["grade"] =
          rawGrade === "direct" || rawGrade === "strong_inference" || rawGrade === "excluded"
            ? rawGrade
            : "excluded";
        const summary = String(args.summary ?? "").trim();
        const cites = Array.isArray(args.citations)
          ? [...new Set(args.citations.map(Number).filter((n) => Number.isFinite(n) && n > 0))]
          : [];
        const existingIdx = ledger.findIndex((x) => x.location.toLowerCase() === location.toLowerCase());
        const record: FindingRecord = { location, grade, summary, citations: cites };
        if (existingIdx >= 0) ledger[existingIdx] = record;
        else ledger.push(record);
        result = { content: [{ type: "text", text: formatLedger(ledger) }], structuredContent: { ledger } };
      } else if (name === "read_source" && Array.isArray(args.chunk_ids) && args.chunk_ids.length) {
        result = options.tools.readSources(
          args.chunk_ids.map(Number),
          typeof args.neighbor_radius === "number" ? args.neighbor_radius : 1,
        );
      } else {
        result = await options.tools.call(name, args);
      }
      const stepEvent: AgentStepEvent = { step: steps.length + 1, tool: name, summary: describeStep(name, args) };
      steps.push(stepEvent);
      options.onStep?.(stepEvent);
      const locators = extractLocators(result);
      let content: string;
      if (locators.length) {
        content = formatToolCitations(options.citations.register(locators), maxToolChars);
        const dist = typeof result.structuredContent?.distribution === "string"
          ? result.structuredContent.distribution.trim()
          : "";
        if (dist) content += `\n\n${dist}`;
      } else {
        content = result.content.map((p) => p.text).join("\n") || "(工具无返回内容)";
      }
      messages.push({ role: "tool", tool_call_id: call.id ?? "", content });
    }
    if (round + 1 >= maxSteps) {
      // 步数预算用尽且仍有待综合作答的工具结果：附带已登记台账并流式收尾
      const synth = ledger.length
        ? `${SYNTHESIS_PROMPT}\n\n${formatLedger(ledger)}`
        : SYNTHESIS_PROMPT;
      messages.push({ role: "user", content: synth });
      const answer = await streamChat(options.profile, options.resolveSecret, messages, options.onToken, {
        signal: options.signal,
        onReasoning: options.onReasoning,
        onUsage: options.onUsage,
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
