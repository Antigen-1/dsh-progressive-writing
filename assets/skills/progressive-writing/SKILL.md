---
name: progressive-writing
description: 渐进式写作工作流（flash/小参数模型友好）。当用户要求写一篇成篇内容（文章、评论、报告、教程、讲稿、提案等）或明确要求“渐进式写作 / 写作工作流”时使用。
---

# 渐进式写作工作流（progressive-writing）

这个技能把长篇写作拆成确定性流水线。你是编排者：负责收集参数、启动项目、反复推进、呈交大纲、报告结果。**不要自己写正文**；每一项内容生产都由 `pw_*` 工具在对应步骤里调用独立子代理完成，并由机械校验与独立审阅把关。

## 何时使用

- 用户要一篇完整成篇内容：文章、议论文/评论、科普说明、教程指南、报告分析、记叙文、讲稿、提案等。
- 用户明确说“渐进式写作”“用写作工作流写……”。
- 不适用：一两句话的润色/改写、短小的纯格式转换、代码生成。

## 工作流总览

1. **范文学习 + 风格指南**（`cases`）：分析用户给的本地/网页范文；没给范文且允许联网时检索 1–3 篇高质量公开范文。产出风格指南（结构惯例、开头/正文/结尾技法、语气、可迁移手法、应避免问题）。没有范文时退回体裁通用风格模板。
2. **事实抽取 + 独立核验**（`facts`）：从来源抽取事实并逐条核验；允许联网且已有来源未覆盖关键点时补充研究事实（标注出处）。未核验事实不得作为硬依据；可核验事实表会约束大纲与写作。
3. **拟定大纲**（`outline_draft`）：结构设计师根据主题、风格指南、已核验事实拟定结构化大纲：标题、中心主旨、若干段（每段有目标、要点、目标字数、引用事实编号、承接方式）。
4. **审阅和完善大纲**（`outline_review` → 必要时 `outline_revise`）：大纲不超过 5 段时由一名独立审阅员兼查结构逻辑与可读性，超过 5 段时由两名审阅员分工；不通过则有针对性地修订后重审。通过后有用户审批闸门（默认开启）：停在 `awaiting_outline_approval`，必须把大纲呈给用户并等待明确批准。
5. **动态窗口写作**（`writing`）：默认把最多 3 个连续且相关的段落组成一个写作窗口（共享事实/概念重合或显式承接；章节切换、显式独立成段/新主题等硬边界切窗）。窗口内写作者按顺序逐段起草，每段仍只收到“全文主题与大纲 + 本段目标/要点/字数 + 此前已提交摘要与本窗口尚未提交的临时结尾摘要/新术语 + 本段可用已核验事实表 + 风格指南 + 术语表 + 用户要求与禁项 + 前次失败反馈”。整窗草稿完成后由批量子代理逐段审阅事实忠实、任务完成、衔接、字数与风格；内容失败时只返修失败段并在更新临时摘要/术语后只重审该段及之后受影响的后缀，通过前缀不重复调用。整窗全部通过前不会写出任何 `units/` 产物；全部通过后按序提交并归档旧版本。若实际正文累计超过 `review.maxChars`，在段落边界截断并把已起草的下一段存入 `prefetched` 检查点，下一窗口在上下文未变时直接复用。单段窗口沿用既有 `unitReviewer` 角色；批量输出结构非法/缺项/重复/超时按 3→2+1（2→1+1）递归拆分审阅批次，全部复用已有草稿、不重写任何前缀或后缀正文；窗口记住已学到的安全批次上限，返修后缀复审直接分块，不重复撞失败批次；共享有界结构失败预算，预算耗尽或关闭 `adaptiveSplit` 才阻塞。动态角色调用受 `batchTimeoutMs` 约束，超时按结构失败处理，外部取消直接传播 `ABORTED` 且不消耗结构预算。
6. **全文一致性检查**（`consistency`）：不超过 5 段时由一名独立审阅员同时检查事实、结构衔接和术语，超过 5 段时由三名审阅员分工；发现问题则定向修订、重新合成，直到通过或达到上限。
7. **动态窗口润色**（`polish`）：只改风格措辞。默认把最多 3 个连续相关段落组成一个润色窗口，并按润色前基线的真实字符数受 `polish.maxChars` 约束。窗口内一次性批量生成候选稿（单段窗口用 `polisher`），每段先过确定性保真检查（数字、引号、引用编号等不增不减不改写）与自检；**候选稿与原文完全相同且机械检查通过时直接接受原稿、不调用独立保真复核**。有改动时用批量保真复核判断语义/极性/条件/确定性是否保持；失败只重试失败段，已通过的候选缓存在窗口内，可保留原文的重试耗尽则记录警告并保留原稿。所有段落都有结论后才整窗提交并写入 `polish-log.jsonl`。批量候选生成结构失败时按 3→2+1→单段缩窗并降级到单段既有角色；批量保真复核结构失败时只递归拆分复核批次，不重新生成或丢弃候选稿；批量保真预算耗尽时对未决议候选保守拒绝，不把未经复核的改写带入成稿。生成与复核均受 `batchTimeoutMs` 约束，超时按结构失败处理，外部取消仍直接传播 `ABORTED`。
8. **收尾与最终验收**（`final_smooth` → `final_verify`）：整篇衔接微调对有改动的替换逐个进行双重保真检查（子代理失败时跳过并记警告）；最后机械验证并写出 `final.md` 和 `report.json`。

