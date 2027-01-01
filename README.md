# PlainotebookLM

Windows 本地极简长文本知识库（原名 Plainbase）：只支持 `.txt` / `.md`，支持多笔记本独立管理、拖拽导入与多步翻书研究，文本对话体验对标 NotebookLM 的 source grounding（源锚定）——回答只使用你选中的来源，每个论断带可点击引用，跳回原文行号。

> 个人开源项目，非 Google 官方产品，致敬 NotebookLM 的源锚定与多笔记本交互体验。

## 形态：一库三入口

- `packages/core` 零 UI 依赖的核心引擎：编码探测（GBK/UTF-8）、结构感知切片、SQLite（FTS5 中文 bigram + Float32 BLOB 向量内存余弦）、混合检索（向量 + BM25，RRF 融合，可选 rerank）、MCP 工具逻辑、引用注册表。
- `apps/desktop` Electron 三栏客户端：来源勾选 / 流式对话 / 原文抽屉，主进程进程内直调 core。
- `apps/cli` CLI 入口：`kb scan` 建索引、`kb search` 调试检索、`kb --mcp --notebook <名称>` 起 MCP stdio 服务（scope 启动锁死）。

## 模型配置

embedding / rerank / chat 三个槽位分别可配，支持 Ollama 本地或硅基流动等 OpenAI 兼容 API。实测默认搭配：

- embedding：`Qwen/Qwen3-Embedding-0.6B`
- rerank：`Qwen/Qwen3-Reranker-0.6B`（可关闭，纯本地模式无 rerank 端点时自动降级）
- chat：`Qwen/Qwen3-32B`（引用纪律与综合能力优先；小模型会出现引用格式漂移与误拒答）

云端 embedding 必须按笔记本显式同意，支持 `.kbignore`；API Key 优先存系统凭据管理器（`@napi-rs/keyring`，Windows 上即凭据管理器），不可用时回退 Electron safeStorage 加密存储，绝不进配置文件明文或日志；设置页会注明当前存储后端。

## 运行

需要 Node 24 LTS 线（`node:sqlite` + FTS5）。Electron 45.8.3 内置 Node v24.24 已实测 FTS5 可用。

```powershell
cd apps/desktop
npm install
npm start
```

打包 Windows 安装包（NSIS）+ 便携版（portable），在 Windows 上运行：

```powershell
cd apps/desktop
npm install
npm run dist:win
```

产物在 `apps/desktop/release/`：`PlainotebookLM-Setup-<版本>.exe` 与 `PlainotebookLM-Portable-<版本>.exe`。打包用 electron-builder，asar 开启、原生模块（keyring 的预编译 `.node`）经 asarUnpack 解出，core 引擎经 extraResources 放在 `resources/core`。图标 `apps/desktop/build/icon.png` 目前是占位图。

CLI（开发期用环境变量传 Key）：

```powershell
cd apps/cli; npm install; cd ../..
$env:KB_DB = "./kb.db"
node apps/cli/src/kb.mjs scan <笔记目录> --notebook 我的笔记 --allow-cloud
node apps/cli/src/kb.mjs search "你的问题" --notebook 我的笔记
```

## 测试

```powershell
node apps/cli/scripts/test/test-core.mjs
node apps/cli/scripts/test/test-mcp-sdk.mjs
node apps/desktop/scripts/test-secret-store.mjs
```

覆盖 FTS5、云端同意门禁、`.kbignore`、GBK 解码、增量索引、chunker 行号、四个 MCP 工具与 scope 隔离。

## 文档

- [SPEC.md](SPEC.md) — 规格书（单一事实源：定位、硬性要求、双模式、引用契约、隐私、评测门禁）
- [docs/architecture.md](docs/architecture.md) — 架构：一库三入口、模块职责、数据流、schema、打包
- [docs/design-decisions.md](docs/design-decisions.md) — 设计决策记录（为什么这么选）
- [docs/pitfalls.md](docs/pitfalls.md) — 踩坑记录（以为 → 实测 → 对策）
- [ROADMAP.md](ROADMAP.md) — 路线图（Now / Next / Later / Non-goals）
- [CHANGELOG.md](CHANGELOG.md) — 变更日志
- [LICENSE](LICENSE) — MIT

## 状态

阶段二：`v0.2.0` 已在 GitHub Releases 正式发布（含 NSIS Setup 与 Portable 版）；引擎、三栏客户端、多笔记本与多步翻书模式已通，真实语料（35 万字符小说）检索与引用验证通过。待办：Windows 真机全链路复测（含在线自动更新）、30 题正式评测。详见 `docs/HANDOFF.md`。
