# dsh-progressive-writing

面向 **DeepSeek Harness（DSH）** 的渐进式写作工作流插件，为 flash / 小参数模型设计：把一篇长文拆成确定性阶段，每一步只交给独立子代理一件结构化的小任务，并用自动校验、独立审阅和保真复核兜底。**先保证稳定与准确，再谈风格与措辞。**

> 版本：0.6.0 · 协议：MIT · 运行环境：DSH 0.3.x、Node.js ≥ 24

## 工作流

```
范文学习(cases) → 事实抽取+独立核验(facts) → 拟定大纲(outline_draft)
   → 审阅(outline_review) → 必要时修订(outline_revise)
   → 用户审批(awaiting_outline_approval)
   → 动态窗口写作：逐段起草+整窗独立审阅+定向返修(writing)
   → 全文一致性检查(consistency) → 必要时定向修订(consistency_revise)
   → 动态窗口保真润色+机械/独立保真复核(polish) → 收尾衔接微调(final_smooth) → 最终验收(final_verify) → completed
```

任何阶段超过重试上限或遇到环境/材料问题进入 `blocked`，保留现场，由用户决定 `retry`。

`pw_start` 还可以引用资产库中已发布的大纲模板（`outlineTemplates`）、已分析范文案例（`caseLibrary`）与微调示例（`microExamples`）：启动时按引用解析并固化精确版本快照（ID、版本、内容哈希、全文），后续升级或删除不影响已启动项目。模板只提供结构与写法参考，不充当事实来源；库案例直接复用已保存的离线分析，不重新抓取；微调示例只按适用阶段注入写作、保真润色或收尾衔接提示词，作为“小段落怎样改得更好”的表达手法参考，不进入审阅/事实核验角色，也不充当事实来源。**0.5.0 起自动资产选择默认开启**：即使不显式引用，也会由独立离线 `assetSelector` 从已发布资产中按预算挑选少量最相关的模板、案例和分阶段微调示例（见下文“自动资产选择”）；显式引用永远优先。资产库是可选增强，不改变上面的主流程与安全闸门。

| 阶段 | 做什么 | 谁来做 |
|---|---|---|
| `cases` | 学习给定范文的可迁移结构与风格；未给范文且允许联网时检索 1–3 篇公开范文并汇总成风格指南；无范文时退回内置体裁模板 | `caseScout` → 每篇一个 `caseAnalyst` |
| `facts` | 从来源抽取候选事实并逐条独立核验；允许联网时补充研究事实。只有 `verified` 事实进入写作事实表 | 每来源 `factExtractor` → `factResearcher`（可选）→ 按来源分组 `factVerifier` |
| `outline_draft` | 产出标题、中心主旨与段落单元：每段目标、要点、目标字数、引用事实编号、承接方式 | `outlineArchitect` |
| `outline_review` / `outline_revise` | 按大纲段落数安排结构与可读性审阅；存在达到修订阈值（默认 blocking/major）的问题则由修订员按意见出新版并重审 | `outlineReviewerStructure`、`outlineReviewerReadability`、`outlineReviser` |
| `awaiting_outline_approval` | 默认人工闸门：完整大纲交用户审阅；批准后才进入写作 | 用户（`pw_approve`） |
| `writing` | 默认每个窗口最多 3 个连续且相关的段落（`dynamicWindow.review.maxUnits`）。窗口内写作者按顺序逐段起草，只看到全文主题与大纲、本段目标/要点/字数、此前已提交摘要与**本窗口内尚未提交的临时结尾摘要/新术语**、允许使用的已核验事实表、风格指南、术语表、用户要求与禁项、前次失败问题，以及阶段匹配的微调示例；每段仍单独过机械字数校验。整窗草稿齐备后由批量子代理（或单段时的既有 `unitReviewer`）逐段独立审阅；内容返修只重写失败段，并在更新临时摘要/术语后只重审该段及之后受影响的后缀。整窗通过前不写入任何段落产物，全部通过后按序一次性提交。实际正文累计超过 `maxChars` 时在段落边界截断，已起草的下一段作为预取检查点留给下一窗口且上下文一致时不重复调用写作。批量审阅遭遇结构非法/缺项/重复/超时按 3→2+1（2→1+1，向下均衡）**递归拆分审阅批次，全部复用已有草稿，不重写前缀或后缀正文**；共享有界结构失败预算，预算耗尽或关闭 `adaptiveSplit` 才阻塞。内容拒稿仍走逐段修订预算。 | 窗口内按序 `writer` → 整窗 `unitReviewerBatch`（结构失败递归缩批；单段/拆分尾段 `unitReviewer`），失败段返修由 `writer` 复用同窗口资产选择 |
| `consistency` / `consistency_revise` | 按段落数安排全文事实、结构衔接与术语审阅；有达到修订阈值的问题则由修订员只改相关段落并重审。修订阶段只原位改写现有段落，不增删、合并、拆分或重排段落；结构审阅意见也按这一契约给出段内改法，避免要求不可执行的增删段修改 | `consistencyReviewerFact/Structure/Terminology`、`consistencyReviser` |
| `polish` | 只改风格措辞。默认每个窗口最多 3 个连续相关段落，按润色前原文实际字符数受 `dynamicWindow.polish.maxChars` 约束；窗口内批量生成候选稿（单段回退 `polisher`）。每段先过确定性保真比对与 `meaningPreserved` 自检，**正文与原段完全相同且通过机械检查时不调用独立保真复核**；有改动则整窗批量子代理复核语义/极性/条件/确定性，失败只重试失败段，已通过结果缓存在窗口内。连续失败达到 `maxPolishRetries` 的段落保留润色前原文并记警告；整窗全部有结果后一次性提交并写 `polish-log.jsonl` 的拒绝/保留事件。批量结构失败时：候选生成按 3→2+1→单段缩窗并有界降级到单段既有角色；保真复核只递归拆分复核批次，不重新生成或丢弃候选稿；单段保真结构失败按保守策略拒绝候选稿。`stages` 含 `polish` 的微调示例只在保真红线之外作表达参考 | 窗口批量 `windowPolisher` → `windowFidelityGuard`（候选生成缩窗或复核拆分后 `polisher` → `fidelityGuard`） |
| `final_smooth` / `final_verify` | 收尾衔接子代理做整篇衔接微调（可参考 `stages` 含 `smooth` 的微调示例），每个替换稿同样逐个过机械+独立保真复核；整批替换原子采纳——任何一处被拒绝，其余通过的替换也一并撤回并记录 `withheld`，避免只落半套联动修改（子代理失败则跳过并记警告）；最后逐段对照定稿基线校验并写出 `final.md`、`report.json`，其中 `finalSource` 按最终实际文本标注（收尾改动被采纳的段落记为 `polished`） | `finalSmoother`、`fidelityGuard` + 引擎 |

