// Shared test helpers: a scripted in-memory adapter that plays every workflow
// role with deterministic structured outputs. Tests inspect `calls` to assert
// which independent roles ran, with what inputs, and in what order.
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'

const workspaces = new Set()
after(async () => {
  await Promise.all([...workspaces].map((dir) => rm(dir, { recursive: true, force: true })))
})

export const SOURCE_TEXT = [
  '光合作用是植物把光能转化为化学能的过程。典型作物的光合作用能量转化效率约为3%。',
  '在某项田间试验中，实验组产量提高12%，研究者认为改进栽培与品种具有现实价值。',
].join('')

export const U01_TEXT = '植物把光能转化为化学能，这一过程就是光合作用。典型作物的光合作用能量转化效率约为3%，这提醒我们提升效率仍有空间。'
export const U02_TEXT = '正因如此，提高光能利用效率备受关注。研究显示，实验组产量提高12%，说明改进栽培与品种具有现实价值。我们应重视效率提升，也要关注成本与推广条件。'

export function baseOutline() {
  return {
    title: '提升光能利用效率',
    thesis: '典型作物的光合作用能量转化效率约为3%，提升效率既有空间也有现实价值。',
    units: [
      {
        title: '说明光合作用与效率现状',
        goal: '解释光合作用并把能量转化效率约为3%的事实讲清楚',
        keyPoints: ['光合作用把光能转化为化学能', '典型作物效率约为3%'],
        factIds: ['F001'],
        targetWords: 60,
        transitionFromPrevious: '无',
      },
      {
        title: '论述提升效率的价值与条件',
        goal: '说明提升效率的现实价值，并提醒关注成本与推广条件',
        keyPoints: ['实验组产量提高12%', '改进栽培与品种有价值', '要关注成本与推广条件'],
        factIds: ['F002'],
        targetWords: 60,
        transitionFromPrevious: '承接上一段对效率现状的说明，转向为何要提升效率',
      },
    ],
  }
}

export function polishOnce(original) {
  const text = String(original)
  return text.endsWith('。') ? `${text.slice(0, -1)}，这一点值得重视。` : `${text}，这一点值得重视。`
}

export function approveReview() {
  return { verdict: 'pass', summary: '通过', issues: [] }
}

