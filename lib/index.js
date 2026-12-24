// dsh-progressive-writing plugin entry.
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerTools } from './tools.js'
import { normalizeConfig } from './engine.js'
import { registerRolePresets } from './presets.js'
import { WorkflowError } from './util.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const SKILL_PATH = join(HERE, '..', 'assets', 'skills', 'progressive-writing', 'SKILL.md')

export const name = 'dsh-progressive-writing'
export const inject = ['tools', 'skills', 'systemPrompt']

const SKILL_DESCRIPTION =
  '为 flash/小参数模型提供稳定的长篇写作工作流：结构化大纲（学习范文与可选的大纲模板、结合主题、拟定、按篇幅独立审阅、修订、用户批准）→ 动态窗口写作（连续相关段落逐段起草、临时上下文承接、整窗独立审阅与定向返修）→ 全文一致性检查与保真润色、最终验收。默认窗口最多 3 段，按相邻相关性、实际长度上限与自适应缩窗控制批次，短稿合并审阅。内置 global/local 大纲模板、范文案例与微调示例资产库。用户要求写文章、报告、评论、教程、讲稿、提案等成篇内容，或要求“渐进式写作 / 用写作工作流”时使用。'

const SECTION = `[渐进式写作 · dsh-progressive-writing]
- 用户要求写一篇成篇内容（文章、评论、报告、教程、讲稿等），或要求用渐进式写作工作流时，先调用 skill 加载 progressive-writing，再按其中流程使用 pw_start / pw_advance / pw_status / pw_approve。
- 需要复用或沉淀范文案例、结构模板、小段落微调示例时，使用 pw_asset_list / pw_asset_write / pw_asset_register / pw_asset_update / pw_asset_pack；资产分 local 与 global 两个独立作用域。引用资产时把字符串引用传给 pw_start 的 outlineTemplates、caseLibrary 或 microExamples，项目启动时会固化版本与内容哈希快照。微调示例仅在各表达改写阶段作修改手法参考，不注入审阅/核验角色，也不作为事实来源。
- 不要自己一口气写完，也不要用子代理绕过 pw_* 工具自行写作：范文学习、事实抽取与核验、大纲拟定/审阅/修订、窗口起草与批量审阅、全文一致性检查、窗口润色与保真复核都由 pw_advance 在步骤内驱动独立子代理完成，你负责传参、呈现、等待用户并据工具结果决策。
- 大纲通过独立审阅后会停在 awaiting_outline_approval：把大纲完整呈给用户并等待明确批准；用户批准才可调用 pw_approve(decision="approve")，要求修改则用 decision="revise" 并传 feedback。不得代替用户批准。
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

function presetFailureMessage(error) {
  return `[dsh-progressive-writing] 角色预设激活失败 [${error?.code ?? 'HOST_PRESET_FAILED'}]：${error?.message ?? String(error)}`
}

/**
 * Runs in the conditional child fiber created by `ctx.inject(['agentPresets'])`.
 * The host registry may wait for its Loader while resolving a pending role
 * preset; that wait is safe here because the parent plugin row has already
 * finished `apply()` and the child is not awaited by it.
 */
export async function activateRolePresets(presetCtx, { logger = null, service = null, definitions = null, state = null } = {}) {
  let presets
  try {
    presets = await registerRolePresets(presetCtx, { service, definitions })
  } catch (error) {
    logger?.error?.(presetFailureMessage(error))
    throw error
  }
  try {
    if (typeof presetCtx.effect !== 'function') {
      throw new WorkflowError('HOST_PRESET_FAILED', '宿主角色预设上下文不支持 effect，无法管理预设生命周期。')
    }
    // Register the disposer on the child fiber: unloading this plugin or
    // removing/restarting the agentPresets provider tears down the child and
    // unregisters every preset. A teardown racing this activation is handled
    // by disposing immediately (the child effect cannot be created once inactive).
    const token = Symbol('progressive-writing role presets')
    presetCtx.effect(() => async () => {
      if (state && state.token === token) {
        state.active = false
        state.ids = []
        state.token = null
      }
      await presets.dispose()
    }, 'progressive-writing role presets')
    if (state) {
      state.active = true
      state.ids = [...presets.ids]
      state.token = token
    }
  } catch (error) {
    try { await presets.dispose() } catch { /* preserve the effect registration failure */ }
    if (error?.code === 'INACTIVE_EFFECT') return null
    logger?.error?.(presetFailureMessage(error))
    throw error
  }
  logger?.info?.(`[dsh-progressive-writing] ${presets.ids.length} role presets active (isolated, async after host role load)`)
  return presets
}

/**
 * Schedule role-preset registration once the optional host service is active.
 * Never awaited from the parent plugin's `apply()`: the service may not exist
 * (old host / disabled capability) and resolution can depend on the Host Loader
 * that is itself waiting for this plugin row to finish starting.
 */
export function attachRolePresets(ctx, { logger = ctx?.logger, service = null, definitions = null, state = null } = {}) {
  if (typeof ctx?.inject !== 'function') {
    const error = new WorkflowError('HOST_PRESET_UNAVAILABLE', '宿主上下文不提供 ctx.inject，无法按需激活角色预设；可关闭 hostRolePresets。')
    logger?.error?.(presetFailureMessage(error))
    throw error
  }
  return ctx.inject(['agentPresets'], async (presetCtx) => {
    await activateRolePresets(presetCtx, { logger, service, definitions, state })
  })
}

export async function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig ?? {})
  if (config.hostRolePresets && typeof ctx?.inject !== 'function') {
    const error = new WorkflowError('HOST_PRESET_UNAVAILABLE', '宿主上下文不提供 ctx.inject，无法按需激活角色预设；可关闭 hostRolePresets。')
    ctx?.logger?.error?.(presetFailureMessage(error))
    throw error
  }
  // Base capabilities do not depend on the optional agentPresets service.
  // The shared state lets the adapter refuse role calls until isolated presets
  // are actually active (or while activation failed / was torn down).
  const presetState = { active: false, ids: [], token: null }
  const skillCount = await registerSkills(ctx)
  const toolCount = await registerTools(ctx, { config, presetStatus: presetState })
  ctx.systemPrompt.section({ name: 'progressive-writing', order: 125, text: () => SECTION })
  // Schedule isolated role presets in a conditional child fiber. Do not await:
  // the host preset registry may need the Host Loader to finish this row first.
  if (config.hostRolePresets) attachRolePresets(ctx, { state: presetState })
  if (ctx.logger?.info) {
    ctx.logger.info(`[dsh-progressive-writing] ${toolCount} tools, ${skillCount} skill, rolePresets=${config.hostRolePresets ? 'async' : 'off'}, hostApproval=${config.hostApproval}, stateDir=${config.stateDir}, subagentProvider=${config.subagentProvider}, revisionThreshold=${config.revisionThreshold}, globalLibraryDir=${config.globalLibraryDir}`)
  }
}

export default { name, inject, apply }