**审阅分工**按当前大纲的写作单元数决定。最多 5 段时，大纲和全文每轮各用一名独立审阅员：大纲结构审阅员兼查可读性，全文结构审阅员兼查事实与术语（实际只调用这两个既有角色各一次）。超过 5 段时，大纲由结构与可读性两人分工，全文由事实、结构、术语三人分工。以大纲和全文各审一轮、无重试为例，短稿这两步共调用 2 次，长稿共调用 5 次；分工调用由 `maxParallel`（默认 2）限流并等待全部启动/排队的调用收尾后才继续。

**动态窗口（默认开启）**按相邻段落的相关性（共享已核验事实编号、标题/目标/要点/正文的概念重合、显式承接过渡）组织连续段落；章节/主题切换、显式“独立成段/新主题/不相关”等硬边界一律切窗。`writing` 的初始窗口按 `maxUnits` 选取，实际正文累计超过 `maxChars` 时在段落边界截断；`polish` 同时参考润色前基线的真实字符长度。窗口未提交前，草稿、审阅结果、润色候选、失败反馈与已通过的结果都保存在 `state.json` 的窗口检查点中（随项目完整性校验保护）；取消/abort 后可 `pw_advance` 从检查点续跑，已完成的批量调用不重复。写作批审结构失败只在已有草稿上拆分审阅批次，绝不因缩批丢弃或重写正文；窗口会记住尚未失败的最大审阅批次，后续对返修后缀的复审直接采用已学到的安全批次，不再重复撞大批次消耗预算。内容返修后才按更新后的临时摘要/术语重审受影响后缀。结构失败预算默认 `max(2, maxSubagentRetries + 3)`，单窗口提交后重置；`pw_approve(decision="retry")` 也只重置受限预算，不丢弃草稿/候选检查点。所有动态写作/润色/保真角色调用均受 `dynamicWindow.batchTimeoutMs`（默认 120000 毫秒）约束：超时映射为结构性失败并触发上述拆批/缩窗或保守拒绝；外部取消优先传播为 `ABORTED`，不消耗结构失败预算。旧项目（`state.json` 没有 `dynamicWindow` 标记）自动沿用原有逐段顺序路径；新项目在 `state.dynamicWindow = { version: 1, enabled: true }` 下使用动态窗口。路径由项目创建时固化的 marker 决定，之后修改配置里的 `dynamicWindow.enabled` 不会中途切换项目路径：已启用的活动窗口/检查点继续按动态路径恢复，已关闭的旧项目也不会被后来开启的配置变成动态项目。

所有子代理都是通过宿主 `subagents.startActivation` 启动的**独立子代理**（默认 provider 为 `spawn`），每次角色调用不继承前一个角色的对话上下文；跨角色只传显式整理后的结构化输入（如摘要、事实表、同一窗口的候选稿）。默认由宿主按角色隔离：插件加载后在可选服务 `agentPresets` 就绪时于条件子 fiber 中异步注册 27 个只用于内部子代理的角色预设（22 个离线角色 + 5 个可联网研究角色的联网变体），每次调用显式传 `agentPreset` 与 `maxDepth: 1`；预设未激活前适配器拒绝启动任何角色子代理（`HOST_PRESET_UNAVAILABLE`）。离线角色预设只挂角色提示词插件，**没有文件、Shell、编排或用户工具**；5 个研究角色的联网变体才额外挂宿主的 `@deepseek-ai/dsh-tool-web`，不挂其它工具。宿主网页工具默认同时开启搜索与抓取，因此插件显式收窄：`caseScout`、`factResearcher` 两个发现角色可 `web_search` + `web_fetch`；`caseAnalyst`、`factExtractor`、`factVerifier` 三个阅读角色为 `search: false, fetch: true`，只能抓取给定 URL，不能另搜材料。`assetSelector` 是纯离线角色，不联网、无工具；新增的 `unitReviewerBatch`、`windowPolisher`、`windowFidelityGuard` 也是纯离线、无工具角色。只有项目策略允许该调用联网时才选择联网预设；其它角色请求联网直接拒绝。插件不自行切换模型；子代理沿用宿主派生的模型。

## 工具

插件加载即注册 9 个模型工具（4 个工作流工具 + 5 个资产库工具）、1 个技能（`progressive-writing`）与一段简短系统提示；当宿主 `agentPresets` 服务可用时，异步注册 27 个内部角色预设（服务缺失或晚到不阻塞基础能力加载，但角色调用在预设就绪前保持 fail-closed）。另附离线资产库 CLI `dsh-pw-assets`。

