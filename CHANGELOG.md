# 更新日志

本项目的显著变更记录在此文件中。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.3.0] - 2026-12-16

### 新增

- 可配置修订阈值 `revisionThreshold`：`blocking`（仅阻断级问题触发修订）、`major`（默认，阻断级与 major 级问题触发修订，保持原有行为）、`minor`（任何级别的问题都触发修订）。统一作用于大纲双审阅、逐段写作审阅与全文一致性检查；非枚举值在加载时以 `INVALID_CONFIG` 拒绝。
- 修订阈值按审阅员列出的具体问题与严重度判定：`minor` 下 `pass` 但附带 minor 观察也会进入修订；`blocking` 下仅列 major 问题的 `revise` 不再触发修订；非 `pass` 却未列出任何问题时仍 fail closed。机械字数检查属于硬约束，不受阈值放宽影响。

### 变更

- 提高默认修订/重试预算：`maxOutlineRounds` 2 → 5、`maxUnitRepairs` 2 → 3、`maxConsistencyRounds` 2 → 4、`maxPolishRetries` 2 → 3；`cordis.patch.yml` 默认配置同步更新。
- 警告与诊断信息完整落盘：降级警告、审阅与保真复核的具体问题及建议、事实核验理由、写作者自报未解决问题、润色拒绝原因、收尾失败信息与阻塞原因不再在引擎组装、写状态或写 `report.json`、`facts.json`、`polish-log.jsonl` 等产物时截断；仅面向模型的单次问题预览保持缩写。
- 文档更新：README 配置表、稳定性说明与验证状态，技能操作手册中的默认预算与阈值说明，插件加载日志补充 `revisionThreshold`。

### 验证

- 新增 13 项回归测试覆盖阈值枚举与默认预算、三阶段阈值触发/放行、非通过但无具体问题的 fail-closed、提高后默认预算的真实行为，以及长警告/审阅诊断在磁盘产物中的完整保留；全量 90 项测试通过。
- v0.2.0 已在真实 DSH 进程中完成安装加载与真实子代理/模型端到端成稿验证；v0.3.0 的改动尚未重新运行真实模型端到端。

[0.3.0]: https://github.com/Antigen-1/dsh-progressive-writing/releases/tag/v0.3.0

## [0.2.0] - 2026-12-16

### 新增

- 双作用域资产库：`local`（工作区内）与 `global`（用户级）隔离保存可复用大纲模板与已分析范文案例，带草稿、显式注册、不可变版本历史与完整性哈希。
- 5 个资产库模型工具：`pw_asset_write`、`pw_asset_register`、`pw_asset_update`、`pw_asset_list`、`pw_asset_pack`，以及离线 CLI `dsh-pw-assets`。
- `pw_start` 支持 `outlineTemplates` 与 `caseLibrary` 引用，启动时解析并固化精确版本快照；库案例不进入事实来源。
- 案例草稿省略 `analysis` 时由独立离线 `caseAnalyst` 子代理自动生成分析，带结构/语义校验与有限重试，失败不落盘。
- 确定性 `.pwpack.tgz` 资产包：选择性打包已发布版本、完整离线校验与幂等/前缀兼容导入，冲突整体回滚。

### 修复与加固

- 按宿主 API 契约加固角色预设注册校验、子代理参数（`agentPreset`、`maxDepth`）与审批消费映射。
- 增强状态与产物完整性校验，错误均以类型化工作流错误返回。
- 独立复核后加固：陈旧锁回收改为串行化并在闸门内复核归属，避免并发回收互相删除新锁；只读活跃锁不再按年龄强制回收。
- 资产包导入前验证目标库已有版本链的完整性与内容；工作区文件边界按真实路径校验，阻止经符号链接/junction 越界读写。
- 转义模板与库案例指南中的提示标记；修复大纲修订提示重复开标签与 `--json` 解析错误输出格式。
- 扩充资产工具、CLI 与复核回归测试；全部 77 项测试通过。

### 已知限制

- 发布时尚未在真实 DSH 进程中安装加载或进行真实模型/联网端到端成稿验证（发布后已补充真实 DSH 安装加载与端到端成稿验证，见 0.3.0）。

[0.2.0]: https://github.com/Antigen-1/dsh-progressive-writing/releases/tag/v0.2.0

## [0.1.0] - 2026-12-16

首个版本：为 DeepSeek Harness 中的 flash / 小参数模型提供稳定优先、事实可核验、风格受控的渐进式写作工作流。

### 新增

- 渐进式写作流水线：范文学习与风格指南 → 事实抽取与独立核验 → 结构化大纲拟定与双审阅 → 用户批准大纲 → 逐段写作与审阅 → 全文一致性检查与定向修订 → 双重保真校验的润色与收尾 → 最终验收落盘。
- 插件注册 `pw_start`、`pw_advance`、`pw_status`、`pw_approve` 四个工具，以及 `progressive-writing` 技能和简短系统提示段。
- 联网研究、范文抓取与逐项目开关；本地文本来源读取；缺少关键材料时显式阻塞并记录降级警告。
- 项目级互斥锁、可恢复状态、受阻现场、子代理结构化输出校验与有限预算重试。
- 保真润色：确定性保护数字、量词、引号、引用标记等字面量，并由独立保真复核子代理检查语义、极性、条件与确定性。

### 安全与稳定性

- 宿主强制角色隔离：预注册 18 个离线角色预设与 5 个联网研究角色预设，每次子代理调用绑定角色专属 `agentPreset` 并限制 `maxDepth: 1`。
- 联网最小权限：仅 `caseScout`、`factResearcher` 可搜索并抓取；`caseAnalyst`、`factExtractor`、`factVerifier` 只能抓取给定 URL；其它角色请求联网直接拒绝。
- 大纲人工审批默认经宿主审批服务确认，绑定阶段、大纲版本/哈希或阻塞现场，只有 `allowed-once` 才推进状态；拒绝、取消、异常或现场变化均 fail closed。
- 状态文件与项目产物完整性哈希校验；检测到外部改动时以 `INTEGRITY_FAILED` 拒绝继续。
- 离线回归测试覆盖引擎、子代理适配器、工具、角色预设、宿主审批与完整性校验。

### 已知限制

- 本版本仅在离线单测与宿主服务替身下验证，尚未在真实 DSH 进程中完成安装加载、真实子代理/模型端到端写作验证。
- 本地材料仅支持文本类格式，不支持直接读取 PDF/DOCX。

[0.1.0]: https://github.com/Antigen-1/dsh-progressive-writing/releases/tag/v0.1.0
