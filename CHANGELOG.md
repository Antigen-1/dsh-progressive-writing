# 更新日志

本项目的显著变更记录在此文件中。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [0.6.0] - 2026-12-25

### 新增

- **默认开启的 B+ 动态写作/润色窗口**：`writing` 把最多 3 个连续相关段落（默认 `review.maxUnits:3`、`review.maxChars:1800`）组成一个窗口，`polish` 按润色前基线实际字符数规划（默认 `polish.maxUnits:3`、`polish.maxChars:1500`）。窗口只合并共享已核验事实、概念相关或显式承接的相邻段落；章节/主题切换和显式独立成段等硬边界一律切窗。窗口内逐段起草并共享尚未提交的临时结尾摘要与新术语，全部草稿齐备后由独立批量子代理逐段审阅；整窗全部通过前不写出 `units/` 产物，通过后按序原子提交。实际正文累计超过 `review.maxChars` 时在段落边界截断，并把已起草的下一段存入 `prefetched` 检查点供下一窗口复用。
- **按篇幅分工的独立审阅与并行调度**：≤5 段大纲/全文一致性检查由单个融合审阅角色同时覆盖原有两个维度，>5 段保留原多角色分工；`maxParallel` 默认提升为 2，在保持独立性的同时减少小稿子代理调用数。新增离线批量子角色 `unitReviewerBatch`、`windowPolisher`、`windowFidelityGuard`，角色预设由 24 个增至 27 个（22 个离线 + 5 个联网研究变体）。
- **真实批量超时与定向降级**：新增 `dynamicWindow.batchTimeoutMs`（默认 120000ms，范围 50–600000ms），实际传入动态写作审阅、润色候选生成与独立保真复核调用；超时映射为结构失败并触发拆批/缩窗或保守拒绝。外部取消优先返回 `ABORTED`，不消耗结构失败预算，并保留草稿/候选检查点。
- **可恢复的窗口检查点与旧项目兼容**：草稿、审阅结果、润色候选、失败反馈与已通过结果写入项目状态，`pw_approve(decision="retry")` 仅重置受限预算，不丢检查点；项目创建时固化的动态窗口 marker 决定路径，后续切换 `dynamicWindow.enabled` 不会破坏活动窗口或把旧项目中途变为动态。`dynamicWindow` 嵌套配置严格校验并支持深合并；新增 `window_accepted`、`unit_rejected`、`polish_rejected`、`polish_window_done` 等可续跑 action。

### 变更

- **写作批审失败只拆审阅、不重写正文**：批量审阅输出结构非法、缺项、重复或超时，在已有草稿上递归拆分审阅批次（3→2+1→单段），并记住本窗口尚未失败的最大安全批次，返修后缀直接按安全批次复审；内容拒稿仍只返修失败段，更新临时摘要/新术语后仅重审受影响后缀，并继续按段使用修订预算。结构失败共享有界预算，耗尽或关闭 `adaptiveSplit` 时才阻塞，默认 `max(2, maxSubagentRetries+3)`，单窗口提交后重置。
- **润色保真复核更省调用且保守**：窗口批量生成候选稿后逐段做确定性保真检查与自评；候选正文与原段完全相同且机械检查通过时跳过独立保真复核。有改动才进入批量保真复核；机械/保真失败只定向重试失败段，已通过结果与候选缓存。达到 `maxPolishRetries` 仍失败的段落保留润色前原文并写入警告与日志；整窗有结论后才提交并写 `polish-log.jsonl`。批量保真结构失败只递归拆分复核批次、不重新生成候选；单段保真结构失败按保守策略拒绝候选稿。
- **资产选择按窗口复用**：`reuseAssetSelection` 默认开启，写作/润色窗口及其返修复用一次微调示例选择；设为 `false` 可回退到按单段/尝试分别选择。自动资产选择超时、降级、完整性保护与已发布版本快照语义保持不变。

### 修复

