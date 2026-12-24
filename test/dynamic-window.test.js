import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DEFAULT_CONFIG, ProgressiveWritingEngine, normalizeConfig,
} from '../lib/engine.js'
import {
  adjacentRelatedness, forcedBoundary, planNextWindow, splitUnitIds,
} from '../lib/window.js'
import { consistencyPrompt, outlineReviewPrompt } from '../lib/prompts.js'
import { libraryRoot, registerAssetDraft, writeAssetDraft } from '../lib/assets.js'
import {
  START_ARGS, U01_TEXT, U02_TEXT, approveReview, baseOutline, makeFake, makeWorkspace, polishOnce,
} from './helpers.js'

const PARENT = { id: 'dynamic-window-test' }
const signal = new AbortController().signal
const ctx = { parent: PARENT, signal }

function threeUnitOutline() {
  const outline = baseOutline()
  const u2 = outline.units[1]
  outline.units.push({
    ...u2, title: '进一步论述提升效率的价值与条件', keyPoints: [...u2.keyPoints],
    factIds: [...u2.factIds], targetWords: 60, transitionFromPrevious: u2.transitionFromPrevious,
  })
  return outline
}

function wideOutline(size) {
  const outline = threeUnitOutline()
  while (outline.units.length < size) {
    const u = outline.units[1]
    outline.units.push({
      ...u, title: `应用条件与推广边界 ${outline.units.length + 1}`, keyPoints: [...u.keyPoints],
      factIds: [...u.factIds], targetWords: 60, transitionFromPrevious: u.transitionFromPrevious,
    })
  }
  return outline
}

async function setup({ outline = baseOutline(), overrides = {}, config = {}, needsApproval = false, fakeWrap = null } = {}) {
  const cwd = await makeWorkspace()
  const fake = makeFake({ outlineArchitect: () => outline, ...overrides })
  const adapter = fakeWrap ? fakeWrap(fake, cwd) : fake
  const fullConfig = normalizeConfig({ requireOutlineApproval: needsApproval, ...config })
  const engine = new ProgressiveWritingEngine({ cwd, adapter, config: fullConfig })
  const started = await engine.start({
    ...START_ARGS, targetWords: outline.units.reduce((n, u) => n + (u.targetWords ?? 0), 0),
  }, ctx)
  return { cwd, fake, engine, projectId: started.projectId, config: fullConfig }
}

async function advanceUntil(engine, projectId, stopPhases, limit = 120) {
  const seen = []
  for (let i = 0; i < limit; i++) {
    const r = await engine.advance(projectId, ctx)
    seen.push(r)
    if (stopPhases.includes(r.phase)) return { result: r, seen }
  }
  throw new Error(`advanceUntil did not reach ${stopPhases.join('/')} within ${limit} steps; last=${seen.at(-1)?.phase}`)
}

async function runToDone(engine, projectId) {
  return advanceUntil(engine, projectId, ['completed', 'blocked'])
}

function parseOriginalForBatch(req) {
  const ids = [...String(req.prompt).matchAll(/<polish-task[^>]*unit-id="(U\d+)"/g)].map((m) => m[1])
  return ids.map((unitId) => {
    const m = new RegExp(`<original-${unitId}>\\n([\\s\\S]*?)\\n</original-${unitId}>`).exec(String(req.prompt))
    return { unitId, original: m ? m[1] : '' }
  })
}

function parseOriginalForSingle(req) {
  return /<original>\n([\s\S]*?)\n<\/original>/.exec(String(req.prompt))?.[1] ?? ''
}

// ---------------------------------------------------------------- config/schema

test('dynamic window config: defaults, deep merge, strict nested validation', () => {
  assert.equal(DEFAULT_CONFIG.maxParallel, 2)
  assert.deepEqual(DEFAULT_CONFIG.dynamicWindow, {
    enabled: true,
    review: { maxUnits: 3, maxChars: 1800 },
    polish: { maxUnits: 3, maxChars: 1500 },
    adaptiveSplit: true,
    reuseAssetSelection: true,
    batchTimeoutMs: 120000,
  })
  const merged = normalizeConfig({
    dynamicWindow: { review: { maxUnits: 2 }, polish: { maxChars: 900 }, adaptiveSplit: false, reuseAssetSelection: false, batchTimeoutMs: 250 },
  })
  assert.equal(merged.dynamicWindow.enabled, true)
  assert.deepEqual(merged.dynamicWindow.review, { maxUnits: 2, maxChars: 1800 })
  assert.deepEqual(merged.dynamicWindow.polish, { maxUnits: 3, maxChars: 900 })
  assert.equal(merged.dynamicWindow.adaptiveSplit, false)
  assert.equal(merged.dynamicWindow.reuseAssetSelection, false)
  assert.equal(merged.dynamicWindow.batchTimeoutMs, 250)
  assert.notStrictEqual(merged.dynamicWindow, DEFAULT_CONFIG.dynamicWindow)
  assert.notStrictEqual(merged.dynamicWindow.review, DEFAULT_CONFIG.dynamicWindow.review)
  const off = normalizeConfig({ dynamicWindow: { enabled: false } })
  assert.equal(off.dynamicWindow.enabled, false)
  const bad = [
    null, [], 'yes',
    { enabled: 'yes' }, { adaptiveSplit: 1 }, { reuseAssetSelection: null },
    { review: [] }, { review: { maxUnits: 0 } }, { review: { maxUnits: 31 } },
    { review: { maxUnits: 1.5 } }, { review: { maxChars: 99 } }, { review: { maxChars: 30001 } },
    { polish: { maxUnits: 31 } }, { polish: { maxChars: 99 } }, { polish: { unknown: 1 } },
    { review: { enabled: true } }, { review: { batchTimeoutMs: 1000 } }, { polish: { batchTimeoutMs: 1000 } },
    { batchTimeoutMs: 49 }, { batchTimeoutMs: 600001 }, { batchTimeoutMs: 1.5 }, { batchTimeoutMs: '1000' },
    { unknown: true },
  ]
  for (const dynamicWindow of bad) {
    assert.throws(() => normalizeConfig({ dynamicWindow }), (e) => e.code === 'INVALID_CONFIG', JSON.stringify(dynamicWindow))
  }
  const custom = normalizeDynamicWindowViaEngine()
  assert.equal(custom, 2)
})

function normalizeDynamicWindowViaEngine() {
  // Constructor normalizes dynamicWindow independently as well.
  const engine = new ProgressiveWritingEngine({ cwd: process.cwd(), adapter: makeFake(), config: { dynamicWindow: { review: { maxUnits: 2 } } } })
  assert.equal(engine.config.dynamicWindow.review.maxChars, 1800)
  assert.equal(engine.config.maxParallel, 2)
  return engine.config.dynamicWindow.review.maxUnits
}

// ---------------------------------------------------------------- planner

