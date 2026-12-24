import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DEFAULT_CONFIG, ProgressiveWritingEngine, normalizeConfig, normalizeStateDir,
} from '../lib/engine.js'
import { makeWorkspace, makeFake, START_ARGS, baseOutline, approveReview, U01_TEXT, U02_TEXT, SOURCE_TEXT } from './helpers.js'

const PARENT = { id: 'lead-test' }
const signal = new AbortController().signal

async function engineFor(overrides = {}, config = {}, extra = {}) {
  const cwd = await makeWorkspace()
  const fake = makeFake(overrides)
  const engine = new ProgressiveWritingEngine({ cwd, adapter: fake, config: { dynamicWindow: { enabled: false }, ...config }, ...extra })
  const started = await engine.start({ ...START_ARGS, ...(extra.startArgs ?? {}) }, { parent: PARENT, signal })
  return { cwd, fake, engine, projectId: started.projectId, started }
}

async function advanceUntil(engine, projectId, stopPhases, limit = 80) {
  const seen = []
  for (let i = 0; i < limit; i++) {
    const r = await engine.advance(projectId, { parent: PARENT, signal })
    seen.push(r)
    if (stopPhases.includes(r.phase)) return { result: r, seen }
  }
  throw new Error(`advanceUntil did not reach ${stopPhases.join('/')} within ${limit} steps; last=${seen.at(-1)?.phase}`)
}

test('config normalization and stateDir safety', () => {
  assert.equal(DEFAULT_CONFIG.stateDir, '.progressive-writing')
  assert.equal(DEFAULT_CONFIG.subagentProvider, 'spawn')
  assert.equal(DEFAULT_CONFIG.requireOutlineApproval, true)
  assert.equal(DEFAULT_CONFIG.maxParallel, 2)
  assert.equal(normalizeStateDir(undefined), '.progressive-writing')
  assert.equal(normalizeStateDir('./custom/state/'), 'custom/state')
  for (const bad of ['../x', '/abs', 'C:/abs', 'a/../b', 'a\0b', '   ']) {
    assert.throws(() => normalizeStateDir(bad), (e) => e.code === 'INVALID_CONFIG', `should reject stateDir ${JSON.stringify(bad)}`)
  }
  assert.throws(() => normalizeConfig({ maxParallel: 9 }), (e) => e.code === 'INVALID_CONFIG')
  assert.throws(() => normalizeConfig({ maxParallel: 1.5 }), (e) => e.code === 'INVALID_CONFIG')
  assert.throws(() => normalizeConfig({ requireOutlineApproval: 'yes' }), (e) => e.code === 'INVALID_CONFIG')
  assert.throws(() => normalizeConfig({ unknownKey: 1 }), (e) => e.code === 'INVALID_CONFIG')
  const c = normalizeConfig({ maxParallel: 2, requireOutlineApproval: false, stateDir: './out' })
  assert.equal(c.maxParallel, 2)
  assert.equal(c.requireOutlineApproval, false)
  assert.equal(c.stateDir, 'out')
})

test('start input validation: missing topic, path traversal, unsupported extension', async () => {
  const cwd = await makeWorkspace()
  const engine = new ProgressiveWritingEngine({ cwd, adapter: makeFake() })
  await assert.rejects(engine.start({ genre: '科普' }, { parent: PARENT, signal }), (e) => e.code === 'INVALID_INPUT' && e.details.errors.some((x) => x.includes('topic')))
  await assert.rejects(engine.start({ ...START_ARGS, targetWords: -5 }, { parent: PARENT, signal }), (e) => e.code === 'INVALID_INPUT' && e.details.errors.some((x) => x.includes('targetWords')))
  await assert.rejects(engine.start({ ...START_ARGS, sources: ['../outside.txt'] }, { parent: PARENT, signal }), (e) => e.code === 'INVALID_INPUT' && e.message.includes('工作区内'))
  await writeFile(join(cwd, 'materials', 'paper.pdf'), 'not really a pdf', 'utf8')
  await assert.rejects(engine.start({ ...START_ARGS, sources: ['materials/paper.pdf'] }, { parent: PARENT, signal }), (e) => e.code === 'INVALID_INPUT' && e.message.includes('文件类型不受支持'))
  await assert.rejects(engine.start({ ...START_ARGS, sources: ['materials/missing.txt'] }, { parent: PARENT, signal }), (e) => e.code === 'INVALID_INPUT' && e.message.includes('不存在'))
})

