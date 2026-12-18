import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  APPROVAL_DECISIONS, approvalOutcomeError, buildApprovalBinding, canonicalJson,
  requestHostApproval, sameApprovalBinding, sha256Stable, sha256Text,
} from '../lib/approval.js'
import { HostAgentAdapter } from '../lib/adapter.js'
import { ProgressiveWritingEngine, normalizeConfig } from '../lib/engine.js'
import {
  activateRolePresets, apply, attachRolePresets, inject as pluginInject, registerSkills,
} from '../lib/index.js'
import { NETWORK_ROLES, ROLE_NAMES, presetIdFor } from '../lib/roles.js'
import {
  buildRolePresetDefinitions,
  registerRolePresets, ROLE_PLUGIN_PATH, WEB_TOOL_PLUGIN,
} from '../lib/presets.js'
import { normalizeToolOutput, registerTools } from '../lib/tools.js'
import { WorkflowError } from '../lib/util.js'
import { makeFake, makeWorkspace, START_ARGS } from './helpers.js'

const PARENT = { id: 'lead-host-test' }
const signal = new AbortController().signal
const exec = (extra = {}) => ({ agent: PARENT, signal, ...extra })

test('closed role catalogue builds 24 eager presets with least-privilege tool composition', () => {
  assert.equal(ROLE_NAMES.length, 19)
  assert.equal(NETWORK_ROLES.size, 5)
  const defs = buildRolePresetDefinitions()
  assert.equal(defs.length, 24)
  assert.equal(new Set(defs.map((d) => d.id)).size, 24)
  const selector = defs.find((d) => d.id === presetIdFor('assetSelector'))
  assert.ok(selector)
  assert.equal(selector.plugins.length, 1)
  assert.equal(NETWORK_ROLES.has('assetSelector'), false)
  for (const role of ROLE_NAMES) {
    const offline = defs.find((d) => d.id === presetIdFor(role))
    assert.ok(offline, `offline preset for ${role}`)
    assert.equal(offline.plugins.length, 1)
    assert.equal(offline.plugins[0].id, 'role')
    assert.equal(offline.plugins[0].config.role, role)
    assert.ok(offline.plugins[0].name.startsWith('file://'))
    if (NETWORK_ROLES.has(role)) {
      const web = defs.find((d) => d.id === presetIdFor(role, { network: true }))
      assert.ok(web)
      assert.deepEqual(web.plugins.map((p) => p.id), ['role', 'web'])
      assert.equal(web.plugins[1].name, WEB_TOOL_PLUGIN)
      assert.deepEqual(web.plugins[1].config, {
        search: role === 'caseScout' || role === 'factResearcher',
        fetch: true,
        searchTimeoutMs: 60000,
      })
      if (role === 'caseScout' || role === 'factResearcher') assert.equal(web.plugins[1].config.search, true)
      else assert.equal(web.plugins[1].config.search, false, 'URL-reading roles can fetch only and cannot run extra searches')
      assert.equal(offline.plugins.some((p) => p.id === 'web'), false)
    } else {
      assert.throws(() => presetIdFor(role, { network: true }), /不允许联网/)
      assert.equal(defs.some((d) => d.id === presetIdFor(role) && d.plugins.some((p) => p.id === 'web')), false)
    }
  }
  assert.ok(ROLE_PLUGIN_PATH.endsWith('preset-plugin.js'))
})

test('registerRolePresets refuses missing services and rolls back a broken mount', async () => {
  await assert.rejects(registerRolePresets({ get: () => undefined }), (e) => e.code === 'HOST_PRESET_UNAVAILABLE')

  const live = new Map()
  const removed = []
  const healthy = {
    register(def) {
      live.set(def.id, def)
      return () => { removed.push(def.id); live.delete(def.id) }
    },
    resolve(id) { return live.get(id) ? { id, broken: null } : null },
  }
  const registered = await registerRolePresets({ get: (name) => (name === 'agentPresets' ? healthy : undefined) })
  assert.equal(registered.ids.length, 24)
  assert.equal(live.size, 24)
  await registered.dispose()
  assert.equal(live.size, 0)
  assert.equal(removed.length, 24)

  const brokenRemoved = []
  let count = 0
  const brokenService = {
    register(def) {
      count += 1
      return () => { brokenRemoved.push(def.id) }
    },
    resolve(id) { return { id, broken: count === 3 ? 'plugin mount failed' : null } },
  }
  await assert.rejects(registerRolePresets({ get: () => brokenService }), (e) => e.code === 'HOST_PRESET_BROKEN')
  assert.equal(brokenRemoved.length, 3, 'the failing preset and all earlier presets are unregistered')
})