test('window planner: relatedness, hard boundaries, standalone units, limits and balanced split', () => {
  const units = baseOutline().units.map((u, i) => ({ ...u, id: `U0${i + 1}`, transitionFromPrevious: i === 0 ? '无' : '承接上一段' }))
  assert.ok(adjacentRelatedness(units[0], units[1]) >= 0.35)
  assert.deepEqual(planNextWindow(units, 0, { mode: 'writing', maxUnits: 3, maxChars: 1800 }).unitIds, ['U01', 'U02'])
  assert.deepEqual(planNextWindow(units, 0, { mode: 'writing', maxUnits: 1, maxChars: 1800 }).unitIds, ['U01'])

  // Chapter switch forces a boundary even with otherwise related units.
  const chapterA = { ...units[0], id: 'A', title: '第一章 背景与现状', factIds: ['F001'] }
  const chapterB = { ...units[1], id: 'B', title: '第二章 价值与条件', factIds: ['F001'], transitionFromPrevious: '承接上一段' }
  assert.equal(forcedBoundary(chapterA, chapterB), 'chapter')
  assert.equal(adjacentRelatedness(chapterA, chapterB), 0)
  assert.deepEqual(planNextWindow([chapterA, chapterB], 0, { mode: 'writing', maxUnits: 3, maxChars: 1800 }).unitIds, ['A'])

  // Standalone requirement or explicit "new topic" transition cuts the window.
  const standalone = { ...units[1], id: 'B', title: '独立的附录说明', goal: '这一部分独立成篇，不承接前文', transitionFromPrevious: '本段独立成篇' }
  assert.equal(forcedBoundary(units[0], standalone), 'standalone')
  const newTopic = { ...units[1], id: 'B', transitionFromPrevious: '另起新主题，与上文无关' }
  assert.equal(adjacentRelatedness(units[0], newTopic), 0)

  // Weakly related pair stays single-unit.
  const weakA = { id: 'W1', title: '苹果园的春季修剪', goal: '说明修剪时机', keyPoints: ['疏枝'], factIds: ['F001'], transitionFromPrevious: '无', targetWords: 60 }
  const weakB = { id: 'W2', title: '远洋货轮的航线调度', goal: '说明航线安排', keyPoints: ['港口'], factIds: ['F002'], transitionFromPrevious: '无', targetWords: 60 }
  assert.ok(adjacentRelatedness(weakA, weakB) < 0.35)
  assert.deepEqual(planNextWindow([weakA, weakB], 0, { mode: 'writing', maxUnits: 3, maxChars: 1800 }).unitIds, ['W1'])

  // Actual polish text lengths and maxChars bound the window; an oversized
  // single unit still forms a one-unit window.
  const polishUnits = [
    { ...units[0], id: 'P1', text: '甲'.repeat(180) },
    { ...units[1], id: 'P2', text: '乙'.repeat(180) },
    { ...units[1], id: 'P3', text: '丙'.repeat(180) },
  ]
  assert.deepEqual(planNextWindow(polishUnits, 0, { mode: 'polish', maxUnits: 3, maxChars: 400 }).unitIds, ['P1', 'P2'])
  assert.deepEqual(planNextWindow(polishUnits, 0, { mode: 'polish', maxUnits: 3, maxChars: 100 }).unitIds, ['P1'])
  assert.equal(planNextWindow(polishUnits, 2, { mode: 'polish', maxUnits: 3, maxChars: 100 }).unitIds[0], 'P3')
  assert.deepEqual(splitUnitIds(['a']), [['a'], []])
  assert.deepEqual(splitUnitIds(['a', 'b']), [['a'], ['b']])
  assert.deepEqual(splitUnitIds(['a', 'b', 'c']), [['a', 'b'], ['c']])
  assert.deepEqual(splitUnitIds(['a', 'b', 'c', 'd']), [['a', 'b'], ['c', 'd']])
})

test('review prompts: combined short mode covers both review dimensions; split mode keeps separation', () => {
  const outline = baseOutline()
  const structure = outlineReviewPrompt('structure', START_ARGS, { genre: '科普说明' }, [], outline, [], { combined: true })
  assert.ok(structure.includes('结构与可读性审阅员'))
  assert.ok(structure.includes('读者理解与可写性'))
  assert.ok(!structure.includes('只见结构'))
  const structureSplit = outlineReviewPrompt('structure', START_ARGS, { genre: '科普说明' }, [], outline, [], { combined: false })
  assert.ok(structureSplit.includes('只从结构角度审查'))
  assert.ok(!structureSplit.includes('读者理解与可写性'))
  const fact = consistencyPrompt({ role: 'fact', brief: START_ARGS, guide: { genre: '科普说明' }, outline, verifiedFacts: [], terms: [], orderedUnits: [], combined: true })
  assert.ok(!fact.includes('结构与逻辑'))
  const combined = consistencyPrompt({ role: 'structure', brief: START_ARGS, guide: { genre: '科普说明' }, outline, verifiedFacts: [], terms: [], orderedUnits: [], combined: true })
  assert.ok(combined.includes('事实、数字与证据'))
  assert.ok(combined.includes('整体结构与论证'))
  assert.ok(combined.includes('术语、语法与格式'))
  assert.ok(!combined.includes('只见结构'))
})

// ---------------------------------------------------------- dynamic writing

test('dynamic writing: whole related window drafts sequentially with temp context, then one independent batch review and atomic commit', async () => {
  const outline = threeUnitOutline()
  const { fake, engine, projectId } = await setup({ outline })
  const { result, seen } = await runToDone(engine, projectId)
  assert.equal(result.phase, 'completed', JSON.stringify(result.blocked))
  const acceptance = seen.find((r) => r.action === 'window_accepted')
  assert.ok(acceptance, 'writing window accepted')
  assert.deepEqual(acceptance.unitIds, ['U01', 'U02', 'U03'])
  assert.equal(fake.counts.writer, 3)
  assert.equal(fake.counts.unitReviewerBatch, 1)
  assert.equal(fake.counts.unitReviewer, 0)
  const writers = fake.callsOf('writer')
  assert.ok(writers[1].prompt.includes('本段说明光合作用的能量转化效率约为3%。'), 'second draft uses the uncommitted first draft ending summary')
  assert.ok(writers[2].prompt.includes('提升效率有价值，但也要关注成本与推广条件。'), 'third draft uses the uncommitted second draft ending summary')
  const batch = fake.callsOf('unitReviewerBatch')[0]
  for (const id of ['U01', 'U02', 'U03']) {
    assert.ok(batch.prompt.includes(`unit-id="${id}"`), `batch reviewer gets ${id}`)
    assert.ok(batch.prompt.includes(fake.texts[id] ?? U02_TEXT), `batch reviewer gets ${id} draft text`)
  }
  const state = await engine.loadState(engine.projectDir(projectId))
  assert.equal(state.dynamicWindow.enabled, true)
  assert.equal(state.writing.index, 3)
  assert.equal(state.writing.window, null)
  assert.deepEqual(Object.keys(state.writing.units).map((id) => state.writing.units[id].status), ['accepted', 'accepted', 'accepted'])
  assert.deepEqual(state.writing.terms.map((t) => t.term), ['光合作用'])
  assert.equal(fake.counts.windowPolisher, 1, 'default related 3-unit polish window is batched')
  assert.equal(fake.counts.polisher, 0)
  assert.equal(fake.counts.windowFidelityGuard, 1)
  const report = JSON.parse(await readFile(join(engine.projectDir(projectId), 'report.json'), 'utf8'))
  assert.equal(report.polish.accepted, 3)
  assert.equal(report.consistency.rounds, 1)
})

test('dynamic writing: content failure repairs only the failing unit and re-reviews the repaired suffix, not the passing prefix', async () => {
  const outline = threeUnitOutline()
  const issue = { severity: 'major', problem: '第二段对推广条件的说明不充分', suggestion: '补充成本与推广条件的具体解释' }
  let batchCall = 0
  const { fake, engine, projectId } = await setup({
    outline,
    overrides: {
      unitReviewerBatch: () => {
        batchCall += 1
        if (batchCall === 1) {
          return {
            reviews: [
              { unitId: 'U01', verdict: 'pass', summary: '通过', issues: [] },
              { unitId: 'U02', verdict: 'revise', summary: '需返修', issues: [issue] },
              { unitId: 'U03', verdict: 'pass', summary: '通过', issues: [] },
            ],
          }
        }
        return {
          reviews: ['U02', 'U03'].map((unitId) => ({ unitId, verdict: 'pass', summary: '复查通过', issues: [] })),
        }
      },
    },
  })
  const { result, seen } = await runToDone(engine, projectId)
  assert.equal(result.phase, 'completed', JSON.stringify(result.blocked))
  assert.ok(seen.some((r) => r.action === 'window_accepted'))
  assert.equal(fake.counts.unitReviewerBatch, 2)
  assert.equal(fake.counts.unitReviewer, 0)
  assert.equal(fake.counts.writer, 4)
  assert.deepEqual(fake.callsOf('writer').map((c) => /U\d+-a\d+$/.exec(c.label)?.[0]), ['U01-a1', 'U02-a1', 'U03-a1', 'U02-a2'])
  const repairPrompt = fake.callsOf('writer')[3].prompt
  assert.ok(repairPrompt.includes('第二段对推广条件的说明不充分'), 'repair writer sees review issues')
  assert.ok(repairPrompt.includes('上一次稿件'), 'repair writer sees previous draft')
  const secondBatch = fake.callsOf('unitReviewerBatch')[1].prompt
  assert.ok(secondBatch.includes('unit-id="U02"') && secondBatch.includes('unit-id="U03"'))
  assert.ok(!secondBatch.includes('unit-id="U01"'), 'passing prefix is not re-reviewed')
  const state = await engine.loadState(engine.projectDir(projectId))
  assert.equal(state.writing.index, 3)
  assert.equal(state.writing.units.U01.attempts, 1)
  assert.equal(state.writing.units.U02.attempts, 2)
  assert.equal(state.writing.units.U03.attempts, 1)
})