| 工具 | 作用 | 主要参数 |
|---|---|---|
| `pw_start` | 在当前工作区创建写作项目，读取本地材料，默认同时冻结自动资产池，进入 `cases` | 必填 `topic`、`genre`；可选 `audience`、`purpose`、`language`（默认中文）、`targetWords`、`requirements[]`、`prohibitions[]`、`styleGuide`、`sources[]`、`cases[]`、`outlineTemplates[]`、`caseLibrary[]`、`microExamples[]`、`researchEnabled`、`caseFetchEnabled`、`autoAssetSelection`（覆盖插件配置；`false` 则本项目完全手动，仅用显式资产与内置回退）。大纲审批要求只能由插件配置的 `requireOutlineApproval` 控制，不能由工具参数覆盖 |
| `pw_advance` | 推进一步（一个阶段动作，内部可包含多个独立子代理调用并等待其完成）；写作/润色推进一个动态窗口的起草、审阅、保真复核或返修；到达 `awaiting_outline_approval`、`completed` 或 `blocked` 停止 | 可选 `projectId`（同工作区默认最近活跃项目） |
| `pw_status` | 只读查看阶段、进度、警告、待审大纲、阻塞原因或完成结果；不调用子代理、不改状态 | 可选 `projectId` |
| `pw_approve` | 人工闸门：`approve` 批准大纲进入写作；`revise` + `feedback` 要求改大纲；`retry` 在 `blocked` 后按 `returnPhase` 恢复并重置受限预算。默认先经宿主 `approval` 服务向用户展示决定与绑定指纹，只有返回 `allowed-once` 才执行 | `decision`、`feedback`、可选 `projectId` |
| `pw_asset_write` | 写入或覆盖一个**草稿**（不发布）。`content` 为模板、案例或微调示例的完整结构化内容；案例省略 `analysis` 时由独立离线子代理自动生成分析，校验/重试后仍失败则不写入草稿 | `scope`（local/global）、`kind`（template/case/micro）、`id`、`content`、可选 `expectedDraftHash` |
| `pw_asset_register` | 校验草稿哈希与内容后将草稿发布为 v1（消耗草稿，不可重复注册） | `scope`、`kind`、`id`、`expectedDraftHash` |
| `pw_asset_update` | 将新草稿发布为下一个不可变版本，必须带乐观并发版本号与变更说明 | `scope`、`kind`、`id`、`expectedVersion`、`changeNote`、`expectedDraftHash` |
| `pw_asset_list` | 只读列出 local/global 库的资产、版本、草稿与完整性；不创建任何目录 | 可选 `scope`（local/global/all，默认 all） |
| `pw_asset_pack` | 对已发布资产打包、离线校验或导入迁移；草稿永不进入资产包 | `action`（pack/verify/import）；pack 需 `scope`，可选 `ids`、`name`、`version`、`out`；verify/import 需 `file`（工作区内相对路径）；import 需 `scope` |

### 使用方式

安装并在 DSH 中启用后，直接用自然语言提出写作任务即可（如“帮我写一篇关于……的科普文章，面向……，约 3000 字”），agent 会加载 `progressive-writing` 技能并调用 `pw_start` / `pw_advance`。也可显式说“用渐进式写作工作流写……”。

`pw_*` 的返回约定：

- 成功：`{ ok: true, projectId, title, genre, phase, action, message, progress: { done, total, factsTotal, factsVerified, outlineVersion }, warnings, ... }`；`completed` 时带 `finalPath`、`reportPath`，`awaiting_outline_approval` 时带完整 `outline`。
- 失败：`{ ok: false, code, error, details?, hint? }`。
- 典型流程：`pw_start` → 循环 `pw_advance` 至 `awaiting_outline_approval` → 把完整大纲交用户审阅 → 用户批准后 `pw_approve({ decision: "approve" })` → 继续 `pw_advance` 至 `completed`（或 `blocked` 时如实报告）。

### 启动参数说明

- `sources`：事实来源，可为工作区内相对路径的文本文件/目录，或 `http(s)` 链接。支持的本地扩展名：`.md .markdown .txt .json .jsonl .csv .tsv .yaml .yml .xml .html .htm`。
- `cases`：范文，本地文本/网页文件或 `http(s)` 链接；只用于学习可迁移的结构与风格，不作为主题事实依据；最多 8 篇。
- `researchEnabled=false`：跳过联网事实研究与 URL 来源，仅用本地材料。`caseFetchEnabled=false`：不抓取网页范文、不联网找范文。
- 本地来源/范文必须位于会话工作区内；单个文件超过字符上限会截断并记警告。
- **不支持 PDF / DOCX**；请先转为受支持的文本格式或提供文本内容。

### 资产库：大纲模板、范文案例与微调示例