test('HostAgentAdapter sends host-enforced role preset and depth=1; disallowed network roles never spawn', async () => {
  const calls = []
  const service = {
    async startActivation(args) {
      calls.push(args)
      return { result: Promise.resolve({ structured: { ok: true }, stopReason: 'completed' }), dispose: async () => {} }
    },
  }
  const adapter = new HostAgentAdapter({ get: (name) => (name === 'subagents' ? service : undefined) })
  const base = {
    role: 'writer', label: 'pw-writer-U01-a1', prompt: '写第一段', schema: { type: 'object' }, signal,
    parent: PARENT, cwd: 'C:/workspace', config: { subagentProvider: 'spawn', hostRolePresets: true },
  }
  await adapter.run(base)
  assert.equal(calls[0].agentPreset, presetIdFor('writer'))
  assert.equal(calls[0].maxDepth, 1)
  await adapter.run({ ...base, role: 'factResearcher', network: true })
  assert.equal(calls[1].agentPreset, presetIdFor('factResearcher', { network: true }))
  assert.equal(calls[1].maxDepth, 1)
  await assert.rejects(adapter.run({ ...base, role: 'writer', network: true }), (e) => e.code === 'ROLE_NOT_ALLOWED')
  await assert.rejects(adapter.run({ ...base, role: 'not-a-role' }), (e) => e.code === 'ROLE_NOT_ALLOWED')
  assert.equal(calls.length, 2, 'rejected roles never reach startActivation')
  await adapter.run({ ...base, config: { subagentProvider: 'spawn', hostRolePresets: false } })
  assert.equal(calls[2].agentPreset, undefined)
  assert.equal(calls[2].maxDepth, undefined)
})

test('approval binding helpers are deterministic and distinguish stale decisions', () => {
  assert.deepEqual(APPROVAL_DECISIONS, ['approve', 'revise', 'retry'])
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}')
  assert.match(sha256Stable({ a: 1 }), /^[0-9a-f]{64}$/)
  const outline = { version: 1, title: '标题', thesis: '主旨', units: [{ id: 'U01', title: '一', targetWords: 50 }] }
  const state = { projectId: 'p', phase: 'awaiting_outline_approval', outline }
  const a = buildApprovalBinding(state, { decision: 'approve', feedback: '同意' })
  const b = buildApprovalBinding(state, { decision: 'approve', feedback: ' 同意 ' })
  assert.ok(sameApprovalBinding(a.binding, b.binding))
  assert.ok(a.display.zh.includes('批准写作大纲第 1 版'))
  assert.ok(a.display.en.includes('approve writing outline v1'))
  assert.equal(a.binding.outlineHash, sha256Stable(outline))
  assert.equal(a.binding.feedbackHash, sha256Text('同意'))
  const changed = buildApprovalBinding({ ...state, outline: { ...outline, version: 2 } }, { decision: 'approve', feedback: '同意' })
  assert.equal(sameApprovalBinding(a.binding, changed.binding), false)
  const revise = buildApprovalBinding(state, { decision: 'revise', feedback: '补充背景' })
  assert.equal(revise.binding.decision, 'revise')
  assert.ok(!sameApprovalBinding(a.binding, revise.binding))
  assert.throws(() => buildApprovalBinding(state, { decision: 'revise', feedback: '  ' }), (e) => e.code === 'FEEDBACK_REQUIRED')
  assert.throws(() => buildApprovalBinding(state, { decision: 'maybe' }), (e) => e.code === 'INVALID_DECISION')
  assert.throws(() => buildApprovalBinding(state, { decision: 'retry' }), (e) => e.code === 'INVALID_STATE')
  const blockedState = { projectId: 'p', phase: 'blocked', blocked: { code: 'UNIT_REJECTED', returnPhase: 'writing', message: '未通过' } }
  const retry = buildApprovalBinding(blockedState, { decision: 'retry', feedback: '' })
  assert.equal(retry.binding.blockedCode, 'UNIT_REJECTED')
  assert.ok(retry.display.zh.includes('从阻塞 [UNIT_REJECTED] 恢复'))
  for (const [outcome, code] of [['rejected', 'APPROVAL_REJECTED'], ['cancelled', 'APPROVAL_CANCELLED'], ['unavailable', 'APPROVAL_UNAVAILABLE']]) {
    assert.equal(approvalOutcomeError(outcome).code, code)
  }
})

