# Plainbase Roadmap

方向承诺，非排期表。已完成项见 `CHANGELOG.md`；行为规格见 `SPEC.md`。

## Now（当前阶段）

- Windows 真机验证：界面、文件夹选择、中文路径、凭据管理器读写、NSIS/portable 安装运行。
- 30 题正式评测达红线（细节召回 ≥85%、引用准确率 ≥90%、拒答 6/6），用 Li 的真实笔记语料。
- 全文直读模式真实 API 引用纪律实测。

## Next

- 官方 MCP SDK 替换手写 stdio JSON-RPC 传输层（工具逻辑已解耦）。
- 语言跟随提示词调优与验证（英文问英文答）。
- 非思考型强 chat 模型对比（引用纪律 vs 首字延迟）。
- 正式图标设计，替换脚本生成占位图。
- embedding 前缀与阈值在真实语料上校准。

## Later

- 代码签名（消除 SmartScreen 警告）。
- `--serve` 鉴权 HTTP 入口（Origin/Host 校验 + Bearer Token）。
- 讨论/扩展模式：与严格源锚定模式明确区分、标注的推断与外部知识讨论。
- 确定性首检 + 模型工具补检的完整编排（工具轮次上限）。

## Non-goals（明确不做）

- 云同步、多人协作、账号体系。
- PDF / Office / 网页等非纯文本格式支持。
- 向量数据库服务化、问题意图分类器。
- Studio/音频概览等 Gemini Notebook 的非文本功能复刻。