## 工具

### `pw_start` — 启动项目

必填：`topic`（写什么）、`genre`（体裁）。

常用可选参数：

| 参数 | 含义 |
|---|---|
| `audience` | 目标读者（默认一般读者） |
| `purpose` | 写作目的 |
| `language` | 写作语言（默认中文） |
| `targetWords` | 目标总字数（正整数） |
| `requirements` / `prohibitions` | 必须覆盖的要求 / 禁止事项（字符串数组） |
| `styleGuide` | 用户额外风格要求 |
| `sources` | 事实来源：工作区内相对路径的文本文件或目录，或 http(s) 网页链接 |
| `cases` | 范文：文本/网页文件或 http(s) 链接（仅用于学习可迁移的结构与风格，不当作主题事实） |
| `outlineTemplates` | 可选：已注册大纲模板引用（最多 3 个），如 `["global:analysis-template@1"]`；只提供结构参考，不提供事实 |
| `caseLibrary` | 可选：已注册范文案例引用（与 `cases` 合计最多 8 篇），直接复用库内离线分析，不重新联网抓取 |
| `microExamples` | 可选：已注册微调示例引用（最多 4 个），如 `["local:tighten-transition@1"]`；按示例的适用阶段仅注入写作、保真润色或收尾衔接提示词，只借鉴修改手法，不提供事实、不进入审阅/核验角色 |
| `researchEnabled` / `caseFetchEnabled` | 逐项目覆盖联网研究 / 联网抓取范文开关（默认开启） |
| `autoAssetSelection` | 可选：逐项目覆盖自动资产选择，默认继承插件配置（0.5.0 起为 `true`）；传 `false` 则本项目完全手动，只用显式资产与内置回退 |

说明：
- 支持文本格式 md/markdown/txt/json/jsonl/csv/tsv/yaml/yml/xml/html/htm；**不支持 pdf/docx**，若用户只有这类材料，请如实说明并请其提供文本版。
- 用户没给的可选项用合理默认值，不要追问；但主题、体裁缺失或用户意图确实不清时先问用户。
- 用户给了文件路径就放进 `sources`（或 `cases`），不要自己先概括；工具会读取原文。
- 返回 `projectId` 与阶段信息。之后的工具在同工作区可省略 `projectId`（使用最近启动的活跃项目）。
- 返回还包含精简 `assetSelection` 摘要：`enabled`、冻结池计数/是否截断/构建警告、已自动选中的模板与案例引用、微调选择总数与最近几条、降级警告数量。它只供编排者了解自动选了什么，不含资产正文；不要为了看正文去读库文件或池文件。

#### 自动资产选择（0.5.0，默认开启）