test('requestHostApproval only forwards to the host service and fails closed on absence/errors', async () => {
  const seen = []
  const ok = await requestHostApproval({ get: (n) => (n === 'approval' ? { request: async (r) => { seen.push(r); return 'allowed-once' } } : undefined) }, exec(), { display: { zh: '确认', en: 'Confirm' } })
  assert.equal(ok, 'allowed-once')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].toolName, 'pw_approve')
  assert.equal(seen[0].agent, PARENT)
  assert.equal(seen[0].displayReason.zh, '确认')
  assert.equal(await requestHostApproval({ get: () => undefined }, exec()), 'unavailable')
  assert.equal(await requestHostApproval({ get: () => ({ request: async () => 'allowed-once' }) }, { signal }), 'unavailable')
  assert.equal(await requestHostApproval({ get: () => ({ request: async () => { throw new Error('boom') } }) }, exec()), 'unavailable')
  const ac = new AbortController(); ac.abort()
  assert.equal(await requestHostApproval({ get: () => ({ request: async () => 'allowed-once' }) }, { agent: PARENT, signal: ac.signal }), 'cancelled')
})

test('pw_approve fails closed on host rejection, records host-approval only after allowed-once', async () => {
  const cwd = await makeWorkspace()
  const fake = makeFake()
  const registered = []
  const requests = []
  let available = true
  let outcome = 'rejected'
  const ctx = {
    tools: { register: (t) => registered.push(t) },
    get: (name) => {
      if (name === 'workingDirectory') return { ensure: async () => cwd }
      if (name === 'approval' && available) return { request: async (req) => { requests.push(req); return outcome } }
      return undefined
    },
  }
  await registerTools(ctx, { config: normalizeConfig({ hostApproval: true }), adapter: fake })
  const t = Object.fromEntries(registered.map((x) => [x.name, x]))
  const started = await t.pw_start.execute(START_ARGS, exec())
  assert.equal(started.ok, true)
  const pid = started.projectId
  let last
  for (let i = 0; i < 30; i++) {
    last = await t.pw_advance.execute({}, exec())
    if (last.phase === 'awaiting_outline_approval') break
  }
  assert.equal(last.phase, 'awaiting_outline_approval')
  const statePath = join(cwd, '.progressive-writing', pid, 'state.json')
  const readState = async () => JSON.parse(await readFile(statePath, 'utf8'))

  const rejected = await t.pw_approve.execute({ decision: 'approve', feedback: '同意' }, exec())
  assert.equal(rejected.ok, false)
  assert.equal(rejected.code, 'APPROVAL_REJECTED')
  assert.equal(requests.length, 1)
  assert.ok(requests[0].displayReason.zh.includes('批准写作大纲第 1 版'))
  let state = await readState()
  assert.equal(state.phase, 'awaiting_outline_approval')
  assert.equal(state.outline.approval, null, 'rejected request must not record an approval')

  available = false
  const unavailable = await t.pw_approve.execute({ decision: 'approve' }, exec())
  assert.equal(unavailable.code, 'APPROVAL_UNAVAILABLE')
  state = await readState()
  assert.equal(state.phase, 'awaiting_outline_approval')
  assert.equal(state.outline.approval, null)

  available = true
  outcome = 'allowed-once'
  const allowed = await t.pw_approve.execute({ decision: 'approve', feedback: '同意' }, exec())
  assert.equal(allowed.ok, true)
  assert.equal(allowed.phase, 'writing')
  assert.equal(requests.length, 2)
  state = await readState()
  assert.equal(state.phase, 'writing')
  assert.equal(state.outline.approval.mode, 'user')
  assert.equal(state.outline.approval.channel, 'host-approval')
  assert.equal(state.outline.approval.version, 1)
  assert.equal(state.outline.approval.note, '同意')
})