- 写作批审批量持续缺项/超时时不再缩窗丢弃后缀草稿或重写前缀，10 段 5 窗持续缺项的回归中 writer 调用保持 10 次；返修后缀复审会携带修复后的临时摘要与新术语，且不会重复撞已失败的大批次耗尽结构预算。
- 批量审阅、润色与保真角色此前未实际传入调用超时；现在超时由真实定时器中止并触发降级，宿主适配器也能收到 `timeoutMs` 与中止信号；外部 AbortController 取消与内部超时严格区分。
- 润色拒绝/接受日志改为落盘完成后再继续状态推进，避免并发追加 `run-log.jsonl` 的竞态。

### 文档与验证

- README、技能操作手册与 `cordis.patch.yml` 同步动态窗口流程、角色数 27、配置表、超时/缩窗与 marker 固化语义；工具说明与阶段标签移除固定的“双审阅/逐段写作”旧文案。
- 新增 `test/dynamic-window.test.js` 30 项回归，覆盖配置严格校验、窗口规划/硬边界、融合审阅、批量写作与定向返修、持续缺项时拆分审阅复用草稿、10 段 5 窗 writer 保持 10 次、返修后上下文与预算、真实批量超时与外部取消、检查点恢复、批量润色/保真、保留原文、资产窗口复用开关、legacy 兼容及中途关闭配置不破坏活动窗口；同步更新旧回归与调度测试。
- 全量 **148** 项离线测试通过（含真实 Cordis 生命周期回归）；本版本未重新运行真实模型端到端或真实 DSH GUI 安装验证，真实宿主中的模型能力、超时表现与输出质量仍需实机验证。

[0.6.0]: https://github.com/Antigen-1/dsh-progressive-writing/releases/tag/v0.6.0

## [0.5.1] - 2026-12-18

### 修复

- **按宿主生命周期加载角色预设，消除 Cordis 自锁**：`agentPresets` 从插件硬依赖改为可选条件服务。基础能力（9 个工具、1 个技能、系统提示段）先完成加载；24 个隔离角色预设在 `ctx.inject(['agentPresets'], …)` 创建的条件子 fiber 中注册，父 `apply()` 不再等待角色解析，因此不会与等待本插件加载完成的 Host Loader 互相阻塞。`hostRolePresets=false` 时完全不创建该子 fiber；`agentPresets` 缺失或晚到时基础能力照常可用，服务下线时已注册预设自动回滚。
- **异步激活期间保持隔离 fail-closed**：角色预设注册失败、挂载损坏或服务被移除时记录 `HOST_PRESET_*` 错误并回滚已注册项；在隔离预设真正激活之前，适配器以 `HOST_PRESET_UNAVAILABLE` 拒绝一切角色子代理调用，不会触达 `subagents.startActivation`，避免异步窗口内启动未隔离子代理。
- **移除 Cordis 原始服务属性回退读取**：审批、角色预设、工作目录与子代理适配器只通过可注入感知的 `ctx.get(...)` 查询服务。真实 Cordis 上下文缺失这些服务时不再因原始属性访问抛依赖注入错误，而是返回稳定的 `APPROVAL_UNAVAILABLE` / `HOST_PRESET_UNAVAILABLE` / `WORKDIR_UNAVAILABLE` / `SUBAGENTS_UNAVAILABLE`（宿主审批映射为 `APPROVAL_UNAVAILABLE`）；`ctx.get` 返回 `undefined` 也不会再被 `?? ctx.approval` 之类的回退绕过。

### 文档与验证

- README、技能操作手册与配置说明同步为“基础能力先加载、角色预设在可选服务就绪后激活、调用角色前必须已就绪”；版本号升至 0.5.1。
- 新增 `test/cordis.test.js` 真实 Cordis 生命周期回归（找不到框架时跳过，可用 `DSH_CORDIS_PATH` 指向 `@deepseek-ai/cordis/lib/index.js`）：缺少 `agentPresets` 时插件仍 ACTIVE 且基础能力只注册一次；服务晚到自动注册 24 个预设、服务移除自动全部卸载；模拟 `resolve()` 等待父 fiber（真实 Host Loader 自锁条件）仍能完成激活；真实 Cordis 上下文下缺失审批/工作目录服务返回稳定错误码而非 DI 异常。`test/host.test.js` 补充回滚、卸载竞态、旧 disposer 不覆盖新激活状态，以及预设未就绪时适配器 fail-closed 的用例。
- 全量 **115** 项离线测试通过（含真实 Cordis 生命周期测试），未调用真实模型或外部网络。本版本未在真实 DSH GUI 中重新安装，也未重新运行真实模型端到端。