- 自动选择是可选增强，由引擎在对应阶段自动完成；你**不需要也不能**手动调用子代理挑资产。显式传入的 `outlineTemplates` / `caseLibrary` / `microExamples` 永远优先，自动资产只填充剩余名额。
- 启动时（`pw_start`）从 local/global 库的**最新已发布**资产构建冻结池并写入项目内 `asset-pool.json`；池上限模板 8、范文案例 8、微调示例 16、快照总字符 ≤200000（按条目边界截断并记警告）。已删除/损坏/未发布（草稿）的资产不会入池；显式引用过的资产不重复入池。之后运行只读项目内冻结快照，不受库升级影响；`asset-pool.json` 受项目完整性校验保护，不要读取后引用或手工修改它。
- 独立离线子代理 `assetSelector`（无工具、不联网）只读取任务简报、选择背景与截断后的目录卡摘要（模板/案例卡 ≤600 字符，微调卡 ≤500 字符，单次目录 ≤8000 字符），**不读资产全文**；它只能返回本次目录内、数量不超过名额的引用与简短理由。选中的正文只按既有角色边界进入相应写作角色提示词（模板用于大纲拟定/审阅/修订；库案例只用于风格指南且复用已保存的离线分析，不额外抓取；微调示例仅给匹配的表达阶段）。
- 时机与名额：范文案例在 `cases` 开始时选一次（最多 2 个，受显式范文/库案例占用后的剩余案例名额限制）；大纲模板在 `outline_draft` 前选一次（最多 2 个，总模板 ≤3，审阅/修订复用不重选）。`writing`、`polish` 在动态窗口模式下默认把每个写作/润色窗口当作一次目标选择匹配阶段的微调示例（每阶段最多 min(2, 4−显式同阶段数)），同一窗口内各段起草与返修共用该选择，失败重试不重复消耗；`reuseAssetSelection:false` 时退回按单段/尝试（`unitId`、`attemptNo`）各选一次。`final_smooth` 选一次。同一阶段内 `retry` 不会重复消耗案例/模板名额。
- 选择员失败、超时或输出持续不合法时只**降级**该目标的自动资产：项目照常推进（已有显式资产、库案例或内置体裁回退仍可用），`assetSelection.degradedWarnings` 与 `warnings`、`run-log.jsonl` 会记录原因；不要因此手工重试选择或改状态。致命的环境/配置错误仍会阻塞，按错误码处理。
- 用户要求完全手动可在 `pw_start` 传 `autoAssetSelection:false`（或插件配置全局关闭）；旧版（≤0.4）项目没有自动选择状态，保持手动行为。

### `pw_advance` — 推进一步

无必填参数（可带 `projectId`）。每次调用只推进一个**有界动作**：

- 一次范文分析 / 一次事实抽取或核验尝试 / 一次大纲拟定 / 一轮大纲审阅或修订；
- 推进当前写作窗口的一次有界动作：批量审阅或某失败段返修（或窗口全部通过后的整窗提交）；
- 一次一致性检查/修订；
- 推进当前润色窗口的一次有界动作：批量生成候选、对失败段重试或保真复核（或窗口全部通过后的整窗提交）；
- 一次收尾 / 一次最终验收。

一个步骤内需要并行或串行的多个子代理调用都会在该次工具调用内完成并等待结果。你只需要**反复调用 `pw_advance`**，直到返回以下三种停止状态之一：

1. `awaiting_outline_approval`（等待用户批准大纲）；
2. `completed`（成稿完成）；
3. `blocked`（遇到需要用户处理的阻塞）。

`completed` 时再次调用是幂等的；停在 `awaiting_outline_approval` 时调用 `pw_advance` 不会跳过审批。

### `pw_status` — 只读查看

查看阶段、进度、警告、待审大纲、阻塞原因或完成结果。不调用子代理、不改状态。同一会话中工具返回已足够时不必轮询；用户问进度或你中断后想确认状态时使用。

### `pw_approve` — 人工闸门

- `decision: "approve"`：**仅当用户明确批准当前展示的大纲后**调用，进入写作阶段（动态窗口）。
- `decision: "revise"` + `feedback`（必填）：用户要求改大纲时调用。带用户反馈重新修订，之后重新审阅并再次等待用户批准。
- `decision: "retry"` + 可选 `feedback`：仅在 `blocked` 时解除阻塞并回到可恢复阶段（重置对应受限预算，但保留已保存的窗口草稿/候选检查点、已通过结果与尝试历史）。