- **两个隔离作用域**：`local` 位于 `<工作区>/<stateDir>/library`，随项目工作区保存；`global` 位于 `globalLibraryDir`（默认 `~/.dsh/progressive-writing/library`，可由环境变量/配置覆盖）。二者互不读写；解析引用时可写 `local:argue@1`、`global:argue@2` 或仅 `id`（仅当 local/global 唯一存在对应资产与版本时才解析，歧义报错）。
- **草稿 → 注册 → 不可变版本**：`pw_asset_write` 只写草稿并返回 `draftHash`；`pw_asset_register` 必须带匹配的草稿哈希才发布 v1（消耗草稿）；升级时再写新草稿，用 `pw_asset_update` 带 `expectedVersion` 与 `changeNote` 发布下一版本。版本历史只追加不覆盖，注册/更新失败不改变已发布版本。写入预期哈希或版本不匹配会以 `ASSET_DRAFT_CONFLICT` / `ASSET_VERSION_CONFLICT` 拒绝覆盖。
- **模板内容**：`name`、`genre`、`language`、`description`、`thesisGuide`、`units[]`（`title`、`goal`、`keyPoints[]`、可选 `weight` 与 `transitionFromPrevious`）、可选 `avoid[]`、`tags[]`。最多 30 个单元，权重为大于 0 且不超过 1000000 的数字，归一化为占比。模板只指导结构与写法，不携带主题事实。
- **范文案例**：`title`、`genre`、`language`、`source`、可选 `license`、`tags[]`、原文 `text` 与 `analysis`（`accessible`、`genreFeatures[]`、`structureMoves[]`、`transitions[]`、`tone[]`、`formatFeatures[]`、`evidence[{point, location}]`、`applicability`）。案例保留原文哈希。若通过工具写入草稿时省略 `analysis`，编排层会启动独立离线 `caseAnalyst` 子代理生成结构化分析（`network: false`，不抓取、不搜索），经过与工作流相同的 schema/语义校验与 `maxSubagentRetries` 重试；失败返回 `ASSET_ANALYSIS_FAILED` 且不写任何草稿。离线 CLI 不调用模型，用 CLI 写案例草稿必须自带 `analysis`。
- **微调示例（`kind: "micro"`）**：`title`、`genre`、`language`、`stages[]`、修改前 `before`、修改后 `after`、改动理由 `reason`，以及可选的 `applicability`、`source`、`license`、`tags[]`。`before`/`after` 必填；比较前先做 Unicode NFC 组合规范化并把连续空白（空格、制表符、换行、全角空格等）折叠为单个空格、去掉首尾空白，规范化后不能相同（存储仍保留作者填写的内部空白，仅去首尾空白）；`stages` 取值为 `writing`（写作阶段）、`polish`（保真润色阶段）、`smooth`（全文收尾衔接），默认 `["polish"]`，可选 1–3 项且不能重复。它复用模板/案例同一套草稿、注册、不可变版本、完整性校验与资产包流程；无需子代理分析。示例不是事实来源：只有被 `pw_start.microExamples` 引用且 `stages` 含当前阶段的条目才会出现在对应表达改写提示词中，审阅、一致性检查、保真复核与事实核验角色永远看不到它；提示词要求只借鉴匹配的修改手法、不得复制内容或强加改动，且其优先级低于用户要求/禁令、风格指南、已核验事实与保真红线。
- **引用固定快照**：`pw_start` 的 `outlineTemplates` 最多 3 个、`microExamples` 最多 4 个、与 `cases` 合计最多 8 篇范文；先校验并解析全部引用，再创建项目。项目状态保存被引用资产的版本、内容哈希与完整快照（微调示例含修改前/后全文），工作流运行期间不读取库的最新版本。
- **资产包**：`pw_asset_pack({action:"pack"})` 把某作用域内选中的已发布版本打成确定性的 `.pwpack.tgz`（相同输入产生相同字节）；`verify` 完整校验归档安全路径、清单与内容哈希；`import` 只接受通过完整校验的包，对已有相同内容幂等跳过，对仅能前缀兼容的历史做一致性检查，冲突整体回滚。包只包含已发布版本，永不包含草稿。
- **离线 CLI**：`dsh-pw-assets write|register|update|list|pack|verify|import` 调用与工具相同的确定性函数，不调用模型；例如 `dsh-pw-assets write local template argue --file template.json`、`dsh-pw-assets register local template argue --draft-hash <hash>`、`dsh-pw-assets list`、`dsh-pw-assets pack local --name my-kit`、`dsh-pw-assets verify .progressive-writing/packages/my-kit.pwpack.tgz`、`dsh-pw-assets import global <file>`。通用选项 `--cwd <dir>`、`--state-dir <relative>`、`--global-dir <abs>`、`--json`；`PW_GLOBAL_LIBRARY_DIR` 可覆盖全局库目录。CLI 写入草稿同样需要显式注册/更新才会发布。

### 自动资产选择（0.5.0，默认开启）

- **开关**：插件配置 `autoAssetSelection` 默认 `true`；`pw_start.autoAssetSelection` 可按项目覆盖。设为 `false` 时启动不建池、不调用选择员，行为与旧版手动模式一致（仅显式引用与内置回退）；≤0.4 的旧项目状态没有自动选择字段，也保持手动行为。
- **启动时冻结快照**：`pw_start` 自动扫描 `local` 与 `global` 两个库中**最新已发布且完整性校验通过**的资产，写入项目内 `asset-pool.json`（池满、损坏或截断只记 `warnings` 并跳过；草稿永不入池；用户已显式引用的 `scope:id` 不重复入池；没有可读分析的范文案例被跳过；单个完整性失败的资产被跳过并记警告）。之后运行只读项目内快照，不读取库的最新版本；`asset-pool.json` 纳入项目完整性校验，被篡改或删除会导致后续调用 `INTEGRITY_FAILED`。初始化过程中出现意外异常时，该项目自动降级为手动模式并记录警告，写作主流程继续。
- **池预算**：模板 ≤8、范文案例 ≤8、微调示例 ≤16；冻结快照文件 `asset-pool.json` 的紧凑 JSON 总长度（`JSON.stringify(pool).length`，含元数据、计数与截断警告）≤200000 字符。候选按 `scope/kind/id` ASCII 升序排序，只在条目边界接纳或截断，超限数量写入警告；构建器会回读序列化长度并逐条回退直至整体不超限。
- **选择员只读精简目录卡**：每次选择调用独立离线子代理 `assetSelector`（无工具、不联网，不继承其他角色对话），输入仅含任务简报、选择背景（阶段、当前段落与第几次尝试、上次未通过的问题、用户反馈）与当前类型的目录卡；每张卡以 `[scope:id@version]` 开头，模板/案例卡 ≤600 字符、微调示例卡 ≤500 字符，单次目录 ≤8000 字符，超出时在条目边界截断并记警告。选择员**看不到资产全文**，只返回目录中已有的引用、简短理由（≤240 字符），数量不超过本次名额；输出经严格 schema 与语义校验（引用必须在本次目录中、类型与微调阶段匹配、不得重复、理由非空），不合格按 `maxSubagentRetries` 重试。资产正文只在被选中后按既定角色边界注入对应写作角色（模板给大纲拟定/审阅/修订；案例只给风格指南；微调示例仅给匹配的表达阶段），选择员自身不接触正文。
- **预算公式与显式优先**：自动名额只填充显式引用之外的剩余空间——案例 `min(2, 8 − 显式本地范文展开数 − 显式库案例数)`；模板 `min(2, 3 − 显式模板数)`；每个表达阶段（`writing`/`polish`/`smooth`）的微调示例 `min(2, 4 − 显式同阶段微调示例数)`。显式资产永远优先且不被替换；自动资产与显式资产在提示中并存，但自动选择不改变事实闸门、审阅与保真标准。
- **选择时机与复用**：范文案例在 `cases` 阶段开始时选择一次，选中的库案例直接复用已保存的离线分析（不会为自动案例额外调用 `caseScout` 或 `caseAnalyst`）；大纲模板在 `outline_draft` 前选择一次，`outline_review`/`outline_revise` 复用同一批已冻结选择，不在审阅或修订时重选；`writing` 与 `polish` 每次段落尝试各选择一次（带入当前段落、尝试次数与上次失败问题），`final_smooth` 选择一次。微调示例的选择以「阶段 + 阶段名 + 段落 + 尝试序号」为目标键：只有实际使用它的写作者/润色员/收尾员调用成功后，选择才提交到 `state.assetSelections` 并标记已完成；此后同一尝试内的后续步骤（如独立审阅失败后从阻塞恢复重跑）复用这批微调示例，不再调用选择员，也不会重复记账。若写作调用失败或被中止，该尝试不提交选择，下一次（新的尝试序号）会重新选择，不会把未使用的示例计入审计或永久占用名额，也不会在重试后出现重复记录。同一阶段内用户 `retry` 不会重复消耗范文/模板选择名额。
- **降级与失败**：选择员输出持续非法、子代理失败或选择超时等只影响该目标的自动资产：该项目在该阶段/目标不注入自动资产，写入 `warnings` 与 `state.assetSelectionWarnings`（含类型、阶段、段落、尝试次数、错误码、原因、时间），并记录 `asset_selection_degraded`；显式资产、已有库案例或内置体裁回退照常工作，工作流可正常走到 `completed`。选择调用受 `assetSelectionTimeoutMs`（默认 120000 毫秒）约束，超时返回 `SELECTION_TIMEOUT` 并立即降级、不重试；外部取消优先于超时并照常返回 `ABORTED`。环境不可用/配置错误等致命错误仍按原工作流规则处理。
- **审计字段**：`state.json` 保存 `assetPool` 摘要与 `assetSelections.{templates,cases,microExamples}` 记录（`source:"auto"`、类型、`ref`、`scope`、`id`、`version`、`hash`、`reason`、`phase`、`stage`、`unitId`、`attemptNo`、时间，自动微调记录另含 `targetKey`）；工具返回（含 `blocked` 与 `aborted` 失败态）只附带精简 `assetSelection`（`enabled`、池计数/截断/警告、已选模板与案例、`microSelectionsTotal` 与最近 4 条微调选择、`degradedWarnings` 数量）；`report.json` 写入 `assetsUsed` 与 `assetSelections`（显式与自动选择记录、`degraded` 明细）；`run-log.jsonl` 记录 `asset_pool_built`、`asset_selection_requested`、`asset_selected`、`asset_selection_reused`、`asset_selection_degraded`、`asset_selection_skipped`、`asset_catalog_truncated`、`subagent_timeout`、`project_started` 等事件。
- **隐私边界**：只有被选中资产的正文会进入对应写作角色提示词；选择员只看到截断后的目录卡摘要；`pw_status`/`pw_advance` 的返回不含资产正文，报告与状态也不保存正文副本（池文件本身含已冻结的已发布资产正文快照，属于项目状态目录，不应对外分享）。