test('dynamic writing: mechanical rejection returns unit_rejected with a persisted checkpoint and resumes with previous-attempt feedback', async () => {
  let writerCall = 0
  const { fake, engine, projectId } = await setup({
    overrides: {
      writer: (req, n, f) => {
        writerCall += 1
        if (writerCall === 1) {
          return { text: '太短。', usedFactIds: ['F001'], endingSummary: '草稿过短。', newTerms: [], openIssues: [] }
        }
        if (String(req.label).includes('U01')) {
          return { text: U01_TEXT, usedFactIds: ['F001'], endingSummary: '本段说明光合作用的能量转化效率约为3%。', newTerms: [{ term: '光合作用', definition: '植物把光能转化为化学能的过程。' }], openIssues: [] }
        }
        return { text: U02_TEXT, usedFactIds: ['F002'], endingSummary: '提升效率有价值，但也要关注成本与推广条件。', newTerms: [], openIssues: [] }
      },
    },
  })
  // Advance from writing start: cases → facts → outline → review(auto-approved) → writing rejected.
  let rejected = null
  for (let i = 0; i < 20; i++) {
    rejected = await engine.advance(projectId, ctx)
    if (rejected.action === 'unit_rejected' || rejected.phase === 'blocked') break
  }
  assert.equal(rejected.phase, 'writing')
  assert.equal(rejected.action, 'unit_rejected')
  assert.equal(rejected.unitId, 'U01')
  assert.equal(rejected.failures, 1)
  const projectDir = engine.projectDir(projectId)
  const state = await engine.loadState(projectDir)
  assert.equal(state.writing.index, 0)
  assert.ok(state.writing.window, 'window checkpoint survives mechanical rejection')
  assert.equal(state.writing.window.pendingFailures.U01.attemptNo, 1)
  const unitsDir = join(projectDir, 'units')
  let committed = []
  try { committed = await readdir(unitsDir) } catch { committed = [] }
  assert.deepEqual(committed, [], 'no unit artifact is committed before the window passes')

  const { result } = await runToDone(engine, projectId)
  assert.equal(result.phase, 'completed', JSON.stringify(result.blocked))
  assert.equal(fake.counts.writer, 3)
  assert.equal(fake.counts.unitReviewerBatch, 1)
  const secondWriter = fake.callsOf('writer')[1]
  assert.ok(secondWriter.prompt.includes('上一次撰写未被接受'), 'resumed writer receives previous-attempt feedback')
  assert.ok(secondWriter.prompt.includes('太短'), 'mechanical issue is fed back')
})

test('dynamic writing: structural review failure splits 3→2+1 on the existing drafts and commits all three without rewriting', async () => {
  const outline = threeUnitOutline()
  let first = true
  const { fake, engine, projectId } = await setup({
    outline,
    config: { maxSubagentRetries: 0 },
    overrides: {
      unitReviewerBatch: () => {
        if (first) {
          first = false
          // Missing U03: schema-valid but semantically incomplete.
          return { reviews: ['U01', 'U02'].map((unitId) => ({ unitId, verdict: 'pass', summary: '通过', issues: [] })) }
        }
        return { reviews: ['U01', 'U02'].map((unitId) => ({ unitId, verdict: 'pass', summary: '通过', issues: [] })) }
      },
    },
  })
  let gate = null
  for (let i = 0; i < 20; i++) {
    gate = await engine.advance(projectId, ctx)
    if (gate.phase === 'awaiting_outline_approval') break
    if (gate.action === 'outline_auto_approved') break
  }
  // requireOutlineApproval=false: next advance enters writing.
  const firstWindow = await engine.advance(projectId, ctx)
  assert.equal(firstWindow.action, 'window_accepted', JSON.stringify(firstWindow))
  assert.deepEqual(firstWindow.unitIds, ['U01', 'U02', 'U03'])
  // All three drafts were checkpointed before the first review call; the
  // structural fallback only re-partitions review and never rewrites prose.
  assert.equal(fake.counts.writer, 3, 'no draft is rewritten for a structural review failure')
  assert.equal(fake.counts.unitReviewerBatch, 2)
  assert.equal(fake.counts.unitReviewer, 1, 'the split-tail U03 uses the existing single reviewer role')
  const state = await engine.loadState(engine.projectDir(projectId))
  assert.equal(state.writing.index, 3)
  assert.equal(state.writing.window, null)
  assert.equal(state.writing.windowFailures, 0)
})

test('dynamic writing: persistent missing batch items recursively fall back to single reviewers on existing drafts', async () => {
  const outline = threeUnitOutline()
  let batchCall = 0
  const { fake, engine, projectId } = await setup({
    outline,
    config: { maxSubagentRetries: 0 },
    overrides: {
      unitReviewerBatch: () => {
        batchCall += 1
        // First call (3 units) and second call (2 units) both structurally incomplete.
        return { reviews: ['U01'].map((unitId) => ({ unitId, verdict: 'pass', summary: '通过', issues: [] })) }
      },
    },
  })
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'writing') break
  }
  const w1 = await engine.advance(projectId, ctx)
  assert.equal(w1.action, 'window_accepted', JSON.stringify(w1))
  assert.deepEqual(w1.unitIds, ['U01', 'U02', 'U03'])
  const state1 = await engine.loadState(engine.projectDir(projectId))
  assert.equal(state1.writing.index, 3)
  assert.equal(state1.writing.windowFailures, 0, 'budget resets after a committed window')
  assert.equal(fake.counts.unitReviewer, 3)
  assert.equal(fake.counts.writer, 3, 'single fallback reviews the already drafted units')
  assert.equal(batchCall, 2)
})

test('dynamic writing: 10 units in 5 windows under persistent missing batch reviews stays at 10 writer calls', async () => {
  const outline = wideOutline(10)
  const { fake, engine, projectId } = await setup({
    outline,
    config: { maxSubagentRetries: 0, dynamicWindow: { review: { maxUnits: 2 } } },
    overrides: {
      // Always structurally incomplete for any batch size > 1.
      unitReviewerBatch: () => ({ reviews: [] }),
      writer: (req) => {
        const id = /U(\d{2})-a\d+/.exec(req.label)?.[1]
        if (id === '01') return { text: U01_TEXT, usedFactIds: ['F001'], endingSummary: '本段说明光合作用的能量转化效率约为3%。', newTerms: [{ term: '光合作用', definition: '植物把光能转化为化学能的过程。' }], openIssues: [] }
        return { text: U02_TEXT, usedFactIds: ['F002'], endingSummary: '提升效率有价值，但也要关注成本与推广条件。', newTerms: [], openIssues: [] }
      },
    },
  })
  const { result, seen } = await runToDone(engine, projectId)
  assert.equal(result.phase, 'completed', JSON.stringify(result.blocked))
  const accepted = seen.filter((r) => r.action === 'window_accepted')
  assert.equal(accepted.length, 5, 'ten related units planned as five 2-unit windows')
  assert.ok(accepted.every((r) => r.unitIds.length === 2))
  assert.equal(fake.counts.writer, 10, 'no draft is ever rewritten because only review falls back')
  assert.equal(fake.counts.unitReviewerBatch, 5, 'each 2-unit batch fails once before single fallback')
  assert.equal(fake.counts.unitReviewer, 10)
  const state = await engine.loadState(engine.projectDir(projectId))
  assert.equal(state.writing.index, 10)
  assert.equal(state.writing.windowFailures, 0)
})

