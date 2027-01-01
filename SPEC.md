# PlainotebookLM 规格书（SPEC）

单一事实源：产品行为以本文为准；「为什么」见 `docs/design-decisions.md`，踩坑见 `docs/pitfalls.md`，方向见 `ROADMAP.md`。
最后核对：2026-12-30（与代码实现逐项对照）。

## 1. 产品定位

Windows 本地极简 RAG 知识库：只支持 `.txt` / `.md` 纯文本，文本对话体验对标 Gemini Notebook（原 NotebookLM）的 source grounding（源锚定）——回答只使用用户选中的来源，每个论断带可点击引用，跳回原文行号。

形态为「一库三入口」：`packages/core` 零 UI 依赖引擎；`apps/desktop` Electron 三栏客户端（主进程进程内直调 core）；`apps/cli` 提供 `kb scan` / `kb search` / `kb --mcp`（stdio MCP 服务）。

### 非目标（明确不做）

- 不做云同步、多人协作、账号体系。
- 不支持 PDF / Office / 网页抓取等非纯文本格式（导入前由用户自行转 txt/md）。
- 不做向量数据库服务化；个人规模（约 2 万切片级）内存直算足够。
- 不做问题意图分类器（路由只看规模，见 §4）。

## 2. 硬性要求

- 全栈 TypeScript + Electron；运行时锁定 Node 24 LTS 线（`node:sqlite` + FTS5，见 pitfalls）。
- core 只用 erasable TypeScript 语法，Node 24 可直接运行 `.ts`；core 不依赖 Electron 或浏览器 API。
- 存储：SQLite 单文件，FTS5（中文 bigram 预切分）+ 预归一化 Float32 BLOB 向量、应用层内存余弦直算；不用 sqlite-vec。白名单过滤在 SQL 层先行，再做余弦。
- 编码探测：BOM（UTF-8/UTF-16LE/UTF-16BE）→ 严格 UTF-8 → GB18030 回退；换行归一化。Windows GBK txt 必须正确解码。
- 切片：标题感知、段落打包（目标约 900 字符、上限 1600），每片保留精确 1 起行号区间与标题路径；代码围栏、超长段落/长行有硬切兜底。行号是引用坐标，不允许近似。
- 增量索引：按文件 SHA-256 判断变更；尊重 `.kbignore`。
- AI 生成笔记标记 `is_ai_note = 1`，默认不勾选为来源，防幻觉自循环。

## 3. 模型三槽位

embedding / rerank / chat 分别可配，支持 Ollama 本地或硅基流动等 OpenAI 兼容 API；摘要、建议问题、查询改写复用 chat 模型，不设第四槽位。

实测默认搭配（2026-12-29，硅基流动）：

| 槽位 | 默认模型 | 备注 |
|---|---|---|
| embedding | `Qwen/Qwen3-Embedding-0.6B` | 1024 维；适配器支持 per-model query/document 前缀 |
| rerank | `Qwen/Qwen3-Reranker-0.6B` | 可关闭；纯本地模式无 rerank 端点时自动降级并注明 |
| chat | `Qwen/Qwen3-32B` | 引用纪律优先；思考型延迟是代价（见 pitfalls） |

约束：

- rerank 分数**不写死阈值**（不同模型标尺差异达数量级）；拒答不以 rerank 分数为唯一信号。
- embedding 前缀改变分数标尺，阈值须按「模型 + 前缀」组合分别校准。
- 无 embedding 模型时检索退化为纯 FTS，不报错。

## 4. 三模式路由（全文直读 / 多步翻书 / 混合检索）