test('engine.approve rejects a stale host binding and accepts the exact preview binding', async () => {
  const cwd = await makeWorkspace()
  const fake = makeFake()
  const engine = new ProgressiveWritingEngine({ cwd, adapter: fake })
  const started = await engine.start(START_ARGS, { parent: PARENT, signal })
  const pid = started.projectId
  let gate
  for (let i = 0; i < 30; i++) {
    gate = await engine.advance(pid, { parent: PARENT, signal })
    if (gate.phase === 'awaiting_outline_approval') break
  }
  assert.equal(gate.phase, 'awaiting_outline_approval')
  const preview = await engine.previewApproval(pid, { decision: 'approve', feedback: '同意' })
  await assert.rejects(engine.approve(pid, { decision: 'approve', feedback: '同意' }, { parent: PARENT, signal, hostBinding: { ...preview.binding, outlineHash: '0'.repeat(64) } }), (e) => e.code === 'APPROVAL_STALE')
  assert.equal((await engine.status(pid)).phase, 'awaiting_outline_approval')
  const ok = await engine.approve(pid, { decision: 'approve', feedback: '同意' }, { parent: PARENT, signal, hostBinding: preview.binding })
  assert.equal(ok.phase, 'writing')
  const after = JSON.parse(await readFile(join(cwd, '.progressive-writing', pid, 'state.json'), 'utf8'))
  assert.equal(after.outline.approval.channel, 'host-approval')
})

test('integrity fails closed when state.json or an artifact is modified outside the engine', async () => {
  const cwd = await makeWorkspace()
  const engine = new ProgressiveWritingEngine({ cwd, adapter: makeFake() })
  const started = await engine.start(START_ARGS, { parent: PARENT, signal })
  const pid = started.projectId
  for (let i = 0; i < 30; i++) {
    const r = await engine.advance(pid, { parent: PARENT, signal })
    if (r.phase === 'awaiting_outline_approval') break
  }
  const statePath = join(cwd, '.progressive-writing', pid, 'state.json')
  const state = JSON.parse(await readFile(statePath, 'utf8'))
  assert.equal(state.integrity.version, 1)
  assert.ok(state.integrity.stateHash)
  assert.ok(Object.keys(state.integrity.artifacts).includes('outline.v1.json'))
  assert.equal(Object.keys(state.integrity.artifacts).includes('state.json'), false)
  assert.equal(Object.keys(state.integrity.artifacts).includes('run-log.jsonl'), false)
  state.phase = 'writing'
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  await assert.rejects(engine.advance(pid, { parent: PARENT, signal }), (e) => e.code === 'INTEGRITY_FAILED')
  await assert.rejects(engine.status(pid), (e) => e.code === 'INTEGRITY_FAILED')

  const cwd2 = await makeWorkspace()
  const engine2 = new ProgressiveWritingEngine({ cwd: cwd2, adapter: makeFake() })
  const started2 = await engine2.start(START_ARGS, { parent: PARENT, signal })
  const pid2 = started2.projectId
  for (let i = 0; i < 30; i++) {
    const r = await engine2.advance(pid2, { parent: PARENT, signal })
    if (r.phase === 'awaiting_outline_approval') break
  }
  const outlinePath = join(cwd2, '.progressive-writing', pid2, 'outline.v1.json')
  const original = await readFile(outlinePath, 'utf8')
  await writeFile(outlinePath, `${original}\n`, 'utf8')
  await assert.rejects(engine2.advance(pid2, { parent: PARENT, signal }), (e) => e.code === 'INTEGRITY_FAILED' && e.details.changed.includes('outline.v1.json'))
  await assert.rejects(engine2.status(pid2), (e) => e.code === 'INTEGRITY_FAILED')
  await writeFile(outlinePath, original, 'utf8')
  assert.equal((await engine2.status(pid2)).phase, 'awaiting_outline_approval', 'restoring the original bytes restores integrity')
})