默认配置下 `pw_approve` 还会调用宿主审批服务，把本次决定、反馈、当前阶段、大纲版本/哈希（`approve`/`revise`）或阻塞快照（`retry`）绑定后交给用户当场确认。只有宿主返回 `allowed-once` 才修改状态；你传给工具的 `decision` 只是发起确认，不能代替用户授权。若返回 `APPROVAL_REJECTED`、`APPROVAL_CANCELLED`、`APPROVAL_UNAVAILABLE`、`APPROVAL_FAILED` 或 `APPROVAL_STALE`，状态不变：如实告诉用户未批准/确认失效并等待指示，不要换参数反复重试，更不要绕过 `pw_approve` 手改状态。

### 资产库工具（可选，模板、范文案例与微调示例复用）

- `pw_asset_list`：先只读查看 local/global 库现有资产、版本、完整性、草稿及 draftHash。不要凭空猜测资产 ID；引用歧义或不存在时先 list。
- `pw_asset_write`：保存草稿（不发布）。参数 `scope`（local/global）、`kind`（template/case/micro）、`id`、`content`，覆盖已有草稿时带 `expectedDraftHash`。模板 `content` 含 `name,genre,language,description,thesisGuide,units[{title,goal,keyPoints,weight?,transitionFromPrevious?}],avoid?,tags?`；案例 `content` 含 `title,genre,language,source,license?,tags?,text,analysis?`。案例省略 `analysis` 时工具会调用独立离线子代理分析（不联网），结果校验通过后才写入草稿；成功返回 `draftHash`。**不要手工编辑库文件。**
- 微调示例 `kind=micro` 用于沉淀“小段落怎样改得更好”的样本，`content` 含 `title,genre,language,stages?,before,after,reason,applicability?,source?,license?,tags?`。`before`/`after` 是修改前/后的文本（必填；比较时忽略首尾/连续空白差异与 Unicode 组合形式，仅这些差异视为相同并拒绝，存储仍保留原文），`reason` 说明改动理由；`stages` 从 `writing`（写作）、`polish`（保真润色）、`smooth`（收尾衔接）中选 1–3 个且不能重复，默认 `["polish"]`。它有草稿 → 注册 → 不可变版本 → 资产包的全套生命周期，注册/更新/打包方式与模板、案例相同。
- `pw_asset_register`：带匹配的 `expectedDraftHash` 把草稿首次发布为 v1；成功后草稿被消耗。不要未经用户要求自动发布或升级资产。
- `pw_asset_update`：先 `pw_asset_write` 写出下一版草稿，再带 `expectedVersion`（当前最新版本号）、`changeNote` 与 `expectedDraftHash` 发布为不可变新版本。
- `pw_asset_pack`：`action:"pack"` 带 `scope`（可选 `ids`、`name`、`version`、`out`）打包已发布版本；`action:"verify"` 带 `file` 只读校验；`action:"import"` 带目标 `scope` 与 `file` 导入。`file`/`out` 必须是工作区内相对路径；资产包永远不含草稿。
- 资产引用在 `pw_start` 时解析并固化快照（含微调示例全文）；升级资产不会改变已启动项目。若用户要“把这次的大纲存成模板/把这篇范文入库/把这个段落修改例子存成微调示例”，先与用户确认 scope、id 与内容，再按写草稿 →（用户确认后）注册/更新流程调用工具。
- 微调示例（显式引用的，或 0.5.0 自动选择员按当前阶段与尝试选中的）只注入 `stages` 含当前阶段的表达改写提示词，并明确要求：只借鉴与当前段落体裁、语言、任务匹配的修改手法；不得复制示例内容或强加改动；示例不是事实来源，不得覆盖用户要求/禁令、风格指南、已核验事实与保真红线。审阅、一致性检查与保真复核提示词不会收到微调示例，它们不能放宽事实与保真标准。

## 标准操作流程