- 勾选来源的估算 token ≤ `fullReadMaxTokens`（默认 **30000**，设置页可调，填 0 禁用全文直读）→ 全文直读；超过 → 默认进入 **多步翻书（`agentic`）**，不支持 Function Calling 时自动降级为 **混合检索（`retrieval`）**。
- 保守估算（宁可高估提前切模式，不撑爆上下文）：CJK 字符 1 token/字，其余字符 3 字符/token，另加每行行号标记、段头与文件级开销。
- 全文拼装：按 chunk 切段覆盖全部行（标题/空行等间隙并入其后一片，不丢行），逐行带 `L<行号>` 标记，段首为 CitationRegistry 分配的 `[N]`；引用单位仍是 chunk，点击跳原文行为与检索模式一致。
- 文件缺失或 SHA-256 与索引不一致（改过未重扫）→ 退回非全文模式并在界面注明原因，避免引用坐标对不上原文。
- 多步翻书引擎（`agent.ts`）：复用锁死当前勾选 `scope` 的 4 个只读工具并内置首选全书多词字面扫描工具 `grep_text`、批量精读 `read_source`（`chunk_ids` 最多 12 片）与内存研究台账工具 `record_finding`（外部 MCP 仍严格保持 4 工具契约），最多 10 轮工具调用、累计原文预算 32,000 字符；内置多假设迭代研究协议（第一波主事件穷举 → 第二波反向/间接线索假设扫描 → 跨章因果精读 → `record_finding` 三档台账去重分级：直接实证 / 强推断 / 排除项）；每片已读原文实时注册进 `CitationRegistry` 并带 `[N]` 编号，支持 `AbortSignal` 中断与界面可折叠「翻书轨迹」；若接口返回不支持 `tools` 则自动降级到单轮混合检索。
- 泛用长文本检索增强：单文件候选超过 `topK` 时按行号做 5–8 个位置桶轮询均衡（Order-Bucket `diversity`）并附带命中分布提示；无 Markdown 标题且超过 20 片的长文件在 `get_outline` 中自动生成等距虚拟导航锚点；`read_source` 的 `neighbor_radius` 上限放宽至 5；可选按需生成泛用「章节导览摘要」（`section_summaries` 表，支持自动识别纯文本常见中英文章节标题、6 点均匀采样 6,000 字生成 3–5 句高信息密度要点，支持弹窗查看/手工修改/强制重生成，文件变更自动失效，受云端同意门禁保护）并在 `get_outline` 优先展示；支持按笔记本配置泛用「术语/译名/别名表」（`notebooks.aliases_json`），检索时自动做同 `scope` FTS 展开。
- 界面常驻模式徽标：勾选变化即重新估算，显示当前模式（`全文直读` / `多步翻书` / `混合检索`）与估算/上限；每条回答带模式标签。
- 混合检索管线：向量 + FTS5 bigram 双路召回 → RRF 融合 → 可选 rerank → 位置分桶/多文件均衡 → 邻片扩展 → token 预算拼装；检索片段紧贴当轮用户消息，不破坏 prompt cache 前缀。
- 至少勾选 1 篇来源才可提问；勾选为空时禁用提问并提示「请先在左侧勾选至少一个来源文件」（空勾选不得退化为整库全选，防 AI 笔记隔离被击穿）。

## 5. 引用契约

- 展示编号由客户端 `CitationRegistry` 统一分配、全局重编号、去重；MCP 服务端只返回稳定 locator（文件、标题路径、行号区间、chunk id），不分配展示编号，避免多轮工具调用撞号。
- 引用快照持久化：quote 原文片段 + 文件 + 行号 + 文件 SHA-256 + 标题路径；只存被实际引用的快照。原 chunk 被重索引删除时，原文抽屉用快照还原当时依据。
- 容错解析：模型输出的 `[1]`、`[1, 2]`、`[N1]`、`[N]1`、`【1】` 等漂移格式均须解析；裸 `[N]` 判定为无效占位符，不强行映射；程序按有效范围截断越界编号，前端重排。
- 源锚定纪律：严格模式下回答只用选中来源；来源没有的内容明确拒答，不用外部知识补齐。
- 对话持久化：问答与引用快照原子落库（conversations/messages/citations）；重开恢复最近对话；追问上下文取最近 3 轮；流式中途失败该轮不落库（不存半截回答）；支持在历史对话栏一键删除当前对话（级联清理消息与引用快照）。
- 多笔记本与自由导入：每个笔记本独立隔离来源、切片、向量、章节导览、术语别名表与历史对话；支持新建「自由笔记本」（托管目录 `userData/notebooks/<id>/`，支持点击「+ 导入文件」或拖拽 `.txt`/`.md` 文件/文件夹自动复制并增量索引，支持单个移除）与「关联已有本地文件夹」（删除笔记本或移除来源绝不删硬盘原文件）；支持切换、重命名与删除笔记本。