test('happy path: case study → verified facts → draft → dual review → approval gate → paragraphs → consistency → guarded polish → completed', async () => {
  const { cwd, fake, engine, projectId, started } = await engineFor()
  assert.equal(started.ok, true)
  assert.equal(started.phase, 'cases')

  const r1 = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(r1.phase, 'facts')
  assert.equal(fake.counts.caseAnalyst, 1)
  const casePrompt = fake.callsOf('caseAnalyst')[0].prompt
  assert.ok(casePrompt.includes('先给结论，再用数据支撑'))
  assert.ok(casePrompt.includes('范文'))

  const r2 = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(r2.phase, 'outline_draft')
  assert.equal(r2.progress.factsTotal, 2)
  assert.equal(r2.progress.factsVerified, 2)
  assert.equal(fake.counts.factExtractor, 1)
  assert.equal(fake.counts.factVerifier, 1)
  assert.equal(fake.counts.factResearcher, 0, 'researchEnabled=false must skip web research role')
  const factsJson = JSON.parse(await readFile(join(engine.projectDir(projectId), 'facts.json'), 'utf8'))
  assert.deepEqual(factsJson.facts.map((f) => [f.id, f.status, f.sourceRef]), [['F001', 'verified', 'materials/source.txt'], ['F002', 'verified', 'materials/source.txt']])
  assert.ok(fake.callsOf('factVerifier')[0].prompt.includes(SOURCE_TEXT))
  assert.notEqual(fake.callsOf('factExtractor')[0].prompt, fake.callsOf('factVerifier')[0].prompt, 'extractor and verifier are separate subagent invocations')

  const r3 = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(r3.phase, 'outline_review')
  assert.equal(r3.outline, undefined, 'outline is only returned to the user at the approval gate')
  assert.deepEqual(r3.title, '提升光能利用效率')
  assert.equal(fake.counts.outlineArchitect, 1)

  const r4 = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(r4.phase, 'awaiting_outline_approval')
  assert.equal(r4.outline.title, '提升光能利用效率')
  assert.equal(r4.outline.version, 1)
  assert.equal(r4.outline.units.length, 2)
  assert.equal(r4.outline.units.reduce((n, u) => n + u.targetWords, 0), 120)
  assert.ok(r4.outline.units.every((u) => u.targetWords === 60))
  assert.equal(fake.counts.outlineReviewerStructure, 1)
  assert.equal(fake.counts.outlineReviewerReadability, 0, 'short outlines use one combined structure+readability reviewer')
  const combinedOutlinePrompt = fake.callsOf('outlineReviewerStructure')[0].prompt
  assert.ok(combinedOutlinePrompt.includes('结构与可读性审阅员'))
  assert.ok(combinedOutlinePrompt.includes('读者理解与可写性'))
  assert.equal(fake.counts.writer, 0, 'no writing before approval')

  const callsBefore = fake.calls.length
  const again = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(again.phase, 'awaiting_outline_approval')
  assert.equal(fake.calls.length, callsBefore, 'advance at the gate is idempotent and spawns no subagents')

  const status = await engine.status(projectId)
  assert.equal(status.phase, 'awaiting_outline_approval')
  assert.equal(status.outline.version, 1)

  await assert.rejects(engine.approve(projectId, { decision: 'revise' }, { parent: PARENT, signal }), (e) => e.code === 'FEEDBACK_REQUIRED')
  await assert.rejects(engine.approve(projectId, { decision: 'bogus' }, { parent: PARENT, signal }), (e) => e.code === 'INVALID_DECISION')
  const approved = await engine.approve(projectId, { decision: 'approve', feedback: '同意' }, { parent: PARENT, signal })
  assert.equal(approved.phase, 'writing')
  assert.equal(approved.action, 'approved')

  const { result: done, seen } = await advanceUntil(engine, projectId, ['completed', 'blocked'])
  assert.equal(done.phase, 'completed', `unexpected block: ${JSON.stringify(done.blocked)}`)
  assert.equal(done.ok, true)
  assert.equal(done.action, 'completed')

  // Per-unit writing inputs: theme, unit goal, previous ending summary, verified fact table.
  const writers = fake.callsOf('writer')
  assert.equal(writers.length, 2)
  const first = writers[0].prompt
  assert.ok(first.includes('光合作用效率'), 'theme present')
  assert.ok(first.includes('解释光合作用并把能量转化效率约为3%的事实讲清楚'), 'unit goal present')
  assert.ok(first.includes('本段是第一段，没有上一段'))
  assert.ok(first.includes('典型作物的光合作用能量转化效率约为3%。'), 'verified fact table present')
  assert.ok(first.includes('语言平实，避免夸张'), 'user style requirements present')
  const second = writers[1].prompt
  assert.ok(second.includes('本段说明光合作用的能量转化效率约为3%。'), 'previous paragraph ending summary present')
  assert.ok(second.includes('说明提升效率的现实价值，并提醒关注成本与推广条件'), 'second unit goal present')
  assert.ok(second.includes('典型作物的光合作用能量转化效率约为3%，提升效率既有空间也有现实价值。'), 'global thesis present')
  assert.ok(second.includes('某田间试验中实验组产量提高12%。'), 'second verified fact present')
  // Legacy sequential mode still runs an independent reviewer after each paragraph.
  assert.equal(fake.counts.unitReviewer, 2)
  assert.ok(fake.callsOf('unitReviewer')[0].prompt.includes(U01_TEXT))
  assert.equal(fake.counts.consistencyReviewerFact, 0, 'short articles use one combined consistency reviewer')
  assert.equal(fake.counts.consistencyReviewerStructure, 1)
  assert.equal(fake.counts.consistencyReviewerTerminology, 0)
  const combinedConsistencyPrompt = fake.callsOf('consistencyReviewerStructure')[0].prompt
  assert.ok(combinedConsistencyPrompt.includes(U01_TEXT) && combinedConsistencyPrompt.includes(U02_TEXT), 'consistency reviewer sees the full draft')
  assert.ok(combinedConsistencyPrompt.includes('不能新增、删除、合并、拆分或重排段落'), 'structure reviewer is told the executor only allows in-place paragraph revisions')
  assert.ok(combinedConsistencyPrompt.includes('事实、数字与证据') && combinedConsistencyPrompt.includes('术语、语法与格式'))
  assert.ok(fake.callsOf('finalSmoother')[0].prompt.includes('整批替换会同进同退'), 'final smoother is told replacements are accepted or withheld as one batch')
  // Polish: every paragraph runs the mechanical + independent fidelity guard.
  assert.equal(fake.counts.polisher, 2)
  assert.equal(fake.counts.fidelityGuard, 3, 'two paragraph polishes plus one final smoothing replacement')
  assert.equal(fake.counts.finalSmoother, 1)

  const finalMd = await readFile(join(engine.projectDir(projectId), 'final.md'), 'utf8')
  assert.ok(finalMd.startsWith('# 提升光能利用效率\n\n'))
  assert.ok(finalMd.includes('约为3%，这提醒我们提升效率仍有空间，这一点值得重视。'), 'polished first paragraph is delivered')
  assert.ok(finalMd.includes('由此可见，提高光能利用效率备受关注。'), 'final smoothing replacement is delivered')
  assert.ok(finalMd.includes('也要关注成本与推广条件，这一点值得重视。'), 'polished second paragraph is delivered')
  const rawU01 = JSON.parse(await readFile(join(engine.projectDir(projectId), 'units', 'U01.v1.json'), 'utf8'))
  assert.ok(!rawU01.text.includes('这一点值得重视'), 'raw draft does not contain the polish marker')
  const report = JSON.parse(await readFile(join(engine.projectDir(projectId), 'report.json'), 'utf8'))
  assert.equal(report.unitCount, 2)
  assert.equal(report.wordCount, done.completed.wordCount)
  assert.deepEqual(report.consistency, { rounds: 1, revisions: 0 })
  assert.deepEqual(report.polish, { accepted: 2, keptOriginal: 0 })
  assert.equal(report.smoothing.applied, 1)
  assert.equal(report.smoothing.skipped, 0)
  assert.ok(report.units.every((u) => u.status === 'accepted' && u.finalSource === 'polished'))
  assert.equal(report.units[1].smoothed, true)
  assert.equal(report.facts.verified, 2)
  assert.ok(seen.find((r) => r.phase === 'polish' && r.action === 'consistency_passed'))
  assert.ok(seen.find((r) => r.action === 'polish_accepted'))
  assert.ok(seen.find((r) => r.action === 'final_smooth_done'))
  // completed is idempotent and spawns no new roles
  const after = fake.calls.length
  const repeat = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(repeat.phase, 'completed')
  assert.equal(fake.calls.length, after)
  // no leftover lock file
  await assert.rejects(readFile(join(engine.projectDir(projectId), 'state.lock')), (e) => e.code === 'ENOENT')
})

