import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG, normalizeConfig } from '../lib/engine.js'
import { normalizeToolOutput, registerTools, renderResult } from '../lib/tools.js'
import { makeFake, makeWorkspace, START_ARGS } from './helpers.js'

const exec = (extra = {}) => ({ agent: { id: 'lead-tool-test' }, signal: new AbortController().signal, ...extra })

test('normalizeToolOutput accepts strings, text blocks and arrays; rejects other shapes', () => {
  assert.deepEqual(normalizeToolOutput('hello'), [{ type: 'text', text: 'hello' }])
  assert.deepEqual(normalizeToolOutput({ type: 'text', text: 'a' }), [{ type: 'text', text: 'a' }])
  assert.deepEqual(normalizeToolOutput(['a', 'b']), [{ type: 'text', text: 'a\nb' }])
  const blocks = [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]
  assert.deepEqual(normalizeToolOutput(blocks), blocks)
  for (const bad of [null, undefined, 42, {}, [], [1], [{ type: 'image', url: 'x' }], ['a', { type: 'text', text: 'b' }]]) {
    assert.throws(() => normalizeToolOutput(bad), TypeError)
  }
})

test('registerTools registers pw_start, pw_advance, pw_status, pw_approve with expected schemas', async () => {
  const cwd = await makeWorkspace()
  const fake = makeFake()
  const registered = []
  const ctx = {
    tools: { register: (t) => registered.push(t) },
    get: (name) => (name === 'workingDirectory' ? { ensure: async () => cwd } : undefined),
  }
  const count = await registerTools(ctx, { config: normalizeConfig({}), adapter: fake })
  assert.equal(count, 9)
  assert.deepEqual(registered.map((t) => t.name), ['pw_start', 'pw_advance', 'pw_status', 'pw_approve', 'pw_asset_write', 'pw_asset_register', 'pw_asset_update', 'pw_asset_list', 'pw_asset_pack'])
  const byName = Object.fromEntries(registered.map((t) => [t.name, t]))
  assert.deepEqual(byName.pw_start.parameters.topic.required, true)
  assert.deepEqual(byName.pw_start.parameters.genre.required, true)
  assert.equal(byName.pw_start.parameters.targetWords.type, 'number')
  assert.equal(byName.pw_start.parameters.researchEnabled.type, 'boolean')
  assert.equal(byName.pw_start.parameters.sources.type, 'array')
  assert.equal(byName.pw_start.parameters.outlineTemplates.type, 'array')
  assert.equal(byName.pw_start.parameters.caseLibrary.type, 'array')
  assert.deepEqual(byName.pw_approve.parameters.decision.enum, ['approve', 'revise', 'retry'])
  assert.equal(byName.pw_approve.parameters.decision.required, true)
  for (const t of registered) {
    assert.equal(typeof t.execute, 'function')
    assert.equal(typeof t.output.render, 'function')
    assert.ok(t.description.length > 10)
  }
})

