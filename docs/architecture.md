# PlainotebookLM 架构

## 一库三入口

```
                ┌─────────────────────────────────────────┐
                │  packages/core（零 UI / 零 Electron 依赖） │
                │  编码探测 · 切片 · SQLite · 混合检索      │
                │  MCP 工具逻辑 · 引用注册表 · 对话拼装     │
                └───────▲──────────────▲──────────────▲───┘
                        │ 进程内直调    │ stdio MCP     │ CLI
                ┌───────┴──────┐ ┌─────┴────────┐ ┌────┴─────┐
                │ apps/desktop │ │  kb --mcp    │ │ kb scan/ │
                │ Electron 三栏 │ │  scope 锁死   │ │ search   │
                └──────────────┘ └──────────────┘ └──────────┘
```

- GUI 与 CLI/MCP 共用同一 core，行为一致；core 只用 erasable TypeScript 语法，Node 24 直接运行 `.ts`。
- MCP 传输层在 `apps/cli`，用官方 `@modelcontextprotocol/sdk`（McpServer + StdioServerTransport）；core 只提供工具逻辑，不依赖 SDK。
- `--serve` 鉴权 HTTP 入口为规划项，尚未实现（见 ROADMAP）。

## core 模块职责（packages/core/src）

| 模块 | 职责 |
|---|---|
| `encoding.ts` | BOM 探测、严格 UTF-8 → GB18030 回退、换行归一化 |
| `chunker.ts` | 标题感知切片，精确行号区间 + 标题路径，代码围栏/超长硬切 |
| `tokenizer.ts` | 中文 bigram + Latin token，FTS 文本/查询构造 |
| `vector-math.ts` | L2 归一化、内存 topK 余弦、Float32 BLOB 互转 |
| `db.ts` | SQLite schema 与全部读写：索引、FTS/向量检索、邻片、对话与引用快照持久化 |
| `providers.ts` | OpenAI 兼容 + Ollama 的 embedding/rerank 适配，secret 经 resolver 注入，批处理与 429/5xx 重试 |
| `retrieval.ts` | 向量 + FTS 双路召回、RRF 融合、可选 rerank、邻片扩展；无 embedder 时退化纯 FTS |
| `ingestion.ts` | 递归扫描 txt/md、`.kbignore`、哈希增量、云端 embedding 同意门禁 |
| `tools.ts` | 四个 MCP 工具，scope 构造时锁死，返回稳定 locator |
| `chat.ts` | CitationRegistry、容错引用解析、源锚定提示词、双模式路由与全文拼装、流式/非流式对话 |
| `insights.ts` | 来源摘要 + 建议问题生成（JSON 容错解析）、存为 AI 笔记 |
| `types.ts` | 模型三槽位 profile（只存 secretRef）、SourceLocator、Scope |

桌面端：`apps/desktop/src/main.mjs`（主进程，进程内调 core、IPC、配置）、`secret-store.mjs`（Key 存储优先级与迁移）、`preload.cjs`（contextBridge，上下文隔离）、`renderer/`（三栏 UI）。

## 数据流

1. **Ingestion**：选笔记本目录 → 递归扫描（`.kbignore` 过滤）→ 编码探测 → SHA-256 增量判断 → 切片 → 写 chunks + FTS5 → （经同意后）云端/本地 embedding 写 BLOB 向量。
2. **检索**：问题 → embedding（带 per-model 前缀）+ FTS bigram 双路召回（SQL 白名单先过滤勾选来源）→ RRF 融合 → 可选 rerank → 邻片扩展。
3. **对话**：双模式路由（估算 ≤ 阈值走全文直读，否则检索片段）→ CitationRegistry 编号 → 源锚定提示词（片段紧贴当轮消息）→ 流式回答 → 容错解析引用 → 问答 + 引用快照原子落库。
4. **引用回跳**：点击角标 → 按 locator 读 chunk 与邻片高亮；chunk 已删则用快照 quote 还原。

## SQLite schema 概览（db.ts）

- `notebooks` / `files`（SHA-256、编码、is_ai_note、summary、suggested_questions）/ `chunks`（行号区间、标题路径）/ `chunks_fts`（FTS5 虚拟表）/ `embeddings`（按 profile 分开存 Float32 BLOB，换模型不动旧数据）
- `conversations`（含 updated_at）/ `messages`（含 mode）/ `citations`（quote、文件、行号、SHA-256 快照）
- 旧库自动补列迁移。

## 打包形态

- electron-builder：`appId=com.plainbase.app`，asar 开启，`asarUnpack: ["**/*.node", "node_modules/@napi-rs/**"]`（原生模块不能从 asar 内加载）。
- core 经 extraResources 放 `resources/core/src/*.ts`；主进程按 `app.isPackaged` 动态定位 import，开发期用仓库相对路径。
- Windows 目标 NSIS（可改安装目录）+ portable；占位图标由 `apps/desktop/scripts/generate-icon.mjs` 在打包前生成。
- Windows 安装包必须在 Windows 上构建（keyring win32 版二进制 + NSIS 需 wine 交叉构建，本项目不走交叉构建）。