test('outline review failure triggers revision and re-review before the gate', async () => {
  const revise = {
    verdict: 'revise', summary: '结构需要调整',
    issues: [{ severity: 'major', problem: '第二段与第一段之间缺少承接，观点跳转', suggestion: '在第二段开头说明为何从效率现状转向提升价值' }],
  }
  const revised = baseOutline()
  revised.title = '提升光能利用效率（修订稿）'
  revised.units[1].transitionFromPrevious = '承接上一段：既然效率约为3%，那么提升空间就是下一步要讨论的问题'
  const { fake, engine, projectId } = await engineFor({
    outlineReviewerStructure: [revise, approveReview()],
    outlineReviser: (req) => {
      assert.ok(req.prompt.includes('第二段与第一段之间缺少承接'), 'reviser sees the reviewer issue')
      assert.ok(req.prompt.includes('提升光能利用效率'), 'reviser sees the previous outline')
      return revised
    },
  })
  // cases → facts → draft → first review fails → revise
  const { result: failedReview } = await advanceUntil(engine, projectId, ['outline_revise'])
  assert.equal(failedReview.action, 'outline_needs_revision')
  assert.equal(fake.counts.outlineReviser, 0)
  const rev = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(rev.phase, 'outline_review')
  assert.equal(rev.progress.outlineVersion, 2)
  assert.equal(fake.counts.outlineReviser, 1)
  const gate = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(gate.phase, 'awaiting_outline_approval')
  assert.equal(gate.outline.version, 2)
  assert.equal(gate.outline.revisions, 1)
  assert.equal(gate.outline.title, '提升光能利用效率（修订稿）')
  assert.equal(gate.outline.units[1].transitionFromPrevious, revised.units[1].transitionFromPrevious)
  assert.deepEqual(gate.outline.reviews.map((r) => r.passed), [false, true])
  assert.equal(fake.counts.outlineReviser, 1)
  // Version 1 artifact is kept alongside version 2; both were reviewed.
  const v1 = JSON.parse(await readFile(join(engine.projectDir(projectId), 'outline.v1.json'), 'utf8'))
  const v2 = JSON.parse(await readFile(join(engine.projectDir(projectId), 'outline.v2.json'), 'utf8'))
  assert.equal(v1.title, '提升光能利用效率')
  assert.equal(v2.title, '提升光能利用效率（修订稿）')
  assert.equal(fake.counts.factExtractor, 1, 'facts are not recomputed for outline revisions')
})

