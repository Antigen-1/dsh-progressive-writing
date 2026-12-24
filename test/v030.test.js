import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DEFAULT_CONFIG, ProgressiveWritingEngine, REVISION_THRESHOLDS, normalizeConfig,
} from '../lib/engine.js'
import { makeWorkspace, makeFake, START_ARGS, baseOutline, approveReview, U01_TEXT } from './helpers.js'

const PARENT = { id: 'lead-test' }
const signal = new AbortController().signal

async function engineFor(overrides = {}, config = {}) {
  const cwd = await makeWorkspace()
  const fake = makeFake(overrides)
  const engine = new ProgressiveWritingEngine({ cwd, adapter: fake, config: { dynamicWindow: { enabled: false }, ...config } })
  const started = await engine.start({ ...START_ARGS }, { parent: PARENT, signal })
  return { cwd, fake, engine, projectId: started.projectId }
}

async function advanceUntil(engine, projectId, stopPhases, limit = 100) {
  const seen = []
  for (let i = 0; i < limit; i++) {
    const r = await engine.advance(projectId, { parent: PARENT, signal })
    seen.push(r)
    if (stopPhases.includes(r.phase)) return { result: r, seen }
  }
  throw new Error(`advanceUntil did not reach ${stopPhases.join('/')} within ${limit} steps; last=${seen.at(-1)?.phase}`)
}

async function readState(engine, projectId) {
  return JSON.parse(await readFile(join(engine.projectDir(projectId), 'state.json'), 'utf8'))
}

test('v0.3.0 config: revisionThreshold enum and raised default revision budgets', () => {
  assert.equal(DEFAULT_CONFIG.revisionThreshold, 'major')
  assert.equal(DEFAULT_CONFIG.maxOutlineRounds, 5)
  assert.equal(DEFAULT_CONFIG.maxUnitRepairs, 3)
  assert.equal(DEFAULT_CONFIG.maxConsistencyRounds, 4)
  assert.equal(DEFAULT_CONFIG.maxPolishRetries, 3)
  assert.deepEqual([...REVISION_THRESHOLDS], ['blocking', 'major', 'minor'])
  assert.equal(normalizeConfig({}).revisionThreshold, 'major')
  for (const threshold of REVISION_THRESHOLDS) {
    assert.equal(normalizeConfig({ revisionThreshold: threshold }).revisionThreshold, threshold)
  }
  for (const bad of ['blocker', 'MAJOR', '', 'none', null, 1, true]) {
    assert.throws(() => normalizeConfig({ revisionThreshold: bad }), (e) => e.code === 'INVALID_CONFIG' && e.message.includes('revisionThreshold'))
  }
  assert.equal(normalizeConfig({ maxOutlineRounds: 8, maxPolishRetries: 6 }).maxOutlineRounds, 8)
})

test('default threshold=major: pass with a minor observation is approved without revision', async () => {
  const minorProblem = '导语略冗长，可压缩背景铺垫'
  const { fake, engine, projectId } = await engineFor({
    outlineReviewerStructure: () => ({
      verdict: 'pass', summary: '可以通过，有一处打磨建议',
      issues: [{ severity: 'minor', problem: minorProblem, suggestion: '压缩开头背景' }],
    }),
  })
  const { result: gate } = await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  assert.equal(gate.outline.version, 1)
  assert.equal(gate.outline.revisions, 0)
  assert.equal(fake.counts.outlineReviser, 0)
  const state = await readState(engine, projectId)
  assert.deepEqual(state.outline.reviews.map((r) => r.passed), [true])
})

test('revisionThreshold=minor: outline minor issue triggers revision and is sent to the reviser', async () => {
  const minorProblem = '导语略显冗长，可压缩背景铺垫'
  const revised = baseOutline()
  revised.title = '提升光能利用效率（精简导语）'
  const { fake, engine, projectId } = await engineFor({
    outlineReviewerStructure: [
      { verdict: 'pass', summary: '可以通过，有一处打磨建议', issues: [{ severity: 'minor', problem: minorProblem, suggestion: '压缩开头背景' }] },
      approveReview(),
    ],
    outlineReviser: () => revised,
  }, { revisionThreshold: 'minor' })
  const { result: failed } = await advanceUntil(engine, projectId, ['outline_revise'])
  assert.equal(failed.action, 'outline_needs_revision')
  assert.ok(failed.message.includes(minorProblem))
  const rev = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(rev.phase, 'outline_review')
  assert.equal(rev.progress.outlineVersion, 2)
  assert.equal(fake.counts.outlineReviser, 1)
  assert.ok(fake.callsOf('outlineReviser')[0].prompt.includes(minorProblem), 'reviser sees the minor issue')
  const { result: gate } = await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  assert.equal(gate.outline.version, 2)
  assert.equal(gate.outline.revisions, 1)
  assert.equal(gate.outline.title, revised.title)
})