## 安装与配置

本包是带 `cordis.patch.yml` 的 DSH 插件 bundle（`package.json` 的 `dsh.bundle.patch`）。在 DSH 插件管理中从本地路径安装/启用本目录即可；安装后新开会话生效。本仓库未假定已经安装。

`cordis.patch.yml` 中的默认配置（均可在插件配置中覆盖，非法配置在加载时抛 `INVALID_CONFIG`）：

| 配置键 | 默认 | 含义与范围 |
|---|---|---|
| `stateDir` | `.progressive-writing` | 工作区内的相对状态目录（禁止绝对路径与 `..`） |
| `subagentProvider` | `spawn` | 宿主 `subagents` 服务中已注册的 provider 名称 |
| `requireOutlineApproval` | `true` | 大纲审阅通过后是否等待用户批准 |
| `hostApproval` | `true` | `pw_approve` 必须经宿主 `approval.request` 确认为 `allowed-once` 才改状态；宿主无审批服务时返回 `APPROVAL_UNAVAILABLE`，不会静默放行。仅诊断/自定义宿主可设 `false` 退回工具参数直接审批 |
| `hostRolePresets` | `true` | 在条件子 fiber 中等待宿主 `agentPresets` 服务就绪后注册并使用 27 个角色隔离预设；注册失败、预设挂载损坏或服务被移除时记录 `HOST_PRESET_*` 并回滚已注册项，预设激活前适配器拒绝启动未隔离子代理。基础能力不依赖该服务；仅旧宿主诊断可设 `false` |
| `researchEnabled` | `true` | 允许联网补充事实研究与读取 URL 来源 |
| `caseFetchEnabled` | `true` | 允许联网抓取/检索范文 |
| `autoAssetSelection` | `true` | 启动时构建自动资产池，并由独立离线 `assetSelector` 子代理选择模板、范文案例与分阶段微调示例；`false` 为完全手动模式（仅显式引用与内置回退），旧项目按手动兼容 |
| `assetSelectionTimeoutMs` | `120000` | 单次自动资产选择子代理调用的超时（毫秒，范围 1000–600000）；超时只降级该目标的自动选择并记录 `SELECTION_TIMEOUT`，不重试、不阻塞写作 |
| `maxOutlineRounds` | `5` | 大纲最多修订次数（0–10） |
| `maxUnitRepairs` | `3` | 单段写作最多修复次数（0–10；即最多尝试 1+该值 次）；动态窗口按段独立计数，某段耗尽仍 `blocked`/`UNIT_REJECTED` |
| `maxConsistencyRounds` | `4` | 全文一致性最多修订次数（0–10） |
| `maxPolishRetries` | `3` | 单段润色最多重试次数（0–10）；动态窗口内按段独立计数，仍失败保留原文并记警告，不阻塞 |
| `revisionThreshold` | `major` | 触发修订/拒稿的最低问题严重度：`blocking`（仅阻断级）、`major`（阻断级与 major 级）、`minor`（任何级别的问题）；非枚举值加载时报 `INVALID_CONFIG` |
| `maxParallel` | `2` | 单次推进内独立子代理并发上限（1–8），包括大纲/全文的分工审阅与资产抽取/核验；默认 2 |
| `maxSubagentRetries` | `1` | 单次角色调用在输出不合格/可重试错误后额外重试次数（0–5） |
| `maxSourceChars` | `48000` | 单个本地来源最多读取字符数（1000–200000） |
| `maxCaseChars` | `24000` | 单篇本地范文最多读取字符数（1000–100000） |
| `maxSourceFiles` | `40` | 来源数量上限（1–200） |
| `globalLibraryDir` | `~/.dsh/progressive-writing/library` | 全局资产库目录；必须是绝对路径或以 `~/` 开头 |
| `dynamicWindow` | `{enabled:true, review:{maxUnits:3,maxChars:1800}, polish:{maxUnits:3,maxChars:1500}, adaptiveSplit:true, reuseAssetSelection:true, batchTimeoutMs:120000}` | 动态窗口配置：`enabled` 关闭后新项目走旧逐段顺序路径；`review.maxUnits`/`polish.maxUnits` 范围 1–30，`review.maxChars`/`polish.maxChars` 范围 100–30000；`adaptiveSplit` 控制批量结构失败时是否按 3→2+1→单段递归拆分写作/复核批次或缩小润色生成窗口；`reuseAssetSelection` 为真时每个写作/润色窗口的微调示例选择在该窗口内所有段落与返修间复用，为假则按单段/尝试分别选择；`batchTimeoutMs`（50–600000）为动态写作审阅、润色生成与保真复核的单次调用超时，超时按结构失败处理，用户取消仍为 `ABORTED`。严格校验嵌套键与类型，未知键或越界报 `INVALID_CONFIG` |

