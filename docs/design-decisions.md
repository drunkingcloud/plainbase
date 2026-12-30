# 设计决策记录

日期：2026-12-29（America/Los_Angeles）

## 已定版

1. 技术路线：全栈 TypeScript + Electron（pnpm Monorepo），一库三入口。理由：单语言贯通引擎与外壳、MCP 官方 SDK 一等公民、渐进式启动（先 Node + 浏览器调试，后套 Electron 壳）。
2. 存储：SQLite 单文件，FTS5 + BLOB 向量内存直算。个人规模（2 万切片级）暴力余弦足够，换取白名单前置过滤与零向量扩展依赖。
3. 引用：客户端 CitationRegistry 统一编号 + 快照持久化；服务端只返回稳定定位对象。
4. 检索编排：确定性首检（新话题首轮或问题足够具体时）+ 模型工具补检（轮次上限）；首检片段紧贴当轮用户消息，不破坏 Prompt Caching 前缀。
5. 安全：Key 进 Windows 凭据管理器；本地 HTTP 校验 Origin + Bearer Token；云端索引按笔记本显式授权 + `.kbignore` + 成本确认。
6. 路由克制：全文直读阈值按 chat 模型配置（fullReadMaxTokens），暂不做问题意图分类器。

## 对外部方案稿的两处修正（开工前核实）

- **node:sqlite 版本门禁**：Node 22 线的 node:sqlite 仍是 experimental（启动打印警告），且较早的 22.x 构建未编译 ENABLE_FTS5（有实测报告 22.15.1 上 FTS5 查询直接报错，22.23.5 才正常）。Node 24.15+ 起为 release candidate 且 FTS5 可用。因此运行时锁定 Node 24 LTS 线；Electron 版本选型时必须在 Electron 主进程里实测 `PRAGMA compile_options` 含 ENABLE_FTS5，不能假设 Electron 内置 Node 与系统 Node 行为一致。数据库层要包一层薄封装，隔离 node:sqlite 仍在演进的 API（类名 DatabaseSync 在更新版本已改名）。
- **@napi-rs/keyring 仍是原生模块**：它提供预编译二进制、无需本地编译工具链，但 `.node` 文件不能从 app.asar 内加载，Electron 打包需 unpack 原生模块（electron-builder 自动处理，Forge 需插件）。这不是零原生依赖，而是“零本地编译”。

## 未定 / 待 Spike 验证

- 中文 FTS 分词：bigram 为默认候选，jieba 仅在真实语料召回明显胜出时才引入（nodejieba 是原生模块，与零编译目标冲突，引入需单独决策）。
- rerank / embedding 模型分数分布与前缀效果：需用 Li 的真实 API 配置跑 Spike 3，禁止写死阈值。
- Electron 具体版本：阶段二开始前按当时 LTS 与 node:sqlite/FTS5 实测结果定。
