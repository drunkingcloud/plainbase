# PlainotebookLM

Windows 本地极简 RAG 知识库：只支持 `.txt` / `.md`，文本对话体验对标 Gemini Notebook（原 NotebookLM）的 source grounding（源锚定）。

## 形态

一库三入口：`packages/core` 为零 UI 依赖的核心引擎库；`apps/cli` 提供 `kb scan` / `kb search` / `--mcp`（stdio，官方 SDK）；`--serve`（鉴权 HTTP）为规划项（未实现）；`apps/desktop` 为 Electron 三栏客户端，主进程进程内直调 core。

## 目录

- `packages/core/` 核心引擎：编码探测、切片、SQLite（FTS5 + BLOB 向量）、混合检索、MCP 工具逻辑
- `apps/cli/` CLI 入口与阶段 0 Spike 验证脚本（`scripts/spike/`）
- `eval/` 评测集模板与（后续）真实评测集
- `docs/` 设计决策与 `HANDOFF.md` 交接
- `output/` Spike 结果等产出

## 硬性要求速记

- 全栈 TypeScript + Electron，当前使用 npm 管理 `apps/cli` 与 `apps/desktop` 依赖；运行时锁定 Node 24 LTS 线（见 docs/design-decisions.md 对 node:sqlite 的版本门禁）
- 存储：`node:sqlite`，FTS5（中文 bigram 预切分）+ 预归一化 Float32 BLOB 向量、应用层内存余弦直算；不用 sqlite-vec
- 引用编号由客户端 CitationRegistry 统一分配并存快照（原文片段 + 文件 SHA-256 + 行号），MCP 服务端不分配展示编号
- 范围隔离：外部 MCP 启动参数锁死 notebook；自研客户端拦截工具调用注入 scope；`--serve` 为规划项（未实现），实现时必须校验 Origin 并要求 Bearer Token
- API Key 优先存系统凭据管理器（`@napi-rs/keyring`），不可用时回退 Electron `safeStorage` 加密落盘，配置文件不存明文 Key；云端 API（embedding / rerank / chat / 摘要）必须按笔记本显式同意，支持 `.kbignore`，全量重算前成本确认
- embedding / rerank / chat 三槽位可配置（Ollama 本地或硅基流动等 OpenAI 兼容 API）；embedding 适配器支持 per-model query/document 前缀；rerank 可关闭且不写死分数阈值
- AI 生成笔记默认不勾选为来源，防幻觉自循环
- 阶段门禁：阶段 0 Spike 与 30 题评测未达红线，不进阶段二画界面