test('user requests outline revision: feedback is recorded, revision resets AI budget, re-review and gate happen again', async () => {
  const revised = baseOutline()
  revised.thesis = '效率提升值得讨论，但必须同时说明适用条件。'
  const { fake, engine, projectId } = await engineFor({ outlineReviser: () => revised })
  const { result: gate1 } = await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  assert.ok(gate1.outline)
  const req = await engine.approve(projectId, { decision: 'revise', feedback: '请在中心主旨里补上适用条件' }, { parent: PARENT, signal })
  assert.equal(req.phase, 'outline_revise')
  assert.equal(fake.counts.outlineReviser, 0)
  const rev = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(rev.phase, 'outline_review')
  const reviserPrompt = fake.callsOf('outlineReviser')[0].prompt
  assert.ok(reviserPrompt.includes('请在中心主旨里补上适用条件'))
  assert.equal(fake.counts.outlineReviser, 1)
  const gate2 = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(gate2.phase, 'awaiting_outline_approval')
  assert.equal(gate2.outline.version, 2)
  assert.equal(gate2.outline.thesis, revised.thesis)
  assert.equal(gate2.outline.revisions, 1, 'revision budget counter restarted at user feedback; one revision since then')
  assert.equal(gate2.outline.approval, null, 'revision requires fresh user approval')
  assert.deepEqual(gate2.outline.reviews.map((r) => [r.version, r.passed]), [[1, true], [2, true]], 'review history spans both outline versions')
  assert.equal(fake.counts.writer, 0)
})

test('paragraph rejection: mechanical length gate, previous-attempt feedback, structured-output retry, then acceptance', async () => {
  const shortText = '太短。'
  const missingSummary = {
    text: U01_TEXT, usedFactIds: ['F001'], endingSummary: '', newTerms: [], openIssues: [],
  }
  const { fake, engine, projectId } = await engineFor({
    writer: (req, n) => {
      if (n === 1) return { text: shortText, usedFactIds: [], endingSummary: '太短', newTerms: [], openIssues: [] }
      if (n === 2) return missingSummary
      return { text: U01_TEXT, usedFactIds: ['F001'], endingSummary: '本段说明光合作用效率约为3%。', newTerms: [{ term: '光合作用', definition: '植物把光能转化为化学能的过程。' }], openIssues: [] }
    },
  }, { maxUnitRepairs: 2, maxSubagentRetries: 1 })
  const { result: gate } = await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  assert.ok(gate.outline)
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })

  // Attempt 1: too short → mechanical rejection, reviewer is NOT called on a known-bad candidate.
  const a1 = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(a1.action, 'unit_rejected')
  assert.equal(a1.phase, 'writing')
  assert.equal(a1.issues[0].severity, 'major')
  assert.ok(a1.issues[0].problem.includes('字数'))
  assert.equal(fake.counts.unitReviewer, 0)

  // Attempt 2, first subagent call: missing endingSummary → semantic OUTPUT_INVALID → same-step retry with feedback.
  // Attempt 2, second subagent call: valid → independent unit review passes → accepted.
  const a2 = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(a2.action, 'unit_accepted')
  assert.equal(a2.unitId, 'U01')
  assert.equal(a2.attemptNo, 2)
  assert.equal(a2.progress.done, 1)
  const writers = fake.callsOf('writer')
  assert.equal(writers.length, 3)
  assert.ok(writers[0].label.endsWith('U01-a1'))
  assert.ok(writers[1].label.endsWith('U01-a2'))
  assert.equal(writers[2].label, writers[1].label)
  assert.ok(writers[1].prompt.includes('上一次撰写未被接受'))
  assert.ok(writers[1].prompt.includes(shortText))
  assert.ok(writers[2].prompt.includes('上一次输出未通过自动校验'))
  assert.ok(writers[2].prompt.includes('endingSummary'))
  assert.equal(fake.counts.unitReviewer, 1)

  const state = JSON.parse(await readFile(join(engine.projectDir(projectId), 'state.json'), 'utf8'))
  assert.equal(state.writing.units.U01.status, 'accepted')
  assert.equal(state.writing.units.U01.attempts, 2)
  assert.equal(state.writing.units.U01.version, 1)
  assert.equal(state.writing.endingSummary, '本段说明光合作用效率约为3%。')
  assert.equal(state.writing.units.U02.status, 'pending')
  const log = await readFile(join(engine.projectDir(projectId), 'run-log.jsonl'), 'utf8')
  assert.ok(log.includes('subagent_retry'))
  assert.ok(log.includes('unit_rejected'))
  assert.ok(log.includes('unit_accepted'))
})

