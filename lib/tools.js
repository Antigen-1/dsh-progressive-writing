// Tool surface for the progressive-writing workflow: pw_start, pw_advance,
// pw_status, pw_approve. Each tool is a thin wrapper around the engine.
import { HostAgentAdapter } from './adapter.js'
import { ProgressiveWritingEngine } from './engine.js'
import { WorkflowError, uniqueStrings } from './util.js'
import { approvalOutcomeError, requestHostApproval } from './approval.js'
import { createAssetTools } from './asset-tools.js'

const textBlock = (text) => ({ type: 'text', text })

export function normalizeToolOutput(rendered) {
  if (typeof rendered === 'string') return [textBlock(rendered)]
  if (rendered && typeof rendered === 'object' && rendered.type === 'text' && typeof rendered.text === 'string') return [rendered]
  if (Array.isArray(rendered) && rendered.length) {
    if (rendered.every((x) => typeof x === 'string')) return [textBlock(rendered.join('\n'))]
    if (rendered.every((x) => x && typeof x === 'object' && x.type === 'text' && typeof x.text === 'string')) return rendered
  }
  throw new TypeError('工具输出必须是非空字符串、text block 或 text block 数组')
}

const output = (render) => ({
  schema: { type: 'object', additionalProperties: true },
  render: (args, value) => normalizeToolOutput(render(args, value)),
})

const str = (description, required = false) => ({ type: 'string', ...(required ? { required: true } : {}), description })
const bool = (description) => ({ type: 'boolean', description })
const list = (description) => ({ type: 'array', items: { type: 'string' }, description })

const PHASE_LABELS = {
  cases: '范文学习与风格指南',
  facts: '事实抽取与独立核验',
  outline_draft: '拟定结构化大纲',
  outline_review: '大纲独立审阅',
  outline_revise: '大纲修订',
  awaiting_outline_approval: '等待用户审阅大纲',
  writing: '写作与窗口审阅',
  consistency: '全文一致性检查',
  consistency_revise: '一致性定向修订',
  polish: '润色与保真复核',
  final_smooth: '收尾衔接润色',
  final_verify: '最终验收落盘',
  completed: '已完成',
  blocked: '已阻塞',
}

const NEXT_STEP = {
  cases: '再次调用 pw_advance 读取/分析范文并生成风格指南。',
  facts: '再次调用 pw_advance 抽取并独立核验事实。',
  outline_draft: '再次调用 pw_advance 由结构设计师拟定大纲。',
  outline_review: '再次调用 pw_advance 由独立审阅员按篇幅审阅大纲（短稿合并审阅，长稿分工）。',
  outline_revise: '再次调用 pw_advance 修订大纲（之后会重新独立审阅）。',
  awaiting_outline_approval: '请把大纲呈给用户审阅：批准后调用 pw_approve(decision="approve")；要求修改则调用 pw_approve(decision="revise", feedback="具体意见")。',
  writing: '再次调用 pw_advance 推进当前写作窗口：连续相关段落逐段起草、整窗独立审阅与定向返修；整窗通过后一次性提交。',
  consistency: '再次调用 pw_advance 由独立审阅员进行全文一致性审阅（短稿合并审阅，长稿分工）。',
  consistency_revise: '再次调用 pw_advance 按审阅问题修订，然后重新检查。',
  polish: '再次调用 pw_advance 推进当前保真润色窗口：批量生成候选、逐段机械与独立保真复核；未通过只重试失败段，不作改写时整窗提交。',
  final_smooth: '再次调用 pw_advance 进行全文收尾衔接润色。',
  final_verify: '再次调用 pw_advance 完成最终验收并写出 final.md。',
  completed: '工作流已完成；向用户交付 final.md 即可。',
  blocked: '向用户说明阻塞原因；修复后可用 pw_approve(decision="retry", feedback="可选补充要求") 解除阻塞并重置受限预算。',
}