export function makeFake(overrides = {}) {
  const fake = {
    calls: [],
    counts: new Proxy({}, { get: (target, prop) => target[prop] ?? 0 }),
    texts: { U01: U01_TEXT, U02: U02_TEXT },
    finalTexts: {},
    lastRevised: null,
  }

  const defaults = {
    assetSelector: () => ({ selections: [] }),
    caseAnalyst: () => ({
      accessible: true,
      genreFeatures: ['先给结论再解释'],
      structureMoves: ['提出概念→给出数据→收束观点'],
      transitions: ['用因果关系衔接'],
      tone: ['客观、平实'],
      formatFeatures: ['短段落，无小标题'],
      evidence: [{ point: '第二句用数据支撑', location: '第1段第2句' }],
      applicability: '可借鉴“概念→数据→观点”的推进方式，不照搬范文题材。',
    }),
    caseScout: () => ({ status: 'unavailable', note: '测试环境不联网', cases: [] }),
    factExtractor: () => ({
      status: 'ok',
      note: '已读取来源',
      facts: [
        { statement: '典型作物的光合作用能量转化效率约为3%。', quote: '典型作物的光合作用能量转化效率约为3%。', location: '来源第1句', kind: 'statistic' },
        { statement: '某田间试验中实验组产量提高12%。', quote: '实验组产量提高12%', location: '来源第2句', kind: 'statistic' },
      ],
    }),
    factResearcher: () => ({ status: 'ok', note: '本地已完成', facts: [] }),
    factVerifier: (req) => {
      const ids = [...new Set(String(req.prompt).match(/F\d{3}/g) ?? [])]
      return { results: ids.map((factId) => ({ factId, verdict: 'verified', reason: '原文直接支持' })) }
    },
    outlineArchitect: () => baseOutline(),
    outlineReviser: () => baseOutline(),
    outlineReviewerStructure: () => approveReview(),
    outlineReviewerReadability: () => approveReview(),
    writer: (req) => {
      const m = /U(\d{2})-a\d+/.exec(req.label)
      const id = m ? `U${m[1]}` : 'U01'
      if (id === 'U01') {
        return { text: U01_TEXT, usedFactIds: ['F001'], endingSummary: '本段说明光合作用的能量转化效率约为3%。', newTerms: [{ term: '光合作用', definition: '植物把光能转化为化学能的过程。' }], openIssues: [] }
      }
      return { text: U02_TEXT, usedFactIds: ['F002'], endingSummary: '提升效率有价值，但也要关注成本与推广条件。', newTerms: [], openIssues: [] }
    },
    unitReviewer: () => ({ verdict: 'pass', summary: '本段完成目标，事实与衔接无误', issues: [] }),
    unitReviewerBatch: (req) => {
      const ids = [...String(req.prompt).matchAll(/<unit-review[^>]*unit-id="(U\d+)"/g)].map((m) => m[1])
      return { reviews: ids.map((unitId) => ({ unitId, verdict: 'pass', summary: '本段完成目标，事实与衔接无误', issues: [] })) }
    },
    consistencyReviewerFact: () => ({ verdict: 'pass', summary: '事实一致', issues: [] }),
    consistencyReviewerStructure: () => ({ verdict: 'pass', summary: '结构衔接流畅', issues: [] }),
    consistencyReviewerTerminology: () => ({ verdict: 'pass', summary: '术语一致', issues: [] }),
    consistencyReviser: (req, n, f) => {
      const unitId = 'U01'
      const revisedText = f.texts[unitId].replace('就是光合作用', '称为光合作用')
      f.texts[unitId] = revisedText
      return { revisions: [{ unitId, revisedText, changeSummary: '按审阅意见改写术语表述，保留全部数据。' }] }
    },
    polisher: (req, n, f) => {
      const m = /U(\d{2})-a\d+/.exec(req.label)
      const id = m ? `U${m[1]}` : 'U01'
      const original = f.texts[id]
      const polishedText = polishOnce(original)
      f.finalTexts[id] = polishedText
      return { polishedText, changes: ['调整句尾表达，使语气更自然'], meaningPreserved: true }
    },
    windowPolisher: (req, n, f) => {
      const ids = [...String(req.prompt).matchAll(/<polish-task[^>]*unit-id="(U\d+)"/g)].map((m) => m[1])
      return {
        polished: ids.map((unitId) => {
          const m = new RegExp(`<original-${unitId}>\\n([\\s\\S]*?)\\n</original-${unitId}>`).exec(String(req.prompt))
          const original = m ? m[1] : (f.texts[unitId] ?? '')
          const polishedText = polishOnce(original)
          f.finalTexts[unitId] = polishedText
          return { unitId, polishedText, changes: ['调整句尾表达，使语气更自然'], meaningPreserved: true }
        }),
      }
    },
    fidelityGuard: () => ({ verdict: 'pass', summary: '未发现事实、数字、专名、引文或论断强度漂移', drifts: [] }),
    windowFidelityGuard: (req) => {
      const ids = [...String(req.prompt).matchAll(/<guard-task[^>]*unit-id="(U\d+)"/g)].map((m) => m[1])
      return { reviews: ids.map((unitId) => ({ unitId, verdict: 'pass', summary: '未发现事实、数字、专名、引文或论断强度漂移', drifts: [] })) }
    },
    finalSmoother: (req, n, f) => {
      const id = 'U02'
      const current = f.finalTexts[id]
      if (!current) return { replacements: [] }
      const next = current.replace('正因如此', '由此可见')
      f.finalTexts[id] = next
      return { replacements: [{ unitId: id, polishedText: next, changeSummary: '把段首衔接改为“由此可见”' }] }
    },
  }

  fake.run = async function run(req) {
    const role = req.role
    fake.calls.push(req)
    fake.counts[role] = (fake.counts[role] ?? 0) + 1
    const n = fake.counts[role]
    let spec = overrides[role]
    if (Array.isArray(spec)) spec = spec[Math.min(n - 1, spec.length - 1)]
    const out = typeof spec === 'function' ? await spec(req, n, fake) : spec
    if (out !== undefined) return { structured: structuredClone(out), stopReason: 'completed' }
    return { structured: await defaults[role](req, n, fake), stopReason: 'completed' }
  }
  fake.callsOf = (role) => fake.calls.filter((c) => c.role === role)
  return fake
}

export async function makeWorkspace() {
  const dir = await mkdtemp(join(tmpdir(), 'pw-test-'))
  workspaces.add(dir)
  await mkdir(join(dir, 'materials'), { recursive: true })
  await writeFile(join(dir, 'materials', 'source.txt'), SOURCE_TEXT, 'utf8')
  await writeFile(join(dir, 'materials', 'case.md'), '# 范文\n\n先给结论，再用数据支撑，最后收束观点。\n', 'utf8')
  return dir
}

export const START_ARGS = {
  topic: '光合作用效率',
  genre: '科普说明',
  audience: '中学生',
  targetWords: 120,
  sources: ['materials/source.txt'],
  cases: ['materials/case.md'],
  researchEnabled: false,
  caseFetchEnabled: false,
  styleGuide: '语言平实，避免夸张',
}
