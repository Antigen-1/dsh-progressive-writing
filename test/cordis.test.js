// Real Cordis lifecycle regressions. These tests are skipped on a machine
// without the host framework; point DSH_CORDIS_PATH at
// @deepseek-ai/cordis/lib/index.js (or install the package so it resolves).
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { HostAgentAdapter } from '../lib/adapter.js'
import { requestHostApproval } from '../lib/approval.js'
import { normalizeConfig } from '../lib/engine.js'
import * as plugin from '../lib/index.js'
import { ROLE_NAMES, presetIdFor } from '../lib/roles.js'
import { registerTools } from '../lib/tools.js'
import { START_ARGS } from './helpers.js'

const HERE = dirname(fileURLToPath(import.meta.url))

async function loadCordis() {
  if (process.env.DSH_CORDIS_PATH) {
    const target = process.env.DSH_CORDIS_PATH
    return import(target.startsWith('file:') ? target : pathToFileURL(resolve(target)).href)
  }
  try {
    return await import('@deepseek-ai/cordis')
  } catch { /* fall through to the local host inspection checkout */ }
  const local = join(HERE, '..', '..', '.tmp', 'host-inspect', 'node_modules', '@deepseek-ai', 'cordis', 'lib', 'index.js')
  if (existsSync(local)) return import(pathToFileURL(local).href)
  return null
}