[0.5.1]: https://github.com/Antigen-1/dsh-progressive-writing/releases/tag/v0.5.1

## [0.5.0] - 2026-12-17

### 新增

- 默认开启的**自动资产选择**（插件配置 `autoAssetSelection`，默认 `true`；`pw_start` 可按项目覆盖）。启动时把 local/global 两个资产库中**最新已发布且完整性校验通过**的大纲模板、范文案例和微调示例冻结成项目内 `asset-pool.json` 快照；草稿永不入池，用户显式引用的资产不重复入池；损坏的库或资产被跳过并记警告，不会阻塞写作。
- 确定性的池与目录卡预算：池内模板 ≤8、案例 ≤8、微调示例 ≤16，快照总字符 ≤200000；选择员每次只看到当前类型的精简目录卡（模板/案例 ≤600 字符、微调示例 ≤500 字符，单次目录 ≤8000 字符），候选按 `scope/kind/id` 排序并在条目边界截断，截断与降级写入 `warnings`。选择员是新增的独立离线角色 `assetSelector`（无工具、不联网），只读任务简报、选择背景（阶段/段落/尝试次数/上次未通过问题/用户反馈）与目录卡，不读资产全文；输出必须是目录中存在的引用且数量不超过本次名额，理由非空，否则按 `maxSubagentRetries` 重试。
- 分阶段自动选择与显式资产优先：范文案例在 `cases` 阶段一次性选择并在风格指南构建时复用库内已验证分析（不再额外 `caseScout`/`caseAnalyst` 调用）；大纲模板在 `outline_draft` 前一次性选择，审阅与修订复用同一批模板不再重选；写作/逐段润色每次尝试各选择一次（带上本段与上次失败问题），全文收尾在 `final_smooth` 选择一次。自动名额只填充显式引用之外的剩余预算：案例 ≤min(2, 8−显式)、模板 ≤min(2, 3−显式)、每个表达阶段微调示例 ≤min(2, 4−显式同阶段数)；显式资产永远优先且不被替换。自动选择的模板/案例/微调示例仍按既有角色边界注入（微调示例仅进入匹配的表达阶段），不进入事实来源或审阅/核验角色；选择员失败时自动降级为该目标不注入自动资产并写入 `assetSelectionWarnings`，显式资产与内置回退照常工作。
- 角色目录新增 1 个离线角色：现为 24 个宿主强制预设（19 个离线 + 5 个联网研究变体）。`report.json` 新增 `assetSelections`（显式来源、自动选择记录、失败降级）与 `assetsUsed` 快照；`state.json` 保存自动选择记录，`run-log.jsonl` 记录 `asset_pool_built`、`asset_selection_requested`、`asset_selected`、`asset_selection_reused`、`asset_selection_degraded`、`asset_selection_skipped`、`asset_catalog_truncated`、`subagent_timeout` 等事件；工具返回只含精简 `assetSelection` 摘要，不含资产正文。旧项目（≤0.4）没有这些字段时保持原输出与手动行为。

### 修复

- 修复无可用范文而退回内置体裁模板时 `synthesizeGuide` 访问不存在的 `template.genreFeatures` 导致 `TypeError` 的隐藏缺陷：缺少对应字段时用该体裁模板的 `structureMoves` 兜底，`guide.source` 为 `builtin-genre-template`。
- `pw_start` 的自动资产池构建中跳过单个完整性失败的已发布资产并记录警告（原先仅跳过损坏库）；`renderResult` 正确汇总截断后的微调示例总数并提示查看项目 `warnings`。
- 修复自动微调示例在写作调用失败后仍被提前计入选择记录的问题：现在仅在消费者调用成功后提交选择，同一尝试内的重试/恢复复用已提交选择，不重复调用选择员或重复记账。修正 `SELECTION_TIMEOUT` 从未生效的问题：选择员调用受 `assetSelectionTimeoutMs` 限制，超时立即降级且外部取消仍优先。
- 资产池预算改为按实际持久化的紧凑 JSON 总长度计算（池元数据、计数与告警也计入），超出时从尾部逐条回退，保证 `JSON.stringify(pool).length ≤ 200000`；`blocked`/`aborted` 失败态响应也附带精简 `assetSelection` 摘要；资产选择理由上限与校验提示统一为 240 字符；`asset_selection_skipped` 的池初始化失败原因不再误标为 `autoAssetSelection=false`。