function renderOutline(outline) {
  if (!outline) return []
  const lines = ['', `【待审大纲 v${outline.version}】`, `标题：${outline.title}`, `中心主旨：${outline.thesis}`,
    `段落数：${outline.units.length}；目标字数合计：${outline.units.reduce((n, u) => n + u.targetWords, 0)}`]
  for (const u of outline.units) {
    lines.push(`${u.id}｜${u.title}｜目标 ${u.targetWords} 字`)
    lines.push(`  本段目标：${u.goal}`)
    lines.push(`  要点：${u.keyPoints.map((p, i) => `${i + 1}. ${p}`).join('；')}`)
    lines.push(`  引用事实：${u.factIds.length ? u.factIds.join('、') : '无'}；承接：${u.transitionFromPrevious || '无'}`)
  }
  return lines
}

export function renderResult(v) {
  if (!v || typeof v !== 'object') return String(v ?? '')
  if (!v.ok) {
    if (v.phase === 'blocked' || v.blocked) {
      const b = v.blocked ?? {}
      const lines = [`✗ 工作流已阻塞 [${v.code ?? b.code ?? 'BLOCKED'}]${v.projectId ? `｜项目：${v.projectId}` : ''}`]
      if (b.message || v.error) lines.push(`原因：${b.message ?? v.error}`)
      if (b.returnPhase) lines.push(`可恢复阶段：${b.returnPhase}（${PHASE_LABELS[b.returnPhase] ?? b.returnPhase}）`)
      lines.push('处理：向用户报告原因。修复外部问题或用户决定继续后，可调用 pw_approve(decision="retry", feedback="可选补充要求") 重试；受限预算会被重置。')
      for (const w of v.warnings ?? []) lines.push(`注意：${w}`)
      return lines.join('\n')
    }
    const lines = [`✗ 操作失败${v.code ? ` [${v.code}]` : ''}${v.projectId ? `｜项目：${v.projectId}` : ''}`]
    if (v.error) lines.push(v.error)
    else if (v.message) lines.push(v.message)
    for (const e of v.errors ?? []) lines.push(`- ${e}`)
    if (v.hint) lines.push(v.hint)
    return lines.join('\n')
  }
  const lines = [`阶段：${PHASE_LABELS[v.phase] ?? v.phase}（${v.phase}）${v.projectId ? `｜项目：${v.projectId}` : ''}`]
  if (v.title) lines.push(`标题：${v.title}${v.genre ? `｜体裁：${v.genre}` : ''}`)
  if (v.message) lines.push(v.message)
  const p = v.progress
  if (p) {
    if (v.phase === 'writing' || v.phase === 'polish' || v.phase === 'consistency' || v.phase === 'consistency_revise' || v.phase === 'final_smooth' || v.phase === 'final_verify' || v.phase === 'completed') {
      lines.push(`进度：段落 ${Math.min(p.done, p.total)}/${p.total}；大纲 v${p.outlineVersion}；事实 ${p.factsVerified}/${p.factsTotal} 条已核验`)
    } else if (p.factsTotal) {
      lines.push(`事实：已核验 ${p.factsVerified}/${p.factsTotal} 条`)
    }
  }
  if (v.assetSelection) {
    const a = v.assetSelection
    if (a.enabled && a.pool) {
      const microTotal = a.microSelectionsTotal ?? a.recentMicroSelections?.length ?? 0
      lines.push(`自动资产选择：已开启｜资产池 ${a.pool.entries} 项（模板 ${a.pool.counts.template}、案例 ${a.pool.counts.case}、微调 ${a.pool.counts.micro}）｜已自动选用模板 ${a.selected.templates.length} 个、案例 ${a.selected.cases.length} 个、微调 ${microTotal} 条${a.degradedWarnings ? `；降级 ${a.degradedWarnings} 次` : ''}`)
      if (a.pool.truncated) lines.push('资产池截断：条目已按 scope/kind/id 升序在条目边界截断；详见项目 warnings。')
    } else {
      lines.push('自动资产选择：已关闭（仅使用显式资产与内置回退）')
    }
  }
  if (Array.isArray(v.issues) && v.issues.length) {
    lines.push('未通过的具体问题：')
    for (const it of v.issues.slice(0, 6)) {
      if (typeof it === 'string') lines.push(`- ${it}`)
      else lines.push(`- [${it.severity ?? 'issue'}] ${it.problem}${it.suggestion ? `（建议：${it.suggestion}）` : ''}`)
    }
  }
  if (!(v.phase === 'completed') && Array.isArray(v.warnings) && v.warnings.length) {
    lines.push('注意：')
    for (const w of uniqueStrings(v.warnings).slice(0, 6)) lines.push(`- ${w}`)
    if (v.warnings.length > 6) lines.push(`- …另有 ${v.warnings.length - 6} 条注意事项已保存在项目状态中`)
  }
  if (v.phase === 'awaiting_outline_approval' && v.outline) {
    lines.push(...renderOutline(v.outline))
    lines.push('', '请将以上大纲完整呈给用户审阅并等待明确答复；得到批准前不要进入写作。')
  }
  if (v.phase === 'completed') {
    lines.push(`成稿：${v.finalPath}`)
    lines.push(`报告：${v.reportPath}`)
    if (v.completed) lines.push(`字数：${v.completed.wordCount}；段落：${v.completed.unitCount}；完成时间：${v.completed.at}`)
    if (v.warnings?.length) lines.push(`提醒：成稿前有 ${v.warnings.length} 条注意事项（如降级/保留原文），详见 report.json。`)
    lines.push('最终成稿以 final.md 为准；向用户交付时如实说明注意事项，不要改写成稿。')
  } else if (NEXT_STEP[v.phase]) {
    lines.push(`下一步：${NEXT_STEP[v.phase]}`)
  }
  return lines.join('\n')
}

