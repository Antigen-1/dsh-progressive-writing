// dsh-progressive-writing plugin entry.
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerTools } from './tools.js'
import { normalizeConfig } from './engine.js'
import { registerRolePresets } from './presets.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const SKILL_PATH = join(HERE, '..', 'assets', 'skills', 'progressive-writing', 'SKILL.md')

export const name = 'dsh-progressive-writing'
export const inject = ['tools', 'skills', 'systemPrompt']

const SKILL_DESCRIPTION =
  '为 flash/小参数模型提供稳定的长篇写作工作流：结构化大纲（学习范文与可选的大纲模板、结合主题、拟定、双审阅、修订、用户批准）→ 依据全文主题/本段目标/上段结尾摘要/已核验事实表逐段写作与独立审阅 → 全文一致性检查与保真润色、最终验收。内置 global/local 大纲模板、范文案例与微调示例资产库。用户要求写文章、报告、评论、教程、讲稿、提案等成篇内容，或要求“渐进式写作 / 用写作工作流”时使用。'

const SECTION = `[渐进式写作 · dsh-progressive-writing]
- 用户要求写一篇成篇内容（文章、评论、报告、教程、讲稿等），或要求用渐进式写作工作流时，先调用 skill 加载 progressive-writing，再按其中流程使用 pw_start / pw_advance / pw_status / pw_approve。
- 需要复用或沉淀范文案例、结构模板、小段落微调示例时，使用 pw_asset_list / pw_asset_write / pw_asset_register / pw_asset_update / pw_asset_pack；资产分 local 与 global 两个独立作用域。引用资产时把字符串引用传给 pw_start 的 outlineTemplates、caseLibrary 或 microExamples，项目启动时会固化版本与内容哈希快照。微调示例仅在各表达改写阶段作修改手法参考，不注入审阅/核验角色，也不作为事实来源。
- 不要自己一口气写完，也不要用子代理绕过 pw_* 工具自行写作：范文学习、事实抽取与核验、大纲拟定/审阅/修订、每段写作与审阅、全文一致性检查、润色保真复核都由 pw_advance 在步骤内驱动独立子代理完成，你负责传参、呈现、等待用户并据工具结果决策。
- 大纲双审阅通过后会停在 awaiting_outline_approval：把大纲完整呈给用户并等待明确批准；用户批准才可调用 pw_approve(decision="approve")，要求修改则用 decision="revise" 并传 feedback。不得代替用户批准。
- 之后反复调用 pw_advance 直到 completed 或 blocked；遇到 blocked 如实向用户报告原因，不要重复无效重试、不要手改状态文件或 final.md。最终成稿与报告路径以工具输出为准。`

export function normalizeStateDirForPlugin(value) {
  if (value === undefined || value === null) return '.progressive-writing'
  if (typeof value !== 'string' || !value.trim()) throw new Error('stateDir 必须是非空的项目内相对目录路径')
  return value.trim()
}

export async function registerSkills(ctx) {
  const content = await readFile(SKILL_PATH, 'utf8')
  ctx.skills.register({
    name: 'progressive-writing',
    description: SKILL_DESCRIPTION,
    content,
    source: 'dsh-progressive-writing',
  })
  return 1
}

export async function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig ?? {})
  // Register the closed role presets eagerly so a missing/older host fails
  // loud at load time instead of silently running less-isolated children.
  const presets = config.hostRolePresets ? await registerRolePresets(ctx) : null
  try {
    const skillCount = await registerSkills(ctx)
    const toolCount = await registerTools(ctx, { config })
    ctx.systemPrompt.section({ name: 'progressive-writing', order: 125, text: () => SECTION })
    if (presets) {
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => presets.dispose(), 'progressive-writing role presets')
      } else if (typeof ctx.on === 'function') {
        ctx.on('dispose', () => { presets.dispose().catch(() => {}) })
      }
    }
    if (ctx.logger?.info) {
      ctx.logger.info(`[dsh-progressive-writing] ${toolCount} tools, ${skillCount} skill, ${presets?.ids?.length ?? 0} role presets, hostApproval=${config.hostApproval}, stateDir=${config.stateDir}, subagentProvider=${config.subagentProvider}, revisionThreshold=${config.revisionThreshold}, globalLibraryDir=${config.globalLibraryDir}`)
    }
  } catch (error) {
    if (presets) {
      try { await presets.dispose() } catch { /* preserve the apply failure */ }
    }
    throw error
  }
}

export default { name, inject, apply }
