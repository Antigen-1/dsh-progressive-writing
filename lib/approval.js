// Host-driven human approval gate for pw_approve. The model-facing tool can
// only *ask* the host approval service; the plugin never treats the model's
// decision argument as user consent. Any outcome other than `allowed-once`
// fails closed and leaves workflow state untouched.
import { createHash } from 'node:crypto'
import { WorkflowError, clip } from './util.js'

/** Deterministic JSON (sorted object keys) used for binding hashes. */
export function canonicalJson(value) {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((x) => canonicalJson(x)).join(',')}]`
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

export function sha256Text(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

export function sha256Stable(value) {
  return sha256Text(canonicalJson(value))
}

export const APPROVAL_DECISIONS = Object.freeze(['approve', 'revise', 'retry'])

/**
 * Validate the decision against current state and produce the exact binding a
 * human is being asked to approve. Nothing here mutates state.
 */
export function buildApprovalBinding(state, { decision, feedback } = {}) {
  const fb = typeof feedback === 'string' ? feedback.trim() : ''
  if (!APPROVAL_DECISIONS.includes(decision)) {
    throw new WorkflowError('INVALID_DECISION', `decision 必须是 approve、revise 或 retry，收到：${String(decision)}`)
  }
  const base = { projectId: state.projectId, decision, feedbackHash: sha256Text(fb) }
  if (decision === 'approve' || decision === 'revise') {
    if (state.phase !== 'awaiting_outline_approval') {
      const what = decision === 'approve' ? '批准' : '要求修改'
      throw new WorkflowError('INVALID_STATE', `只有等待大纲审批的阶段才能${what}；当前阶段：${state.phase}`)
    }
    if (decision === 'revise' && !fb) {
      throw new WorkflowError('FEEDBACK_REQUIRED', 'decision="revise" 时必须提供 feedback（希望如何修改大纲）。')
    }
    const outline = state.outline
    if (!outline || !Array.isArray(outline.units)) throw new WorkflowError('STATE_CORRUPT', '待审大纲缺失或已损坏，无法发起审批。')
    const binding = {
      ...base, phase: state.phase, outlineVersion: outline.version,
      outlineHash: sha256Stable(outline),
    }
    const units = outline.units.length
    const targetWords = outline.units.reduce((n, u) => n + (Number.isFinite(u.targetWords) ? u.targetWords : 0), 0)
    const fp = binding.outlineHash.slice(0, 12)
    const title = clip(String(outline.title ?? ''), 120)
    if (decision === 'approve') {
      const noteZh = fb ? `；批准备注：${clip(fb, 500)}` : ''
      const noteEn = fb ? `; approval note: ${clip(fb, 500)}` : ''
      return {
        binding,
        display: {
          zh: `批准写作大纲第 ${outline.version} 版《${title}》（${units} 段，目标 ${targetWords} 字，指纹 ${fp}），并进入逐段写作${noteZh}`,
          en: `approve writing outline v${outline.version} "${title}" (${units} paragraphs, target ${targetWords} words, fingerprint ${fp}) and start paragraph-by-paragraph writing${noteEn}`,
        },
      }
    }
    return {
      binding,
      display: {
        zh: `对写作大纲第 ${outline.version} 版《${title}》（指纹 ${fp}）提出修改并退回大纲修订：${clip(fb, 800)}`,
        en: `request revision of writing outline v${outline.version} "${title}" (fingerprint ${fp}): ${clip(fb, 800)}`,
      },
    }
  }
  if (state.phase !== 'blocked' || !state.blocked) {
    throw new WorkflowError('INVALID_STATE', `只有 blocked 状态才能 retry；当前阶段：${state.phase}`)
  }
  const blocked = state.blocked
  const binding = {
    ...base, phase: state.phase, blockedHash: sha256Stable(blocked),
    blockedCode: String(blocked.code ?? ''), returnPhase: String(blocked.returnPhase ?? ''),
  }
  const noteZh = fb ? `；补充要求：${clip(fb, 500)}` : ''
  const noteEn = fb ? `; retry instructions: ${clip(fb, 500)}` : ''
  return {
    binding,
    display: {
      zh: `从阻塞 [${binding.blockedCode}] 恢复工作流并回到阶段 ${binding.returnPhase}（重置该阶段受限预算）${noteZh}。阻塞原因：${clip(String(blocked.message ?? ''), 300)}`,
      en: `recover the blocked writing workflow [${binding.blockedCode}] back to phase ${binding.returnPhase} (resetting bounded retry budgets)${noteEn}. Blocked reason: ${clip(String(blocked.message ?? ''), 300)}`,
    },
  }
}

export function sameApprovalBinding(a, b) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  return canonicalJson(a) === canonicalJson(b)
}

/** Ask the DSH approval service. Returns the closed outcome; never throws for a missing service. */
export async function requestHostApproval(ctx, exec, { toolName = 'pw_approve', display, reason } = {}) {
  // Only the inject-aware lookup: a raw `ctx.approval` read on a real Cordis
  // context throws a DI error when the service is absent, which would bypass
  // the `unavailable` outcome and the engine's direct-approval fallback.
  const service = typeof ctx?.get === 'function' ? ctx.get('approval') : undefined
  if (!service || typeof service.request !== 'function') return 'unavailable'
  if (!exec?.agent) return 'unavailable'
  if (exec.signal?.aborted) return 'cancelled'
  const req = {
    agent: exec.agent,
    toolName,
    reason: reason ?? display?.zh ?? 'progressive-writing approval',
    displayReason: display ?? { zh: '写作工作流人工确认', en: 'Writing workflow approval' },
  }
  if (exec.callId !== undefined) req.callId = exec.callId
  if (exec.signal !== undefined) req.signal = exec.signal
  try {
    return await service.request(req)
  } catch {
    return 'unavailable'
  }
}

export function approvalOutcomeError(outcome) {
  if (outcome === 'rejected') return new WorkflowError('APPROVAL_REJECTED', '用户已拒绝此次操作；工作流状态未改变。')
  if (outcome === 'cancelled') return new WorkflowError('APPROVAL_CANCELLED', '宿主审批被取消或中止；工作流状态未改变。')
  if (outcome === 'unavailable') return new WorkflowError('APPROVAL_UNAVAILABLE', '宿主没有可用的审批应答通道，操作未执行（失败关闭：状态未改变）。请确认会话处于可交互回合且审批启用后重试。')
  return new WorkflowError('APPROVAL_FAILED', `宿主审批返回了非预期结果（${String(outcome)}）；操作未执行。`)
}