test('unit review rejection exhausts repair budget → blocked UNIT_REJECTED → approve retry resumes writing with reset budget', async () => {
  let recover = false
  const badReview = { verdict: 'revise', summary: '要点未覆盖', issues: [{ severity: 'major', problem: '漏掉了本段要点“典型作物效率约为3%”', suggestion: '补上该要点并保留数据口径' }] }
  const { fake, engine, projectId } = await engineFor({
    unitReviewer: (req, n, f) => (f.recover ? approveReview() : badReview),
  }, { maxUnitRepairs: 1 })
  const { result: gate } = await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  assert.ok(gate.outline)
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })

  const first = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(first.action, 'unit_rejected')
  assert.equal(first.failures, 1)
  const blocked = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.phase, 'blocked')
  assert.equal(blocked.code, 'UNIT_REJECTED')
  assert.equal(blocked.blocked.returnPhase, 'writing')
  assert.ok(blocked.blocked.message.includes('漏掉了本段要点'))
  assert.equal(fake.counts.writer, 2)
  // Blocked is terminal for advance: no subagent churn.
  const callsAtBlock = fake.calls.length
  const stillBlocked = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(stillBlocked.phase, 'blocked')
  assert.equal(fake.calls.length, callsAtBlock)
  // The second attempt's feedback is carried into the next writer prompt.
  const retry = await engine.approve(projectId, { decision: 'retry', feedback: '请严格覆盖两个要点' }, { parent: PARENT, signal })
  assert.equal(retry.phase, 'writing')
  fake.recover = true
  const accepted = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(accepted.action, 'unit_accepted')
  assert.equal(accepted.unitId, 'U01')
  assert.equal(accepted.attemptNo, 3)
  assert.equal(fake.counts.unitReviewer, 3)
  const thirdPrompt = fake.callsOf('writer')[2].prompt
  assert.ok(thirdPrompt.includes('漏掉了本段要点'))
  assert.ok(thirdPrompt.includes('请严格覆盖两个要点'), 'retry feedback reaches the writer')
  const state = JSON.parse(await readFile(join(engine.projectDir(projectId), 'state.json'), 'utf8'))
  assert.equal(state.phase, 'writing')
  assert.equal(state.blocked, null)
  assert.equal(state.writing.unitFailures, 0, 'retry resets the repair budget')
  assert.equal(state.writing.units.U01.attempts, 3, 'attempt history keeps counting')
  assert.equal(state.writing.units.U02.status, 'pending')
})

