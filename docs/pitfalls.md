# 踩坑记录（Pitfalls）

每条按「以为 → 实测 → 对策」记录，标注来源。决策理由见 `design-decisions.md`，本文只记被实测推翻或险些踩中的假设。

## 1. rerank 分数阈值不可写死（2026-12-29，output/spike-results-2026-12-29.md）

- 以为：rerank 分数有个通用及格线（如 0.25），低于就丢弃。
- 实测：同一批文档，`Qwen/Qwen3-Reranker-0.6B` 给相关文档 0.9846，`BAAI/bge-reranker-v2-m3` 给相关文档仅 0.0214 且把弱相关排在其前——标尺差数量级。
- 对策：不写死阈值；只用相对排序，阈值如需使用必须按模型分别校准。

## 2. rerank 分数不能作拒答信号（2026-12-29，output/e2e-synthetic-2026-12-29.md → output/epub-test/report.md）

- 以为：合成语料上无答案时 rerank 全场约 0，可作拒答双保险。
- 实测：真实语料（35 万字符小说）无答案题 rerank 最高分仍达 0.7193。合成结论被真实语料推翻。
- 对策：拒答靠源锚定提示词 + 强 chat 模型纪律，分数仅作参考信号。

## 3. 小 chat 模型引用漂移与误拒答（2026-12-29，epub-test 两轮报告）

- 以为：提示词要求 `[N]` 格式，模型就会照做。
- 实测：Qwen2.5-7B 输出 `[N]1`、裸 `[N]`，且一题检索正确（rerank 0.998）却误拒答；Qwen3-8B 漂移为 `[N1]`。换 Qwen3-32B 后格式全对、误拒答消失。
- 对策：前端容错解析所有漂移格式 + 程序校验编号；正式档 chat 用强模型，小模型只作低成本档并明示风险。

## 4. 语言跟随不稳（2026-12-29/30，epub-test/report-qwen3-32b.md）

- 以为：英文提问自然英文回答。
- 实测：Qwen3-32B 两道英文题用中文答。疑与系统提示词中的中文拒答话术或模型中文倾向有关，未验证。
- 对策：待提示词调优（拒答话术双语/语言指令前置）并实测，不假装已修。

## 5. node:sqlite 版本门禁（2026-12-29，design-decisions.md）

- 以为：Electron 内置 Node 与系统 Node 行为一致，FTS5 自然可用。
- 实测：Node 22 线 node:sqlite 仍 experimental 且较早构建未编译 ENABLE_FTS5；Electron 45.8.3 内置 Node v24.24.0 实测含 ENABLE_FTS5 才放行。
- 对策：运行时锁 Node 24 LTS 线；换 Electron 版本必须在主进程实测 `PRAGMA compile_options`；DB 层薄封装隔离演进中的 API。

## 6. keyring 是零本地编译、不是零原生依赖（2026-12-29/30）

- 以为：`@napi-rs/keyring` 预编译即等于无原生模块烦恼。
- 实测：它仍是 `.node` 原生模块，不能从 app.asar 内加载；Linux 无 secret service 时读取抛错。
- 对策：打包 `asarUnpack` 原生模块；存储优先级 keyring → safeStorage → 仅内存，抛错即回退不崩；Windows 安装包在 Windows 上构建（win32 版二进制）。

## 7. Windows txt 的 GBK 编码（2026-12-29，Spike 1）

- 以为：txt 都是 UTF-8。
- 实测：Windows 中文 txt 大量 GBK/GB18030 或 UTF-8 BOM，直接按 UTF-8 读会乱码且切片行号全错位。
- 对策：BOM 探测 → 严格 UTF-8 → GB18030 回退，解码后再归一化换行。

## 8. FTS5 中文分词（2026-12-29，Spike 1）

- 以为：FTS5 默认 unicode61 能处理中文。
- 实测：unicode61 不切分中文词，召回失效；trigram 不适合做中文主分词。
- 对策：字符 bigram 预切分后入 FTS5，查询同样 bigram 化；jieba 仅在真实语料明显胜出时才单独决策引入（原生模块冲突）。

## 9. AI 笔记自循环（2026-12-29 设计评审）