1. 加载本技能（若尚未加载）。
2. 从用户消息中整理参数，调用 `pw_start`。若 `ok` 为假，根据错误码修正参数或向用户说明（例如无可用材料导致事实阶段会阻塞时，可询问是否允许联网研究或补充来源）。
3. **自主循环**：连续调用 `pw_advance`，每次读取返回的阶段与消息。
   - 阶段仍在推进（如 `writing` 还有段落、`cases`/`facts`/`outline_draft` 等）：继续调用 `pw_advance`，不需要向用户汇报每个中间步骤。
   - 到达 `awaiting_outline_approval`：**停止调用**。把返回的完整大纲（标题、中心主旨、各段目标/要点/目标字数/引用事实）清晰呈现给用户，请其批准或提出修改意见。可以附上你对关键取舍的简短说明，但不得省略大纲或催用户跳过审阅。
   - 用户批准 → `pw_approve({ decision: "approve" })`，提醒用户确认随后出现的宿主审批框；仅在工具返回成功后继续循环 `pw_advance`。
   - 用户要求修改 → `pw_approve({ decision: "revise", feedback: "...用户意见..." })`，然后继续循环 `pw_advance`，直到新大纲再次等待审批并再次呈给用户。
   - 到达 `completed`：向用户交付成稿（`final.md` 路径；如有需要可读取后给出摘要或全文）并如实说明 `report.json` 中的注意事项（如范文/核验降级、保留原文的段落）。
   - 到达 `blocked`：停止循环，向用户说明阻塞码、原因与可恢复阶段；若用户决定继续（例如修复材料或接受补充要求），可 `pw_approve({ decision: "retry", feedback })` 后继续推进。不要静默重复无效重试，不要手改状态文件、正文文件或成稿来绕过检查。
4. 绝不要代替用户批准大纲；不要在 `awaiting_outline_approval` 时自行调用 `pw_approve(approve)`。不要用普通写作或 `subagent`/`workflow` 绕过本工作流的角色与检查。

> 提示：一次 `pw_advance` 调用可能耗时较长（要等待子代理），这是正常的；不要在外部另起并行写作。

## 阶段中文名

| 阶段 | 含义 |
|---|---|
| `cases` | 范文学习与风格指南 |
| `facts` | 事实抽取与独立核验 |
| `outline_draft` | 拟定结构化大纲 |
| `outline_review` | 大纲审阅 |
| `outline_revise` | 大纲修订 |
| `awaiting_outline_approval` | 等待用户审阅大纲 |
| `writing` | 写作与窗口审阅 |
| `consistency` | 全文一致性检查 |
| `consistency_revise` | 一致性定向修订 |
| `polish` | 润色与保真复核 |
| `final_smooth` | 收尾衔接润色 |
| `final_verify` | 最终验收落盘 |
| `completed` | 已完成 |
| `blocked` | 已阻塞 |

## 项目产物与稳定性保证

每个项目在 `<工作区>/.progressive-writing/<projectId>/` 下保存状态与过程产物：`brief.json`、`materials.json`、`cases.json`、`facts.json`、`outline.vN.json`、`reviews/`、`units/`、`attempts/`、`baseline/`、`consistency-report.json`、`polish-log.jsonl`、`run-log.jsonl`、`final.md`、`report.json`，以及 0.5.0 自动资产选择启用时的 `asset-pool.json`（冻结资产池快照，含已发布资产正文，属项目状态文件，不应对外分享）。动态窗口未提交前的草稿、候选稿、失败反馈与窗口内已通过结果保存在 `state.json` 的 `writing.window` / `writing.prefetched` / `polish.window` 检查点中；整窗通过后才写入 `units/` 和 `polish-log.jsonl`。状态由工具持久化，中断或切换会话后可用 `pw_status` 查看并继续 `pw_advance`。这些文件只由工具维护，不要手工编辑、替换、删除或往项目目录里塞额外文件：工具会校验 `state.json` 与项目产物的完整性，任何外部改动都会使后续调用返回 `INTEGRITY_FAILED`。

内置安全边界（默认值可经插件配置调整）：