test('plugin apply registers base capabilities without awaiting optional role presets', async () => {
  // agentPresets is optional: it belongs in a conditional child fiber, never
  // in the base inject list (which would block loading on old hosts or when a
  // profile disables role presets).
  for (const dependency of ['tools', 'skills', 'systemPrompt']) {
    assert.ok(pluginInject.includes(dependency), `plugin inject must declare ${dependency}`)
  }
  assert.equal(pluginInject.includes('agentPresets'), false, 'agentPresets must not be a hard dependency')
  const live = new Map()
  const removed = []
  const effects = []
  const skills = []
  const tools = []
  const sections = []
  const injected = []
  const presetService = {
    register(def) {
      live.set(def.id, def)
      return () => { removed.push(def.id); live.delete(def.id) }
    },
    resolve(id) { return live.get(id) ? { id, broken: null } : null },
  }
  const presetCtx = {
    get: (name) => (name === 'agentPresets' ? presetService : undefined),
    effect: (fn) => effects.push(fn),
  }
  const ctx = {
    // Simulate a conditional child fiber that has not finished (or even
    // started) yet. If apply awaited this thenable it would reject.
    inject(deps, callback) {
      injected.push({ deps, callback })
      return { then() { throw new Error('parent apply must not await the optional preset fiber') } }
    },
    get: (name) => (name === 'workingDirectory' ? { ensure: async () => 'C:/workspace' } : undefined),
    tools: { register: (t) => tools.push(t) },
    skills: { register: (s) => skills.push(s) },
    systemPrompt: { section: (s) => sections.push(s) },
  }
  await apply(ctx, {})
  assert.equal(skills.length, 1)
  assert.equal(skills[0].name, 'progressive-writing')
  assert.equal(tools.length, 9)
  assert.equal(sections.length, 1)
  assert.equal(injected.length, 1)
  assert.deepEqual(injected[0].deps, ['agentPresets'])
  assert.equal(live.size, 0, 'preset registration happens only when the optional child activates')

  // The child callback owns registration and its disposer.
  await injected[0].callback(presetCtx)
  assert.equal(live.size, 24)
  assert.equal(effects.length, 1)
  const disposer = effects[0]()
  await disposer()
  assert.equal(live.size, 0)
  assert.equal(removed.length, 24)

  // hostRolePresets=false must not require inject/agentPresets at all.
  const offTools = []
  const offCtx = {
    tools: { register: (t) => offTools.push(t) },
    skills: { register: () => {} },
    systemPrompt: { section: () => {} },
  }
  await apply(offCtx, { hostRolePresets: false })
  assert.equal(offTools.length, 9)

  const missing = { get: () => undefined, tools: { register: () => { throw new Error('must not register tools') } }, skills: { register: () => { throw new Error('must not register skill') } }, systemPrompt: { section: () => { throw new Error('must not register section') } } }
  await assert.rejects(apply(missing, {}), (e) => e.code === 'HOST_PRESET_UNAVAILABLE')
  assert.throws(() => normalizeConfig({ hostApproval: 'yes' }), (e) => e.code === 'INVALID_CONFIG')
  assert.throws(() => normalizeConfig({ hostRolePresets: 1 }), (e) => e.code === 'INVALID_CONFIG')
  const legacy = normalizeConfig({ hostApproval: false, hostRolePresets: false })
  assert.equal(legacy.hostApproval, false)
  assert.equal(legacy.hostRolePresets, false)
  assert.equal(normalizeConfig({}).hostApproval, true)
  assert.equal(normalizeConfig({}).hostRolePresets, true)
  assert.equal(typeof registerSkills, 'function')
  assert.equal(typeof normalizeToolOutput, 'function')
})