## 6. Scope 隔离与 MCP 工具

- 四个工具：`list_sources` / `get_outline` / `search_knowledge` / `read_source`。
- 工具参数**不接受 scope**；scope 在构造时锁死（外部 MCP 由启动参数锁定 notebook，自研客户端拦截工具调用注入/覆写 scope）。
- 工具返回稳定 locator 与 structuredContent，不返回展示引用编号。
- MCP 传输层用官方 SDK（`@modelcontextprotocol/sdk`，McpServer + StdioServerTransport，工具参数以 zod schema 声明）；握手、版本协商、参数校验与错误格式由 SDK 负责，工具逻辑在 core 与传输解耦。
- `--admin` 运维接管模式（显式开关，默认关闭）：在 4 个只读检索工具之外额外注册数据库/日志/对话/笔记工具（`list_notebooks`、`get_app_status`、`get_logs`、`scan_notebook`、`list_conversations`、`get_conversation`、`delete_conversation`、`save_note`）与桌面端 Live Bridge 工具（`desktop_status`、`desktop_logs`、`desktop_action`）；`scan_notebook` 仅允许扫描已登记笔记本或 `config.json` 中的 `notebookPath`，且不接受/不修改云端索引同意状态；仍不暴露 API Key，默认只读模式契约不变。
- 桌面端 Live Bridge 仅监听 `127.0.0.1`（默认端口 18769），每次启动生成随机 Bearer Token 写入 `userData/bridge.json`（退出清理），拒绝带 `Origin` 头的浏览器请求。
- `--serve` 鉴权 HTTP 入口**尚未实现**（规划中，见 ROADMAP Later）；实现时必须校验 Origin/Host 防 DNS rebinding 并要求 Bearer Token。

## 7. 隐私与密钥

- 云端同意门禁（consent gate）覆盖 embedding / rerank / chat / 摘要全部外发正文的接口，未按笔记本显式同意不外发文本；支持 `.kbignore` 排除；全量重算前成本确认。
- API Key 存储优先级：环境变量（开发期）→ 系统凭据管理器（`@napi-rs/keyring`，Windows 即凭据管理器）→ Electron safeStorage 加密落盘 → 双不可用时仅内存并注明。Key 不进配置文件明文、不进日志；配置只存 secretRef；设置页显示当前存储后端。
- 旧版 safeStorage 密文启动时自动迁移到 keyring 并清空配置密文。

## 8. 评测门禁

正式评测集 30 题（10 细节 / 8 跨文档 / 6 多轮指代追问 / 6 无答案拒答），红线：

- 细节题 Top-8 来源召回 ≥ 85%
- 引用准确率 ≥ 90%
- 无答案拒答 6/6

**现状（2026-12-30）：门禁未达标、未执行。** 已完成的是合成语料端到端（16 切片 3 题全对）与真实语料首测（35 万字符小说 7 题，检索 Top 命中全部落在正确故事）；阶段二是在 Li 选定下先行推进的，不代表门禁通过。30 题评测在 ROADMAP Now。

## 9. 已知未验证项

- Windows 真机：界面、文件夹选择、中文路径、凭据管理器真实读写、NSIS/portable 安装运行（Linux 打包产物已冒烟通过；Windows 安装包须在 Windows 上 `npm run dist:win` 构建）。
- 真实 API 下全文直读模式的引用纪律（估算与拼装为离线验证）。
- 语言跟随不稳：英文问题偶用中文回答，待提示词调优验证。
- 安装包未签名（SmartScreen 会警告）；图标为占位图（脚本生成）。
- `.github/workflows/release.yml` 已在 `v0.2.0` 正式发布验证通过（Run `#53136754487`，`id=506442818`，含 Setup/Portable/latest.yml/blockmap）；`electron-updater` 在线自动更新仍待 Windows 安装版真机实测。