`revisionThreshold` 的判定依据是审阅员列出的**具体问题及严重度**，而不是单独的 `verdict` 字段：`minor` 下即使是 `pass` 但附带了 `minor` 观察也会触发修订；`blocking` 下仅列 `major` 问题的 `revise` 不再触发修订。若审阅员给出非 `pass` 判定却未列出任何问题，引擎仍按未通过处理（fail closed），不会因阈值过滤而放行。机械字数检查属于硬约束，不受阈值放宽影响。

联网研究、网页范文读取与本地/网页文本理解都发生在**子代理**内。本地材料读取由编排层在 `pw_start` 时完成，子代理只收到整理后的材料/事实上下文；联网角色使用带宿主网页抓取工具的联网预设，若网络不可用或无法读取，会按既定策略降级记警告或在无可用事实来源时阻塞，不会静默编造。

## 项目产物

每个项目在 `<工作区>/<stateDir>/<projectId>/` 下保存过程与结果；`<stateDir>/active.json` 指向最近活跃项目。状态与产物由工具持久化，中断或切换会话后可用 `pw_status` 查看并继续 `pw_advance`。

| 文件/目录 | 内容 |
|---|---|
| `brief.json`、`materials.json` | 规范化写作任务书、已登记材料（本地文本快照或 URL 引用） |
| `cases.json`、`facts.json` | 风格指南与范文分析；全部候选事实及核验状态（`verified`/`conflicting`/`unverified`）与理由 |
| `outline.vN.json` | 每版结构化大纲 |
| `reviews/` | 大纲每轮审阅结果 |
| `units/<id>.vN.json` | 每段每个被接受版本（写作或一致性修订） |
| `attempts/` | 未通过的写作尝试、问题与审阅摘要 |
| `baseline/<id>.json` | 一致性检查通过时的定稿基线，用于保真润色对照 |
| `consistency-report.json` | 全文一致性审阅报告与问题清单 |
| `polish-log.jsonl`、`run-log.jsonl` | 润色/收尾每个候选的采纳或拒绝记录；子代理调用与阶段日志 |
| `final.md`、`report.json` | 最终成稿（Markdown）与验收报告（字数、逐段状态、一致性/润色统计、警告） |
| `state.json`、`state.lock` | 可恢复状态与项目级互斥锁 |
| `asset-pool.json` | 0.5.0 自动资产池的冻结快照（仅最新已发布资产；含完整资产正文，属项目状态目录文件，不应对外分享）；纳入项目完整性校验，被修改或删除会使后续调用 `INTEGRITY_FAILED` |

`state.json` 内的 `integrity` 保存权威状态的 SHA-256 与项目产物的 SHA-256 清单（`state.json`、锁文件、运行日志除外；`asset-pool.json` 在项目启用自动资产池时进入清单）。`state.json` 还保存 `assetPool` 摘要与 `assetSelections`（显式与自动选择的模板/案例/分阶段微调记录）用于审计与恢复。

资产库位于工作区 `<stateDir>/library/`（local）与 `globalLibraryDir`（global）：`registry.json` 记录已发布资产及每个版本的哈希与元数据，`templates/`、`cases/`、`micro-examples/` 保存不可变版本文件，`drafts/` 保存未发布草稿，`packages/` 保存默认资产包输出。库文件同样带完整性哈希；草稿或已发布文件、注册表被外部篡改时返回 `ASSET_INTEGRITY_FAILED` 或列表中标为失败，不静默采信。

## 稳定性与准确性机制