test('consistency review failure → targeted revision → re-review passes → baseline reflects revision → polish completes', async () => {
  const revise = {
    verdict: 'revise', summary: '第一段术语表述需统一',
    issues: [{ severity: 'major', category: 'terminology', unitId: 'U01', quote: '这一过程就是光合作用', problem: '术语定义句式与术语表不一致', suggestion: '把“就是”改为“称为”' }],
  }
  const { fake, engine, projectId } = await engineFor({
    consistencyReviewerStructure: [revise, approveReview()],
  })
  await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })
  const { result: afterRev, seen } = await advanceUntil(engine, projectId, ['completed', 'blocked'])
  assert.equal(afterRev.phase, 'completed', `unexpected block: ${JSON.stringify(afterRev.blocked)}`)
  assert.ok(seen.some((r) => r.action === 'consistency_needs_revision'))
  assert.ok(seen.some((r) => r.action === 'consistency_revised'))
  assert.ok(seen.some((r) => r.action === 'consistency_passed'))

  const dir = engine.projectDir(projectId)
  const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
  assert.equal(state.consistency.rounds, 2)
  assert.equal(state.consistency.revisions, 1)
  assert.equal(state.consistency.passed, true)
  assert.equal(state.writing.units.U01.version, 2, 'consistency revision creates a new paragraph version')
  const reviserCall = fake.callsOf('consistencyReviser')[0]
  assert.ok(reviserCall.prompt.includes('术语定义句式与术语表不一致'))
  assert.ok(reviserCall.prompt.includes('U01'))
  assert.ok(reviserCall.prompt.includes('输出结构只允许按已有段落编号修订正文，不得新增、删除、合并、拆分或重排段落'))
  const baseline = JSON.parse(await readFile(join(dir, 'baseline', 'U01.json'), 'utf8'))
  assert.ok(baseline.text.includes('称为光合作用'))
  assert.ok(!baseline.text.includes('就是光合作用'))
  const finalMd = await readFile(join(dir, 'final.md'), 'utf8')
  assert.ok(finalMd.includes('称为光合作用'))
  assert.ok(finalMd.includes('这一点值得重视。'))
  assert.ok(!finalMd.includes('就是光合作用'))
  const report = JSON.parse(await readFile(join(dir, 'report.json'), 'utf8'))
  assert.deepEqual(report.consistency, { rounds: 2, revisions: 1 })
  assert.equal(report.polish.keptOriginal, 0)
  assert.equal(fake.counts.consistencyReviewerStructure, 2)
  assert.equal(fake.counts.consistencyReviewerFact, 0)
  assert.equal(fake.counts.consistencyReviewerTerminology, 0)
  // Polish receives the revised baseline text, not the original draft.
  const polisherU01 = fake.callsOf('polisher').find((c) => c.label.includes('U01'))
  assert.ok(polisherU01.prompt.includes('称为光合作用'))
})

test('consistency review exhaustion → blocked CONSISTENCY_FAILED', async () => {
  const revise = {
    verdict: 'revise', summary: '仍有事实矛盾',
    issues: [{ severity: 'major', category: 'fact', unitId: 'GLOBAL', quote: '', problem: '两段对效率结论的表述互相冲突', suggestion: '统一表述' }],
  }
  const { engine, projectId } = await engineFor({ consistencyReviewerStructure: () => revise }, { maxConsistencyRounds: 1 })
  await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })
  const { result } = await advanceUntil(engine, projectId, ['blocked'])
  assert.equal(result.ok, false)
  assert.equal(result.code, 'CONSISTENCY_FAILED')
  assert.equal(result.blocked.returnPhase, 'consistency_revise')
  assert.ok(result.blocked.message.includes('互相冲突'))
})

test('polish mechanical fidelity failure keeps the original baseline text and records warnings', async () => {
  const dropping = { polishedText: '本段删去了所有数字。', changes: ['删减'], meaningPreserved: true }
  const { fake, engine, projectId } = await engineFor({ polisher: () => dropping }, { maxPolishRetries: 1 })
  await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })
  const { result, seen } = await advanceUntil(engine, projectId, ['completed', 'blocked'])
  assert.equal(result.phase, 'completed', `unexpected block: ${JSON.stringify(result.blocked)}`)
  const kept = seen.filter((r) => r.action === 'polish_original_kept')
  assert.equal(kept.length, 2, 'both paragraphs fall back to original after maxPolishRetries=1')
  assert.equal(fake.counts.polisher, 4, 'each paragraph: one rejected attempt + one that triggers fallback')
  assert.equal(fake.counts.fidelityGuard, 0, 'mechanically rejected candidates never reach the model guard')
  const log = await readFile(join(engine.projectDir(projectId), 'polish-log.jsonl'), 'utf8')
  assert.ok(log.includes('kept_original'))
  assert.ok(log.includes('丢失或改写了数字'))
  const finalMd = await readFile(join(engine.projectDir(projectId), 'final.md'), 'utf8')
  assert.ok(finalMd.includes(U01_TEXT))
  assert.ok(finalMd.includes(U02_TEXT))
  assert.ok(!finalMd.includes('本段删去了所有数字'))
  const report = JSON.parse(await readFile(join(engine.projectDir(projectId), 'report.json'), 'utf8'))
  assert.deepEqual(report.polish, { accepted: 0, keptOriginal: 2 })
  assert.ok(report.units.every((u) => u.status === 'kept_original' && u.finalSource === 'original_unchanged'))
  assert.ok(report.warnings.some((w) => w.includes('保真复核')))
  assert.equal(report.smoothing.applied ?? 0, 0)
})