test('revisionThreshold=blocking: major-only issues do not trigger revision even if verdict says revise; unexplained revise still fails closed', async () => {
  const majorIssue = { severity: 'major', problem: '第二段论证可以更强', suggestion: '补充一个论据' }
  const first = await engineFor({
    outlineReviewerStructure: () => ({ verdict: 'revise', summary: '有改进空间', issues: [majorIssue] }),
  }, { revisionThreshold: 'blocking' })
  const { result: gate, seen } = await advanceUntil(first.engine, first.projectId, ['awaiting_outline_approval', 'outline_revise'])
  assert.equal(gate.phase, 'awaiting_outline_approval')
  assert.equal(gate.outline.version, 1)
  assert.equal(first.fake.counts.outlineReviser, 0)
  const review = JSON.parse(await readFile(join(first.engine.projectDir(first.projectId), 'reviews', 'outline-v1-r1.json'), 'utf8'))
  assert.equal(review.passed, true)
  assert.equal(review.issues.length, 1)
  assert.equal(review.reviews.structure.verdict, 'revise')
  assert.ok(seen.length > 0)

  const second = await engineFor({
    outlineReviewerStructure: () => ({ verdict: 'revise', summary: '不行', issues: [] }),
  }, { revisionThreshold: 'blocking' })
  const { result: needsRevision } = await advanceUntil(second.engine, second.projectId, ['outline_revise'])
  assert.equal(needsRevision.action, 'outline_needs_revision')
  assert.equal(needsRevision.issueCount, 0)
  const rev = await second.engine.advance(second.projectId, { parent: PARENT, signal })
  assert.equal(rev.phase, 'outline_review')
  assert.equal(second.fake.counts.outlineReviser, 1)
})

test('revisionThreshold=minor: unit reviewer minor observation rejects the paragraph, feeds it back, then accepts', async () => {
  const minorProblem = '首句略显啰嗦，可以更简洁'
  const { fake, engine, projectId } = await engineFor({
    unitReviewer: (req, n) => (n === 1
      ? { verdict: 'pass', summary: '事实与结构都通过，仅有一处措辞建议', issues: [{ severity: 'minor', problem: minorProblem, suggestion: '精简首句' }] }
      : approveReview()),
  }, { revisionThreshold: 'minor' })
  const { result: gate } = await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  assert.ok(gate.outline)
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })
  const rejected = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(rejected.action, 'unit_rejected')
  assert.equal(rejected.unitId, 'U01')
  assert.equal(rejected.issues[0].severity, 'minor')
  assert.ok(rejected.issues[0].problem.includes(minorProblem))
  assert.equal(fake.counts.writer, 1)
  const accepted = await engine.advance(projectId, { parent: PARENT, signal })
  assert.equal(accepted.action, 'unit_accepted')
  assert.equal(accepted.attemptNo, 2)
  assert.equal(fake.counts.writer, 2)
  assert.equal(fake.counts.unitReviewer, 2)
  assert.ok(fake.callsOf('writer')[1].prompt.includes(minorProblem), 'second writer attempt sees the minor issue')
  const { result: done } = await advanceUntil(engine, projectId, ['completed', 'blocked'])
  assert.equal(done.phase, 'completed', `unexpected block: ${JSON.stringify(done.blocked)}`)
})

test('revisionThreshold=minor: consistency minor issue triggers targeted revision and re-review', async () => {
  const minorProblem = '“就是”与术语表定义的句式不一致，建议改为“称为”'
  const minorIssue = { severity: 'minor', category: 'terminology', unitId: 'U01', quote: '这一过程就是光合作用', problem: minorProblem, suggestion: '把“就是”改为“称为”' }
  const { fake, engine, projectId } = await engineFor({
    consistencyReviewerStructure: [
      { verdict: 'pass', summary: '总体一致，有一处措辞可打磨', issues: [minorIssue] },
      approveReview(),
    ],
  }, { revisionThreshold: 'minor' })
  const { result: gate } = await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  assert.ok(gate.outline)
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })
  const { result: done, seen } = await advanceUntil(engine, projectId, ['completed', 'blocked'])
  assert.equal(done.phase, 'completed', `unexpected block: ${JSON.stringify(done.blocked)}`)
  assert.ok(seen.some((r) => r.action === 'consistency_needs_revision'))
  assert.ok(seen.some((r) => r.action === 'consistency_revised'))
  assert.equal(fake.counts.consistencyReviser, 1)
  assert.ok(fake.callsOf('consistencyReviser')[0].prompt.includes(minorProblem), 'reviser receives the minor issue')
  const report = JSON.parse(await readFile(join(engine.projectDir(projectId), 'report.json'), 'utf8'))
  assert.deepEqual(report.consistency, { rounds: 2, revisions: 1 })
})