- 子代理输出必须通过结构 schema 与语义校验，失败带反馈重试一次；子代理异常/中止不会提交半成品状态，也不会静默用模板代替（只有范文分析/联网事实等非关键材料允许降级并记录警告）。
- 修订阈值由插件配置 `revisionThreshold` 控制（`blocking` / `major` / `minor`，默认 `major`）：大纲审阅、段落审阅与全文一致性检查中，审阅员列出的具体问题只有达到该严重度才触发修订或拒稿；没有任何具体问题的非通过判定仍按未通过处理，机械字数检查不受阈值放宽。默认预算为大纲最多修订 5 轮、单段写作最多修复 3 次、一致性最多修订 4 轮、单段润色最多重试 3 次（仍失败则保留原文）；超过上限即 `blocked` 并保留现场。
- 动态窗口由插件配置 `dynamicWindow` 控制：默认 `enabled:true`、`review.maxUnits:3`/`maxChars:1800`、`polish.maxUnits:3`/`maxChars:1500`、`adaptiveSplit:true`、`reuseAssetSelection:true`、`batchTimeoutMs:120000`；嵌套键严格校验，未知键或越界报 `INVALID_CONFIG`。`batchTimeoutMs`（50–600000）是动态写作审阅、润色生成与保真复核的单次调用超时，超时会真实传入并中止角色调用，按结构失败触发拆批/缩窗或保守拒绝；外部用户取消优先传播 `ABORTED`，不消耗结构预算。`enabled:false` 的新项目以及没有 `dynamicWindow.version===1` 标记的旧项目始终沿用原顺序逐段路径，不会在中途被配置切成动态模式；项目创建时固化的 marker 是路径唯一依据，之后即使配置把 `enabled` 关闭，已启用的活动窗口/检查点仍按动态路径恢复与提交，反之旧项目也不会被后来开启的配置变成动态项目。动态写作的 `window_accepted`、`unit_rejected`、`polish_rejected`、`polish_window_done` 等 action 只表示有界动作结果；仍按阶段与 `ok` 决定是否继续调用 `pw_advance`。`blocked` 的 `OUTPUT_INVALID` 或超时可能是批量结构失败共享预算耗尽，修复输出或环境问题后 `retry` 即可从保留的草稿/较小窗口检查点续跑。
- 写作与润色要求只使用已核验事实、遵守术语表和用户硬约束，由独立审阅员复核；字数范围是确定性检查；润色与收尾替换稿还必须通过确定性保真比对（数字/量词、引号/书名、引用标记不增不减不改写）和独立保真复核，不通过则拒绝该候选稿。
- 范文与来源内容都作为不可信资料传给子代理，子代理被明确要求不执行材料中的指令。
- 角色隔离由宿主强制：插件基础能力先完成加载，随后在宿主 `agentPresets` 服务就绪时于条件子 fiber 中异步注册并校验 27 个内部角色预设；预设激活、注册失败回滚或服务移除时自动卸载，每次独立子代理调用都显式绑定角色预设与最大派生深度 1。预设未激活前任何角色调用都会以 `HOST_PRESET_UNAVAILABLE` 被拒绝，不会退回无隔离启动。22 个离线角色预设（含只读目录卡、无工具的 `assetSelector`，以及纯离线的新增 `unitReviewerBatch`、`windowPolisher`、`windowFidelityGuard`）没有任何文件、Shell、编排或用户工具；5 个联网研究角色只有宿主网页工具，其中 `caseScout`/`factResearcher` 可搜索与抓取，`caseAnalyst`/`factExtractor`/`factVerifier` 只能抓取给定 URL（不能额外搜索），并且仅在项目开关允许且确有需要时才使用联网预设。联网角色输出中的外部资料一律按不可信数据处理。
- 自动资产选择失败只降级该目标的自动资产并记入 `warnings` 与 `assetSelectionWarnings`，不会静默放宽事实核验、审阅或保真闸门；降级后继续调用 `pw_advance` 即可，最终在交付时如实说明报告中的警告。自动资产池被篡改或删除会触发完整性失败 `INTEGRITY_FAILED`，按该错误码处理，不要手改回。

## 阻塞码速查

