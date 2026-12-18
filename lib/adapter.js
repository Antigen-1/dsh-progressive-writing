// Host adapter: runs one workflow role as an independent DSH subagent through
// the public `subagents.startActivation` service and waits for its structured
// output. The engine never talks to the host directly, which keeps it fully
// testable with a fake adapter.
import { WorkflowError } from './util.js'
import { assertKnownRole } from './presets.js'

const NON_COMPLETED_STOP = new Set(['max-tokens', 'refusal', 'error'])

export class HostAgentAdapter {
  constructor(ctx, { presetStatus = null } = {}) {
    this.ctx = ctx
    this.presetStatus = presetStatus
  }

  resolveSubagents() {
    const service = typeof this.ctx?.get === 'function' ? this.ctx.get('subagents') : undefined
    if (!service || typeof service.startActivation !== 'function') {
      throw new WorkflowError('SUBAGENTS_UNAVAILABLE', '宿主未提供 subagents.startActivation 服务，无法调用独立子代理。')
    }
    return service
  }

  async run({ role, label, prompt, schema, signal, parent, cwd, config, network = false }) {
    if (signal?.aborted) throw new WorkflowError('ABORTED', '操作已被中止。')
    const subagents = this.resolveSubagents()
    const provider = config.subagentProvider || 'spawn'
    // Host-enforced isolation (default): every role runs inside its own agent
    // preset with a closed tool list, and can never delegate further than this
    // one child level. The legacy behaviour is opt-out only for diagnostics and
    // offline repositories that pin this config to false.
    let rolePreset = null
    if (config.hostRolePresets !== false) {
      if (this.presetStatus && this.presetStatus.active !== true) {
        throw new WorkflowError('HOST_PRESET_UNAVAILABLE', '角色隔离预设尚未激活或激活失败，已拒绝启动子代理；请检查插件日志中的 HOST_PRESET_* 错误。')
      }
      rolePreset = assertKnownRole(role, { network: network === true })
    }
    let activation
    try {
      const request = {
        provider,
        label,
        prompt: [{ type: 'text', text: prompt }],
        parent,
        cwd,
        signal,
        delivery: 'caller',
        outputSchema: schema,
      }
      if (rolePreset) {
        request.agentPreset = rolePreset
        request.maxDepth = 1
      }
      activation = await subagents.startActivation(request)
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
        throw new WorkflowError('ABORTED', '子代理启动被中止。')
      }
      const message = error?.message ?? String(error)
      if (/provider|unsupported|outputSchema|capabilit|not found|未知|不支持/i.test(message)) {
        throw new WorkflowError('SUBAGENT_CONFIG', `无法启动子代理（provider=${provider}）：${message}`)
      }
      throw new WorkflowError('SUBAGENT_FAILED', `子代理 ${role} 启动失败：${message}`)
    }
    let onAbort
    try {
      let result
      // `activation.result` only settles when the child finishes on its own.
      // Race it against the caller's abort signal so cancellation returns
      // immediately and the `finally` block can dispose the still-running
      // child instead of holding the project lock until it completes.
      const aborted = new Promise((_, reject) => {
        if (!signal) return
        onAbort = () => reject(new WorkflowError('ABORTED', `子代理 ${role} 运行被中止。`))
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
      })
      // Avoid unhandled rejection if the race settles with the agent result
      // before the signal fires (or when no signal was supplied).
      aborted.catch(() => {})
      try {
        result = await Promise.race([activation.result, aborted])
      } catch (error) {
        if (error instanceof WorkflowError && error.code === 'ABORTED') throw error
        if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
          throw new WorkflowError('ABORTED', `子代理 ${role} 运行被中止。`)
        }
        throw new WorkflowError('SUBAGENT_FAILED', `子代理 ${role} 运行失败：${error?.message ?? error}`)
      }
      if (signal?.aborted || result?.stopReason === 'aborted') {
        throw new WorkflowError('ABORTED', `子代理 ${role} 运行被中止。`)
      }
      if (NON_COMPLETED_STOP.has(result?.stopReason)) {
        const diagnostic = result?.diagnostic ? `：${String(result.diagnostic).slice(0, 500)}` : ''
        throw new WorkflowError('SUBAGENT_FAILED', `子代理 ${role} 未正常完成（stopReason=${result.stopReason}）${diagnostic}`)
      }
      if (result?.structured === undefined || result?.structured === null) {
        throw new WorkflowError('OUTPUT_INVALID', `子代理 ${role} 未返回结构化结果（可能未调用 structured_output，或该 provider 不支持结构化输出）。`)
      }
      return { structured: result.structured, stopReason: result.stopReason ?? 'completed' }
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      try {
        if (activation && typeof activation.dispose === 'function') await activation.dispose()
      } catch {
        // Disposal failures must not mask the real outcome.
      }
    }
  }
}