test('warnings persist untruncated: long fact verification reason survives in facts.json, state.json and report.json', async () => {
  const longReason = `核验说明：${'甲'.repeat(1500)}【核验理由末尾标记】`
  const { engine, projectId } = await engineFor({
    factExtractor: () => ({
      status: 'ok', note: '已读取来源',
      facts: [
        { statement: '典型作物的光合作用能量转化效率约为3%。', quote: '典型作物的光合作用能量转化效率约为3%。', location: '来源第1句', kind: 'statistic' },
        { statement: '某田间试验中实验组产量提高12%。', quote: '实验组产量提高12%', location: '来源第2句', kind: 'statistic' },
        { statement: '附注中还有一条无法从来源正文确认的陈述。', quote: '附注待确认', location: '来源附注', kind: 'other' },
      ],
    }),
    factVerifier: (req) => {
      const ids = [...new Set(String(req.prompt).match(/F\d{3}/g) ?? [])]
      return {
        results: ids.map((factId) => factId === 'F003'
          ? { factId, verdict: 'unverified', reason: longReason }
          : { factId, verdict: 'verified', reason: '原文直接支持' }),
      }
    },
  })
  const { result: gate } = await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  assert.ok(gate.outline)
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })
  const { result: done } = await advanceUntil(engine, projectId, ['completed', 'blocked'])
  assert.equal(done.phase, 'completed', `unexpected block: ${JSON.stringify(done.blocked)}`)
  const dir = engine.projectDir(projectId)
  const facts = JSON.parse(await readFile(join(dir, 'facts.json'), 'utf8'))
  assert.equal(facts.facts.find((f) => f.id === 'F003').verification.reason, longReason)
  const state = await readState(engine, projectId)
  assert.ok(state.warnings.some((w) => w.includes('事实 F003 未通过核验') && w.endsWith(longReason)))
  assert.ok(!state.warnings.some((w) => w.includes('截断')))
  const report = JSON.parse(await readFile(join(dir, 'report.json'), 'utf8'))
  assert.ok(report.warnings.some((w) => w.includes('事实 F003 未通过核验') && w.endsWith(longReason)))
  assert.ok(report.warnings.every((w) => !w.includes('…[截断')))
})

test('warnings persist untruncated: long subagent error in a degraded stage is kept in full on disk', async () => {
  const longError = `收尾衔接服务暂时不可用：${'乙'.repeat(1600)}【错误末尾标记】`
  const { engine, projectId, fake } = await engineFor({
    finalSmoother: () => { throw new Error(longError) },
  }, { maxSubagentRetries: 0 })
  const { result: gate } = await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  assert.ok(gate.outline)
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })
  const { result: done, seen } = await advanceUntil(engine, projectId, ['completed', 'blocked'])
  assert.equal(done.phase, 'completed', `unexpected block: ${JSON.stringify(done.blocked)}`)
  assert.ok(fake.callsOf('finalSmoother').length >= 1)
  const skipped = seen.find((r) => r.action === 'final_smooth_skipped')
  assert.ok(skipped)
  const dir = engine.projectDir(projectId)
  const state = await readState(engine, projectId)
  assert.ok(state.warnings.includes(`全文收尾衔接子代理未成功，已跳过收尾微调并继续最终验收：${longError}`))
  const report = JSON.parse(await readFile(join(dir, 'report.json'), 'utf8'))
  assert.ok(report.warnings.includes(`全文收尾衔接子代理未成功，已跳过收尾微调并继续最终验收：${longError}`))
  assert.equal(report.smoothing.error, longError)
})

test('raised default budget applies: outline allows 5 revisions (6 review rounds) before blocking', async () => {
  const needsWork = () => ({
    verdict: 'revise', summary: '结构仍需改进',
    issues: [{ severity: 'major', problem: '第二部分论据顺序不够清楚', suggestion: '按因果顺序重排要点' }],
  })
  const { fake, engine, projectId } = await engineFor({
    outlineReviewerStructure: needsWork,
    outlineReviser: () => baseOutline(),
  })
  const { result } = await advanceUntil(engine, projectId, ['blocked'])
  assert.equal(result.ok, false)
  assert.equal(result.code, 'OUTLINE_REVIEW_FAILED')
  assert.equal(result.blocked.returnPhase, 'outline_revise')
  assert.equal(fake.counts.outlineReviser, 5, 'the default now permits 5 revisions instead of 2')
  assert.equal(fake.counts.outlineReviewerStructure, 6)
})

