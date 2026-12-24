// v0.5.0 audit regressions: bounded selector timeout degrades cleanly, external
// cancellation never commits a fresh micro selection, and a failed asset-pool
// build falls back to manual assets instead of blocking the project.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeConfig, ProgressiveWritingEngine } from '../lib/engine.js'
import { libraryRoot, writeAssetDraft, registerAssetDraft } from '../lib/assets.js'
import {
  makeWorkspace, makeFake, START_ARGS, U01_TEXT, U02_TEXT,
} from './helpers.js'

const PARENT = { id: 'lead-v050-fixes' }
const signal = new AbortController().signal

function configFor(cwd, extra = {}) {
  return normalizeConfig({ globalLibraryDir: join(cwd, 'global-library'), dynamicWindow: { enabled: false }, ...extra })
}

async function publish(cwd, config, scope, kind, id, content) {
  const root = libraryRoot(scope, { cwd, stateDir: config.stateDir, config })
  const draft = await writeAssetDraft({ root, kind, id, content })
  return registerAssetDraft({ root, kind, id, expectedDraftHash: draft.draftHash })
}

async function readLog(engine, projectId) {
  const raw = await readFile(join(engine.projectDir(projectId), 'run-log.jsonl'), 'utf8')
  return raw.trim().split('\n').map((line) => JSON.parse(line))
}

const templateDoc = () => ({
  name: '递进论证模板',
  genre: '科普说明',
  language: '中文',
  description: '从现象到结论的递进结构',
  thesisGuide: '用一个可辩护的中心主张统领全文。',
  units: [
    { title: '说明现象', goal: '交代背景', keyPoints: ['现象'], weight: 1, transitionFromPrevious: '' },
    { title: '解释价值', goal: '用证据支撑主张', keyPoints: ['证据'], weight: 1, transitionFromPrevious: '承接现象' },
  ],
})

function writerResult(req) {
  const id = /U(\d{2})-a\d+/.exec(req.label)?.[1] === '02' ? 'U02' : 'U01'
  if (id === 'U01') {
    return {
      text: U01_TEXT, usedFactIds: ['F001'], endingSummary: '本段说明光合作用的能量转化效率约为3%。',
      newTerms: [{ term: '光合作用', definition: '植物把光能转化为化学能的过程。' }], openIssues: [],
    }
  }
  return {
    text: U02_TEXT, usedFactIds: ['F002'], endingSummary: '提升效率有价值，但也要关注成本与推广条件。',
    newTerms: [], openIssues: [],
  }
}

test('v0.5.0 fix: a hanging selector times out once, degrades visibly, and outline still completes', async () => {
  const cwd = await makeWorkspace()
  const config = configFor(cwd)
  await publish(cwd, config, 'local', 'template', 'argue-template', templateDoc())
  const fake = makeFake({ assetSelector: () => new Promise(() => {}) })
  const engine = new ProgressiveWritingEngine({
    cwd, adapter: fake, config: { ...config, assetSelectionTimeoutMs: 60 },
  })
  const started = await engine.start({ ...START_ARGS, outlineTemplates: [], microExamples: [], cases: [] }, { parent: PARENT, signal })
  assert.equal(started.ok, true)
  assert.equal(started.assetSelection.enabled, true)
  assert.equal(started.assetSelection.pool.counts.template, 1)

  let result = null
  for (let i = 0; i < 8; i++) {
    result = await engine.advance(started.projectId, { parent: PARENT, signal })
    assert.equal(result.ok, true, `advance should keep running after selector degradation: ${JSON.stringify(result).slice(0, 500)}`)
    if (result.phase === 'awaiting_outline_approval') break
  }
  assert.equal(result.phase, 'awaiting_outline_approval')
  assert.equal(fake.counts.assetSelector, 1, 'timeout is non-retryable for the selector call')
  assert.equal(fake.counts.outlineArchitect, 1, 'outline still runs on built-in fallback')
  assert.equal(result.assetSelection.degradedWarnings, 1)
  assert.deepEqual(result.assetSelection.selected.templates, [])

  const state = await engine.loadState(engine.projectDir(started.projectId))
  assert.equal(state.assetSelectionWarnings.length, 1)
  assert.equal(state.assetSelectionWarnings[0].code, 'SELECTION_TIMEOUT')
  assert.equal(state.assetSelectionWarnings[0].kind, 'template')
  assert.ok(state.warnings.some((w) => w.includes('超过 60ms 未完成') && w.includes('选择未生效')))
  assert.equal(state.assetSelectionDone.templates, true, 'a timed-out one-shot selection is finalized and not asked again for the same outline')

  const log = await readLog(engine, started.projectId)
  assert.equal(log.filter((e) => e.event === 'subagent_timeout' && e.role === 'assetSelector').length, 1)
  assert.equal(log.filter((e) => e.event === 'asset_selection_degraded' && e.code === 'SELECTION_TIMEOUT').length, 1)
  assert.equal(log.filter((e) => e.event === 'asset_selected').length, 0)
})