test('conditional preset activation reports broken mounts and rolls back; teardown races stay clean', async () => {
  const makeService = ({ brokenId = null } = {}) => {
    const live = new Set()
    return {
      live,
      register(def) { live.add(def.id); return () => live.delete(def.id) },
      resolve(id) { return live.has(id) ? { id, broken: id === brokenId ? 'role plugin failed to mount' : null } : null },
    }
  }

  // A broken role preset surfaces an actionable HOST_PRESET_BROKEN log and
  // unregisters every preset already accepted by the host.
  const broken = makeService({ brokenId: presetIdFor('outlineArchitect', { network: false }) })
  const errors = []
  const brokenState = { active: false, ids: [], token: null }
  await assert.rejects(
    activateRolePresets({ get: (n) => (n === 'agentPresets' ? broken : undefined), effect: () => { throw new Error('must not register an effect on failure') } }, { logger: { error: (m) => errors.push(m), info: () => {} }, state: brokenState }),
    (e) => e.code === 'HOST_PRESET_BROKEN',
  )
  assert.equal(broken.live.size, 0)
  assert.equal(brokenState.active, false)
  assert.equal(errors.length, 1)
  assert.match(errors[0], /HOST_PRESET_BROKEN/)

  // If the child was unloaded while registration was awaiting the host, the
  // effect cannot be created. Dispose immediately and treat it as a clean
  // teardown rather than a failed activation.
  const racing = makeService()
  const raceErrors = []
  const racingCtx = {
    get: (n) => (n === 'agentPresets' ? racing : undefined),
    effect: () => { throw Object.assign(new Error('cannot create effect on inactive context'), { code: 'INACTIVE_EFFECT' }) },
  }
  const racingState = { active: false, ids: [], token: null }
  assert.equal(await activateRolePresets(racingCtx, { logger: { error: (m) => raceErrors.push(m), info: () => {} }, state: racingState }), null)
  assert.equal(racing.live.size, 0)
  assert.equal(racingState.active, false)
  assert.equal(raceErrors.length, 0)

  // A real effect-registration failure is logged and rolled back.
  const failing = makeService()
  const failErrors = []
  const failingCtx = {
    get: (n) => (n === 'agentPresets' ? failing : undefined),
    effect: () => { throw new TypeError('effect host broken') },
  }
  const failingState = { active: false, ids: [], token: null }
  await assert.rejects(activateRolePresets(failingCtx, { logger: { error: (m) => failErrors.push(m), info: () => {} }, state: failingState }), /effect host broken/)
  assert.equal(failing.live.size, 0)
  assert.equal(failingState.active, false)
  assert.equal(failErrors.length, 1)
  assert.match(failErrors[0], /HOST_PRESET_FAILED/)

  // A successful activation marks the shared state ready only after the
  // effect is installed, and its disposer clears readiness. A stale disposer
  // from an earlier activation must not clear a newer activation's state.
  const state = { active: false, ids: [], token: null }
  const makeLiveCtx = (service) => {
    let disposer = null
    return {
      ctx: { get: (n) => (n === 'agentPresets' ? service : undefined), effect: (fn) => { disposer = fn() } },
      dispose: () => disposer(),
    }
  }
  const firstService = makeService()
  const first = makeLiveCtx(firstService)
  await activateRolePresets(first.ctx, { logger: { error: () => {}, info: () => {} }, state })
  assert.equal(state.active, true)
  assert.equal(state.ids.length, 24)
  assert.ok(state.token)
  const firstToken = state.token
  const secondService = makeService()
  const second = makeLiveCtx(secondService)
  await activateRolePresets(second.ctx, { logger: { error: () => {}, info: () => {} }, state })
  const secondToken = state.token
  assert.notEqual(secondToken, firstToken)
  await first.dispose()
  assert.equal(firstService.live.size, 0)
  assert.equal(state.active, true, 'stale disposer must not clear the newer activation')
  assert.equal(state.token, secondToken)
  assert.equal(state.ids.length, 24)
  await second.dispose()
  assert.equal(secondService.live.size, 0)
  assert.equal(state.active, false)
  assert.deepEqual(state.ids, [])
  assert.equal(state.token, null)

  // attachRolePresets checks the conditional-child capability without
  // touching any raw service property.
  assert.throws(() => attachRolePresets({ get: () => undefined }), (e) => e.code === 'HOST_PRESET_UNAVAILABLE')
})

test('role adapter fails closed until isolated presets are active', async () => {
  let starts = 0
  const ctx = {
    get(name) {
      if (name !== 'subagents') return undefined
      return {
        async startActivation() {
          starts += 1
          throw new Error('fake start')
        },
      }
    },
  }
  const presetStatus = { active: false, ids: [], token: null }
  const adapter = new HostAgentAdapter(ctx, { presetStatus })
  const request = { role: 'writer', label: 'writing', prompt: 'p', schema: { type: 'object' }, config: { subagentProvider: 'spawn' } }

  await assert.rejects(adapter.run(request), (e) => e.code === 'HOST_PRESET_UNAVAILABLE')
  assert.equal(starts, 0, 'startActivation must not be called before presets are active')

  presetStatus.active = true
  await assert.rejects(adapter.run(request), (e) => e.code === 'SUBAGENT_FAILED')
  assert.equal(starts, 1)

  presetStatus.active = false
  await assert.rejects(adapter.run({ ...request, config: { subagentProvider: 'spawn', hostRolePresets: false } }), (e) => e.code === 'SUBAGENT_FAILED')
  assert.equal(starts, 2, 'explicit diagnostic opt-out remains available')
})