test('dynamic writing: after a content repair the learned single-review fallback re-checks the updated context without burning the structural budget', async () => {
  const outline = threeUnitOutline()
  const issue = { severity: 'major', problem: '开头的概念定义不够清楚', suggestion: '先说明光合作用的定义，再给数据' }
  let u01Reviews = 0
  const u02ReviewPrompts = []
  const { fake, engine, projectId } = await setup({
    outline,
    config: { maxSubagentRetries: 0, dynamicWindow: { adaptiveSplit: true } },
    overrides: {
      // Persistent missing items: any multi-unit batch structurally fails.
      unitReviewerBatch: () => ({ reviews: [] }),
      unitReviewer: (req) => {
        const id = /U(\d+)-a\d+/.exec(String(req.label))?.[1]
        if (id === '01') {
          u01Reviews += 1
          if (u01Reviews === 1) return { verdict: 'revise', summary: '需补充定义', issues: [issue] }
          return { verdict: 'pass', summary: '复查通过', issues: [] }
        }
        if (id === '02') u02ReviewPrompts.push(String(req.prompt))
        return { verdict: 'pass', summary: '通过', issues: [] }
      },
      writer: (req) => {
        const m = /U(\d+)-a(\d+)/.exec(String(req.label))
        const id = m?.[1]
        const attempt = m?.[2]
        if (id === '01' && attempt === '1') {
          return { text: U01_TEXT, usedFactIds: ['F001'], endingSummary: '旧摘要：只是普通能量转化。', newTerms: [], openIssues: [] }
        }
        if (id === '01') {
          return {
            text: U01_TEXT, usedFactIds: ['F001'], endingSummary: '新摘要：先定义光合作用，再说明约3%的能量转化效率。',
            newTerms: [{ term: '光合作用', definition: '植物把光能转化为化学能的过程。' }], openIssues: [],
          }
        }
        return { text: U02_TEXT, usedFactIds: ['F002'], endingSummary: '提升效率有价值，但也要关注成本与推广条件。', newTerms: [], openIssues: [] }
      },
    },
  })
  const { result } = await runToDone(engine, projectId)
  assert.equal(result.phase, 'completed', JSON.stringify(result.blocked))
  assert.equal(fake.counts.writer, 4, 'only the failing U01 is rewritten as U01-a2; U02/U03 are never redrafted')
  assert.equal(fake.counts.unitReviewerBatch, 2, 'the fallback learns singles and does not re-fail batches on the repaired suffix')
  assert.equal(fake.counts.unitReviewer, 6, 'initial singles for U01/U02/U03 plus updated-context suffix re-review')
  assert.equal(u02ReviewPrompts.length, 2)
  assert.ok(u02ReviewPrompts[0].includes('旧摘要：只是普通能量转化。'))
  assert.ok(u02ReviewPrompts[1].includes('新摘要：先定义光合作用，再说明约3%的能量转化效率。'), 'downstream suffix re-review sees the repaired temporary summary')
  assert.ok(u02ReviewPrompts[1].includes('植物把光能转化为化学能的过程'), 'downstream suffix re-review sees new terms from the repair')
  const state = await engine.loadState(engine.projectDir(projectId))
  assert.equal(state.writing.units.U01.attempts, 2)
  assert.equal(state.writing.units.U02.attempts, 1)
  assert.equal(state.writing.units.U03.attempts, 1)
  assert.equal(state.writing.windowFailures, 0)
})

test('dynamic writing: shared structural budget exhaustion blocks with checkpoint, and approve retry resets only budgets', async () => {
  const outline = wideOutline(10)
  let allowPass = false
  const { fake, engine, projectId } = await setup({
    outline,
    config: { maxSubagentRetries: 0, dynamicWindow: { review: { maxUnits: 10 }, adaptiveSplit: true } },
    overrides: {
      unitReviewerBatch: (req) => {
        const ids = [...String(req.prompt).matchAll(/<unit-review[^>]*unit-id="(U\d+)"/g)].map((m) => m[1])
        if (!allowPass) return { reviews: [] }
        return { reviews: ids.map((unitId) => ({ unitId, verdict: 'pass', summary: '通过', issues: [] })) }
      },
      unitReviewer: () => (allowPass ? approveReview() : { verdict: 'pass', summary: 'ok', issues: [] }),
      writer: (req, n, f) => {
        const id = /U(\d{2})-a\d+/.exec(req.label)?.[1]
        if (id === '01') return { text: U01_TEXT, usedFactIds: ['F001'], endingSummary: '本段说明光合作用的能量转化效率约为3%。', newTerms: [{ term: '光合作用', definition: '植物把光能转化为化学能的过程。' }], openIssues: [] }
        return { text: U02_TEXT, usedFactIds: ['F002'], endingSummary: '提升效率有价值，但也要关注成本与推广条件。', newTerms: [], openIssues: [] }
      },
    },
  })
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'writing') break
  }
  const blocked = await engine.advance(projectId, ctx)
  assert.equal(blocked.phase, 'blocked', JSON.stringify(blocked))
  assert.equal(blocked.blocked.returnPhase, 'writing')
  assert.equal(blocked.blocked.code, 'OUTPUT_INVALID')
  const state = await engine.loadState(engine.projectDir(projectId))
  assert.equal(state.writing.windowFailures, 4, '10→5→3→2 consumed 3 shared failures; the 4th at 2 units exceeds the bound before shrinking again')
  assert.equal(state.writing.index, 0)
  assert.ok(state.writing.window, 'blocked state keeps the current smaller window and its drafts')
  const attemptsBefore = state.writing.units.U01.attempts
  allowPass = true
  const retried = await engine.approve(projectId, { decision: 'retry', feedback: '已修复批量输出，请继续' }, ctx)
  assert.equal(retried.action, 'retried')
  const { result } = await runToDone(engine, projectId)
  assert.equal(result.phase, 'completed', JSON.stringify(result.blocked))
  const finalState = await engine.loadState(engine.projectDir(projectId))
  assert.equal(finalState.writing.windowFailures, 0)
  assert.ok(finalState.writing.units.U01.attempts >= attemptsBefore)
})

test('dynamic writing: actual prose maxChars trims the window and prefetched draft is reused without a duplicate writer call', async () => {
  const { fake, engine, projectId } = await setup({
    config: { dynamicWindow: { review: { maxChars: 120 } } },
  })
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'writing') break
  }
  const w1 = await engine.advance(projectId, ctx)
  assert.equal(w1.action, 'window_accepted', JSON.stringify(w1))
  assert.deepEqual(w1.unitIds, ['U01'])
  const state1 = await engine.loadState(engine.projectDir(projectId))
  assert.equal(state1.writing.index, 1)
  assert.equal(state1.writing.prefetched.unitId, 'U02')
  assert.equal(state1.writing.window, null)
  assert.equal(fake.counts.writer, 2, 'U02 draft was prefetched after the actual-length cut')
  const w2 = await engine.advance(projectId, ctx)
  assert.equal(w2.action, 'window_accepted', JSON.stringify(w2))
  assert.deepEqual(w2.unitIds, ['U02'])
  assert.equal(fake.counts.writer, 2, 'prefetched draft reused, no extra writer call')
  assert.equal(fake.counts.unitReviewer, 2)
  assert.equal(fake.counts.unitReviewerBatch, 0)
})

