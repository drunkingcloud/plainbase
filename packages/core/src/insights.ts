// 来源理解层：导入后生成摘要 + 建议问题（对标 Notebook 的 source guide），
// 以及把回答存为 AI 笔记。AI 笔记默认不勾选为来源，防幻觉自循环。
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chunkText } from "./chunker.ts";
import { completeChat, type ChatProfileLike, type SecretResolver } from "./chat.ts";
import type { KnowledgeBase } from "./db.ts";
import type { Citation } from "./chat.ts";

export interface SourceInsight {
  summary: string;
  suggestedQuestions: string[];
}

export function parseInsight(text: string): SourceInsight {
  const jsonMatch = text.match(/\{[\s\S]*\}/);
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0]);
      if (typeof parsed.summary === "string") {
        return {
          summary: parsed.summary,
          suggestedQuestions: Array.isArray(parsed.questions)
            ? parsed.questions.filter((q: unknown) => typeof q === "string").slice(0, 4)
            : [],
        };
      }
    } catch { /* 落到纯文本兜底 */ }
  }
  return { summary: text.trim().slice(0, 500), suggestedQuestions: [] };
}

export async function generateInsight(
  profile: ChatProfileLike,
  resolveSecret: SecretResolver,
  fileName: string,
  textSample: string,
): Promise<SourceInsight> {
  const answer = await completeChat(profile, resolveSecret, [
    {
      role: "system",
      content:
        "你为本地资料库生成来源导读。只根据给定文本，输出 JSON，不要输出其他内容：" +
        '{"summary": "两三句话概括这份资料讲什么", "questions": ["可以向这份资料提的四个具体问题"]}' +
        "用与文本相同的语言。问题必须能从文本中找到答案，不要问文本之外的事。",
    },
    { role: "user", content: `文件名：${fileName}\n\n${textSample}` },
  ]);
  return parseInsight(answer);
}

export interface SaveNoteResult {
  relPath: string;
  chunkIds: number[];
}

// 回答存为笔记本 notes/ 下的 .md，引用定位一并落盘；索引时标记 is_ai_note。
export async function saveAnswerAsNote(
  kb: KnowledgeBase,
  notebookId: string,
  rootPath: string,
  question: string,
  answer: string,
  citations: Citation[],
): Promise<SaveNoteResult> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const title = question.replace(/\s+/g, " ").slice(0, 40) || "未命名笔记";
  const relPath = join("notes", `${stamp}-${title.replace(/[\\/:*?"<>|]/g, "")}.md`);
  const citationLines = citations.map(({ displayNo, locator }) =>
    `- [${displayNo}] ${locator.file}${locator.heading ? " > " + locator.heading : ""} L${locator.startLine}-L${locator.endLine} (sha256: ${locator.fileSha256.slice(0, 12)}…)`,
  );
  const content = [
    `# ${title}`,
    "",
    `> AI 生成笔记，生成于 ${new Date().toISOString()}。默认不作为检索来源，勾选后才参与回答。`,
    "",
    "## 问题",
    "",
    question,
    "",
    "## 回答",
    "",
    answer,
    "",
    "## 引用来源",
    "",
    ...(citationLines.length ? citationLines : ["（无引用）"]),
    "",
  ].join("\n");
  await mkdir(join(rootPath, "notes"), { recursive: true });
  await writeFile(join(rootPath, relPath), content, "utf-8");
  const sha256 = createHash("sha256").update(content).digest("hex");
  const chunkIds = kb.indexFile(notebookId, relPath, sha256, "utf-8", chunkText(content), true) ?? [];
  return { relPath, chunkIds };
}