- 以为：回答存为笔记再自动入库当来源，知识越滚越多。
- 实测（推理）：AI 生成内容含幻觉时会被后续回答引用并放大，形成自证循环。
- 对策：`is_ai_note = 1` 标记且默认不勾选为来源，用户显式勾选才参与。

## 10. embedding 前缀改变分数标尺（2026-12-29，spike-results）

- 以为：加 query 指令前缀只会更好。
- 实测：Qwen3-Embedding-0.6B 加前缀后绝对分数整体压低（强相关 0.7673→0.6590，无关 0.2397→0.1465），小样本下相关/弱相关间隔未明显变宽。
- 对策：前缀可配（per-model），阈值按「模型 + 前缀」组合校准，不跨配置套用。

## 11. 思考型模型延迟代价（2026-12-29/30，epub-test 两轮）

- 以为：换强模型只是更准。
- 实测：Qwen3-32B 7 题总耗时约 240 秒，7B 对话部分约半分钟量级；交互体感差距明显。
- 对策：选型在引用纪律与首字延迟间权衡；非思考型强模型（如 Qwen3-30B-A3B-Instruct 类）待对比实测。

## 12. 快照同步传不了二进制（2026-12-30）

- 以为：占位图标 icon.png 随代码一起推 GitHub。
- 实测：快照式同步只接受 UTF-8 文本，二进制被拒。
- 对策：图标改由 `scripts/generate-icon.mjs` 纯 Node 脚本在打包前生成，icon.png 入 .gitignore。

## 13. 摘要小模型细节错误（2026-12-30）

- 以为：摘要/建议问题用小模型够了。
- 实测：Qwen2.5-7B 生成的 JSON 格式成立，但摘要细节写反（称叙述者最终同意，原文并未）。
- 对策：insights 生成用强 chat 模型；JSON 容错解析只保格式不保事实。

## 14. 长任务无进度等于假死（2026-12-30，Li Windows 真机首测）

- 以为：扫描是一个 await，完成后在状态栏报结果就够了；错误有 catch 显示。
- 实测：导入文档后界面长时间停在原地，无进度、无阶段、无错误，用户无法区分「在跑」与「死了」。根因叠加：scan 全程无进度事件；模型 fetch 无超时，网络/服务异常时可无限挂起；启动扫描错误只写 console。
- 对策：core 扫描上报结构化进度（phase/文件数/当前文件/嵌入片数），桌面端实时渲染并显示已用时间；所有模型请求设超时；错误堆栈落盘日志、界面给摘要与日志路径。长任务的进度与错误通道是功能本身，不是装饰。

## 15. `notebookId` 改路径哈希后撞上旧 `notebooks.name` UNIQUE 约束（2026-12-30，Windows 真机 Live Bridge 首测）

- 以为：将 `notebookId()` 从目录名改为规范化路径 SHA-256 前 12 位即可防止同名目录撞库。
- 实测：旧 `kb.db` 中已有 `id = "test", name = "test", root_path = "E:\\Workspace\\Projects\\PlainotebookLM\\test"`，新版再次选择该目录时按新哈希插入同 `name` 记录，触发 `UNIQUE constraint failed: notebooks.name`。
- 对策：`db.ts` 新增 `findNotebookIdByRootPath()`，桌面端 `notebookId()` 优先复用同路径旧 `id`（保留历史切片/对话/引用）；`upsertNotebook()` 对不同 `id` 的重名情况自动追加后缀，避免不同路径同名目录再次撞约束。

## 16. 增量扫描只看 SHA-256 跳过，缺向量/换模型后永远补不上（2026-12-30，Windows 真机复测）

- 以为：文件 SHA-256 与库内一致就说明索引完整，直接 `continue`。
- 实测：历史导入中断或早期纯 FTS 入库后（1 文件 / 534 切片 / 0 向量），再次点击「重新扫描」在 0 秒内返回 `完成 1/1 个文件，已嵌入 0 片`，无法补齐向量（切换 embedding 模型后也会遇到同样问题）。
- 对策：`db.ts` 新增 `missingEmbeddingChunks(notebookId, relPath, profileId)`，`ingestion.ts` 在 `chunkIds === null` 时检查并自动补算当前 `embeddingProfileId` 缺失的向量。