const CORDIS = await loadCordis()
const cordisTest = (name, fn) => test(name, { skip: CORDIS ? false : '真实 Cordis 不可用：设置 DSH_CORDIS_PATH 指向 @deepseek-ai/cordis/lib/index.js' }, fn)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitFor(condition, { timeoutMs = 3000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (condition()) return
    await sleep(5)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function withTimeout(promise, ms, label) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function makeHost() {
  const root = new CORDIS.Context()
  const state = { tools: [], skills: [], sections: [] }
  root.provide('tools', { register(tool) { state.tools.push(tool) } })
  root.provide('skills', { register(skill) { state.skills.push(skill) } })
  root.provide('systemPrompt', { section(section) { state.sections.push(section) } })
  return { root, state }
}

function makePresetService() {
  const live = new Map()
  const removed = []
  return {
    live,
    removed,
    register(def) {
      live.set(def.id, def)
      return () => { removed.push(def.id); live.delete(def.id) }
    },
    resolve(id) { return live.has(id) ? { id, broken: null } : null },
  }
}

function loadPlugin(root, config = {}) {
  return root.plugin({ name: plugin.name, inject: plugin.inject, apply: plugin.apply }, config)
}

cordisTest('real Cordis: base capabilities load with agentPresets absent; disabled presets never wait for it', async () => {
  const absent = makeHost()
  const fiber = loadPlugin(absent.root, {})
  await withTimeout(fiber, 2000, 'parent plugin without agentPresets')
  assert.equal(fiber.state, 2, 'plugin must be ACTIVE without the optional preset service')
  assert.equal(absent.state.tools.length, 9)
  assert.equal(absent.state.skills.length, 1)
  assert.equal(absent.state.sections.length, 1)
  assert.equal(absent.root.get('agentPresets'), undefined)
  await fiber.dispose()
  assert.notEqual(fiber.state, 2)

  const disabled = makeHost()
  const off = loadPlugin(disabled.root, { hostRolePresets: false })
  await withTimeout(off, 2000, 'plugin with hostRolePresets=false')
  assert.equal(off.state, 2)
  assert.equal(disabled.state.tools.length, 9)
  await sleep(20)
  assert.equal(disabled.state.skills.length, 1, 'no duplicate registration')
  await off.dispose()
})

cordisTest('real Cordis: presets activate when the optional provider arrives and unregister when it leaves', async () => {
  const { root, state } = makeHost()
  const service = makePresetService()
  const fiber = loadPlugin(root, {})
  await withTimeout(fiber, 2000, 'base plugin before provider')
  assert.equal(fiber.state, 2)
  assert.equal(service.live.size, 0)

  const provider = root.plugin({ name: 'late-agent-presets', apply(ctx) { ctx.provide('agentPresets', service) } })
  await withTimeout(provider, 2000, 'late provider')
  await waitFor(() => service.live.size === 24, { label: '24 presets after late provider' })
  assert.equal(state.tools.length, 9)
  const expected = ROLE_NAMES.length
  assert.equal(expected, 19)
  assert.ok(service.live.has(presetIdFor('outlineArchitect', { network: false })))
  assert.ok(service.live.has(presetIdFor('factResearcher', { network: true })))

  // Removing the provider tears down the conditional child fiber, which runs
  // its registered disposer and removes every preset from the registry.
  await withTimeout(provider.dispose(), 3000, 'provider disposal with child cleanup')
  await waitFor(() => service.live.size === 0, { label: 'preset cleanup after provider removal' })
  assert.equal(service.removed.length, 24)
  assert.equal(fiber.state, 2, 'base plugin stays active when only optional provider is removed')
  assert.equal(root.get('agentPresets'), undefined)
  await withTimeout(fiber.dispose(), 3000, 'base plugin disposal')
})

cordisTest('real Cordis: parent apply returns before a role resolve that waits for the parent fiber (no self-lock)', async () => {
  const { root, state } = makeHost()
  const live = new Map()
  const resolved = []
  let parentFiber = null
  const service = {
    register(def) {
      live.set(def.id, def)
      return () => live.delete(def.id)
    },
    // Mirrors the host registry's diagnostic wait on the Host Loader, which
    // cannot finish while it is waiting for this plugin row's apply to return.
    async resolve(id) {
      await parentFiber
      resolved.push(id)
      return { id, broken: null }
    },
  }
  const provider = root.plugin({ name: 'ready-agent-presets', apply(ctx) { ctx.provide('agentPresets', service) } })
  await provider

  parentFiber = loadPlugin(root, {})
  await withTimeout(parentFiber, 2000, 'plugin activation while role resolve waits on parent fiber')
  assert.equal(parentFiber.state, 2)
  assert.equal(state.tools.length, 9)
  await waitFor(() => resolved.length === 24 && live.size === 24, { label: 'role presets resolved after parent became active' })
  assert.equal(resolved.length, 24)

  await withTimeout(parentFiber.dispose(), 3000, 'parent plugin disposal')
  await waitFor(() => live.size === 0, { label: 'preset cleanup on parent disposal' })
  assert.equal(live.size, 0)
  await provider.dispose()
})

cordisTest('real Cordis: absent approval and workingDirectory services yield stable plugin errors', async () => {
  const { root, state } = makeHost()
  let approvalOutcome
  let adapterCode = null
  let rawApprovalThrew = false
  const probe = root.plugin({
    name: 'di-probe',
    inject: ['tools'],
    async apply(ctx) {
      try { void ctx.approval } catch { rawApprovalThrew = true }
      approvalOutcome = await requestHostApproval(ctx, { agent: { id: 'lead-di-test' }, signal: new AbortController().signal })
      try { new HostAgentAdapter(ctx).resolveSubagents() } catch (error) { adapterCode = error.code }
      const config = normalizeConfig({ hostApproval: false, hostRolePresets: false })
      await registerTools(ctx, { config, adapter: { run: async () => { throw new Error('adapter must not run without a working directory') } } })
    },
  })
  await withTimeout(probe, 2000, 'DI probe plugin')
  assert.equal(rawApprovalThrew, true, 'the probe must reproduce Cordis raw-service access denial')
  assert.equal(approvalOutcome, 'unavailable')
  assert.equal(adapterCode, 'SUBAGENTS_UNAVAILABLE')
  const start = state.tools.find((t) => t.name === 'pw_start')
  assert.ok(start)
  const result = await start.execute(START_ARGS, { agent: { id: 'lead-di-test' }, signal: new AbortController().signal })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'WORKDIR_UNAVAILABLE', 'missing workingDirectory must not become INTERNAL_ERROR')
  await probe.dispose()
})
