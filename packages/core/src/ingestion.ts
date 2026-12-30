// 目录扫描与索引：只收 .txt/.md，尊重 .kbignore，编码探测，哈希增量。
// 云端 embedding 必须先有逐笔记本显式同意，否则拒绝发送文本。
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { decodeText, normalizeNewlines } from "./encoding.ts";
import { chunkText } from "./chunker.ts";
import type { KnowledgeBase } from "./db.ts";
import type { EmbedFn } from "./providers.ts";

export interface ScanResult {
  indexed: string[];
  unchanged: string[];
  skipped: { path: string; reason: string }[];
  embeddedChunks: number;
}

function ignoreMatcher(patterns: string[]): (relPath: string) => boolean {
  const regexes = patterns
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith("#"))
    .map((p) => {
      const escaped = p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, ".");
      return new RegExp(`(^|/)${escaped}($|/)`);
    });
  return (relPath) => regexes.some((r) => r.test(relPath.split(sep).join("/")));
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.name !== ".kbignore") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else if (/\.(txt|md)$/i.test(entry.name)) out.push(full);
  }
  return out;
}

export interface ScanProgress {
  phase: "walking" | "indexing" | "embedding" | "unchanged" | "skipped" | "done";
  totalFiles: number;
  doneFiles: number;
  currentFile?: string;
  indexedFiles: number;
  embeddedChunks: number;
}

export interface ScanDeps {
  kb: KnowledgeBase;
  notebookId: string;
  rootPath: string;
  embed?: EmbedFn;
  embeddingProfileId?: string;
  embeddingIsLocal?: boolean;
  onProgress?: (progress: ScanProgress) => void;
}

export async function scanNotebook(deps: ScanDeps): Promise<ScanResult> {
  const { kb, notebookId, rootPath } = deps;
  if (deps.embed && !deps.embeddingIsLocal && !kb.cloudIndexingConsent(notebookId)) {
    throw new Error("云端 embedding 未获该笔记本的显式同意，拒绝发送本地文本。先开启同意或改用本地模型。");
  }
  let patterns: string[] = [];
  try {
    patterns = (await readFile(join(rootPath, ".kbignore"), "utf-8")).split("\n");
  } catch { /* 无 .kbignore 时不排除 */ }
  const ignored = ignoreMatcher(patterns);

  const result: ScanResult = { indexed: [], unchanged: [], skipped: [], embeddedChunks: 0 };
  const files = await walk(rootPath);
  const report = (phase: ScanProgress["phase"], doneFiles: number, currentFile?: string) =>
    deps.onProgress?.({
      phase, totalFiles: files.length, doneFiles, currentFile,
      indexedFiles: result.indexed.length, embeddedChunks: result.embeddedChunks,
    });
  report("walking", 0);
  let doneFiles = 0;
  for (const fullPath of files) {
    const relPath = relative(rootPath, fullPath);
    if (ignored(relPath)) {
      result.skipped.push({ path: relPath, reason: ".kbignore" });
      doneFiles += 1;
      report("skipped", doneFiles, relPath);
      continue;
    }
    report("indexing", doneFiles, relPath);
    const bytes = await readFile(fullPath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const { text, encoding } = decodeText(bytes);
    const chunks = chunkText(normalizeNewlines(text));
    const chunkIds = kb.indexFile(notebookId, relPath, sha256, encoding, chunks);
    if (chunkIds === null) {
      if (deps.embed && deps.embeddingProfileId) {
        const missing = kb.missingEmbeddingChunks(notebookId, relPath, deps.embeddingProfileId);
        if (missing.length) {
          report("embedding", doneFiles, relPath);
          const vectors = await deps.embed(missing.map((m) => m.text), "document");
          kb.storeEmbeddings(deps.embeddingProfileId, missing.map((m, i) => ({ chunkId: m.chunkId, vector: vectors[i] })));
          result.embeddedChunks += missing.length;
          result.indexed.push(relPath);
          doneFiles += 1;
          report("indexing", doneFiles, relPath);
          continue;
        }
      }
      result.unchanged.push(relPath);
      doneFiles += 1;
      report("unchanged", doneFiles, relPath);
      continue;
    }
    result.indexed.push(relPath);
    if (deps.embed && deps.embeddingProfileId && chunkIds.length) {
      report("embedding", doneFiles, relPath);
      const vectors = await deps.embed(chunks.map((c) => c.text), "document");
      kb.storeEmbeddings(deps.embeddingProfileId, chunkIds.map((chunkId, i) => ({ chunkId, vector: vectors[i] })));
      result.embeddedChunks += chunkIds.length;
    }
    doneFiles += 1;
    report("indexing", doneFiles, relPath);
  }
  report("done", doneFiles);
  return result;
}
