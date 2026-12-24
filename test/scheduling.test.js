import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { ProgressiveWritingEngine } from '../lib/engine.js'
import { makeWorkspace, makeFake, START_ARGS, baseOutline, U01_TEXT, U02_TEXT } from './helpers.js'

for (const [size, config, peak] of [[5, {}, 1], [6, {}, 2], [6, { maxParallel: 1 }, 1]]) {
  test(`review scheduling: ${size} units, parallelism ${config.maxParallel ?? 'default'}`, async () => {
    const outline = baseOutline()
    while (outline.units.length < size) {
      outline.units.push({ ...outline.units[1], title: '应用条件' + outline.units.length })
    }
    const fake = makeFake({
      outlineArchitect: () => outline,
      polisher: (_, n) => ({ polishedText: n === 1 ? U01_TEXT : U02_TEXT, changes: [], meaningPreserved: true }),
      finalSmoother: () => ({ replacements: [{ unitId: 'U01', polishedText: U01_TEXT, changeSummary: '保留原文' }] }),
    })
    const active = { outline: 0, consistency: 0 }
    const peaks = { ...active }
    const adapter = {
      async run(req) {
        const group = /^(outline|consistency)Reviewer/.exec(req.role)?.[1]
        if (!group) return fake.run(req)
        peaks[group] = Math.max(peaks[group], ++active[group])
        try {
          await nextTurn()
          return await fake.run(req)
        } finally {
          active[group]--
        }
      },
    }
    const engine = new ProgressiveWritingEngine({
  cwd: await makeWorkspace(), adapter, config: { requireOutlineApproval: false, dynamicWindow: { enabled: false }, ...config },
    })
    const ctx = { parent: { id: 'schedule-test' }, signal: new AbortController().signal }
    const { projectId } = await engine.start({ ...START_ARGS, targetWords: size * 60 }, ctx)
    let result
    for (let i = 0; i < 60; i++) {
      result = await engine.advance(projectId, ctx)
      if (['completed', 'blocked'].includes(result.phase)) break
    }
    assert.equal(result.phase, 'completed', JSON.stringify(result))
    assert.equal(fake.counts.writer, size)
    assert.equal(fake.counts.unitReviewer, size)
    assert.equal(fake.counts.factVerifier, 1)
    assert.equal(fake.counts.fidelityGuard, 0)
    assert.equal(fake.counts.outlineReviewerStructure, 1)
    assert.equal(fake.counts.consistencyReviewerStructure, 1)
    for (const role of ['outlineReviewerReadability', 'consistencyReviewerFact', 'consistencyReviewerTerminology']) {
      assert.equal(fake.counts[role], size > 5 ? 1 : 0, role)
    }
    assert.deepEqual(peaks, { outline: peak, consistency: peak })
  })
}