test('dynamic writing: abort during batch review preserves draft checkpoints and resumes without rewriting', async () => {
  let abortedOnce = false
  let reviewCalls = 0
  const { fake, engine, projectId } = await setup({
    fakeWrap: (inner) => ({
      async run(req) {
        if (req.role === 'unitReviewerBatch') {
          reviewCalls += 1
          if (!abortedOnce) {
            abortedOnce = true
            const error = new Error('cancelled during review')
            error.code = 'ABORTED'
            error.name = 'AbortError'
            throw error
          }
        }
        return inner.run(req)
      },
    }),
  })
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'writing') break
  }
  const aborted = await engine.advance(projectId, ctx)
  assert.equal(aborted.code, 'ABORTED')
  assert.equal(aborted.ok, false)
  const projectDir = engine.projectDir(projectId)
  const state = await engine.loadState(projectDir)
  assert.equal(state.writing.index, 0)
  assert.deepEqual(state.writing.window.unitIds, ['U01', 'U02'])
  assert.deepEqual(Object.keys(state.writing.window.drafts), ['U01', 'U02'])
  let committed = []
  try { committed = await readdir(join(projectDir, 'units')) } catch { committed = [] }
  assert.deepEqual(committed, [])
  assert.equal(fake.counts.writer, 2)
  const resumed = await engine.advance(projectId, ctx)
  assert.equal(resumed.action, 'window_accepted', JSON.stringify(resumed))
  assert.deepEqual(resumed.unitIds, ['U01', 'U02'])
  assert.equal(fake.counts.writer, 2, 'resume reuses both checkpointed drafts')
  assert.equal(reviewCalls, 2)
  const { result } = await runToDone(engine, projectId)
  assert.equal(result.phase, 'completed', JSON.stringify(result.blocked))
})

// ---------------------------------------------------------- dynamic polish

test('dynamic polish: batch candidate + batch fidelity, per-unit mechanical checks, and unchanged candidates skip guard', async () => {
  const { fake, engine, projectId } = await setup({
    overrides: {
      windowPolisher: (req) => ({
        polished: parseOriginalForBatch(req).map(({ unitId, original }) => ({ unitId, polishedText: original, changes: [], meaningPreserved: true })),
      }),
      finalSmoother: () => ({ replacements: [] }),
    },
  })
  const { result, seen } = await runToDone(engine, projectId)
  assert.equal(result.phase, 'completed', JSON.stringify(result.blocked))
  assert.ok(seen.some((r) => r.action === 'polish_window_done'))
  assert.equal(fake.counts.windowPolisher, 1)
  assert.equal(fake.counts.windowFidelityGuard, 0, 'identical candidates skip independent fidelity guard')
  assert.equal(fake.counts.polisher, 0)
  assert.equal(fake.counts.fidelityGuard, 0)
  const report = JSON.parse(await readFile(join(engine.projectDir(projectId), 'report.json'), 'utf8'))
  assert.equal(report.polish.accepted, 2)
  assert.equal(report.polish.keptOriginal, 0)
  assert.ok(report.units.every((u) => u.status === 'accepted' && u.finalSource === 'original_unchanged'))
})

test('dynamic polish: batch changed candidates use batch guard; mechanical failure targets only that unit on retry and keeps passing results cached', async () => {
  let batchPolishCall = 0
  let singlePolishCall = 0
  const { fake, engine, projectId } = await setup({
    overrides: {
      windowPolisher: (req) => {
        batchPolishCall += 1
        return {
          polished: parseOriginalForBatch(req).map(({ unitId, original }) => ({
            unitId, polishedText: polishOnce(original), changes: ['调整句尾表达'],
            // U02 fails its own self-check; U01 is a valid changed candidate.
            meaningPreserved: unitId !== 'U02',
          })),
        }
      },
      polisher: (req) => {
        singlePolishCall += 1
        const original = parseOriginalForSingle(req)
        return { polishedText: polishOnce(original), changes: ['重试后调整句尾表达'], meaningPreserved: true }
      },
    },
  })
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'polish') break
  }
  const rejected = await engine.advance(projectId, ctx)
  assert.equal(rejected.action, 'polish_rejected', JSON.stringify(rejected))
  assert.deepEqual(rejected.failures.map((x) => x.unitId), ['U02'])
  assert.equal(fake.counts.windowPolisher, 1)
  assert.equal(fake.counts.fidelityGuard, 1, 'U01 valid changed candidate is guarded while U02 is mechanically rejected')
  const midState = await engine.loadState(engine.projectDir(projectId))
  assert.equal(midState.polish.window.results.U01.status, 'accepted', 'passing result is cached in the uncommitted window')
  assert.equal(midState.polish.index, 0, 'window commits only when all units resolve')
  const done = await engine.advance(projectId, ctx)
  assert.equal(done.action, 'polish_window_done', JSON.stringify(done))
  assert.equal(fake.counts.windowPolisher, 1, 'passing U01 is not regenerated')
  assert.equal(singlePolishCall, 1, 'only failed U02 retries through single-unit polisher')
  assert.equal(fake.counts.polisher, 1)
  assert.equal(fake.counts.fidelityGuard, 2)
  const { result: completed } = await runToDone(engine, projectId)
  assert.equal(completed.phase, 'completed')
  const report = JSON.parse(await readFile(join(engine.projectDir(projectId), 'report.json'), 'utf8'))
  assert.equal(report.polish.accepted, 2)
  const log = await readFile(join(engine.projectDir(projectId), 'polish-log.jsonl'), 'utf8')
  assert.ok(log.includes('rejected') && log.includes('U02'))
})

test('dynamic polish: maxPolishRetries exhaustion keeps the original paragraph with visible warnings and log', async () => {
  const { fake, engine, projectId } = await setup({
    config: { maxPolishRetries: 1 },
    overrides: {
      windowPolisher: (req) => ({
        polished: parseOriginalForBatch(req).map(({ unitId, original }) => ({
          unitId, polishedText: polishOnce(original), changes: [], meaningPreserved: unitId !== 'U02',
        })),
      }),
      polisher: (req) => ({ polishedText: polishOnce(parseOriginalForSingle(req)), changes: [], meaningPreserved: false }),
      finalSmoother: () => ({ replacements: [] }),
    },
  })
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'polish') break
  }
  const r1 = await engine.advance(projectId, ctx)
  assert.equal(r1.action, 'polish_rejected')
  const r2 = await engine.advance(projectId, ctx)
  assert.equal(r2.action, 'polish_window_done', JSON.stringify(r2))
  assert.equal(r2.outcomes.find((x) => x.unitId === 'U02').status, 'kept_original')
  const { result: completed } = await runToDone(engine, projectId)
  assert.equal(completed.phase, 'completed')
  const report = JSON.parse(await readFile(join(engine.projectDir(projectId), 'report.json'), 'utf8'))
  assert.equal(report.polish.accepted, 1)
  assert.equal(report.polish.keptOriginal, 1)
  const u2 = report.units.find((u) => u.unitId === 'U02')
  assert.equal(u2.status, 'kept_original')
  assert.equal(u2.finalSource, 'original_unchanged')
  assert.ok(report.warnings.some((w) => w.includes('U02') && w.includes('保留润色前原文')))
  const log = await readFile(join(engine.projectDir(projectId), 'polish-log.jsonl'), 'utf8')
  assert.ok(log.includes('kept_original'))
  assert.equal(fake.counts.windowPolisher, 1)
  assert.equal(fake.counts.polisher, 1)
})

test('dynamic polish: batch structural failure shrinks 3→2+1 and remaining units fall back to single polisher/guard roles', async () => {
  const outline = threeUnitOutline()
  let batchPolishCalls = 0
  let windowGuardCalls = 0
  const { fake, engine, projectId } = await setup({
    outline,
    config: { maxSubagentRetries: 0 },
    overrides: {
      windowPolisher: (req) => {
        batchPolishCalls += 1
        const items = parseOriginalForBatch(req)
        if (items.length === 3) {
          // Drop the last unit: semantic failure after schema pass.
          return { polished: items.slice(0, 2).map(({ unitId, original }) => ({ unitId, polishedText: polishOnce(original), changes: [], meaningPreserved: true })) }
        }
        return { polished: items.map(({ unitId, original }) => ({ unitId, polishedText: polishOnce(original), changes: [], meaningPreserved: true })) }
      },
      windowFidelityGuard: (req) => {
        windowGuardCalls += 1
        const ids = [...String(req.prompt).matchAll(/<guard-task[^>]*unit-id="(U\d+)"/g)].map((m) => m[1])
        return { reviews: ids.map((unitId) => ({ unitId, verdict: 'pass', summary: '通过', drifts: [] })) }
      },
      polisher: (req) => ({ polishedText: polishOnce(parseOriginalForSingle(req)), changes: [], meaningPreserved: true }),
      finalSmoother: () => ({ replacements: [] }),
    },
  })
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'polish') break
  }
  const first = await engine.advance(projectId, ctx)
  assert.equal(first.action, 'polish_window_done', JSON.stringify(first))
  assert.deepEqual(first.unitIds, ['U01', 'U02'])
  assert.equal(batchPolishCalls, 2)
  assert.equal(windowGuardCalls, 1)
  const second = await engine.advance(projectId, ctx)
  assert.equal(second.action, 'polish_window_done', JSON.stringify(second))
  assert.deepEqual(second.unitIds, ['U03'])
  assert.equal(fake.counts.polisher, 1, 'the deferred third unit uses the existing single polisher')
  assert.equal(fake.counts.fidelityGuard, 1, 'and the existing single fidelity guard')
  assert.equal(fake.counts.windowPolisher, 2)
  assert.equal(fake.counts.windowFidelityGuard, 1)
})

