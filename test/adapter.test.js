import test from 'node:test'
import assert from 'node:assert/strict'
import { HostAgentAdapter } from '../lib/adapter.js'
import { WorkflowError } from '../lib/util.js'

const signal = new AbortController().signal

function makeService(impl) {
  const calls = []
  const service = {
    calls,
    async startActivation(args) {
      calls.push(args)
      return await impl(args)
    },
  }
  return service
}

const base = {
  role: 'writer', label: 'pw-writer-U01-a1', prompt: '写第一段', schema: { type: 'object' }, signal,
  parent: { id: 'lead' }, cwd: 'C:/workspace', config: { subagentProvider: 'spawn' },
}

function adapterWith(service) {
  return new HostAgentAdapter({ get: (name) => (name === 'subagents' ? service : undefined) })
}

test('missing subagents service or startActivation → SUBAGENTS_UNAVAILABLE', async () => {
  await assert.rejects(new HostAgentAdapter({ get: () => undefined }).run(base), (e) => e instanceof WorkflowError && e.code === 'SUBAGENTS_UNAVAILABLE')
  await assert.rejects(new HostAgentAdapter({}).run(base), (e) => e.code === 'SUBAGENTS_UNAVAILABLE')
  await assert.rejects(new HostAgentAdapter({ subagents: {} }).run(base), (e) => e.code === 'SUBAGENTS_UNAVAILABLE')
})

test('pre-aborted signal never starts a subagent', async () => {
  const ac = new AbortController()
  ac.abort()
  const service = makeService(async () => { throw new Error('must not be called') })
  await assert.rejects(adapterWith(service).run({ ...base, signal: ac.signal }), (e) => e.code === 'ABORTED')
  assert.equal(service.calls.length, 0)
})

test('successful activation passes provider, prompt blocks, schema, caller delivery and disposes', async () => {
  let disposed = 0
  const service = makeService(async (args) => ({
    result: Promise.resolve({ structured: { text: 'ok' }, stopReason: 'completed' }),
    dispose: async () => { disposed += 1 },
  }))
  const out = await adapterWith(service).run(base)
  assert.deepEqual(out, { structured: { text: 'ok' }, stopReason: 'completed' })
  assert.equal(disposed, 1)
  assert.equal(service.calls.length, 1)
  const args = service.calls[0]
  assert.equal(args.provider, 'spawn')
  assert.equal(args.label, 'pw-writer-U01-a1')
  assert.deepEqual(args.prompt, [{ type: 'text', text: '写第一段' }])
  assert.deepEqual(args.outputSchema, { type: 'object' })
  assert.equal(args.delivery, 'caller')
  assert.equal(args.parent, base.parent)
  assert.equal(args.cwd, 'C:/workspace')
  assert.equal(args.signal, signal)
})

test('provider override is honored', async () => {
  const service = makeService(async () => ({ result: Promise.resolve({ structured: { ok: true }, stopReason: 'completed' }) }))
  await adapterWith(service).run({ ...base, config: { subagentProvider: 'fork' } })
  assert.equal(service.calls[0].provider, 'fork')
})

test('dispose failure does not mask a successful result', async () => {
  const service = makeService(async () => ({
    result: Promise.resolve({ structured: { ok: true }, stopReason: 'completed' }),
    dispose: async () => { throw new Error('dispose failed') },
  }))
  assert.deepEqual((await adapterWith(service).run(base)).structured, { ok: true })
})

test('missing/undefined structured output → OUTPUT_INVALID and still disposes', async () => {
  for (const result of [{ stopReason: 'completed' }, { structured: null, stopReason: 'completed' }]) {
    let disposed = 0
    const service = makeService(async () => ({ result: Promise.resolve(result), dispose: async () => { disposed += 1 } }))
    await assert.rejects(adapterWith(service).run(base), (e) => e.code === 'OUTPUT_INVALID' && e.message.includes('未返回结构化结果'))
    assert.equal(disposed, 1)
  }
})