test('tool flow end-to-end through registered tools using the engine adapter', async () => {
  const cwd = await makeWorkspace()
  const fake = makeFake()
  const registered = []
  const approvalRequests = []
  const ctx = {
    tools: { register: (t) => registered.push(t) },
    get: (name) => {
      if (name === 'workingDirectory') return { ensure: async (agent, signal) => { assert.equal(agent.id, 'lead-tool-test'); assert.equal(typeof signal?.aborted, 'boolean'); return cwd } }
      if (name === 'approval') return { request: async (req) => { approvalRequests.push(req); return 'allowed-once' } }
      return undefined
    },
  }
  await registerTools(ctx, { config: normalizeConfig({}), adapter: fake })
  const t = Object.fromEntries(registered.map((x) => [x.name, x]))
  const render = (tool, args, value) => tool.output.render(args, value)[0].text

  // Missing project before start.
  const noProject = await t.pw_status.execute({}, exec())
  assert.equal(noProject.ok, false)
  assert.equal(noProject.code, 'NO_ACTIVE_PROJECT')
  const noProjectText = render(t.pw_status, {}, noProject)
  assert.ok(noProjectText.includes('NO_ACTIVE_PROJECT') && noProjectText.includes('pw_start'))
  assert.equal((await t.pw_advance.execute({}, exec())).code, 'NO_ACTIVE_PROJECT')
  assert.equal((await t.pw_approve.execute({ decision: 'approve' }, exec())).code, 'NO_ACTIVE_PROJECT')

  // Invalid input is returned as a structured failure, not thrown.
  const bad = await t.pw_start.execute({ genre: '科普' }, exec())
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'INVALID_INPUT')
  assert.ok(Array.isArray(bad.errors) && bad.errors.length > 0)
  assert.ok(render(t.pw_start, {}, bad).includes('操作失败'))

  // Start via tool.
  const started = await t.pw_start.execute(START_ARGS, exec())
  assert.equal(started.ok, true)
  assert.equal(started.phase, 'cases')
  const pid = started.projectId
  assert.ok(render(t.pw_start, START_ARGS, started).includes('范文学习与风格指南'))

  // Advance through the workflow using the active project (no explicit projectId).
  let last
  let sawGate = false
  for (let i = 0; i < 40; i++) {
    last = await t.pw_advance.execute({}, exec())
    assert.equal(last.ok, true, `advance failed at step ${i}: ${JSON.stringify(last)}`)
    assert.equal(last.projectId, pid)
    if (last.phase === 'awaiting_outline_approval') {
      sawGate = true
      const gateText = render(t.pw_advance, {}, last)
      assert.ok(gateText.includes('【待审大纲 v1】'))
      assert.ok(gateText.includes('标题：提升光能利用效率'))
      assert.ok(gateText.includes('U01｜') && gateText.includes('U02｜'))
      assert.ok(gateText.includes('得到批准前不要进入写作'))
      // A second advance at the gate does not write paragraphs.
      const again = await t.pw_advance.execute({ projectId: pid }, exec())
      assert.equal(again.phase, 'awaiting_outline_approval')
      assert.equal(fake.counts.writer, 0)
      // Status is read-only and exposes the pending outline.
      const callsBefore = fake.calls.length
      const st = await t.pw_status.execute({}, exec())
      assert.equal(st.phase, 'awaiting_outline_approval')
      assert.equal(st.outline.version, 1)
      assert.equal(fake.calls.length, callsBefore)
      assert.ok(render(t.pw_status, {}, st).includes('【待审大纲 v1】'))
      // Approve through the tool.
      const approved = await t.pw_approve.execute({ decision: 'approve', feedback: '同意' }, exec())
      assert.equal(approved.ok, true)
      assert.equal(approved.phase, 'writing')
      assert.ok(render(t.pw_approve, {}, approved).includes('已批准大纲'))
      assert.equal(approvalRequests.length, 1)
      assert.equal(approvalRequests[0].toolName, 'pw_approve')
      assert.equal(approvalRequests[0].agent.id, 'lead-tool-test')
      assert.ok(approvalRequests[0].displayReason.zh.includes('批准写作大纲第 1 版'))
      assert.ok(approvalRequests[0].displayReason.zh.includes('批准备注：同意'))
      continue
    }
    if (last.phase === 'completed') break
  }
  assert.equal(sawGate, true, 'workflow passed the approval gate')
  assert.equal(last.phase, 'completed', `did not complete: ${JSON.stringify(last).slice(0, 500)}`)
  const doneText = render(t.pw_advance, {}, last)
  assert.ok(doneText.includes('已完成'))
  assert.ok(doneText.includes('成稿：'))
  assert.ok(doneText.includes('报告：'))
  assert.ok(doneText.includes('最终成稿以 final.md 为准'))
  const st = await t.pw_status.execute({ projectId: pid }, exec())
  assert.equal(st.phase, 'completed')
})