test('raised default budget applies: unit writing allows 3 repairs (4 attempts) before UNIT_REJECTED', async () => {
  const needsWork = () => ({
    verdict: 'revise', summary: '本段尚未达到目标',
    issues: [{ severity: 'major', problem: '对能量转化效率的解释不够充分', suggestion: '补充对效率数值含义的说明' }],
  })
  const { fake, engine, projectId } = await engineFor({ unitReviewer: needsWork })
  const { result: gate } = await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  assert.ok(gate.outline)
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })
  const { result } = await advanceUntil(engine, projectId, ['blocked'])
  assert.equal(result.ok, false)
  assert.equal(result.code, 'UNIT_REJECTED')
  assert.equal(result.blocked.returnPhase, 'writing')
  assert.equal(fake.counts.writer, 4, 'the default now permits 1+3 attempts instead of 1+2')
  assert.equal(fake.counts.unitReviewer, 4)
})

test('raised default budget applies: consistency allows 4 revisions (5 review rounds) before CONSISTENCY_FAILED', async () => {
  let n = 0
  const needsWork = () => ({
    verdict: 'revise', summary: '仍有需要统一的地方',
    issues: [{ severity: 'major', category: 'structure', unitId: 'U01', quote: '', problem: '首段与全文主旨衔接不够紧', suggestion: '在段内补上承接句' }],
  })
  const { fake, engine, projectId } = await engineFor({
    consistencyReviewerStructure: needsWork,
    consistencyReviser: () => {
      n += 1
      return {
        revisions: [{
          unitId: 'U01',
          revisedText: `${U01_TEXT}（第${n}次定向修订：使本段更紧密承接全文主旨。）`,
          changeSummary: '在段内补充承接表述',
        }],
      }
    },
  })
  const { result: gate } = await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  assert.ok(gate.outline)
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })
  const { result } = await advanceUntil(engine, projectId, ['blocked'])
  assert.equal(result.ok, false)
  assert.equal(result.code, 'CONSISTENCY_FAILED')
  assert.equal(result.blocked.returnPhase, 'consistency_revise')
  assert.equal(fake.counts.consistencyReviser, 4, 'the default now permits 4 revisions instead of 2')
  assert.equal(fake.counts.consistencyReviewerStructure, 5)
})

test('raised default budget applies: polish allows 3 retries (4 failed attempts per paragraph) before keeping the original', async () => {
  const dropping = { polishedText: '本段删去了所有数字。', changes: ['删减'], meaningPreserved: true }
  const { fake, engine, projectId } = await engineFor({ polisher: () => dropping })
  const { result: gate } = await advanceUntil(engine, projectId, ['awaiting_outline_approval'])
  assert.ok(gate.outline)
  await engine.approve(projectId, { decision: 'approve' }, { parent: PARENT, signal })
  const { result, seen } = await advanceUntil(engine, projectId, ['completed', 'blocked'])
  assert.equal(result.phase, 'completed', `unexpected block: ${JSON.stringify(result.blocked)}`)
  assert.equal(fake.counts.polisher, 8, 'two paragraphs × four failed attempts each')
  assert.equal(fake.counts.fidelityGuard, 0, 'mechanically rejected candidates never reach the model guard')
  assert.equal(seen.filter((r) => r.action === 'polish_original_kept').length, 2)
  const report = JSON.parse(await readFile(join(engine.projectDir(projectId), 'report.json'), 'utf8'))
  assert.deepEqual(report.polish, { accepted: 0, keptOriginal: 2 })
})

test('long reviewer diagnostics are persisted in full in review artifacts and blocked error text', async () => {
  const problem = `结构问题：${'论'.repeat(2600)}【问题结尾标记】`
  const suggestion = `修改建议：${'改'.repeat(1400)}【建议结尾标记】`
  const { engine, projectId } = await engineFor({
    outlineReviewerStructure: () => ({
      verdict: 'revise', summary: '需要较大修订',
      issues: [{ severity: 'major', problem, suggestion }],
    }),
    outlineReviser: () => baseOutline(),
  })
  const { result } = await advanceUntil(engine, projectId, ['blocked'])
  assert.equal(result.code, 'OUTLINE_REVIEW_FAILED')
  assert.ok(result.blocked.message.includes('【问题结尾标记】'))
  const dir = engine.projectDir(projectId)
  const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
  assert.ok(state.blocked.message.includes('【问题结尾标记】'))
  const review = JSON.parse(await readFile(join(dir, 'reviews', 'outline-v6-r6.json'), 'utf8'))
  assert.equal(review.issues[0].problem, problem)
  assert.equal(review.issues[0].suggestion, suggestion)
})