test('non-completed stop reasons → SUBAGENT_FAILED with diagnostics', async () => {
  for (const stopReason of ['max-tokens', 'refusal', 'error']) {
    let disposed = 0
    const service = makeService(async () => ({
      result: Promise.resolve({ structured: { ok: true }, stopReason, diagnostic: 'detail-xyz' }),
      dispose: async () => { disposed += 1 },
    }))
    await assert.rejects(adapterWith(service).run(base), (e) => e.code === 'SUBAGENT_FAILED' && e.message.includes(`stopReason=${stopReason}`) && e.message.includes('detail-xyz'))
    assert.equal(disposed, 1)
  }
})

test('stopReason completed with structured value is accepted even when undefined default', async () => {
  const service = makeService(async () => ({ result: Promise.resolve({ structured: 0, stopReason: 'completed' }) }))
  const out = await adapterWith(service).run(base)
  assert.equal(out.structured, 0)
  assert.equal(out.stopReason, 'completed')
  const noReason = makeService(async () => ({ result: Promise.resolve({ structured: { a: 1 } }) }))
  assert.deepEqual(await adapterWith(noReason).run(base), { structured: { a: 1 }, stopReason: 'completed' })
})

test('startup errors map to SUBAGENT_CONFIG or SUBAGENT_FAILED, abort maps to ABORTED', async () => {
  const configErr = makeService(async () => { throw new Error('provider "nope" is not supported') })
  await assert.rejects(adapterWith(configErr).run(base), (e) => e.code === 'SUBAGENT_CONFIG' && e.message.includes('provider=nope') === false && e.message.includes('nope'))
  const fail = makeService(async () => { throw new Error('spawn exploded') })
  await assert.rejects(adapterWith(fail).run(base), (e) => e.code === 'SUBAGENT_FAILED' && e.message.includes('启动失败') && e.message.includes('spawn exploded'))
  const abortErr = makeService(async () => { const err = new Error('aborted'); err.name = 'AbortError'; throw err })
  await assert.rejects(adapterWith(abortErr).run(base), (e) => e.code === 'ABORTED')
})

test('runtime errors map to SUBAGENT_FAILED; aborted stopReason or abort during run maps to ABORTED; disposes', async () => {
  let disposed = 0
  const runtimeFail = makeService(async () => ({
    result: Promise.reject(new Error('model crashed')),
    dispose: async () => { disposed += 1 },
  }))
  await assert.rejects(adapterWith(runtimeFail).run(base), (e) => e.code === 'SUBAGENT_FAILED' && e.message.includes('运行失败') && e.message.includes('model crashed'))
  assert.equal(disposed, 1)

  const abortedStop = makeService(async () => ({
    result: Promise.resolve({ structured: { ok: true }, stopReason: 'aborted' }),
    dispose: async () => { disposed += 1 },
  }))
  await assert.rejects(adapterWith(abortedStop).run(base), (e) => e.code === 'ABORTED')
  assert.equal(disposed, 2)

  const ac = new AbortController()
  const midAbort = makeService(async () => {
    ac.abort()
    return { result: Promise.resolve({ structured: { ok: true }, stopReason: 'completed' }), dispose: async () => { disposed += 1 } }
  })
  await assert.rejects(adapterWith(midAbort).run({ ...base, signal: ac.signal }), (e) => e.code === 'ABORTED')
  assert.equal(disposed, 3)
})

test('abort during run rejects promptly with ABORTED even if the child never settles', async () => {
  let disposed = 0
  const ac = new AbortController()
  const service = makeService(async () => ({
    result: new Promise(() => {}),
    dispose: async () => { disposed += 1 },
  }))
  const running = adapterWith(service).run({ ...base, signal: ac.signal })
  await new Promise((resolve) => setTimeout(resolve, 5))
  ac.abort()
  await assert.rejects(running, (e) => e.code === 'ABORTED')
  assert.equal(disposed, 1)
})