test('polish independent fidelity guard rejection keeps original when budget is exhausted', async () => {
  const drift = {
    verdict: 'fail', summary: '改变了限定条件',
    drifts: [{ type: 'hedging', original: '效率约为3%', polished: '效率达3%', problem: '把“约为”改成“达”，削弱了不确定性限定' }],
  }
  const { fake, engine, projectId } = await engineFor({ fidelityGuard: () => drift }, { maxPolishRetries: 0 })
  await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })
  const { result } = await advanceUntil(engine, projectId, ['completed', 'blocked'])
  assert.equal(result.phase, 'completed', `unexpected block: ${JSON.stringify(result.blocked)}`)
  assert.equal(fake.counts.polisher, 2)
  assert.ok(fake.counts.fidelityGuard >= 2, 'each polish candidate reached the independent guard')
  const finalMd = await readFile(join(engine.projectDir(projectId), 'final.md'), 'utf8')
  assert.ok(finalMd.includes(U01_TEXT))
  assert.ok(finalMd.includes(U02_TEXT))
  assert.ok(!finalMd.includes('这一点值得重视'), 'rejected polish candidates never reach the final draft')
  const report = JSON.parse(await readFile(join(engine.projectDir(projectId), 'report.json'), 'utf8'))
  assert.deepEqual(report.polish, { accepted: 0, keptOriginal: 2 })
  const log = await readFile(join(engine.projectDir(projectId), 'polish-log.jsonl'), 'utf8')
  assert.ok(log.includes('削弱了不确定性限定'))
})

test('final smoothing replacement rejected by fidelity guard keeps the pre-smoothing text', async () => {
  let guardCalls = 0
  const { engine, projectId } = await engineFor({
    fidelityGuard: (req) => {
      guardCalls += 1
      if (String(req.label).includes('smooth')) {
        return { verdict: 'fail', summary: '收尾微调改动了概括范围', drifts: [{ type: 'claim', original: '备受关注', polished: '由此可见', problem: '替换后改变了段首逻辑关系' }] }
      }
      return { verdict: 'pass', summary: '通过', drifts: [] }
    },
  })
  await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })
  const { result, seen } = await advanceUntil(engine, projectId, ['completed', 'blocked'])
  assert.equal(result.phase, 'completed', `unexpected block: ${JSON.stringify(result.blocked)}`)
  const smooth = seen.find((r) => r.action === 'final_smooth_done')
  assert.equal(smooth.applied, 0)
  assert.equal(smooth.rejected, 1)
  assert.ok(guardCalls >= 3)
  const report = JSON.parse(await readFile(join(engine.projectDir(projectId), 'report.json'), 'utf8'))
  assert.equal(report.smoothing.rejected, 1)
  assert.ok(report.warnings.some((w) => w.includes('收尾润色')))
  const finalMd = await readFile(join(engine.projectDir(projectId), 'final.md'), 'utf8')
  assert.ok(!finalMd.includes('由此可见，提高光能利用效率'))
  assert.ok(finalMd.includes('正因如此，提高光能利用效率备受关注'))
})

test('final smoothing is atomic: one rejected replacement withholds every passing replacement in the batch', async () => {
  const { fake, engine, projectId } = await engineFor({
    finalSmoother: (req, n, f) => ({
      replacements: [
        { unitId: 'U01', polishedText: f.finalTexts.U01.replace('植物把光能', '植物将光能'), changeSummary: '调整开头措辞' },
        { unitId: 'U02', polishedText: f.finalTexts.U02.replace('12%', '13%'), changeSummary: '错误改写数字' },
      ],
    }),
  })
  await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })
  const { result, seen } = await advanceUntil(engine, projectId, ['completed', 'blocked'])
  assert.equal(result.phase, 'completed', `unexpected block: ${JSON.stringify(result.blocked)}`)
  const smooth = seen.find((r) => r.action === 'final_smooth_done')
  assert.equal(smooth.applied, 0)
  assert.equal(smooth.rejected, 1)
  assert.equal(smooth.withheld, 1)
  const report = JSON.parse(await readFile(join(engine.projectDir(projectId), 'report.json'), 'utf8'))
  assert.equal(report.smoothing.applied, 0)
  assert.equal(report.smoothing.rejected, 1)
  assert.equal(report.smoothing.withheld, 1)
  assert.equal(report.smoothing.atomic, true)
  assert.ok(report.smoothing.details.some((d) => d.unitId === 'U01' && d.stage === 'batch_withheld'))
  assert.ok(report.warnings.some((w) => w.includes('本轮全部替换均未采纳') && w.includes('一并撤回')))
  const finalMd = await readFile(join(engine.projectDir(projectId), 'final.md'), 'utf8')
  assert.ok(finalMd.includes('植物把光能转化为化学能'), 'valid replacement is withheld when a sibling fails')
  assert.ok(!finalMd.includes('植物将光能转化为化学能'))
  assert.ok(finalMd.includes('正因如此，提高光能利用效率备受关注'), 'invalid sibling never reaches final text')
  assert.ok(finalMd.includes('这一点值得重视'), 'accepted paragraph-level polish remains in place')
  const log = await readFile(join(engine.projectDir(projectId), 'polish-log.jsonl'), 'utf8')
  assert.ok(log.includes('smooth_withheld'))
  assert.ok(log.includes('batch_atomic_reject'))
  assert.ok(!log.includes('"event":"smooth_applied"'))
})