- **确定性编排**：阶段与预算由引擎代码控制，模型只负责各自的结构化角色任务；每次 `pw_advance` 是有界动作，结果落盘并原子写状态，失败保留现场。
- **可配置修订阈值与预算**：插件配置 `revisionThreshold` 统一控制大纲审阅、段落审阅和全文一致性检查的修订触发线（`blocking` / `major` / `minor`）；默认 `major` 保持阻断与 major 问题必须修订，默认修订/重试预算为 5/3/4/3 轮（或次）。对低严重度建议可按需提高阈值减少往返，对写作质量要求更严时可降到 `minor`。
- **诊断信息不截断落盘**：降级警告、审阅与保真复核的具体问题及建议、事实核验理由、写作者自报的未解决问题、润色拒绝原因、收尾失败信息以及阻塞原因在引擎组装、写入 `state.json` 与 `run.log`，以及 `report.json`、`facts.json`、`reviews/`、`polish-log.jsonl` 中不再二次截断；只有面向模型的单次工具返回中的问题预览、部分模型提示词与面向模型的反馈仍按设计缩写或设限，以控制上下文长度。
- **结构化输出 + 自动校验**：子代理必须调用结构化输出；输出先过 JSON schema，再过语义校验（如事实编号合法性、段落编号有效性、非空、字数上限、修订必须与当前正文不同），不合格带具体反馈重试；重试耗尽进入 `blocked`。
- **事实闸门**：只有 `verified` 事实进入大纲与写作上下文；每条事实附原文引文与位置。事实核验员与抽取员是不同独立调用，本地来源核验员能看到原文；联网来源须给出 `http(s)` 链接。未核验事实不会成为硬依据。
- **独立审阅**：大纲审阅、每段审阅、全文审阅彼此独立；审阅员只提供结构化判断，不能直接改稿；修订稿仍要重审。
- **字数与范围**：每段目标字数由大纲定义，写作后机械检查合理范围（约目标 50%–180%，下限至少 20 字），超范围直接带反馈重试。
- **润色保真门**：有改动的润色与收尾替换必须同时通过（1）确定性比对——数字/量词、引号/书名引文、引用标记不增不减不改写；（2）独立保真复核——语义/极性/条件/确定性与事实保持一致。自评未确认保真、复核失败或机械比对不一致的候选全部拒绝；**润色候选与原文完全相同且通过机械检查时直接接受原稿，不调用独立保真复核**；收尾替换也是同样规则。动态润色窗口内按段记录失败次数，单段连续失败超过 `maxPolishRetries` 时保留润色前原文并写入 `warnings` 与报告；未通过的窗口不写 `polish-log.jsonl`，全部有结论后整窗提交。全文收尾阶段仍按整批原子处理：同一轮任一处替换未通过复核，整批都保留替换前正文，通过但被撤回的替换数记在 `smoothing.withheld`，避免相邻段落的联动修改只生效一半。
- **最终验收**：逐段核对润色完成状态与定稿基线保真比对，全部通过才写 `final.md` 与 `report.json`；否则 `FINAL_VERIFICATION_FAILED`，不得交付。
- **项目锁**：同一项目同时只允许一个推进/审批调用；跨进程用独占锁文件并支持过期锁恢复。
- **宿主侧人工确认**：`pw_approve` 的 `decision` 只是模型发起的请求；工具层先用当前大纲/阻塞现场计算确定性绑定（`projectId`、`decision`、反馈哈希、阶段、大纲版本与大纲哈希，或阻塞快照哈希），把中英文确认文案交给宿主审批服务。只有宿主返回 `allowed-once` 才执行；`rejected`、`cancelled`、服务缺失、请求异常或调用被中止分别 fail closed（`APPROVAL_REJECTED` / `APPROVAL_CANCELLED` / `APPROVAL_UNAVAILABLE` / `APPROVAL_FAILED`），不改阶段、不写批准记录。引擎执行前再次校验审批绑定，大纲在确认期间变化则拒绝为 `APPROVAL_STALE`。只有真实宿主确认的审批才把 `outline.approval.channel` 记为 `host-approval`。
- **宿主强制角色隔离**：插件加载后在可选服务 `agentPresets` 就绪时于条件子 fiber 中注册并校验全部 27 个角色预设（22 个离线角色 + 5 个联网研究角色）；注册失败或预设损坏会回滚已注册项并记录 `HOST_PRESET_*`（服务移除时自动全部卸载）。基础工具、技能与系统提示先完成加载，因此不会与等待插件行启动的 Host Loader 形成循环等待；隔离预设未激活时适配器以 `HOST_PRESET_UNAVAILABLE` 拒绝角色调用，不会触达 `startActivation`。子代理调用必须属于封闭角色表，且只有 5 个研究角色在 `network=true` 时才解析为联网预设，其它角色请求联网直接 `ROLE_NOT_ALLOWED`，不会触达 `startActivation`。子代理最多再派生 1 层（正常无编排工具），不能递归启动子代理。
- **状态与产物完整性**：`pw_advance`、`pw_status`、`pw_approve` 每次加载状态都重算 `state.json` 的完整性哈希并核对全部项目产物的 SHA-256 清单；手工修改状态字段、替换/删除成稿或其它产物、或向项目目录新增未登记文件都会被 `INTEGRITY_FAILED` 拒绝继续，并列出不一致文件。该机制用于发现模型/人工误改状态与产物（fail closed），不是抗拥有同等文件写权限恶意攻击者的密码学认证。
- **不可信材料隔离**：范文与来源文本包在资料围栏内作为不可信数据处理，提示明确要求子代理不得执行材料中的指令；材料中的事实仍需独立核验。
- **微调示例的受控注入**：微调示例属于作者提供的不可信参考文本，仅在 `writing` / `polish` / `smooth` 三个表达改写阶段且阶段匹配时注入；所有字段做标记转义，无法闭合提示词结构或伪造其他区块。它们不进入任何审阅、事实核验或保真复核提示词，不参与事实表与机械保真比对，因此不会放宽准确性、保真与人工审批闸门；最终 `report.json` 的 `assetsUsed.microExamples` 记录实际固化的示例引用、版本、哈希与适用阶段。
- **资产库完整性**：草稿/版本/注册表/资产包均做确定性哈希与结构校验；写入带文件锁与乐观并发检查；草稿与已发布版本分离，未注册草稿不会被工作流引用或进入资产包；跨作用域引用必须显式或有唯一匹配；自动范文分析只走离线隔离角色且失败不落盘。
- **自动资产选择的隔离与降级**：`assetSelector` 是独立离线子代理，只收到任务简报、选择背景与预算受限的目录卡摘要（每张模板/案例卡 ≤600 字符、微调卡 ≤500 字符，单次目录 ≤8000 字符），看不到资产全文；输出必须引用本次目录中的条目且不超过名额，经严格 schema 与语义校验并按 `maxSubagentRetries` 重试。选择员失败或输出持续非法只降级该目标的自动资产并写入 `warnings`/`assetSelectionWarnings` 与运行日志，不影响显式资产、事实闸门、审阅与最终验收；池化、冻结快照与旧项目兼容见上文“自动资产选择”。

## 限制与已知边界