test('dynamic polish: batch fidelity structural failure shrinks independently (3→2+1) without rejecting valid candidates', async () => {
  const outline = threeUnitOutline()
  let guardCall = 0
  const { fake, engine, projectId } = await setup({
    outline,
    config: { maxSubagentRetries: 0 },
    overrides: {
      windowFidelityGuard: () => {
        guardCall += 1
        if (guardCall === 1) {
          // Missing U03: schema-valid but semantically incomplete, forcing guard-only shrink.
          return { reviews: ['U01', 'U02'].map((unitId) => ({ unitId, verdict: 'pass', summary: '通过', drifts: [] })) }
        }
        return { reviews: ['U01', 'U02'].map((unitId) => ({ unitId, verdict: 'pass', summary: '通过', drifts: [] })) }
      },
      finalSmoother: () => ({ replacements: [] }),
    },
  })
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'polish') break
  }
  const done = await engine.advance(projectId, ctx)
  assert.equal(done.action, 'polish_window_done', JSON.stringify(done))
  assert.deepEqual(done.unitIds, ['U01', 'U02', 'U03'])
  assert.ok(done.outcomes.every((o) => o.status === 'accepted'))
  assert.equal(fake.counts.windowPolisher, 1, 'polisher is not regenerated by guard shrink')
  assert.equal(fake.counts.windowFidelityGuard, 2)
  assert.equal(fake.counts.fidelityGuard, 1, 'U03 guard falls back to single fidelityGuard')
  const state = await engine.loadState(engine.projectDir(projectId))
  assert.equal(state.polish.index, 3)
  assert.equal(state.polish.windowFailures, 0)
})

test('dynamic polish: guard verdict fail or reported drift rejects only that candidate, then retries via single role', async () => {
  let guardBatchCall = 0
  let guardSingleCall = 0
  const { fake, engine, projectId } = await setup({
    overrides: {
      windowFidelityGuard: () => {
        guardBatchCall += 1
        return { reviews: [
          { unitId: 'U01', verdict: 'pass', summary: '保真通过', drifts: [] },
          { unitId: 'U02', verdict: 'fail', summary: '改变了条件强度', drifts: [{ type: 'hedging', original: '可能', polished: '必然', problem: '把可能性改成必然性' }] },
        ] }
      },
      fidelityGuard: () => {
        guardSingleCall += 1
        return { verdict: 'pass', summary: '重试后保真通过', drifts: [] }
      },
      polisher: (req) => ({ polishedText: polishOnce(parseOriginalForSingle(req)), changes: ['重试调整'], meaningPreserved: true }),
      finalSmoother: () => ({ replacements: [] }),
    },
  })
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'polish') break
  }
  const rejected = await engine.advance(projectId, ctx)
  assert.equal(rejected.action, 'polish_rejected', JSON.stringify(rejected))
  assert.deepEqual(rejected.failures.map((x) => x.unitId), ['U02'])
  const mid = await engine.loadState(engine.projectDir(projectId))
  assert.equal(mid.polish.window.results.U01.status, 'accepted')
  assert.equal(mid.polish.window.candidates.U01, undefined, 'accepted U01 candidate is not regenerated')
  const done = await engine.advance(projectId, ctx)
  assert.equal(done.action, 'polish_window_done', JSON.stringify(done))
  assert.equal(done.outcomes.find((o) => o.unitId === 'U02').status, 'accepted')
  assert.equal(guardBatchCall, 1)
  assert.equal(guardSingleCall, 1)
  assert.equal(fake.counts.windowPolisher, 1)
  assert.equal(fake.counts.polisher, 1)
})

test('dynamic polish: actual baseline text length caps the polish window; oversized single unit still proceeds', async () => {
  const { fake, engine, projectId } = await setup({
    config: { dynamicWindow: { polish: { maxChars: 100 } } },
    overrides: { finalSmoother: () => ({ replacements: [] }) },
  })
  // Each baseline is ~57–72 chars: only one fits maxChars=100 despite relatedness.
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'polish') break
  }
  const p1 = await engine.advance(projectId, ctx)
  assert.equal(p1.action, 'polish_window_done', JSON.stringify(p1))
  assert.deepEqual(p1.unitIds, ['U01'])
  const p2 = await engine.advance(projectId, ctx)
  assert.equal(p2.action, 'polish_window_done', JSON.stringify(p2))
  assert.deepEqual(p2.unitIds, ['U02'])
  assert.equal(fake.counts.windowPolisher, 0)
  assert.equal(fake.counts.polisher, 2)
  assert.equal(fake.counts.windowFidelityGuard, 0)
  assert.equal(fake.counts.fidelityGuard, 2)
})

test('dynamic polish: abort after candidate generation resumes validation and guard without regenerating candidates', async () => {
  let guardThrew = false
  let windowGuardCalls = 0
  const { fake, engine, projectId } = await setup({
    fakeWrap: (inner) => ({
      async run(req) {
        if (req.role === 'windowFidelityGuard') {
          windowGuardCalls += 1
          if (!guardThrew) {
            guardThrew = true
            const error = new Error('cancelled during guard')
            error.code = 'ABORTED'
            error.name = 'AbortError'
            throw error
          }
        }
        return inner.run(req)
      },
    }),
  })
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'polish') break
  }
  const aborted = await engine.advance(projectId, ctx)
  assert.equal(aborted.code, 'ABORTED')
  assert.equal(aborted.ok, false)
  const state = await engine.loadState(engine.projectDir(projectId))
  assert.equal(state.polish.index, 0)
  assert.equal(state.polish.window.unitIds.length, 2)
  assert.deepEqual(Object.keys(state.polish.window.candidates).sort(), ['U01', 'U02'])
  assert.equal(fake.counts.windowPolisher, 1)
  const resumed = await engine.advance(projectId, ctx)
  assert.equal(resumed.action, 'polish_window_done', JSON.stringify(resumed))
  assert.equal(fake.counts.windowPolisher, 1, 'resume validates cached candidates without another polisher call')
  assert.equal(windowGuardCalls, 2)
  const p = await engine.advance(projectId, ctx)
  assert.equal(p.phase, 'final_smooth')
})

test('dynamic polish: unchanged final smoother replacement skips fidelity guard and is reported as skipped', async () => {
  const { fake, engine, projectId } = await setup({
    overrides: {
      windowPolisher: (req) => ({
        polished: parseOriginalForBatch(req).map(({ unitId, original }) => ({ unitId, polishedText: original, changes: [], meaningPreserved: true })),
      }),
      finalSmoother: () => ({ replacements: [{ unitId: 'U02', polishedText: U02_TEXT, changeSummary: '仅调整表述，实际无需改动' }] }),
    },
  })
  const { result } = await runToDone(engine, projectId)
  assert.equal(result.phase, 'completed', JSON.stringify(result.blocked))
  assert.equal(fake.counts.windowFidelityGuard, 0)
  assert.equal(fake.counts.fidelityGuard, 0, 'identical smoother replacement does not call fidelity guard')
  const report = JSON.parse(await readFile(join(engine.projectDir(projectId), 'report.json'), 'utf8'))
  assert.equal(report.smoothing.skipped, 1)
  assert.equal(report.smoothing.applied, 0)
})

