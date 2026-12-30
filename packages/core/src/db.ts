// SQLite 存储层薄封装：隔离 node:sqlite 仍在演进的 API。
// FTS5（bigram 预切分）+ 预归一化 Float32 BLOB 向量；白名单在 SQL 层先过滤。
import { DatabaseSync } from "node:sqlite";
import { toFtsText, toFtsQuery } from "./tokenizer.ts";
import { l2Normalize, vecToBlob, blobToVec, topKCosine } from "./vector-math.ts";
import type { Chunk } from "./chunker.ts";
import type { Scope, SourceLocator } from "./types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS notebooks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  root_path TEXT NOT NULL,
  cloud_indexing_consent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id),
  rel_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  encoding TEXT NOT NULL,
  char_count INTEGER NOT NULL,
  is_ai_note INTEGER NOT NULL DEFAULT 0,
  summary TEXT,
  indexed_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(notebook_id, rel_path)
);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  heading TEXT NOT NULL DEFAULT '',
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(file_id, seq);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(body);
CREATE TABLE IF NOT EXISTS embeddings (
  chunk_id INTEGER NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL,
  dim INTEGER NOT NULL,
  vector BLOB NOT NULL,
  PRIMARY KEY (chunk_id, profile_id)
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY,
  notebook_id TEXT NOT NULL REFERENCES notebooks(id),
  title TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS citations (
  id INTEGER PRIMARY KEY,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  display_no INTEGER NOT NULL,
  chunk_id INTEGER,
  file_rel_path TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  heading TEXT NOT NULL DEFAULT '',
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  quote_snapshot TEXT NOT NULL
);
`;

export interface FileRecord {
  id: number; notebookId: string; relPath: string; sha256: string;
  encoding: string; charCount: number; isAiNote: boolean; summary: string | null;
  suggestedQuestions: string[];
}

export class KnowledgeBase {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
    const cols = this.db.prepare("PRAGMA table_info(files)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "suggested_questions")) {
      this.db.exec("ALTER TABLE files ADD COLUMN suggested_questions TEXT");
    }
  }

  close(): void { this.db.close(); }

  assertFts5(): boolean {
    const rows = this.db.prepare("PRAGMA compile_options").all() as { compile_options: string }[];
    return rows.some((r) => r.compile_options === "ENABLE_FTS5");
  }

  upsertNotebook(id: string, name: string, rootPath: string): void {
    this.db.prepare(
      "INSERT INTO notebooks(id, name, root_path) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, root_path = excluded.root_path",
    ).run(id, name, rootPath);
  }

  setCloudIndexingConsent(notebookId: string, consent: boolean): void {
    this.db.prepare("UPDATE notebooks SET cloud_indexing_consent = ? WHERE id = ?").run(consent ? 1 : 0, notebookId);
  }

  cloudIndexingConsent(notebookId: string): boolean {
    const row = this.db.prepare("SELECT cloud_indexing_consent AS c FROM notebooks WHERE id = ?").get(notebookId) as { c: number } | undefined;
    return row?.c === 1;
  }

  // 写入/更新一个文件及其切片；内容哈希未变时跳过，返回 null。
  indexFile(notebookId: string, relPath: string, sha256: string, encoding: string, chunks: Chunk[], isAiNote = false): number[] | null {
    const existing = this.db.prepare("SELECT id, sha256 FROM files WHERE notebook_id = ? AND rel_path = ?").get(notebookId, relPath) as { id: number; sha256: string } | undefined;
    if (existing && existing.sha256 === sha256) return null;
    const charCount = chunks.reduce((s, c) => s + c.text.length, 0);
    this.db.exec("BEGIN");
    try {
      let fileId: number;
      if (existing) {
        fileId = existing.id;
        const old = this.db.prepare("SELECT id FROM chunks WHERE file_id = ?").all(fileId) as { id: number }[];
        for (const { id } of old) this.db.prepare("DELETE FROM chunks_fts WHERE rowid = ?").run(id);
        this.db.prepare("DELETE FROM chunks WHERE file_id = ?").run(fileId);
        this.db.prepare("UPDATE files SET sha256 = ?, encoding = ?, char_count = ?, indexed_at = datetime('now') WHERE id = ?").run(sha256, encoding, charCount, fileId);
      } else {
        const info = this.db.prepare(
          "INSERT INTO files(notebook_id, rel_path, sha256, encoding, char_count, is_ai_note) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(notebookId, relPath, sha256, encoding, charCount, isAiNote ? 1 : 0);
        fileId = Number(info.lastInsertRowid);
      }
      const chunkIds: number[] = [];
      const insertChunk = this.db.prepare("INSERT INTO chunks(file_id, seq, heading, start_line, end_line, text) VALUES (?, ?, ?, ?, ?, ?)");
      const insertFts = this.db.prepare("INSERT INTO chunks_fts(rowid, body) VALUES (?, ?)");
      chunks.forEach((chunk, seq) => {
        const info = insertChunk.run(fileId, seq, chunk.heading, chunk.startLine, chunk.endLine, chunk.text);
        const chunkId = Number(info.lastInsertRowid);
        insertFts.run(chunkId, toFtsText(chunk.heading + " " + chunk.text));
        chunkIds.push(chunkId);
      });
      this.db.exec("COMMIT");
      return chunkIds;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  storeEmbeddings(profileId: string, entries: { chunkId: number; vector: Float32Array }[]): void {
    const stmt = this.db.prepare(
      "INSERT INTO embeddings(chunk_id, profile_id, dim, vector) VALUES (?, ?, ?, ?) ON CONFLICT(chunk_id, profile_id) DO UPDATE SET dim = excluded.dim, vector = excluded.vector",
    );
    this.db.exec("BEGIN");
    try {
      for (const e of entries) {
        const normalized = l2Normalize(e.vector);
        stmt.run(e.chunkId, profileId, normalized.length, vecToBlob(normalized));
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  listFiles(scope: Scope): FileRecord[] {
    const rows = this.db.prepare(
      "SELECT id, notebook_id, rel_path, sha256, encoding, char_count, is_ai_note, summary, suggested_questions FROM files WHERE notebook_id = ? ORDER BY rel_path",
    ).all(scope.notebookId) as Record<string, unknown>[];
    return rows
      .filter((r) => !scope.allowedFileIds || scope.allowedFileIds.includes(Number(r.id)))
      .map((r) => ({
        id: Number(r.id), notebookId: String(r.notebook_id), relPath: String(r.rel_path),
        sha256: String(r.sha256), encoding: String(r.encoding), charCount: Number(r.char_count),
        isAiNote: Number(r.is_ai_note) === 1, summary: (r.summary as string) ?? null,
        suggestedQuestions: r.suggested_questions ? JSON.parse(String(r.suggested_questions)) : [],
      }));
  }

  outline(scope: Scope, fileId?: number): { file: string; heading: string; startLine: number; chunkCount: number }[] {
    const files = this.listFiles(scope).filter((f) => fileId === undefined || f.id === fileId);
    const out: { file: string; heading: string; startLine: number; chunkCount: number }[] = [];
    const stmt = this.db.prepare(
      "SELECT heading, MIN(start_line) AS start_line, COUNT(*) AS n FROM chunks WHERE file_id = ? GROUP BY heading ORDER BY MIN(seq)",
    );
    for (const f of files) {
      for (const r of stmt.all(f.id) as Record<string, unknown>[]) {
        out.push({ file: f.relPath, heading: String(r.heading), startLine: Number(r.start_line), chunkCount: Number(r.n) });
      }
    }
    return out;
  }

  private scopeFileIds(scope: Scope): number[] {
    return this.listFiles(scope).map((f) => f.id);
  }

  private locator(chunkId: number, score?: number): SourceLocator | null {
    const r = this.db.prepare(
      `SELECT c.id, c.heading, c.start_line, c.end_line, c.text, f.notebook_id, f.rel_path, f.sha256
       FROM chunks c JOIN files f ON f.id = c.file_id WHERE c.id = ?`,
    ).get(chunkId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      chunkId: Number(r.id), notebookId: String(r.notebook_id), file: String(r.rel_path),
      fileSha256: String(r.sha256), heading: String(r.heading),
      startLine: Number(r.start_line), endLine: Number(r.end_line), text: String(r.text), score,
    };
  }

  ftsSearch(scope: Scope, query: string, k: number): SourceLocator[] {
    const fileIds = this.scopeFileIds(scope);
    if (!fileIds.length) return [];
    const ftsQuery = toFtsQuery(query);
    if (!ftsQuery) return [];
    const placeholders = fileIds.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT chunks_fts.rowid AS chunk_id, bm25(chunks_fts) AS score
       FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid
       WHERE chunks_fts MATCH ? AND c.file_id IN (${placeholders})
       ORDER BY bm25(chunks_fts) LIMIT ?`,
    ).all(ftsQuery, ...fileIds, k) as Record<string, unknown>[];
    return rows.map((r) => this.locator(Number(r.chunk_id), Number(r.score))).filter((x): x is SourceLocator => x !== null);
  }

  vectorSearch(scope: Scope, profileId: string, queryVector: Float32Array, k: number): SourceLocator[] {
    const fileIds = this.scopeFileIds(scope);
    if (!fileIds.length) return [];
    const placeholders = fileIds.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT e.chunk_id, e.dim, e.vector FROM embeddings e
       JOIN chunks c ON c.id = e.chunk_id
       WHERE e.profile_id = ? AND c.file_id IN (${placeholders})`,
    ).all(profileId, ...fileIds) as Record<string, unknown>[];
    if (!rows.length) return [];
    const dim = Number(rows[0].dim);
    const matrix = new Float32Array(rows.length * dim);
    rows.forEach((r, i) => matrix.set(blobToVec(r.vector as Buffer), i * dim));
    return topKCosine(matrix, rows.length, dim, queryVector, Math.min(k, rows.length))
      .map(({ index, score }) => this.locator(Number(rows[index].chunk_id), score))
      .filter((x): x is SourceLocator => x !== null);
  }

  setInsight(fileId: number, summary: string, suggestedQuestions: string[]): void {
    this.db.prepare("UPDATE files SET summary = ?, suggested_questions = ? WHERE id = ?")
      .run(summary, JSON.stringify(suggestedQuestions), fileId);
  }

  // 摘要生成用的文本采样：取文件切片拼接，截断到上限，避免整本小说塞进提示词。
  fileTextSample(fileId: number, maxChars = 12000): string {
    const rows = this.db.prepare("SELECT heading, text FROM chunks WHERE file_id = ? ORDER BY seq").all(fileId) as Record<string, unknown>[];
    let out = "";
    for (const r of rows) {
      const piece = (r.heading ? `# ${r.heading}\n` : "") + String(r.text) + "\n\n";
      if (out.length + piece.length > maxChars) break;
      out += piece;
    }
    return out;
  }

  readChunk(scope: Scope, chunkId: number, neighborRadius = 0): SourceLocator[] {
    const fileIds = new Set(this.scopeFileIds(scope));
    const center = this.db.prepare("SELECT file_id, seq FROM chunks WHERE id = ?").get(chunkId) as { file_id: number; seq: number } | undefined;
    if (!center || !fileIds.has(center.file_id)) return [];
    const rows = this.db.prepare(
      "SELECT id FROM chunks WHERE file_id = ? AND seq BETWEEN ? AND ? ORDER BY seq",
    ).all(center.file_id, center.seq - neighborRadius, center.seq + neighborRadius) as { id: number }[];
    return rows.map((r) => this.locator(r.id)).filter((x): x is SourceLocator => x !== null);
  }
}
