# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 风格；尚未发布正式版本，条目按日期记录里程碑。

## [Unreleased]

### Fixed
- 导入/索引无进度、失败无报告（Li Windows 真机首测反馈）：core `scanNotebook` 新增 `onProgress` 回调（阶段/文件数/当前文件/已嵌入片数），桌面端经 IPC 实时显示进度与已用秒数；模型请求加 60 秒超时，HTTP 4xx 不再重试；扫描错误完整堆栈落盘 `userData/plainbase.log`，界面显示错误摘要与日志路径；启动自动扫描的错误也回显界面（此前只进 console）。

### Changed
- MCP 传输层换官方 SDK（`@modelcontextprotocol/sdk` 1.32.3 + zod）：删除手写 stdio JSON-RPC 分发，`kb --mcp` 改用 McpServer + StdioServerTransport 注册四工具；工具逻辑与 scope 锁死语义不变。新增 SDK Client 真实拉起子进程的冒烟测试（initialize/tools/list/tools/call/错误参数）。

### Added
- 文档体系补齐：SPEC、architecture、pitfalls、ROADMAP、CHANGELOG、LICENSE（MIT）。

## 2026-12-30

### Added
- keyring 正式接线：API Key 优先存系统凭据管理器（`@napi-rs/keyring`），回退 safeStorage，旧密文自动迁移；设置页显示存储后端。
- electron-builder 打包配置：Windows NSIS + portable、asarUnpack 原生模块、core 经 extraResources 打入；Linux 打包产物冒烟通过（Windows 安装包须在 Windows 构建）。
- 全文直读双模式：勾选来源估算 ≤ 30000 token 走全文带行号直读，超过走混合检索；界面模式徽标，文件变更自动退回检索。
- 对话持久化：问答与引用快照落库、重开恢复最近对话、新建对话、历史上下文从库取。
- 项目定名 **Plainbase**，推送 GitHub 公开仓库 drunkingcloud/plainbase（快照同步）。
- Notebook 体验闭环：来源摘要 + 建议问题生成（可点击提问）、回答存为笔记（AI 笔记默认不勾选）。
- 阶段二 Electron 三栏客户端首版：来源勾选 / 流式对话 / 原文抽屉、引用容错解析与点击跳原文、模型三槽位设置页；Electron 45.8.3 内置 Node 实测 FTS5 可用。

## 2026-12-29

### Added
- 真实语料首测：35 万字符英文小说 7 题（细节/中文跨语言/跨篇综合/无答案），检索 Top 命中全部落在正确故事；换 Qwen3-32B 后引用漂移与误拒答消失。修正结论：rerank 分数不能作拒答信号。
- 阶段一核心引擎：标题感知 chunker（精确行号）、SQLite schema（FTS5 + BLOB 向量）、混合检索（RRF + 可选 rerank）、ingestion（`.kbignore`/编码探测/哈希增量/云端同意门禁）、四个 scope 锁死的 MCP 工具、CLI `scan`/`search`/`--mcp`；离线测试全过。
- 合成语料端到端检索跑通（16 切片 3 题全对）。
- 阶段 0 Spike：FTS5 + GBK 解码 + bigram 召回验证；2 万切片全量余弦约 28–42 ms；硅基流动模型实测选型（Qwen3-Embedding-0.6B / Qwen3-Reranker-0.6B / chat 对比），确立不写死 rerank 阈值。
- 项目建立：设计评审确立一库三入口、全栈 TypeScript + Electron、引用注册表与快照、scope 隔离等硬性要求。