// ---------------------------------------------------------- role timeouts

test('dynamic writing: a hanging batch reviewer hits batchTimeoutMs and splits the review on existing drafts', async () => {
  const outline = threeUnitOutline()
  const batchRequests = []
  const { fake, engine, projectId } = await setup({
    outline,
    config: { dynamicWindow: { batchTimeoutMs: 50 } },
    fakeWrap: (inner) => ({
      run(req) {
        if (req.role === 'unitReviewerBatch') {
          batchRequests.push(req)
          if (batchRequests.length === 1) return new Promise(() => {})
        }
        return inner.run(req)
      },
    }),
  })
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'writing') break
  }
  const startedAt = Date.now()
  const accepted = await engine.advance(projectId, ctx)
  assert.equal(accepted.action, 'window_accepted', JSON.stringify(accepted))
  assert.deepEqual(accepted.unitIds, ['U01', 'U02', 'U03'])
  assert.ok(Date.now() - startedAt >= 40, 'the configured timeout actually elapsed')
  assert.equal(batchRequests.length, 2, 'timed-out 3-unit batch is re-reviewed as a 2-unit batch')
  assert.ok(batchRequests.every((req) => req.timeoutMs === 50), 'batch review receives the configured timeout')
  assert.equal(fake.counts.writer, 3, 'timeout does not cause any prose rewrite')
  assert.equal(fake.counts.unitReviewerBatch, 1)
  assert.equal(fake.counts.unitReviewer, 1)
  const state = await engine.loadState(engine.projectDir(projectId))
  assert.equal(state.writing.index, 3)
  assert.equal(state.writing.windowFailures, 0)
})

test('dynamic polish: a hanging batch polisher hits batchTimeoutMs and shrinks 3→2+1', async () => {
  const outline = threeUnitOutline()
  const polishRequests = []
  const { fake, engine, projectId } = await setup({
    outline,
    config: { dynamicWindow: { batchTimeoutMs: 50 } },
    overrides: {
      finalSmoother: () => ({ replacements: [] }),
      polisher: (req) => ({ polishedText: polishOnce(parseOriginalForSingle(req)), changes: ['调整句尾表达'], meaningPreserved: true }),
    },
    fakeWrap: (inner) => ({
      run(req) {
        if (req.role === 'windowPolisher') {
          polishRequests.push(req)
          if (polishRequests.length === 1) return new Promise(() => {})
        }
        return inner.run(req)
      },
    }),
  })
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'polish') break
  }
  const first = await engine.advance(projectId, ctx)
  assert.equal(first.action, 'polish_window_done', JSON.stringify(first))
  assert.deepEqual(first.unitIds, ['U01', 'U02'])
  assert.equal(polishRequests.length, 2, 'timed-out 3-unit polish retries as a 2-unit batch')
  assert.ok(polishRequests.every((req) => req.timeoutMs === 50), 'batch polish receives the configured timeout')
  const second = await engine.advance(projectId, ctx)
  assert.equal(second.action, 'polish_window_done', JSON.stringify(second))
  assert.deepEqual(second.unitIds, ['U03'])
  assert.equal(fake.counts.windowPolisher, 1)
  assert.equal(fake.counts.polisher, 1)
  assert.ok(fake.callsOf('polisher').every((req) => req.timeoutMs === 50))
  const { result } = await runToDone(engine, projectId)
  assert.equal(result.phase, 'completed', JSON.stringify(result.blocked))
  const state = await engine.loadState(engine.projectDir(projectId))
  assert.equal(state.polish.index, 3)
  assert.equal(state.polish.windowFailures, 0)
})

test('dynamic polish: a hanging batch fidelity guard hits batchTimeoutMs and splits to singles', async () => {
  const outline = threeUnitOutline()
  const guardRequests = []
  const { fake, engine, projectId } = await setup({
    outline,
    config: { dynamicWindow: { batchTimeoutMs: 50 } },
    overrides: { finalSmoother: () => ({ replacements: [] }) },
    fakeWrap: (inner) => ({
      run(req) {
        if (req.role === 'windowFidelityGuard') {
          guardRequests.push(req)
          if (guardRequests.length === 1) return new Promise(() => {})
        }
        return inner.run(req)
      },
    }),
  })
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'polish') break
  }
  const done = await engine.advance(projectId, ctx)
  assert.equal(done.action, 'polish_window_done', JSON.stringify(done))
  assert.deepEqual(done.unitIds, ['U01', 'U02', 'U03'])
  assert.ok(done.outcomes.every((o) => o.status === 'accepted'))
  assert.equal(guardRequests.length, 2, 'timed-out 3-unit guard retries as a 2-unit batch')
  assert.ok(guardRequests.every((req) => req.timeoutMs === 50), 'batch guard receives the configured timeout')
  assert.equal(fake.counts.windowFidelityGuard, 1)
  assert.equal(fake.counts.fidelityGuard, 1, 'U03 uses the existing single fidelity guard')
  assert.equal(fake.counts.windowPolisher, 1, 'guard timeout does not regenerate candidates')
  assert.ok(fake.callsOf('fidelityGuard').every((req) => req.timeoutMs === 50))
  const state = await engine.loadState(engine.projectDir(projectId))
  assert.equal(state.polish.windowFailures, 0)
})

test('dynamic writing: external cancellation during a timed batch propagates ABORTED promptly and preserves checkpoints', async () => {
  const outline = threeUnitOutline()
  let controller = null
  let firstBatchSignalAborted = false
  let batchSeen = 0
  const { fake, engine, projectId } = await setup({
    outline,
    config: { dynamicWindow: { batchTimeoutMs: 5000 } },
    fakeWrap: (inner) => ({
      run(req) {
        if (req.role === 'unitReviewerBatch') {
          batchSeen += 1
          if (batchSeen === 1) {
            req.signal?.addEventListener('abort', () => { firstBatchSignalAborted = true }, { once: true })
            setTimeout(() => controller.abort(), 10)
            return new Promise(() => {})
          }
        }
        return inner.run(req)
      },
    }),
  })
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'writing') break
  }
  controller = new AbortController()
  const startedAt = Date.now()
  const aborted = await engine.advance(projectId, { parent: PARENT, signal: controller.signal })
  assert.equal(aborted.code, 'ABORTED')
  assert.equal(aborted.ok, false)
  assert.ok(Date.now() - startedAt < 1000, 'external abort wins over the much longer batch timeout')
  assert.equal(firstBatchSignalAborted, true, 'the timeout signal passed to the adapter is aborted too')
  const projectDir = engine.projectDir(projectId)
  const state = await engine.loadState(projectDir)
  assert.equal(state.phase, 'writing')
  assert.equal(state.writing.index, 0)
  assert.equal(state.writing.windowFailures, 0, 'external cancellation must not consume structural failure budget')
  assert.deepEqual(state.writing.window.unitIds, ['U01', 'U02', 'U03'])
  assert.deepEqual(Object.keys(state.writing.window.drafts), ['U01', 'U02', 'U03'])
  let committed = []
  try { committed = await readdir(join(projectDir, 'units')) } catch { committed = [] }
  assert.deepEqual(committed, [])
  assert.equal(fake.counts.writer, 3)
  const resumed = await engine.advance(projectId, ctx)
  assert.equal(resumed.action, 'window_accepted', JSON.stringify(resumed))
  assert.deepEqual(resumed.unitIds, ['U01', 'U02', 'U03'])
  assert.equal(fake.counts.writer, 3, 'resume reuses all checkpoint drafts')
  assert.equal(batchSeen, 2, 'the cancelled batch is resumed once, without an extra split attempt')
})

// ---------------------------------------------------------- asset reuse/compat

async function publishMicro(cwd, config, id, stages, marker) {
  const root = libraryRoot('local', { cwd, stateDir: config.stateDir, config })
  const content = {
    title: `微调 ${id}`, genre: '科普说明', language: '中文', stages,
    before: `${marker} 润色之前的长句子，拿来示范如何压缩表达。`,
    after: `${marker} 改写之后更清楚。`,
    reason: '删去重复铺垫，让句意直接出现。', applicability: '仅在表达阶段参考。',
    tags: ['表达'],
  }
  const draft = await writeAssetDraft({ root, kind: 'micro', id, content })
  return registerAssetDraft({ root, kind: 'micro', id, expectedDraftHash: draft.draftHash })
}