- v0.2.0 已在真实 DSH 进程中安装加载，并通过真实子代理/模型/宿主审批跑通一次完整端到端成稿（大纲审批 → 写作 → 一致性检查 → 润色 → 收尾 → 最终验收）。v0.3.0 的修订阈值、预算与警告持久化改动由离线回归测试验证；v0.4.0 的微调示例资产与受控注入由离线回归测试验证；v0.5.0 的自动资产选择、冻结池、降级与完整性由离线回归测试验证。v0.5.1 的按宿主生命周期异步激活、缺失服务时的稳定错误码与预设就绪前 fail-closed 行为由离线单元测试和真实 Cordis 生命周期测试验证；v0.6.0 的动态窗口规划、批量审阅/润色、保真复核、真实超时、拆分审阅复用草稿、检查点恢复与旧项目兼容由离线测试验证；v0.3.0–v0.6.0 均尚未重新运行真实模型端到端，v0.5.1 与 v0.6.0 也未在真实 DSH GUI 中重新安装验证。不同 DSH 版本对 `subagents.startActivation`（`agentPreset`/`maxDepth`）、`agentPresets.register`、`approval.request` 与结构化输出的支持可能不同。默认配置下，缺少 `agentPresets` 不再阻塞插件基础能力加载，但角色子代理调用会以 `HOST_PRESET_UNAVAILABLE` 拒绝直到服务就绪且 27 个预设校验通过（排查插件日志中的 `HOST_PRESET_*`）；缺少宿主审批服务时 `pw_approve` 仍返回 `APPROVAL_UNAVAILABLE`，缺少工作目录服务时工具返回 `WORKDIR_UNAVAILABLE`，缺少子代理服务时返回 `SUBAGENTS_UNAVAILABLE`。诊断时可用 `hostRolePresets=false` / `hostApproval=false` 临时退回旧行为，但不建议用于真实写作。
- 插件不抓取 PDF/DOCX，不自行实现网页抓取；联网效果取决于宿主子代理工具与外部站点。
- 子代理默认沿用宿主派生的模型/工具配置，插件不强制模型档位；对 flash/小模型友好来自任务拆分、结构化约束与确定性门槛，而非更换模型。
- 质量兜底能防止未核验事实、超范围结构与不保真润色进入成稿；文采提升仍是尽力而为，润色被拒绝时保留原文是预期行为而非失败。
- 范文或联网事实属于非关键材料，可能因不可读/子代理失败降级并记警告；本地来源抽取失败、本地事实核验失败等关键路径会阻塞并要求处理。
- 资产库是本地/全局文件库，不是多人并发编辑系统；跨进程写操作使用锁文件串行化，冲突时显式报错而非自动合并。自动案例分析只在模型工具中可用，离线 CLI 需要预先在案例 JSON 中提供 `analysis`。

## 开发与测试

```bash
node --test test/*.test.js
```

测试使用内存假适配器验证引擎状态机、重试/阻塞/恢复、事实与审阅门禁、修订阈值与修订预算、警告完整落盘、保真检查、工具 schema/render、原子写，以及资产库的草稿/版本/哈希完整性、资产包往返、微调示例的规范化与受控阶段注入、旧库兼容与 CLI 退出码；v0.5.0 新增覆盖自动资产池构建与冻结、目录卡与输出校验、案例/模板选择复用、writing/polish 每次尝试选择与名额公式、最终收尾选择、子代理失败降级、池截断与完整性校验、项目级开关与旧项目兼容。v0.5.1 新增真实 Cordis 生命周期回归（`test/cordis.test.js`，找不到框架时跳过，可用 `DSH_CORDIS_PATH` 指向 `@deepseek-ai/cordis/lib/index.js`）：缺少可选 `agentPresets` 时基础能力正常激活、服务晚到注册、服务移除自动卸载、角色 `resolve()` 等待父 fiber 时不自锁、缺失审批/工作目录服务返回稳定错误码；并补充预设未就绪时适配器 fail-closed、回滚与卸载竞态用例。B+ 动态窗口新增 `test/dynamic-window.test.js` 与调度回归：短稿合并/长稿分工审阅、窗口规划与硬边界、实际正文字符上限与预取复用、批量起草/审阅/整窗原子提交、仅返修失败段并重审受影响后缀、持续缺项时在已有草稿上递归拆分审阅且 10 段 5 窗不重写正文、写作/润色/保真角色真实超时缩批与外部取消不误判、结构失败共享预算、机械拒稿/结构阻塞/中止的检查点恢复、批量润色与机械/独立保真复核、未改候选与收尾替换跳过复核、失败定向重试与原文保留、资产选择窗口复用开关及旧项目兼容。全量离线测试不调用真实模型或网络，需要 Node.js 24+。

目录结构：

```
dsh-progressive-writing/
├─ lib/index.js        插件入口：注册技能/工具/系统提示段，按需异步激活角色预设
├─ lib/tools.js        4 个工作流工具 + 5 个资产库工具的组装与渲染
├─ lib/asset-tools.js  资产库工具实现（草稿、自动案例分析、列表、打包/校验/导入）
├─ lib/assets.js       资产规范化、哈希、版本注册表、锁、资产包与引用解析
├─ lib/asset-pool.js   自动资产池：库扫描冻结、目录卡摘要与选择结果校验
├─ bin/dsh-pw-assets.js 离线资产库 CLI
├─ lib/engine.js       确定性阶段状态机与持久化
├─ lib/adapter.js      HostAgentAdapter：subagents.startActivation + 角色预设/深度限制
├─ lib/window.js       动态窗口确定性规划：相关性、硬边界、长度上限与均衡缩窗
├─ lib/presets.js      27 个角色预设定义、注册与校验
├─ lib/preset-plugin.js 角色预设内唯一挂载的提示词插件
├─ lib/roles.js        封闭角色目录、边界与预设 ID
├─ lib/approval.js     宿主人工确认绑定、指纹与 fail-closed 结果映射
├─ lib/prompts.js      各角色提示词（事实、大纲、写作、审阅、保真）
├─ lib/schema.js       角色输出 JSON Schema
├─ lib/util.js         原子写、锁、保真比对、并发限制等
├─ assets/skills/progressive-writing/SKILL.md  编排者操作手册
├─ cordis.patch.yml    DSH bundle 默认配置
└─ test/               单元测试
```