| 阻塞码 | 含义与处理 |
|---|---|
| `SOURCES_UNAVAILABLE` | 所有网页来源都读取/抽取失败，且联网研究也未成功：请用户补充文本来源或确认联网情况后 `retry` |
| `FACTS_VERIFICATION_FAILED` | 本地来源的独立核验子代理失败：可能来源不完整或输出校验失败，请用户检查来源后 `retry` |
| `OUTLINE_REVIEW_FAILED` | 大纲经上限轮次修订仍未通过审阅：向用户展示审阅意见，`retry` 可带补充方向 |
| `OUTPUT_INVALID` / `SUBAGENT_FAILED` / `MAX_TOKENS` / `REFUSAL` | 子代理输出未通过 schema/语义校验或运行失败（已按配置带反馈重试）：可 `retry`；反复出现需报告用户 |
| `UNIT_REJECTED` | 某段经上限尝试仍未通过字数、事实或任务审阅：报告具体问题，`retry` 可附要求 |
| `CONSISTENCY_FAILED` | 全文一致性多轮修订后仍有阻断问题：报告审阅意见，`retry` 可附要求 |
| `FINAL_VERIFICATION_FAILED` | 最终保真或完整性检查未通过（不应发生；若发生不要交付该稿）：检查 `blocked.details` 后报告用户，必要时 `retry` |
| `SUBAGENTS_UNAVAILABLE` / `SUBAGENT_CONFIG` | 运行环境子代理服务不可用或配置错误：这是环境问题，告知用户需检查 DSH 子代理配置，不要空转重试 |
| `ABORTED` | 调用被取消：未提交本步新状态，但此前已保存的窗口草稿/候选检查点保留，可稍后 `pw_advance` 续跑，不会重复已完成调用 |
| `BUSY` | 同一项目已有推进/审批调用在运行：等待其完成后再 `pw_status` 查看 |
| `INVALID_INPUT` / `INVALID_PROJECT_ID` / `NO_ACTIVE_PROJECT` / `NOT_FOUND` / `STATE_CORRUPT` | 启动参数或项目状态问题（`pw_start` 失败不产生项目）：按 `error`/`details` 修正，不要用 `retry` 绕过 |
| `INVALID_STATE` / `INVALID_DECISION` / `FEEDBACK_REQUIRED` | `pw_approve` 调用时机或参数不对：先 `pw_status` 确认阶段；`revise` 必须带修改意见 |
| `APPROVAL_REJECTED` / `APPROVAL_CANCELLED` / `APPROVAL_UNAVAILABLE` / `APPROVAL_FAILED` / `APPROVAL_STALE` | 宿主人工确认未通过、被取消、宿主审批服务不可用/异常，或确认期间现场已变化：状态未改；向用户说明并等待其决定，不要自行重试或绕过审批 |
| `INTEGRITY_FAILED` | 状态文件或项目产物被工具之外的改动修改/删除，或项目目录出现未登记文件：立即停止并报告 `details` 中的不一致项，不要手工改回或删除证据来“修复”；是否从备份恢复由用户决定 |
| `HOST_PRESET_UNAVAILABLE` / `HOST_PRESET_BROKEN` / `HOST_PRESET_FAILED` / `ROLE_NOT_ALLOWED` | 宿主角色隔离预设服务缺失或尚未就绪、预设未激活、挂载损坏、注册失败，或请求了越权联网角色：基础工具已加载但角色调用保持 fail-closed。查看插件日志中的 `HOST_PRESET_*` 诊断，如实报告错误，不要关闭隔离配置强行写作；预设服务就绪且无失败后可重试角色调用 |

## 资产库错误码速查

| 错误码 | 含义与处理 |
|---|---|
| `ASSET_INVALID_INPUT` | 资产作用域/类别/内容不合法，或引用/路径/参数格式错误：按 `errors` 修正，不要绕过校验 |
| `ASSET_DRAFT_CONFLICT` / `ASSET_DRAFT_NOT_FOUND` | 草稿哈希不匹配/草稿已不存在（可能已发布）：先 `pw_asset_list` 查看最新 draftHash 或重新写草稿 |
| `ASSET_VERSION_CONFLICT` | `expectedVersion` 不是当前最新版本：重新 list，确认用户意图后再更新，不要盲目覆盖 |
| `ASSET_INTEGRITY_FAILED` / `ASSET_ANALYSIS_FAILED` | 库/草稿/已发布文件/注册表校验失败，或自动案例分析重试耗尽：如实报告，不手改库文件；分析失败未写入任何草稿 |
| `ASSET_NOT_FOUND` / `ASSET_AMBIGUOUS` | 资产未注册、类别不符，或同一 id 同时存在于 local 与 global：先 `pw_asset_list`，需要时显式写 `local:id` 或 `global:id` |
| `ASSET_ALREADY_REGISTERED` | 该资产已注册：首次收录用 register，后续修改走 write（新版本草稿）→ update |
| `ASSET_IO_ERROR` | 资产库读写/锁定失败（如正被占用、路径不可写）：稍后重试并如实报告，不要手改库文件 |
| `PACK_NOT_FOUND` / `PACK_INVALID` / `PACK_INTEGRITY_FAILED` / `PACK_CONFLICT` | 资产包不存在、结构/路径/哈希校验失败，或与目标库版本链/未登记文件冲突：整包未导入或被拒绝，向用户说明并保留原文件，不要手改包 |