### 文档与验证

- 更新 README、技能操作手册、插件默认配置与描述，补充自动资产选择开关、预算、冻结快照、选择记录、降级与隐私边界。
- 新增 `test/v050.test.js` 与 `test/v050-fixes.test.js` 补充回归：资产池过滤/上限/真实序列化长度截断/跳过坏资产，损坏库降级，目录卡截断与选择校验，两阶段模板与分阶段微调自动选择全流程，模板选择在审阅/修订中复用，非法选择重试耗尽降级，选择超时只降级一次且不重试，外部取消不提交未完成的微调选择且恢复后每个写作单元仅提交一次，池初始化异常降级为手动模式并留痕，关闭自动/旧项目手动行为，池快照完整性防篡改；本次全量 109 项测试通过。
- v0.5.0 仅完成离线回归测试，未运行真实模型端到端；未提交、未推送、未发布 npm、未重新安装到 desktop profile。

[0.5.0]: https://github.com/Antigen-1/dsh-progressive-writing/releases/tag/v0.5.0

## [0.4.0] - 2026-12-16

### 新增

- 资产库第三类资产"微调示例"（`kind: "micro"`）：记录小段落的修改前原文 `before`、修改后 `after`、改动理由 `reason`，以及可选适用说明 `applicability`、来源/许可与标签；`stages` 声明适用阶段（`writing` 逐段写作、`polish` 逐段保真润色、`smooth` 全文收尾衔接，默认 `["polish"]`，可选 1–3 项且不能重复）。`before`/`after` 必填且规范化后必须不同：比较前做 Unicode NFC 组合规范化，把连续空白（空格、制表符、换行、全角空格等）折叠为单个空格并去首尾空白，存储仍保留作者填写的内部空白；示例是改写表达而非改写事实，不走 `caseAnalyst` 自动分析。
- 复用现有资产库全套生命周期：`pw_asset_write` / `register` / `update` / `list` / `pack` 与离线 `dsh-pw-assets` CLI 均支持 `micro`；草稿校验、显式注册、不可变版本、哈希完整性、双作用域隔离、`.pwpack.tgz` 打包/校验/导入与旧版库兼容自动沿用，目录为 `<library>/micro-examples/`。
- `pw_start.microExamples`（最多 4 个引用）：启动时解析并固化精确版本与全文快照，运行时升级资产不影响已启动项目；`report.json` 的 `assetsUsed.microExamples` 记录实际使用的引用、版本、哈希与阶段。
- 分阶段受控注入：仅 `writer`（`writing`）、`polisher`（`polish`）与 `finalSmoother`（`smooth`）收到当前阶段匹配的微调示例；审阅、一致性检查、保真复核、事实抽取与核验等角色从不看到。示例文本做提示标记转义，提示词明确只借鉴修改手法、不得复制内容或强加改动，优先级低于用户要求/禁令、风格指南、已核验事实与保真红线。

### 文档与验证

- README、技能操作手册与插件描述更新两类资产为三类资产，补充微调示例字段、生命周期、阶段注入与工具参数说明。
- 新增 `test/v040.test.js` 8 项回归：规范化与严格阶段校验、草稿/注册/不可变更新/列表/打包/导入、无 `micro` 桶的旧注册表兼容、提示词转义与阶段过滤、引擎中仅表达阶段收到冻结版本、未引用不注入、资产工具与 CLI 全流程；全量 98 项测试通过。
- v0.4.0 仅完成离线回归测试，未重新运行真实模型端到端。

[0.4.0]: https://github.com/Antigen-1/dsh-progressive-writing/releases/tag/v0.4.0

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