test('report.finalSource is polished when final smoothing changes a paragraph whose polish kept the original', async () => {
  const { fake, engine, projectId } = await engineFor({
    polisher: (req, n, f) => {
      const m = /U(\d{2})-a\d+/.exec(req.label)
      const id = m ? `U${m[1]}` : 'U01'
      const original = f.texts[id]
      f.finalTexts[id] = original
      return { polishedText: original, changes: ['无需改动'], meaningPreserved: true }
    },
  })
  await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })
  const { result } = await advanceUntil(engine, projectId, ['completed', 'blocked'])
  assert.equal(result.phase, 'completed', `unexpected block: ${JSON.stringify(result.blocked)}`)
  assert.equal(fake.counts.finalSmoother, 1)
  const report = JSON.parse(await readFile(join(engine.projectDir(projectId), 'report.json'), 'utf8'))
  assert.deepEqual(report.polish, { accepted: 2, keptOriginal: 0 })
  const u01 = report.units.find((u) => u.unitId === 'U01')
  const u02 = report.units.find((u) => u.unitId === 'U02')
  assert.equal(u01.smoothed, false)
  assert.equal(u01.finalSource, 'original_unchanged')
  assert.equal(u02.smoothed, true)
  assert.equal(u02.finalSource, 'polished', 'final text differs from the original after smoothing')
  assert.equal(report.smoothing.applied, 1)
  const finalMd = await readFile(join(engine.projectDir(projectId), 'final.md'), 'utf8')
  assert.ok(finalMd.includes(U01_TEXT))
  assert.ok(finalMd.includes('由此可见，提高光能利用效率备受关注'))
})

test('aborted signal leaves the project uncommitted and resumable', async () => {
  const { fake, engine, projectId } = await engineFor()
  const ac = new AbortController()
  ac.abort()
  const aborted = await engine.advance(projectId, { parent: PARENT, signal: ac.signal })
  assert.equal(aborted.ok, false)
  assert.equal(aborted.code, 'ABORTED')
  assert.equal(aborted.phase, 'cases')
  assert.equal(fake.calls.length, 0, 'no subagent is started once the signal is already aborted')
  const state = JSON.parse(await readFile(join(engine.projectDir(projectId), 'state.json'), 'utf8'))
  assert.equal(state.phase, 'cases')
  assert.equal(state.blocked, null)
  const resumed = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(resumed.phase, 'facts')
})

test('persistent invalid structured output blocks the step with OUTPUT_INVALID instead of committing', async () => {
  const invalid = { text: U01_TEXT, usedFactIds: ['F001'], endingSummary: '', newTerms: [], openIssues: [] }
  const { fake, engine, projectId } = await engineFor({ writer: () => invalid }, { maxSubagentRetries: 1, maxUnitRepairs: 2 })
  await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })
  const result = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(result.ok, false)
  assert.equal(result.phase, 'blocked')
  assert.equal(result.code, 'OUTPUT_INVALID')
  assert.equal(result.blocked.returnPhase, 'writing')
  assert.ok(result.blocked.message.includes('endingSummary'))
  assert.equal(fake.counts.writer, 2, 'one automatic retry with validation feedback')
  assert.equal(fake.counts.unitReviewer, 0)
  const state = JSON.parse(await readFile(join(engine.projectDir(projectId), 'state.json'), 'utf8'))
  assert.equal(state.phase, 'blocked')
  assert.equal(state.writing.units.U01.version, 0)
  assert.equal(state.writing.units.U01.status, 'pending')
})

test('facts: no candidates still advances to outline_draft; local unreadable source status is a recorded warning', async () => {
  const { fake, engine, projectId } = await engineFor({ factExtractor: () => ({ status: 'ok', note: '读取完成', facts: [] }) })
  const r1 = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(r1.phase, 'facts')
  const r2 = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(r2.phase, 'outline_draft')
  assert.equal(r2.progress.factsTotal, 0)
  assert.equal(r2.progress.factsVerified, 0)
  assert.equal(fake.counts.factVerifier, 0)
  const factsJson = JSON.parse(await readFile(join(engine.projectDir(projectId), 'facts.json'), 'utf8'))
  assert.deepEqual(factsJson.facts, [])
  assert.ok(r2.warnings.some((w) => w.includes('没有抽取到候选事实')))
})