export async function registerTools(ctx, { config, adapter = null, presetStatus = null } = {}) {
  let defineTool
  try {
    ({ defineTool } = await import('@deepseek-ai/dsh-tools'))
  } catch (error) {
    // Offline unit tests load this module outside a DSH process, where the host
    // package is absent. Do not hide any other import failure.
    const missing = error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'MODULE_NOT_FOUND'
    if (!missing || !String(error?.message ?? '').includes('dsh-tools')) throw error
    defineTool = (definition) => definition
  }
  const hostAdapter = adapter ?? new HostAgentAdapter(ctx, { presetStatus })
  // Never fall back to reading `ctx.workingDirectory` directly: on a real
  // Cordis context without that injected service the raw read throws a DI
  // error instead of the stable WORKDIR_UNAVAILABLE code.
  const dirService = () => (typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : undefined)

  const resolveCwd = async (exec) => {
    const svc = dirService()
    if (svc && typeof svc.ensure === 'function') return await svc.ensure(exec.agent, exec.signal)
    throw new WorkflowError('WORKDIR_UNAVAILABLE', '宿主未提供 workingDirectory.ensure 服务，无法确定工作目录。')
  }
  const makeEngine = (cwd) => new ProgressiveWritingEngine({ cwd, stateDir: config.stateDir, config, adapter: hostAdapter })
  const failure = (error) => {
    if (error instanceof WorkflowError) return { ok: false, code: error.code, error: error.message, errors: error.details?.errors, hint: error.code === 'NO_ACTIVE_PROJECT' ? '先在工作区调用 pw_start 创建项目，或在其他工具中显式传 projectId。' : undefined }
    return { ok: false, code: 'INTERNAL_ERROR', error: error?.message ?? String(error) }
  }
  const assetTools = createAssetTools({ ctx, config, hostAdapter, resolveCwd, defineTool, failure, output })
  const tools = [
    defineTool({
      name: 'pw_start',
      description: '开始一个渐进式写作项目：登记主题、体裁、读者、目的、语言、目标字数、要求/禁令、风格要求、本地或网页来源、本地或网页范文，并可引用已注册的大纲模板（outlineTemplates）、库案例（caseLibrary）与微调示例（microExamples）。资产引用在启动时固定版本、内容哈希并随项目保存快照，后续资产升级或删除不影响已启动项目；模板只作结构参考、不作为事实来源，库案例直接提供已校验的分析（不再抓取，不进入事实来源），微调示例只作表达修改手法的参考（按适用阶段仅注入写作/润色/收尾衔接提示词，不进入审阅与事实核验角色，也不作为事实来源）。参数校验与材料加载完成后创建项目目录并返回 projectId；下一步用 pw_advance 推进。facts 只来自来源并经独立核验；联网研究开关 researchEnabled、联网抓取范文开关 caseFetchEnabled 默认开启，可逐项目覆盖。默认自动从 local/global 已发布资产库挑选少量资产（autoAssetSelection 默认开启，可为单个项目关闭）：由独立离线资产选择员只读精简目录卡后选择，自动资产不替代显式引用，失败时自动降级不影响主流程。',
      parameters: {
        topic: str('写作主题（必填）', true),
        genre: str('体裁，如 议论文/评论、科普说明、教程指南、报告分析、记叙文（必填）', true),
        audience: str('目标读者，默认“一般读者”'),
        purpose: str('写作目的（可选，如 说服读者接受某观点、教会读者完成某操作）'),
        language: str('写作语言，默认“中文”'),
        targetWords: { type: 'number', description: '目标总字数（正整数；0 或省略表示未指定，由大纲自行规划）' },
        requirements: list('必须覆盖的要求列表'),
        prohibitions: list('禁止事项或硬约束列表'),
        styleGuide: str('用户的额外风格要求（可选）'),
        sources: list('事实来源列表：工作区内相对路径的文本文件/目录，或 http(s) 网页链接。支持 md/markdown/txt/json/jsonl/csv/tsv/yaml/yml/xml/html/htm；不支持 pdf/docx。'),
        cases: list('范文列表：工作区内相对路径的文本/网页文件或 http(s) 链接（md/markdown/txt/html/htm）。只用于学习结构风格，不作为主题事实来源。'),
        outlineTemplates: list('可选：已注册大纲模板引用列表（最多 3 个），如 ["global:analysis-template@1"]；省略 scope 时仅在 local/global 唯一存在才解析。启动时固化精确版本快照。'),
        caseLibrary: list('可选：已注册范文案例引用列表（与 cases 合计最多 8 篇），如 ["global:op-ed@2"]；启动时固化版本快照，直接使用资产中的离线分析结果作为风格参考，不联网重抓、不作为事实来源。'),
        microExamples: list('可选：已注册微调示例引用列表（最多 4 个），如 ["local:tighten-transition@1"]；启动时固化精确版本和全文快照。示例按 stages 仅注入对应表达改写阶段（writing 写作 / polish 保真润色 / smooth 收尾衔接），只借鉴修改手法，不进入审阅/事实核验角色，也不作为事实来源。'),
        researchEnabled: bool('覆盖插件配置：是否允许访问网页来源与联网事实研究，默认开启'),
        caseFetchEnabled: bool('覆盖插件配置：是否允许联网检索/抓取范文，默认开启'),
        autoAssetSelection: bool('覆盖插件配置：是否在启动时构建资产池并由独立资产选择员自动选择模板/范例/微调示例，默认开启；设为 false 则完全手动（仅用显式资产）'),
      },
      output: output((args, v) => renderResult(v)),
      async execute(args, exec) {
        try {
          const cwd = await resolveCwd(exec)
          const engine = makeEngine(cwd)
          return await engine.start(args, { parent: exec.agent, signal: exec.signal })
        } catch (error) { return failure(error) }
      },
    }),
    defineTool({
      name: 'pw_advance',
      description: '推进一步渐进式写作工作流。每次调用只推进一个有界的动作（范文分析 / 事实抽取与核验 / 拟定或审阅/修订一次大纲 / 推进一次写作窗口的起草、审阅或返修 / 一轮全文一致性检查或修订 / 推进一次润色窗口的候选生成或保真复核 / 收尾衔接 / 最终验收），子代理调用都在这一步内完成并等待结果。写作与润色按相关段落动态组窗（默认最多 3 段，受实际长度上限约束；批量结构失败或超时时，写作递归拆分审阅批次并复用全部已有草稿，润色缩窗，保真复核拆分复核批次；动态角色调用受 batchTimeoutMs 约束，外部取消直接传播 ABORTED），短大纲/全文合并审阅。到达 awaiting_outline_approval 时停下并返回完整大纲等待用户批准；completed/blocked 时幂等返回。反复调用直到等待审批、完成或阻塞。',
      parameters: {
        projectId: str('项目编号（可选；省略时使用当前工作区最近启动的活跃项目）'),
      },
      output: output((args, v) => renderResult(v)),
      async execute(args, exec) {
        try {
          const cwd = await resolveCwd(exec)
          const engine = makeEngine(cwd)
          const projectId = args.projectId || await engine.readActiveProjectId()
          return await engine.advance(projectId, { parent: exec.agent, signal: exec.signal })
        } catch (error) { return failure(error) }
      },
    }),
    defineTool({
      name: 'pw_status',
      description: '只读查看渐进式写作项目的当前阶段、进度、警告、待审大纲（等待审批时返回完整大纲）、阻塞原因或完成结果，不会调用子代理或修改状态。',
      parameters: {
        projectId: str('项目编号（可选；省略时使用当前工作区活跃项目）'),
      },
      output: output((args, v) => renderResult(v)),
      async execute(args, exec) {
        try {
          const cwd = await resolveCwd(exec)
          const engine = makeEngine(cwd)
          const projectId = args.projectId || await engine.readActiveProjectId()
          return await engine.status(projectId)
        } catch (error) { return failure(error) }
      },
    }),
    defineTool({
      name: 'pw_approve',
      description: '人工闸门。decision="approve"：用户已明确批准当前待审大纲，进入写作阶段；decision="revise"：要求修改大纲，必须提供 feedback（重置大纲 AI 修订预算，修订后重新独立审阅并再次等待审批）；decision="retry"：在 blocked 状态解除阻塞并回到可恢复阶段（可附 feedback 给出补充要求，重置对应受限预算并保留已保存的窗口草稿/候选检查点）。不得在用户未批准时调用 approve。默认由宿主审批界面直接向用户确认（hostApproval=true）；只有宿主返回 allowed-once 才生效，拒绝、取消、通道不可用或审批期间内容变化都不会改变状态。',
      parameters: {
        decision: { type: 'string', required: true, enum: ['approve', 'revise', 'retry'], description: 'approve 批准大纲 / revise 要求修改大纲 / retry 阻塞后重试' },
        feedback: str('feedback：decision="revise" 时必填，说明希望如何修改大纲；retry 时可选补充要求；approve 时可选的批准备注'),
        projectId: str('项目编号（可选；省略时使用当前工作区活跃项目）'),
      },
      output: output((args, v) => renderResult(v)),
      async execute(args, exec) {
        try {
          const cwd = await resolveCwd(exec)
          const engine = makeEngine(cwd)
          const projectId = args.projectId || await engine.readActiveProjectId()
          let hostBinding
          if (config.hostApproval !== false) {
            // Validate now and show the exact outline/decision being approved.
            const preview = await engine.previewApproval(projectId, { decision: args.decision, feedback: args.feedback })
            const outcome = await requestHostApproval(ctx, exec, { toolName: 'pw_approve', display: preview.display })
            if (outcome !== 'allowed-once') throw approvalOutcomeError(outcome)
            hostBinding = preview.binding
          }
          return await engine.approve(projectId, { decision: args.decision, feedback: args.feedback }, { parent: exec.agent, signal: exec.signal, hostBinding })
        } catch (error) { return failure(error) }
      },
    }),
    ...assetTools,
  ]
  for (const tool of tools) ctx.tools.register(tool)
  return tools.length
}