test('v0.5.0 fix: external cancellation during writing leaves no committed micro selection; retry selects fresh once', async () => {
  const cwd = await makeWorkspace()
  const config = configFor(cwd)
  await publish(cwd, config, 'local', 'micro', 'write-tip', {
    title: '写作微调', genre: '科普说明', language: '中文', stages: ['writing'],
    before: '原句', after: '改写后的句子', reason: '让表达更清楚', applicability: '可用于开头。',
  })
  const controller = new AbortController()
  let writerCalls = 0
  const fake = makeFake({
    assetSelector: () => ({ selections: [{ ref: 'local:write-tip@1', reason: '借鉴开头写法' }] }),
    writer: async (req) => {
      writerCalls += 1
      if (writerCalls === 1) {
        controller.abort()
        const error = new Error('aborted by caller')
        error.name = 'AbortError'
        throw error
      }
      return writerResult(req)
    },
  })
  const engine = new ProgressiveWritingEngine({ cwd, adapter: fake, config: { ...config } })
  const started = await engine.start({ ...START_ARGS, outlineTemplates: [], microExamples: [], cases: [] }, { parent: PARENT, signal })
  assert.equal(started.ok, true)

  let result = null
  for (let i = 0; i < 8; i++) {
    result = await engine.advance(started.projectId, { parent: PARENT, signal })
    assert.equal(result.ok, true)
    if (result.phase === 'awaiting_outline_approval') break
  }
  assert.equal(result.phase, 'awaiting_outline_approval')
  const approved = await engine.approve(started.projectId, { decision: 'approve' })
  assert.equal(approved.ok, true)

  const aborted = await engine.advance(started.projectId, { parent: PARENT, signal: controller.signal })
  assert.equal(aborted.ok, false)
  assert.equal(aborted.code, 'ABORTED')
  assert.notEqual(aborted.phase, 'blocked')
  assert.equal(aborted.assetSelection.microSelectionsTotal, 0, 'aborted call must not report an uncommitted micro selection')
  assert.equal(aborted.assetSelection.degradedWarnings, 0, 'external abort is not a selector degradation')
  assert.equal(fake.counts.assetSelector, 1, 'selector succeeded before the writer was cancelled')
  assert.equal(fake.counts.writer, 1)

  let state = await engine.loadState(engine.projectDir(started.projectId))
  assert.equal(state.phase, 'writing')
  assert.equal(state.assetSelections.microExamples.length, 0)
  assert.deepEqual(state.assetSelectionDone.micro, {})
  let log = await readLog(engine, started.projectId)
  assert.equal(log.filter((e) => e.event === 'asset_selected' && e.kind === 'micro').length, 0)
  assert.equal(log.filter((e) => e.event === 'subagent_aborted' && e.role === 'writer').length, 1)
  assert.ok(!state.warnings.some((w) => w.includes('选择未生效')), 'abort must not be recorded as a degradation warning')

  // Resume with a fresh signal: the same attempt selects again and commits once.
  const resumed = await engine.advance(started.projectId, { parent: PARENT, signal })
  assert.equal(resumed.ok, true, JSON.stringify(resumed).slice(0, 500))
  state = await engine.loadState(engine.projectDir(started.projectId))
  assert.equal(state.assetSelections.microExamples.length, 1)
  assert.equal(Object.keys(state.assetSelectionDone.micro).length, 1)
  assert.equal(fake.counts.assetSelector, 2)
  log = await readLog(engine, started.projectId)
  assert.equal(log.filter((e) => e.event === 'asset_selected' && e.kind === 'micro').length, 1)
  for (let i = 0; i < 200; i++) {
    result = await engine.advance(started.projectId, { parent: PARENT, signal })
    if (result.phase === 'awaiting_outline_approval') {
      const approvedAgain = await engine.approve(started.projectId, { decision: 'approve' })
      assert.equal(approvedAgain.ok, true)
      continue
    }
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 500))
    if (result.phase === 'completed') break
  }
  assert.equal(result.phase, 'completed')
  state = await engine.loadState(engine.projectDir(started.projectId))
  assert.equal(state.assetSelections.microExamples.length, 2, 'one committed selection per writing unit, none from the aborted attempt or later stages')
  assert.deepEqual(state.assetSelections.microExamples.map((r) => r.unitId).sort(), ['U01', 'U02'])
  assert.equal(new Set(state.assetSelections.microExamples.map((r) => r.targetKey)).size, 2)
})

test('v0.5.0 fix: unexpected asset-pool build failure degrades to manual mode with a visible warning', async () => {
  const cwd = await makeWorkspace()
  const config = configFor(cwd)
  const fake = makeFake()
  const engine = new ProgressiveWritingEngine({ cwd, adapter: fake, config: { ...config } })
  const original = engine.config.globalLibraryDir
  // Simulate a non-library failure escaping the pool builder (not a damaged library).
  Object.defineProperty(engine.config, 'globalLibraryDir', {
    configurable: true,
    get() { throw new Error('simulated pool init failure') },
  })
  const started = await engine.start({ ...START_ARGS, outlineTemplates: [], microExamples: [], cases: [] }, { parent: PARENT, signal })
  assert.equal(started.ok, true, 'project creation must not be blocked by optional asset initialization')
  assert.equal(started.phase, 'cases')
  assert.equal(started.assetSelection.enabled, false)
  assert.equal(started.assetSelection.pool, null)
  assert.ok(started.warnings.some((w) => w.includes('自动资产选择初始化失败') && w.includes('手动模式') && w.includes('simulated pool init failure')))

  const state = await engine.loadState(engine.projectDir(started.projectId))
  assert.equal(state.flags.autoAssetSelection, false)
  assert.equal(state.assetPool, null)
  assert.equal(Object.hasOwn(state, 'assetPoolFile'), false)
  const log = await readLog(engine, started.projectId)
  const skipped = log.filter((e) => e.event === 'asset_selection_skipped' && e.kind === 'pool')
  assert.equal(skipped.length, 1)
  assert.equal(skipped[0].reason, 'pool_init_failed')
  assert.equal(log.some((e) => e.event === 'asset_pool_built'), false)

  // Restore for cleanup clarity and prove the project can still advance.
  Object.defineProperty(engine.config, 'globalLibraryDir', { value: original, configurable: true, writable: true })
  const next = await engine.advance(started.projectId, { parent: PARENT, signal })
  assert.equal(next.ok, true, JSON.stringify(next).slice(0, 500))
})