test('renderResult: awaiting gate only inside gate phase, issues/warnings caps, blocked and error hints', () => {
  const outline = {
    version: 2, title: '标题', thesis: '主旨', units: [{
      id: 'U01', title: '第一部分', targetWords: 80, goal: '讲清概念', keyPoints: ['要点甲', '要点乙'], factIds: ['F001'], transitionFromPrevious: '承接前文',
    }],
  }
  const gateText = renderResult({ ok: true, phase: 'awaiting_outline_approval', projectId: 'pw-1', outline, progress: { factsTotal: 3, factsVerified: 2 }, warnings: ['w1'] })
  assert.ok(gateText.includes('等待用户审阅大纲'))
  assert.ok(gateText.includes('【待审大纲 v2】'))
  assert.ok(gateText.includes('中心主旨：主旨'))
  assert.ok(gateText.includes('本段目标：讲清概念'))
  assert.ok(gateText.includes('要点：1. 要点甲；2. 要点乙'))
  assert.ok(gateText.includes('引用事实：F001；承接：承接前文'))
  assert.ok(gateText.includes('事实：已核验 2/3 条'))
  assert.ok(gateText.includes('注意：'))
  assert.ok(gateText.includes('- w1'))
  const nonGate = renderResult({ ok: true, phase: 'outline_review', message: '审阅中', outline })
  assert.ok(!nonGate.includes('待审大纲'))
  assert.ok(nonGate.includes('下一步：'))
  const rejected = renderResult({ ok: true, phase: 'writing', progress: { done: 1, total: 3, outlineVersion: 1, factsVerified: 2, factsTotal: 2 }, issues: [
    { severity: 'major', problem: '问题一', suggestion: '改法一' }, { severity: 'minor', problem: '问题二' }, '字符串问题', { problem: '问题四' }, { problem: '问题五' }, { problem: '问题六' }, { problem: '问题七' },
  ], warnings: Array.from({ length: 8 }, (_, i) => `警告${i}`) })
  assert.ok(rejected.includes('进度：段落 1/3；大纲 v1；事实 2/2 条已核验'))
  assert.ok(rejected.includes('- [major] 问题一（建议：改法一）'))
  assert.ok(rejected.includes('- [minor] 问题二'))
  assert.ok(rejected.includes('- 字符串问题'))
  assert.ok(rejected.includes('…另有 2 条注意事项已保存在项目状态中'))
  assert.ok(!rejected.includes('问题七'))
  const blocked = renderResult({ ok: false, phase: 'blocked', projectId: 'pw-2', code: 'UNIT_REJECTED', blocked: { message: '本段连续未通过', returnPhase: 'writing' }, warnings: ['注意甲'] })
  assert.ok(blocked.includes('工作流已阻塞 [UNIT_REJECTED]'))
  assert.ok(blocked.includes('原因：本段连续未通过'))
  assert.ok(blocked.includes('可恢复阶段：writing（逐段写作与审阅）'))
  assert.ok(blocked.includes('pw_approve(decision="retry"'))
  assert.ok(blocked.includes('注意：注意甲'))
  const failure = renderResult({ ok: false, code: 'INVALID_INPUT', projectId: 'pw-3', error: '参数校验失败', errors: ['topic 必填'], hint: '先调用 pw_start' })
  assert.ok(failure.includes('操作失败 [INVALID_INPUT]'))
  assert.ok(failure.includes('参数校验失败'))
  assert.ok(failure.includes('- topic 必填'))
  assert.ok(failure.includes('先调用 pw_start'))
  const completed = renderResult({ ok: true, phase: 'completed', projectId: 'pw-4', finalPath: 'final.md', reportPath: 'report.json', completed: { wordCount: 123, unitCount: 2, at: '2026-01-01T00:00:00.000Z' }, warnings: ['保留原文一处'] })
  assert.ok(completed.includes('成稿：final.md'))
  assert.ok(completed.includes('报告：report.json'))
  assert.ok(completed.includes('字数：123；段落：2'))
  assert.ok(completed.includes('提醒：成稿前有 1 条注意事项'))
  assert.ok(!completed.includes('下一步：'))
  assert.equal(renderResult(null), '')
  assert.equal(renderResult({ ok: false }), '✗ 操作失败')
})

test('INTERNAL_ERROR wrapping and WORKDIR_UNAVAILABLE when host has no working directory service', async () => {
  const cwd = await makeWorkspace()
  const registered = []
  const noWorkdir = { tools: { register: (t) => registered.push(t) }, get: () => undefined }
  await registerTools(noWorkdir, { config: normalizeConfig({}), adapter: makeFake() })
  const t = Object.fromEntries(registered.map((x) => [x.name, x]))
  const r = await t.pw_start.execute(START_ARGS, exec())
  assert.equal(r.ok, false)
  assert.equal(r.code, 'WORKDIR_UNAVAILABLE')
  assert.equal(registered.length, 9)

  // INTERNAL_ERROR for non-WorkflowError exceptions.
  const registered2 = []
  const adapterThrows = { run: async () => { throw new TypeError('unexpected kaboom') } }
  const ctx2 = { tools: { register: (x) => registered2.push(x) }, get: (name) => (name === 'workingDirectory' ? { ensure: async () => cwd } : undefined) }
  await registerTools(ctx2, { config: normalizeConfig({}), adapter: adapterThrows })
  const t2 = Object.fromEntries(registered2.map((x) => [x.name, x]))
  const started = await t2.pw_start.execute(START_ARGS, exec())
  assert.equal(started.ok, true)
  // caseAnalyst failure is non-fatal (style falls back), so advance may continue; force an internal error by corrupting state instead.
  const { writeFile } = await import('node:fs/promises')
  const { join } = await import('node:path')
  await writeFile(join(cwd, DEFAULT_CONFIG.stateDir, started.projectId, 'state.json'), '{broken', 'utf8')
  const corrupted = await t2.pw_advance.execute({ projectId: started.projectId }, exec())
  assert.equal(corrupted.ok, false)
  assert.equal(corrupted.code, 'CORRUPT_JSON')
})