test('dynamic assets: reuseAssetSelection batches micro selection once per writing/polish window and reuses it across a repair', async () => {
  const cwd = await makeWorkspace()
  const config = normalizeConfig({
    globalLibraryDir: join(cwd, 'global-library'),
    requireOutlineApproval: false,
  })
  await publishMicro(cwd, config, 'write-tip', ['writing'], 'WRITING_MARK')
  await publishMicro(cwd, config, 'polish-tip', ['polish'], 'POLISH_MARK')
  let batchCall = 0
  const fake = makeFake({
    assetSelector: (req) => {
      const refs = [...String(req.prompt).matchAll(/\[(local:[^\]]+@\d+)\]/g)].map((m) => m[1])
      return { selections: refs.length ? [{ ref: refs[0], reason: '测试选择' }] : [] }
    },
    unitReviewerBatch: () => {
      batchCall += 1
      if (batchCall === 1) {
        return { reviews: [
          { unitId: 'U01', verdict: 'pass', summary: '通过', issues: [] },
          { unitId: 'U02', verdict: 'revise', summary: '返修', issues: [{ severity: 'major', problem: '第二段需要补全', suggestion: '补全推广条件' }] },
        ] }
      }
      return { reviews: ['U01', 'U02'].map((unitId) => ({ unitId, verdict: 'pass', summary: '通过', issues: [] })) }
    },
  })
  const engine = new ProgressiveWritingEngine({ cwd, adapter: fake, config })
  const started = await engine.start(START_ARGS, ctx)
  const projectId = started.projectId
  const { result } = await runToDone(engine, projectId)
  assert.equal(result.phase, 'completed', JSON.stringify(result.blocked))
  assert.equal(fake.counts.assetSelector, 2, 'one selector call for the writing window and one for the polish window')
  const selCalls = fake.callsOf('assetSelector')
  assert.ok(selCalls.every((c) => c.label.includes('window:U01+U02')), `selector labels should use window key: ${selCalls.map((c) => c.label).join(',')}`)
  assert.equal(fake.counts.writer, 3, 'one repair writer call shares the window selection')
  const writerPrompts = fake.callsOf('writer').map((c) => c.prompt)
  assert.ok(writerPrompts.every((p) => p.includes('WRITING_MARK')), 'all writer calls including repair receive the selected writing micro')
  assert.ok(fake.callsOf('windowPolisher')[0].prompt.includes('POLISH_MARK'))
  const state = await engine.loadState(engine.projectDir(projectId))
  const microTargets = Object.keys(state.assetSelectionDone.micro).map((k) => JSON.parse(k))
  const expressionTargets = microTargets.filter((t) => ['writing', 'polish'].includes(t[0]))
  assert.deepEqual(expressionTargets.map((t) => [t[0], t[2]]), [
    ['writing', 'window:U01+U02'],
    ['polish', 'window:U01+U02'],
  ], 'only window-key selections are recorded for writing and polish')
})

test('dynamic assets: reuseAssetSelection=false selects micro assets per unit and attempt', async () => {
  const cwd = await makeWorkspace()
  const config = normalizeConfig({
    globalLibraryDir: join(cwd, 'global-library'),
    requireOutlineApproval: false,
    dynamicWindow: { reuseAssetSelection: false },
  })
  await publishMicro(cwd, config, 'write-tip', ['writing'], 'WRITING_MARK')
  await publishMicro(cwd, config, 'polish-tip', ['polish'], 'POLISH_MARK')
  const fake = makeFake()
  const engine = new ProgressiveWritingEngine({ cwd, adapter: fake, config })
  const started = await engine.start(START_ARGS, ctx)
  const { result } = await runToDone(engine, started.projectId)
  assert.equal(result.phase, 'completed', JSON.stringify(result.blocked))
  assert.equal(fake.counts.assetSelector, 4, 'two writing units + two polish units select independently')
  const labels = fake.callsOf('assetSelector').map((c) => c.label)
  for (const unitId of ['U01', 'U02']) {
    assert.ok(labels.some((l) => l.includes(`-${unitId}-a1`)), `per-unit selector label for ${unitId}`)
  }
})

test('legacy compatibility: dynamicWindow.enabled=false writes a legacy marker; enabling config later cannot turn an existing project dynamic', async () => {
  const cwd = await makeWorkspace()
  const fake = makeFake()
  const legacyConfig = normalizeConfig({ dynamicWindow: { enabled: false } })
  const engine = new ProgressiveWritingEngine({ cwd, adapter: fake, config: legacyConfig })
  const started = await engine.start(START_ARGS, ctx)
  const projectId = started.projectId
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'awaiting_outline_approval') break
  }
  await engine.approve(projectId, { decision: 'approve' }, ctx)
  // A second engine on the same project has dynamic enabled in config, but
  // the persisted project marker keeps it on the sequential legacy path.
  const enabledConfig = normalizeConfig({ dynamicWindow: { enabled: true } })
  const engine2 = new ProgressiveWritingEngine({ cwd, adapter: fake, config: enabledConfig })
  const { result } = await runToDone(engine2, projectId)
  assert.equal(result.phase, 'completed', JSON.stringify(result.blocked))
  assert.equal(fake.counts.unitReviewerBatch, 0)
  assert.equal(fake.counts.windowPolisher, 0)
  const state = await engine2.loadState(engine2.projectDir(projectId))
  assert.deepEqual(state.dynamicWindow, { version: 1, enabled: false })
  assert.equal(state.writing.index, 2)
})

test('dynamic checkpoint: disabling dynamicWindow in config mid-project does not break an active dynamic window', async () => {
  let abortedOnce = false
  const { cwd, fake, engine, projectId, config } = await setup({
    fakeWrap: (inner) => ({
      async run(req) {
        if (req.role === 'unitReviewerBatch' && !abortedOnce) {
          abortedOnce = true
          const error = new Error('cancelled while a dynamic window is active')
          error.code = 'ABORTED'
          error.name = 'AbortError'
          throw error
        }
        return inner.run(req)
      },
    }),
  })
  for (let i = 0; i < 20; i++) {
    const r = await engine.advance(projectId, ctx)
    if (r.phase === 'writing') break
  }
  const aborted = await engine.advance(projectId, ctx)
  assert.equal(aborted.code, 'ABORTED')
  const projectDir = engine.projectDir(projectId)
  const mid = await engine.loadState(projectDir)
  assert.deepEqual(mid.dynamicWindow, { version: 1, enabled: true })
  assert.deepEqual(Object.keys(mid.writing.window.drafts), ['U01', 'U02'])
  assert.equal(fake.counts.writer, 2)
  // New engine instance on the same project with dynamicWindow.enabled=false.
  const disabledConfig = normalizeConfig({ ...config, dynamicWindow: { ...config.dynamicWindow, enabled: false } })
  const engine2 = new ProgressiveWritingEngine({ cwd, adapter: fake, config: disabledConfig })
  assert.equal(engine2.dynamicEnabled(mid), true, 'the persisted project marker, not current config, decides the active path')
  const resumed = await engine2.advance(projectId, ctx)
  assert.equal(resumed.action, 'window_accepted', JSON.stringify(resumed))
  assert.deepEqual(resumed.unitIds, ['U01', 'U02'])
  assert.equal(fake.counts.writer, 2, 'active window checkpoint resumes without rewriting drafts')
  assert.equal(fake.counts.unitReviewerBatch, 1)
  const { result } = await runToDone(engine2, projectId)
  assert.equal(result.phase, 'completed', JSON.stringify(result.blocked))
  assert.equal(fake.counts.unitReviewer, 0)
  assert.equal(fake.counts.windowPolisher, 1, 'later polish windows stay dynamic too')
  const end = await engine2.loadState(projectDir)
  assert.deepEqual(end.dynamicWindow, { version: 1, enabled: true })
})
