// Deterministic workflow engine. All state lives in JSON files under
// <cwd>/<stateDir>/<projectId>/; every public step reloads state from disk,
// commits artifacts before state, and runs its model roles in independent
// subagents through the injected adapter.
import { createHash, randomBytes } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { basename, extname, join, relative, resolve } from 'node:path'
import {
  WorkflowError, appendJsonl, checkFidelity, clip, countWords, ensureDir, isHttpUrl, isInside,
  listFilesRecursive, mapLimit, nowIso, pathExists, readJson, toPosix, uniqueStrings, withProjectLock,
  writeJsonAtomic, writeTextAtomic,
} from './util.js'
import {
  assetSelectionSchema, caseAnalysisSchema, caseScoutSchema, consistencySchema, fidelitySchema, outlineDraftSchema,
  outlineReviewSchema, polishSchema, researchFactsSchema, revisionsSchema, smootherSchema,
  sourceFactsSchema, unitReviewBatchSchema, unitReviewSchema, validateAgainst, verificationSchema,
  windowFidelitySchema, windowPolishSchema, writerOutputSchema,
} from './schema.js'
import {
  assetSelectorPrompt, batchUnitReviewPrompt, caseAnalystPrompt, caseScoutPrompt, consistencyPrompt,
  consistencyReviserPrompt, factExtractorPrompt, factResearcherPrompt, factVerifierPrompt, fidelityGuardPrompt,
  finalSmootherPrompt, fmtGuide, genreTemplate, outlineArchitectPrompt, outlineReviserPrompt,
  outlineReviewPrompt, polisherPrompt, unitFacts, unitReviewPrompt, windowFidelityGuardPrompt,
  windowPolisherPrompt, writerPrompt,
} from './prompts.js'
import { buildApprovalBinding, sameApprovalBinding, sha256Stable } from './approval.js'
import { defaultGlobalLibraryDir, resolveAssetRef, resolveGlobalLibraryDir } from './assets.js'
import {
  ASSET_CATALOG_LIMITS, ASSET_KIND_LABELS, ASSET_POOL_FILE, buildAssetCatalogCards, buildAssetPool, validateAssetSelection,
} from './asset-pool.js'
import {
  DYNAMIC_WINDOW_DEFAULTS, DYNAMIC_WINDOW_LIMITS, adjacentRelatedness, planNextWindow, splitUnitIds,
} from './window.js'

export const DEFAULT_CONFIG = Object.freeze({
  stateDir: '.progressive-writing',
  subagentProvider: 'spawn',
  requireOutlineApproval: true,
  researchEnabled: true,
  caseFetchEnabled: true,
  autoAssetSelection: true,
  hostApproval: true,
  hostRolePresets: true,
  maxOutlineRounds: 5,
  maxUnitRepairs: 3,
  maxConsistencyRounds: 4,
  maxPolishRetries: 3,
  revisionThreshold: 'major',
  maxParallel: 2,
  dynamicWindow: DYNAMIC_WINDOW_DEFAULTS,
  maxSubagentRetries: 1,
  assetSelectionTimeoutMs: 120000,
  maxSourceChars: 48000,
  maxCaseChars: 24000,
  maxSourceFiles: 40,
  globalLibraryDir: defaultGlobalLibraryDir(),
})

const BOOL_KEYS = ['requireOutlineApproval', 'researchEnabled', 'caseFetchEnabled', 'autoAssetSelection', 'hostApproval', 'hostRolePresets']
export const REVISION_THRESHOLDS = Object.freeze(['blocking', 'major', 'minor'])
const SEVERITY_RANK = Object.freeze({ minor: 1, major: 2, blocking: 3 })
const INT_RANGES = {
  maxOutlineRounds: [0, 10],
  maxUnitRepairs: [0, 10],
  maxConsistencyRounds: [0, 10],
  maxPolishRetries: [0, 10],
  maxParallel: [1, 8],
  maxSubagentRetries: [0, 5],
  assetSelectionTimeoutMs: [1000, 600000],
  maxSourceChars: [1000, 200000],
  maxCaseChars: [1000, 100000],
  maxSourceFiles: [1, 200],
}

export function normalizeStateDir(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_CONFIG.stateDir
  if (typeof value !== 'string') throw new WorkflowError('INVALID_CONFIG', 'stateDir 必须是字符串')
  const dir = value.trim().replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
  if (!dir || dir.startsWith('/') || /^[A-Za-z]:/.test(dir) || dir.includes('..') || dir.includes('\0')) {
    throw new WorkflowError('INVALID_CONFIG', `stateDir 必须是工作区内的相对目录：${value}`)
  }
  return dir
}

export function normalizeConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new WorkflowError('INVALID_CONFIG', '插件配置必须是对象')
  const config = { ...DEFAULT_CONFIG }
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    if (key === 'stateDir') { config.stateDir = normalizeStateDir(value); continue }
    if (key === 'globalLibraryDir') { config.globalLibraryDir = resolveGlobalLibraryDir(value); continue }
    if (key === 'subagentProvider') {
      if (typeof value !== 'string' || !value.trim()) throw new WorkflowError('INVALID_CONFIG', 'subagentProvider 必须是非空字符串')
      config.subagentProvider = value.trim()
      continue
    }
    if (BOOL_KEYS.includes(key)) {
      if (typeof value !== 'boolean') throw new WorkflowError('INVALID_CONFIG', `${key} 必须是布尔值`)
      config[key] = value
      continue
    }
    if (key === 'revisionThreshold') {
      if (typeof value !== 'string' || !REVISION_THRESHOLDS.includes(value)) {
        throw new WorkflowError('INVALID_CONFIG', `revisionThreshold 必须是 ${REVISION_THRESHOLDS.join('、')} 之一`)
      }
      config.revisionThreshold = value
      continue
    }
    if (key === 'dynamicWindow') {
      config.dynamicWindow = normalizeDynamicWindowConfig(value)
      continue
    }
    if (Object.hasOwn(INT_RANGES, key)) {
      if (!Number.isInteger(value) || value < INT_RANGES[key][0] || value > INT_RANGES[key][1]) {
        throw new WorkflowError('INVALID_CONFIG', `${key} 必须是 ${INT_RANGES[key][0]}–${INT_RANGES[key][1]} 的整数`)
      }
      config[key] = value
      continue
    }
    throw new WorkflowError('INVALID_CONFIG', `未知配置项：${key}`)
  }
  // Always return a fresh nested object so callers cannot mutate shared defaults.
  config.dynamicWindow = normalizeDynamicWindowConfig(raw.dynamicWindow ?? {})
  return config
}

export function normalizeDynamicWindowConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new WorkflowError('INVALID_CONFIG', 'dynamicWindow 必须是对象')
  }
  const out = {
    enabled: DYNAMIC_WINDOW_DEFAULTS.enabled,
    review: { ...DYNAMIC_WINDOW_DEFAULTS.review },
    polish: { ...DYNAMIC_WINDOW_DEFAULTS.polish },
    adaptiveSplit: DYNAMIC_WINDOW_DEFAULTS.adaptiveSplit,
    reuseAssetSelection: DYNAMIC_WINDOW_DEFAULTS.reuseAssetSelection,
    batchTimeoutMs: DYNAMIC_WINDOW_DEFAULTS.batchTimeoutMs,
  }
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    if (['enabled', 'adaptiveSplit', 'reuseAssetSelection'].includes(key)) {
      if (typeof value !== 'boolean') throw new WorkflowError('INVALID_CONFIG', `dynamicWindow.${key} 必须是布尔值`)
      out[key] = value
      continue
    }
    if (key === 'batchTimeoutMs') {
      const [min, max] = DYNAMIC_WINDOW_LIMITS.batchTimeoutMs
      if (!Number.isInteger(value) || value < min || value > max) {
        throw new WorkflowError('INVALID_CONFIG', `dynamicWindow.batchTimeoutMs 必须是 ${min}–${max} 的整数`)
      }
      out.batchTimeoutMs = value
      continue
    }
    if (key === 'review' || key === 'polish') {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new WorkflowError('INVALID_CONFIG', `dynamicWindow.${key} 必须是对象`)
      }
      for (const [lk, lv] of Object.entries(value)) {
        if (lv === undefined) continue
        if (!['maxUnits', 'maxChars'].includes(lk)) {
          throw new WorkflowError('INVALID_CONFIG', `未知配置项：dynamicWindow.${key}.${lk}`)
        }
        const [min, max] = DYNAMIC_WINDOW_LIMITS[lk]
        if (!Number.isInteger(lv) || lv < min || lv > max) {
          throw new WorkflowError('INVALID_CONFIG', `dynamicWindow.${key}.${lk} 必须是 ${min}–${max} 的整数`)
        }
        out[key][lk] = lv
      }
      continue
    }
    throw new WorkflowError('INVALID_CONFIG', `未知配置项：dynamicWindow.${key}`)
  }
  return out
}

const SOURCE_EXT = new Set(['.md', '.markdown', '.txt', '.json', '.jsonl', '.csv', '.tsv', '.yaml', '.yml', '.xml', '.html', '.htm'])
const CASE_EXT = new Set(['.md', '.markdown', '.txt', '.html', '.htm'])
const MAX_CANDIDATE_FACTS = 80
const MAX_OUTLINE_UNITS = 30
const MAX_PARAGRAPH_CHARS = 30000
const NON_RETRYABLE = new Set(['ABORTED', 'BUSY', 'SUBAGENT_CONFIG', 'SUBAGENTS_UNAVAILABLE'])
const FATAL_IN_CASES = new Set(['ABORTED', 'BUSY', 'SUBAGENT_CONFIG', 'SUBAGENTS_UNAVAILABLE', 'ROLE_NOT_ALLOWED'])
const SELECTION_FATAL = new Set(['ABORTED', 'BUSY', 'SUBAGENT_CONFIG', 'SUBAGENTS_UNAVAILABLE', 'ROLE_NOT_ALLOWED'])
const SELECTION_STATE_KEYS = Object.freeze({ template: 'templates', case: 'cases', micro: 'microExamples' })
const SELECTION_ONCE_KEYS = new Set(['templates', 'cases'])
const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/
const INTEGRITY_EXCLUDE = new Set(['state.json', 'state.lock', 'run-log.jsonl'])

function outputError(message) {
  return new WorkflowError('OUTPUT_INVALID', message)
}

function cleanText(value, fallback = '') {
  return typeof value === 'string' ? value.trim() || fallback : fallback
}

function cleanList(value) {
  if (!Array.isArray(value)) return []
  return uniqueStrings(value.map((x) => (typeof x === 'string' ? x.trim() : '')))
}

function cleanStrings(value) {
  return Array.isArray(value) ? value.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean) : []
}

function semanticWriterOutput(raw, allowedIds) {
  const text = cleanText(raw.text)
  if (!text) throw outputError('text（本段正文）不能为空')
  if (text.length > MAX_PARAGRAPH_CHARS) throw outputError(`text 过长（${text.length} 字符），请控制在 ${MAX_PARAGRAPH_CHARS} 以内`)
  const used = cleanList(raw.usedFactIds)
  const bad = used.filter((id) => !allowedIds.has(id))
  if (bad.length) throw outputError(`usedFactIds 包含未允许或未核验的事实编号：${bad.join('、')}。只能使用：${[...allowedIds].join('、') || '（无，请留空数组）'}`)
  const ending = cleanText(raw.endingSummary)
  if (!ending) throw outputError('endingSummary 不能为空，请概括本段结尾（不超过 80 字）')
  if (ending.length > 220) throw outputError('endingSummary 过长，请控制在 200 字以内')
  const terms = []
  const seenTerms = new Set()
  for (const t of raw.newTerms ?? []) {
    const term = cleanText(t.term)
    const definition = cleanText(t.definition)
    if (!term || !definition || seenTerms.has(term)) continue
    seenTerms.add(term)
    terms.push({ term: clip(term, 80), definition: clip(definition, 300) })
  }
  return { text, usedFactIds: used, endingSummary: ending, newTerms: terms, openIssues: cleanStrings(raw.openIssues) }
}

function mechanicalWordIssues(unit, wc) {
  const minWords = Math.max(20, Math.floor(unit.targetWords * 0.5))
  const maxWords = Math.max(minWords + 10, Math.ceil(unit.targetWords * 1.8))
  if (wc < minWords || wc > maxWords) {
    return [{
      severity: 'major',
      problem: `本段字数 ${wc} 超出允许范围 ${minWords}–${maxWords}（目标 ${unit.targetWords} 字，允许约 50%–180%）。`,
      suggestion: wc < minWords
        ? '在不编造事实的前提下补充本段要点要求的论述与解释，使内容达到目标范围。'
        : '删去重复、空洞或偏离本段目标的句子，保留全部要点与事实依据。',
    }]
  }
  return []
}

function normalizeBatchUnitReviews(raw, unitIds) {
  if (!Array.isArray(raw.reviews)) throw outputError('reviews 必须是数组')
  const expected = new Set(unitIds)
  const seen = new Set()
  const out = []
  for (const r of raw.reviews) {
    const unitId = cleanText(r.unitId)
    if (!expected.has(unitId)) throw outputError(`reviews 含不属于本窗口的段落编号：${unitId || '（空）'}。本窗口编号：${unitIds.join('、')}`)
    if (seen.has(unitId)) throw outputError(`reviews 中段落 ${unitId} 重复出现；每个段落必须恰好一条`)
    seen.add(unitId)
    const issues = []
    for (const it of r.issues ?? []) {
      const problem = cleanText(it.problem)
      if (!problem) throw outputError(`段落 ${unitId} 的 issue 缺少 problem`)
      issues.push({ severity: it.severity, problem: clip(problem, 1200), suggestion: clip(cleanText(it.suggestion), 1200) })
    }
    out.push({ unitId, verdict: r.verdict, summary: clip(cleanText(r.summary), 1000), issues })
  }
  const missing = unitIds.filter((id) => !seen.has(id))
  if (missing.length) throw outputError(`reviews 缺少以下段落的审阅结果：${missing.join('、')}；每个段落必须恰好一条`)
  const order = new Map(unitIds.map((id, i) => [id, i]))
  out.sort((a, b) => order.get(a.unitId) - order.get(b.unitId))
  return out
}

function normalizeBatchPolished(raw, unitIds) {
  if (!Array.isArray(raw.polished)) throw outputError('polished 必须是数组')
  const expected = new Set(unitIds)
  const seen = new Set()
  const out = []
  for (const r of raw.polished) {
    const unitId = cleanText(r.unitId)
    if (!expected.has(unitId)) throw outputError(`polished 含不属于本窗口的段落编号：${unitId || '（空）'}。本窗口编号：${unitIds.join('、')}`)
    if (seen.has(unitId)) throw outputError(`polished 中段落 ${unitId} 重复出现；每个段落必须恰好一条`)
    seen.add(unitId)
    const polishedText = cleanText(r.polishedText)
    if (!polishedText) throw outputError(`段落 ${unitId} 的 polishedText 不能为空`)
    if (polishedText.length > MAX_PARAGRAPH_CHARS) throw outputError(`段落 ${unitId} 的 polishedText 过长`)
    out.push({ unitId, polishedText, changes: cleanStrings(r.changes).map((x) => clip(x, 300)), meaningPreserved: r.meaningPreserved })
  }
  const missing = unitIds.filter((id) => !seen.has(id))
  if (missing.length) throw outputError(`polished 缺少以下段落的润色结果：${missing.join('、')}；每个段落必须恰好一条`)
  const order = new Map(unitIds.map((id, i) => [id, i]))
  out.sort((a, b) => order.get(a.unitId) - order.get(b.unitId))
  return out
}

function normalizeBatchFidelity(raw, unitIds) {
  if (!Array.isArray(raw.reviews)) throw outputError('reviews 必须是数组')
  const expected = new Set(unitIds)
  const seen = new Set()
  const out = []
  for (const r of raw.reviews) {
    const unitId = cleanText(r.unitId)
    if (!expected.has(unitId)) throw outputError(`reviews 含不属于本窗口的段落编号：${unitId || '（空）'}。本窗口编号：${unitIds.join('、')}`)
    if (seen.has(unitId)) throw outputError(`reviews 中段落 ${unitId} 重复出现；每个段落必须恰好一条`)
    seen.add(unitId)
    out.push({ unitId, verdict: r.verdict, summary: clip(cleanText(r.summary), 1000), drifts: normalizeFidelityDrifts(r.drifts) })
  }
  const missing = unitIds.filter((id) => !seen.has(id))
  if (missing.length) throw outputError(`reviews 缺少以下段落的保真复核结果：${missing.join('、')}；每个段落必须恰好一条`)
  const order = new Map(unitIds.map((id, i) => [id, i]))
  out.sort((a, b) => order.get(a.unitId) - order.get(b.unitId))
  return out
}

function compactStamp(date = new Date()) {
  return new Date(date).toISOString().replace(/[-:T]/g, '').slice(0, 14)
}

// ---------------------------------------------------------------------------
// Semantic validators. They run after the structural schema check; failures
// are surfaced as OUTPUT_INVALID and retried inside runRole.
// ---------------------------------------------------------------------------
function normalizeCaseAnalysis(raw) {
  const textArr = (xs) => cleanStrings(xs).map((x) => clip(x, 300))
  const evidence = []
  for (const e of raw.evidence ?? []) {
    const point = cleanText(e.point)
    const location = cleanText(e.location)
    if (point && location) evidence.push({ point: clip(point, 300), location: clip(location, 160) })
  }
  if (!raw.accessible) {
    return { accessible: false, genreFeatures: [], structureMoves: [], transitions: [], tone: [], formatFeatures: [], evidence: [], applicability: cleanText(raw.applicability) }
  }
  return {
    accessible: true,
    genreFeatures: textArr(raw.genreFeatures),
    structureMoves: textArr(raw.structureMoves),
    transitions: textArr(raw.transitions),
    tone: textArr(raw.tone),
    formatFeatures: textArr(raw.formatFeatures),
    evidence: evidence.slice(0, 24),
    applicability: cleanText(raw.applicability),
  }
}

function normalizeExtractedFacts(raw) {
  const facts = []
  for (const f of raw.facts ?? []) {
    const statement = cleanText(f.statement)
    const quote = cleanText(f.quote)
    const location = cleanText(f.location)
    if (!statement || !quote || !location) continue
    facts.push({ statement: clip(statement, 800), quote: clip(quote, 1200), location: clip(location, 200), kind: f.kind })
  }
  return { status: raw.status, note: cleanText(raw.note), facts }
}

function normalizeReview(raw) {
  const issues = []
  for (const it of raw.issues ?? []) {
    const problem = cleanText(it.problem)
    if (!problem) continue
    // Diagnostic text is persisted verbatim: only model-facing previews are shortened.
    issues.push({ severity: it.severity, problem, suggestion: cleanText(it.suggestion) })
  }
  return { verdict: raw.verdict, summary: cleanText(raw.summary), issues }
}

function normalizeConsistency(raw, validUnitIds) {
  const issues = []
  for (const it of raw.issues ?? []) {
    const problem = cleanText(it.problem)
    if (!problem) continue
    let unitId = cleanText(it.unitId, 'GLOBAL')
    if (unitId !== 'GLOBAL' && !validUnitIds.includes(unitId)) {
      if (validUnitIds.includes(unitId.toUpperCase())) unitId = unitId.toUpperCase()
      else throw outputError(`issue.unitId 必须是 GLOBAL 或有效段落编号（${validUnitIds.join('、')}），收到：${unitId}`)
    }
    issues.push({
      severity: it.severity, category: it.category, unitId,
      quote: cleanText(it.quote), problem,
      suggestion: cleanText(it.suggestion) || '请结合问题定位修订相关表述。',
    })
  }
  return { verdict: raw.verdict, summary: cleanText(raw.summary), issues }
}

function normalizeFidelityDrifts(rawDrifts) {
  const drifts = []
  for (const d of rawDrifts ?? []) {
    const problem = cleanText(d.problem)
    if (!problem) continue
    drifts.push({ type: d.type, original: cleanText(d.original), polished: cleanText(d.polished), problem })
  }
  return drifts
}

function normalizeFidelity(raw) {
  return { verdict: raw.verdict, summary: cleanText(raw.summary), drifts: normalizeFidelityDrifts(raw.drifts) }
}

// The configured threshold is the minimum severity that requires a revision:
// 'blocking' only stops on blocking issues, 'major' on blocking or major
// issues (the historical behaviour), and 'minor' on every reported issue.
function issuesAtOrAbove(issues, threshold) {
  const floor = SEVERITY_RANK[threshold] ?? SEVERITY_RANK.major
  return (issues ?? []).filter((it) => (SEVERITY_RANK[it?.severity] ?? 0) >= floor)
}

function fallbackIssueSeverity(threshold) {
  // A failed verdict without an issue at the configured threshold still needs
  // an actionable placeholder that survives that threshold's filtering.
  return threshold === 'blocking' ? 'blocking' : 'major'
}

// Revision is driven by concrete issues at or above the configured severity
// threshold. A reviewer verdict of revise/fail that lists concrete issues only
// below the threshold does not veto; a non-pass verdict with no issues at all
// still fails closed because there is nothing to classify.
function reviewsPassedAtThreshold(reviews, issues, threshold) {
  const unexplainedFailure = reviews.some((r) => r?.verdict !== 'pass' && (r?.issues?.length ?? 0) === 0)
  return !unexplainedFailure && issuesAtOrAbove(issues, threshold).length === 0
}

function describeIssues(issues, threshold = DEFAULT_CONFIG.revisionThreshold, { limit = Infinity, clipChars = Infinity } = {}) {
  const selected = issuesAtOrAbove(issues, threshold)
  const shown = selected.length ? selected : (issues ?? [])
  return shown.slice(0, limit)
    .map((it) => `[${it.severity}${it.unitId ? '/' + it.unitId : ''}] ${Number.isFinite(clipChars) ? clip(it.problem, clipChars) : it.problem}`).join('；')
}

// ---------------------------------------------------------------------------
// Outline normalization
// ---------------------------------------------------------------------------
function normalizeOutlineDraft(raw, brief, verifiedFacts) {
  const title = cleanText(raw.title)
  const thesis = cleanText(raw.thesis)
  if (!title) throw outputError('大纲缺少非空的 title')
  if (!thesis) throw outputError('大纲缺少非空的 thesis（全文中心主旨）')
  if (!Array.isArray(raw.units) || raw.units.length < 1) throw outputError('大纲至少需要 1 个段落单元 units')
  if (raw.units.length > MAX_OUTLINE_UNITS) throw outputError(`大纲段落过多（${raw.units.length}），最多 ${MAX_OUTLINE_UNITS} 段，请合并次要单元`)
  const verified = new Map(verifiedFacts.map((f) => [f.id, f]))
  const units = []
  raw.units.forEach((u, i) => {
    const n = i + 1
    const ut = cleanText(u.title)
    const goal = cleanText(u.goal)
    if (!ut) throw outputError(`第 ${n} 段缺少 title`)
    if (!goal) throw outputError(`第 ${n} 段缺少 goal`)
    const keyPoints = cleanList(u.keyPoints)
    if (!keyPoints.length) throw outputError(`第 ${n} 段（${ut}）的 keyPoints 不能为空，至少给出 1 条可写要点`)
    const factIds = cleanList(u.factIds)
    const bad = factIds.filter((id) => !verified.has(id))
    if (bad.length) throw outputError(`第 ${n} 段引用了不存在或未通过核验的事实编号：${bad.join('、')}。只能使用这些已核验编号：${[...verified.keys()].join('、') || '（无）'}`)
    const targetWords = u.targetWords
    if (!Number.isInteger(targetWords) || targetWords < 1) throw outputError(`第 ${n} 段的 targetWords 必须是正整数`)
    if (targetWords > 20000) throw outputError(`第 ${n} 段的 targetWords=${targetWords} 过大，请控制在 20000 以内`)
    units.push({
      id: `U${String(n).padStart(2, '0')}`, title: clip(ut, 120), goal: clip(goal, 1000),
      keyPoints: keyPoints.map((p) => clip(p, 400)), factIds,
      targetWords, transitionFromPrevious: clip(cleanText(u.transitionFromPrevious, '无'), 600),
    })
  })
  const target = brief.targetWords ?? 0
  if (target > 0) {
    if (target < units.length) throw outputError(`目标总字数 ${target} 小于段落数 ${units.length}，无法为每段分配至少 1 字；请减少段落数`)
    const rawSum = units.reduce((s, u) => s + u.targetWords, 0)
    const scale = target / rawSum
    for (const u of units) u.targetWords = Math.max(1, Math.round(u.targetWords * scale))
    let diff = target - units.reduce((s, u) => s + u.targetWords, 0)
    let guard = 0
    while (diff !== 0 && guard++ < 1000) {
      let idx = 0
      for (let i = 1; i < units.length; i++) if (units[i].targetWords > units[idx].targetWords) idx = i
      if (diff > 0) { units[idx].targetWords += diff; diff = 0 }
      else {
        const delta = Math.max(diff, -(units[idx].targetWords - 1))
        if (delta === 0) throw outputError(`无法将各段字数调整到目标总字数 ${target}`)
        units[idx].targetWords += delta
        diff -= delta
      }
    }
    if (units.reduce((s, u) => s + u.targetWords, 0) !== target) throw outputError(`各段目标字数之和无法等于用户要求的 ${target} 字，请重新分配`)
  }
  return { title: clip(title, 200), thesis: clip(thesis, 1500), units }
}

function makeOutline(normalized, version, previous = null) {
  return {
    version, revisions: previous?.revisions ?? 0, reviewRound: previous?.reviewRound ?? 0,
    title: normalized.title, thesis: normalized.thesis, units: normalized.units,
    createdAt: nowIso(), reviews: previous?.reviews ?? [], lastIssues: [], userFeedback: null, approval: null,
  }
}

function outlineArtifact(outline) {
  return { version: outline.version, title: outline.title, thesis: outline.thesis, units: outline.units, createdAt: outline.createdAt }
}

function initWriting(state) {
  const units = {}
  for (const u of state.outline.units) units[u.id] = { unitId: u.id, status: 'pending', version: 0, wordCount: 0, attempts: 0, failures: 0 }
  state.writing = {
    index: 0, units, endingSummary: '', terms: [], currentAttempt: null, unitFailures: 0, userFeedback: null,
    window: null, prefetched: null, windowFailures: 0, forceSinglesUntil: 0,
  }
  state.consistency = null
  state.polish = null
  state.finalSmooth = null
  state.completed = null
}

function synthesizeGuide(analyses, genre) {
  const template = genreTemplate(genre)
  const gather = (key, limit = 6, width = 220) => {
    const out = []
    const seen = new Set()
    for (const a of analyses) for (const item of a[key] ?? []) {
      const v = cleanText(item)
      if (!v) continue
      const k = v.toLowerCase().replace(/\s+/g, ' ')
      if (seen.has(k)) continue
      seen.add(k)
      out.push(clip(v, width))
      if (out.length >= limit) return out
    }
    return out
  }
  const fill = (key, limit = 6, width = 220) => {
    const got = gather(key, limit, width)
    // The built-in genre templates are keyed by structureMoves/transitions/tone/formatFeatures;
    // when no readable case exists, genreFeatures falls back to the genre's structural moves
    // instead of dereferencing a missing template field.
    const fallback = Array.isArray(template[key]) ? template[key] : (template.structureMoves ?? [])
    return got.length ? got : fallback.slice(0, limit)
  }
  const applicability = []
  const seenApp = new Set()
  for (const a of analyses) {
    const v = cleanText(a.applicability)
    if (v && !seenApp.has(v)) { seenApp.add(v); applicability.push(clip(v, 320)) }
  }
  return {
    genre,
    source: analyses.length ? 'cases' : 'builtin-genre-template',
    templateName: template.name,
    caseCount: analyses.length,
    libraryCaseCount: analyses.filter((a) => a.library === true).length,
    genreFeatures: fill('genreFeatures'), structureMoves: fill('structureMoves'), transitions: fill('transitions'),
    tone: fill('tone'), formatFeatures: fill('formatFeatures'), applicability: applicability.slice(0, 6),
  }
}

function summarizeAssetSelection(state) {
  const sel = state.assetSelections ?? { templates: [], cases: [], microExamples: [] }
  const pick = (r) => ({
    ref: r.ref, version: r.version, hash: r.hash, reason: r.reason,
    phase: r.phase, stage: r.stage ?? null, unitId: r.unitId ?? null, attemptNo: r.attemptNo ?? null,
  })
  const pool = state.assetPool
  return {
    enabled: state.flags?.autoAssetSelection === true,
    pool: pool ? {
      entries: pool.entries, counts: { ...pool.counts }, totalChars: pool.totalChars,
      truncated: Boolean(pool.truncated), warnings: [...(pool.warnings ?? [])],
    } : null,
    selected: {
      templates: (sel.templates ?? []).map(pick),
      cases: (sel.cases ?? []).map(pick),
    },
    microSelectionsTotal: (sel.microExamples ?? []).length,
    recentMicroSelections: (sel.microExamples ?? []).slice(-4).map(pick),
    degradedWarnings: (state.assetSelectionWarnings ?? []).length,
  }
}

function microSelectionTargetKey({ phase, stage = null, unitId = null, attemptNo = null }) {
  return JSON.stringify([phase ?? null, stage ?? null, unitId ?? null, attemptNo ?? null])
}

function recordMatchesMicroTarget(record, { phase, stage = null, unitId = null, attemptNo = null, targetKey }) {
  if (record?.targetKey) return record.targetKey === targetKey
  return record?.phase === phase
    && (record?.stage ?? null) === (stage ?? null)
    && (record?.unitId ?? null) === (unitId ?? null)
    && (record?.attemptNo ?? null) === (attemptNo ?? null)
}

function reportAssetSelections(state) {
  const used = state.assetsUsed ?? {}
  const explicit = (list, kind) => (list ?? []).map((x) => ({
    source: 'explicit', kind, ref: x.ref, scope: x.scope, id: x.id, version: x.version, hash: x.hash,
    reason: '用户显式引用', phase: 'start', stage: null, unitId: null, attemptNo: null,
  }))
  const auto = state.assetSelections ?? { templates: [], cases: [], microExamples: [] }
  return {
    templates: [...explicit(used.templates, 'template'), ...(auto.templates ?? [])],
    cases: [...explicit(used.cases, 'case'), ...(auto.cases ?? [])],
    microExamples: [...explicit(used.microExamples, 'micro'), ...(auto.microExamples ?? [])],
    degraded: [...(state.assetSelectionWarnings ?? [])],
  }
}

function withAssetSelectionSummary(payload, state) {
  if (state && (state.assetPool !== undefined || state.assetSelections !== undefined)) payload.assetSelection = summarizeAssetSelection(state)
  return payload
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------
export class ProgressiveWritingEngine {
  constructor({ cwd, stateDir = DEFAULT_CONFIG.stateDir, config = {}, adapter, projectId = null }) {
    this.cwd = resolve(cwd)
    const raw = { ...(config ?? {}) }
    const chosenStateDir = stateDir ?? raw.stateDir ?? DEFAULT_CONFIG.stateDir
    this.config = {
      ...DEFAULT_CONFIG, ...raw,
      dynamicWindow: normalizeDynamicWindowConfig(raw.dynamicWindow ?? {}),
      stateDir: normalizeStateDir(chosenStateDir),
    }
    this.config.stateDir = normalizeStateDir(chosenStateDir)
    this.stateDir = this.config.stateDir
    this.adapter = adapter
    this.projectId = projectId
  }

  /** Dynamic windows apply only to projects created with the v1 feature marker. */
  dynamicEnabled(state) {
    // The project marker is the single source of truth once a project starts.
    // Flipping config.dynamicWindow.enabled later must neither turn a legacy
    // project dynamic nor break an active dynamic window/checkpoint.
    return state?.dynamicWindow?.version === 1
      && state.dynamicWindow.enabled === true
  }

  /** Shared bounded budget for structural batch failures in one stage. */
  structuralFailureLimit() {
    return Math.max(2, this.config.maxSubagentRetries + 3)
  }

  /**
   * Run review calls under maxParallel while waiting for every started/queued
   * call to settle before surfacing the first failure. No orphan reviewer is
   * left running after a sibling fails.
   */
  async runReviewCalls(callFactories, limit = this.config.maxParallel) {
    const tasks = callFactories.map((call) => async () => {
      try {
        return { status: 'fulfilled', value: await call() }
      } catch (reason) {
        return { status: 'rejected', reason }
      }
    })
    const settled = await mapLimit(tasks, Math.max(1, limit), (task) => task())
    const failed = settled.find((s) => s.status === 'rejected')
    if (failed) throw failed.reason
    return settled.map((s) => s.value)
  }

  rootDir() { return join(this.cwd, this.stateDir) }
  projectDir(projectId) {
    if (typeof projectId !== 'string' || !PROJECT_ID_RE.test(projectId)) throw new WorkflowError('INVALID_PROJECT_ID', `无效的项目编号：${String(projectId)}`)
    return join(this.rootDir(), projectId)
  }
  stateFile(projectId) { return join(this.projectDir(projectId), 'state.json') }
  activeFile() { return join(this.rootDir(), 'active.json') }

  async log(projectDir, entry) {
    try {
      await appendJsonl(join(projectDir, 'run-log.jsonl'), { at: nowIso(), ...entry })
    } catch {
      // Logging is diagnostic only; never fail a workflow step because of it.
    }
  }

  async readActiveProjectId() {
    const file = this.activeFile()
    if (!(await pathExists(file))) throw new WorkflowError('NO_ACTIVE_PROJECT', '当前工作区还没有进行中的写作项目，请先调用 pw_start。')
    const pointer = await readJson(file)
    if (!pointer || typeof pointer.projectId !== 'string' || !PROJECT_ID_RE.test(pointer.projectId)) throw new WorkflowError('STATE_CORRUPT', 'active.json 指针损坏，请通过 pw_status 指定 projectId 或重新启动项目。')
    return pointer.projectId
  }

  async assertProject(projectDir) {
    if (!(await pathExists(join(projectDir, 'state.json')))) throw new WorkflowError('NOT_FOUND', `找不到写作项目：${basename(projectDir)}（state.json 不存在）。请先 pw_start 或检查 projectId。`)
  }

  async loadState(projectDir) {
    await this.assertProject(projectDir)
    const state = await readJson(join(projectDir, 'state.json'))
    if (!state || state.schemaVersion !== 1 || typeof state.phase !== 'string') throw new WorkflowError('STATE_CORRUPT', 'state.json 结构损坏或版本不兼容。')
    await this.verifyIntegrity(projectDir, state)
    return state
  }

  async buildArtifactManifest(projectDir) {
    const manifest = {}
    const files = await listFilesRecursive(projectDir, () => true, projectDir, [], 5000)
    for (const full of files) {
      const rel = toPosix(relative(projectDir, full))
      if (INTEGRITY_EXCLUDE.has(rel)) continue
      manifest[rel] = createHash('sha256').update(await readFile(full)).digest('hex')
    }
    return manifest
  }

  stateDigest(state, artifacts) {
    // Hash every authoritative state field plus the artifact manifest. The
    // integrity block's own stateHash is excluded by replacing the block.
    return sha256Stable({ ...state, integrity: { version: 1, artifacts } })
  }

  /** Fail closed when state.json or any plugin-owned artifact was modified outside the engine. */
  async verifyIntegrity(projectDir, state) {
    const integrity = state.integrity
    if (!integrity || integrity.version !== 1 || typeof integrity.artifacts !== 'object' || integrity.artifacts === null || typeof integrity.stateHash !== 'string') {
      throw new WorkflowError('INTEGRITY_FAILED', '项目完整性校验失败：state.json 缺少完整性清单或格式不受支持。请从可信备份恢复项目；不要手工编辑状态或成稿。')
    }
    const expectedStateHash = this.stateDigest(state, integrity.artifacts)
    if (expectedStateHash !== integrity.stateHash) {
      throw new WorkflowError('INTEGRITY_FAILED', '项目完整性校验失败：state.json 的内容与其完整性哈希不一致，状态可能被手工修改。已拒绝继续操作。')
    }
    const actual = await this.buildArtifactManifest(projectDir)
    const expected = integrity.artifacts
    const expectedKeys = Object.keys(expected).sort()
    const actualKeys = Object.keys(actual).sort()
    const changed = []
    for (const key of new Set([...expectedKeys, ...actualKeys])) {
      if (expected[key] !== actual[key]) changed.push(key)
    }
    if (changed.length) {
      throw new WorkflowError('INTEGRITY_FAILED', `项目完整性校验失败：产物哈希与清单不一致（修改、缺失或新增的文件：${changed.slice(0, 8).join('、')}${changed.length > 8 ? ' 等' : ''}）。已拒绝继续操作；final.md 或其他产物可能被改动，请从可信备份恢复。`, { changed })
    }
  }

  async saveState(projectDir, state) {
    state.updatedAt = nowIso()
    const artifacts = await this.buildArtifactManifest(projectDir)
    state.integrity = { version: 1, artifacts }
    state.integrity.stateHash = this.stateDigest(state, artifacts)
    await writeJsonAtomic(join(projectDir, 'state.json'), state)
  }

  // ------------------------------------------------------------------ start
  async prepareStart(input) {
    const raw = input ?? {}
    const errors = []
    const topic = cleanText(raw.topic)
    const genre = cleanText(raw.genre)
    if (!topic) errors.push('topic（写作主题）不能为空')
    if (!genre) errors.push('genre（体裁）不能为空')
    let targetWords = raw.targetWords ?? 0
    if (typeof targetWords === 'string' && /^\d+$/.test(targetWords.trim())) targetWords = Number(targetWords.trim())
    if (!Number.isInteger(targetWords) || targetWords < 0 || targetWords > 200000) { errors.push('targetWords 必须是 0–200000 的整数（0 表示未指定）'); targetWords = 0 }
    const flags = {
      researchEnabled: typeof raw.researchEnabled === 'boolean' ? raw.researchEnabled : this.config.researchEnabled,
      caseFetchEnabled: typeof raw.caseFetchEnabled === 'boolean' ? raw.caseFetchEnabled : this.config.caseFetchEnabled,
      autoAssetSelection: typeof raw.autoAssetSelection === 'boolean' ? raw.autoAssetSelection : this.config.autoAssetSelection,
      // Approval policy belongs to the operator's plugin configuration, not
      // to the model-facing start arguments.
      requireOutlineApproval: this.config.requireOutlineApproval,
    }
    const parseRefs = (value, label) => {
      if (value === undefined) return []
      if (!Array.isArray(value)) { errors.push(`${label} 必须是字符串数组`); return [] }
      if (value.some((x) => typeof x !== 'string' || !x.trim())) { errors.push(`${label} 的每一项都必须是非空资产引用字符串`); return [] }
      return uniqueStrings(value.map((x) => x.trim()))
    }
    const outlineTemplateRefs = parseRefs(raw.outlineTemplates, 'outlineTemplates')
    const caseLibraryRefs = parseRefs(raw.caseLibrary, 'caseLibrary')
    const microExampleRefs = parseRefs(raw.microExamples, 'microExamples')
    if (outlineTemplateRefs.length > 3) errors.push(`outlineTemplates 最多 3 个，收到 ${outlineTemplateRefs.length} 个`)
    if (microExampleRefs.length > 4) errors.push(`microExamples 最多 4 个，收到 ${microExampleRefs.length} 个`)
    if (cleanList(raw.cases).length + caseLibraryRefs.length > 8) errors.push(`cases 与 caseLibrary 合计最多 8 篇，收到 ${cleanList(raw.cases).length + caseLibraryRefs.length}`)
    const briefBase = {
      topic, genre, audience: cleanText(raw.audience, '一般读者'), purpose: cleanText(raw.purpose), language: cleanText(raw.language, '中文'),
      targetWords, requirements: cleanList(raw.requirements), prohibitions: cleanList(raw.prohibitions),
      styleGuide: typeof raw.styleGuide === 'string' ? raw.styleGuide.trim() : '',
      sources: cleanList(raw.sources), cases: cleanList(raw.cases),
      outlineTemplates: outlineTemplateRefs, caseLibrary: caseLibraryRefs, microExamples: microExampleRefs,
    }
    if (errors.length) throw new WorkflowError('INVALID_INPUT', `启动写作项目失败：\n- ${errors.join('\n- ')}`, { errors })
    const lib = { cwd: this.cwd, stateDir: this.stateDir, config: this.config }
    const snapshot = (r) => ({ ref: r.ref, scope: r.scope, kind: r.kind, id: r.id, version: r.version, hash: r.hash, asset: r.asset })
    const templates = []
    for (const input of outlineTemplateRefs) templates.push(snapshot(await resolveAssetRef({ input, kind: 'template', ...lib })))
    const libraryCases = []
    for (const input of caseLibraryRefs) libraryCases.push(snapshot(await resolveAssetRef({ input, kind: 'case', ...lib })))
    const microExamples = []
    for (const input of microExampleRefs) microExamples.push(snapshot(await resolveAssetRef({ input, kind: 'micro', ...lib })))
    const assetWarnings = []
    for (const [label, list] of [['outlineTemplates', templates], ['caseLibrary', libraryCases], ['microExamples', microExamples]]) {
      const dup = list.find((x, i) => list.findIndex((y) => y.ref === x.ref) !== i)
      if (dup) throw new WorkflowError('INVALID_INPUT', `${label} 中重复引用同一资产版本：${dup.ref}`, { errors: [`${label} 重复引用：${dup.ref}`] })
      for (const x of list) if (x.latestVersion > x.version) assetWarnings.push(`${label} 固定使用 ${x.ref}（启动时最新为 v${x.latestVersion}）。`)
    }

    const loadLocal = async (ref, exts, maxChars, label) => {
      const abs = resolve(this.cwd, ref)
      if (!isInside(this.cwd, abs)) throw new WorkflowError('INVALID_INPUT', `${label}路径必须位于工作区内：${ref}`, { errors: [`${label}路径必须位于工作区内：${ref}`] })
      let info
      try { info = await stat(abs) } catch { throw new WorkflowError('INVALID_INPUT', `${label}不存在：${ref}`, { errors: [`${label}不存在：${ref}`] }) }
      let files
      if (info.isDirectory()) {
        files = await listFilesRecursive(abs, (f) => exts.has(extname(f).toLowerCase()), abs, [], this.config.maxSourceFiles + 1)
        if (!files.length) throw new WorkflowError('INVALID_INPUT', `${label}目录中没有受支持的文本文件：${ref}`, { errors: [`${label}目录中没有受支持的文本文件：${ref}`] })
      } else if (info.isFile()) {
        if (!exts.has(extname(abs).toLowerCase())) throw new WorkflowError('INVALID_INPUT', `${label}文件类型不受支持（仅支持 ${[...exts].join(' ')}）：${ref}`, { errors: [`${label}文件类型不受支持：${ref}`] })
        files = [abs]
      } else throw new WorkflowError('INVALID_INPUT', `${label}不是普通文件或目录：${ref}`, { errors: [`${label}不是普通文件或目录：${ref}`] })
      const out = []
      for (const full of files) {
        const content = (await readFile(full, 'utf8')).replace(/^\uFEFF/, '')
        out.push({
          ref: toPosix(relative(this.cwd, full)), kind: 'local',
          text: content.slice(0, maxChars), truncated: content.length > maxChars, chars: Math.min(content.length, maxChars),
        })
      }
      return out
    }

    const sources = []
    for (const ref of briefBase.sources) {
      if (isHttpUrl(ref)) sources.push({ ref, kind: 'url' })
      else sources.push(...await loadLocal(ref, SOURCE_EXT, this.config.maxSourceChars, '来源'))
    }
    if (briefBase.sources.length > this.config.maxSourceFiles || sources.length > this.config.maxSourceFiles) {
      throw new WorkflowError('INVALID_INPUT', `来源文件/链接共 ${Math.max(briefBase.sources.length, sources.length)} 个，超过上限 ${this.config.maxSourceFiles}；请合并或减少来源。`, { errors: [`来源数量超过上限 ${this.config.maxSourceFiles}`] })
    }
    const cases = []
    for (const ref of briefBase.cases) {
      if (isHttpUrl(ref)) cases.push({ ref, kind: 'url' })
      else {
        const files = await loadLocal(ref, CASE_EXT, this.config.maxCaseChars, '范文')
        for (const f of files) cases.push(f)
      }
    }
    if (cases.length + libraryCases.length > 8) throw new WorkflowError('INVALID_INPUT', `范文数量过多（${cases.length + libraryCases.length}），最多 8 篇（cases 展开后的文件与 caseLibrary 合计）。`, { errors: [`范文数量超过上限 8`] })
    briefBase.assetRefs = {
      templates: templates.map((x) => ({ ref: x.ref, hash: x.hash })),
      cases: libraryCases.map((x) => ({ ref: x.ref, hash: x.hash })),
      microExamples: microExamples.map((x) => ({ ref: x.ref, hash: x.hash })),
    }
    return { brief: briefBase, flags, materials: { sources, cases, templates, libraryCases, microExamples }, assetWarnings }
  }

  async start(input, { parent, signal } = {}) {
    if (signal?.aborted) throw new WorkflowError('ABORTED', '操作已被中止。')
    const { brief, flags, materials, assetWarnings = [] } = await this.prepareStart(input)
    const assetsUsed = {
      templates: materials.templates.map((x) => ({ ref: x.ref, scope: x.scope, id: x.id, version: x.version, hash: x.hash, name: x.asset.name, genre: x.asset.genre, language: x.asset.language })),
      cases: materials.libraryCases.map((x) => ({ ref: x.ref, scope: x.scope, id: x.id, version: x.version, hash: x.hash, title: x.asset.title, genre: x.asset.genre, language: x.asset.language })),
      microExamples: materials.microExamples.map((x) => ({ ref: x.ref, scope: x.scope, id: x.id, version: x.version, hash: x.hash, title: x.asset.title, genre: x.asset.genre, language: x.asset.language, stages: [...x.asset.stages] })),
    }
    const projectId = `pw-${compactStamp()}-${randomBytes(2).toString('hex')}`
    const projectDir = this.projectDir(projectId)
    await ensureDir(projectDir)
    const at = nowIso()
    let pool = null
    let poolInitFailed = false
    const initedWarnings = [...assetWarnings]
    if (flags.autoAssetSelection) {
      try {
        const explicitRefs = [...materials.templates, ...materials.libraryCases, ...materials.microExamples]
          .map((x) => `${x.scope}:${x.id}`)
        pool = await buildAssetPool({ cwd: this.cwd, stateDir: this.stateDir, config: this.config, explicitRefs })
        initedWarnings.push(...(pool.warnings ?? []))
      } catch (error) {
        // Auto selection is an optional enhancement: an unexpected pool build
        // failure degrades this project to manual mode instead of blocking it.
        poolInitFailed = true
        flags.autoAssetSelection = false
        initedWarnings.push(`自动资产选择初始化失败，已降级为手动模式（仅使用显式资产与内置回退）：${clip(String(error?.message ?? error), 240)}`)
      }
    }
    const state = {
      schemaVersion: 1, projectId, createdAt: at, updatedAt: at, phase: 'cases',
      brief, flags, warnings: [], cases: null, assetsUsed,
      dynamicWindow: { version: 1, enabled: this.config.dynamicWindow.enabled },
      assetPool: pool ? {
        entries: pool.entries.length, counts: { ...pool.counts }, totalChars: pool.totalChars,
        truncated: pool.truncated, warnings: [...(pool.warnings ?? [])],
      } : null,
      assetSelectionDone: { templates: false, cases: false, micro: {} },
      assetSelections: { templates: [], cases: [], microExamples: [] },
      assetSelectionWarnings: [],
      facts: { total: 0, verified: 0, unverified: 0 }, outline: null, writing: null,
      consistency: null, polish: null, finalSmooth: null, blocked: null, completed: null,
    }
    const warnings = [...initedWarnings]
    for (const [label, max, list] of [['来源', this.config.maxSourceChars, materials.sources], ['范文', this.config.maxCaseChars, materials.cases]]) {
      for (const m of list.filter((x) => x.truncated)) warnings.push(`${label} ${m.ref} 超过 ${max} 字符上限，已截断，仅使用前 ${max} 字符。`)
    }
    state.warnings = uniqueStrings(warnings)
    await writeJsonAtomic(join(projectDir, 'materials.json'), materials)
    await writeJsonAtomic(join(projectDir, 'brief.json'), { brief, flags })
    if (pool) await writeJsonAtomic(join(projectDir, ASSET_POOL_FILE), pool)
    await this.saveState(projectDir, state)
    await writeJsonAtomic(this.activeFile(), { projectId, updatedAt: at })
    await this.log(projectDir, { projectId, phase: 'cases', event: 'project_started', topic: brief.topic, genre: brief.genre })
    if (pool) {
      await this.log(projectDir, {
        projectId, phase: 'cases', event: 'asset_pool_built', entries: pool.entries.length, counts: pool.counts,
        totalChars: pool.totalChars, truncated: pool.truncated, warnings: pool.warnings,
      })
    } else {
      await this.log(projectDir, { projectId, phase: 'cases', event: 'asset_selection_skipped', kind: 'pool', reason: poolInitFailed ? 'pool_init_failed' : 'autoAssetSelection=false' })
    }
    this.projectId = projectId
    return this.result(state, { action: 'started', message: '项目已创建，下一步 pw_advance 将读取/分析范文并生成风格指南。' }, projectDir)
  }

  // ---------------------------------------------------------------- runRole
  async runRole({ role, label, prompt, schema, semantic, projectDir, parent, signal, retryFeedback, network = false, timeoutMs = null }) {
    const maxAttempts = 1 + this.config.maxSubagentRetries
    const timeoutLimit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : null
    let lastError = null
    let feedback = ''
    for (let i = 1; i <= maxAttempts; i++) {
      if (signal?.aborted) throw new WorkflowError('ABORTED', '操作已被中止。')
      const userRetry = retryFeedback && !prompt.includes(retryFeedback) ? `\n\n<user-retry-feedback>\n${retryFeedback}\n</user-retry-feedback>` : ''
      const fullPrompt = `${prompt}${userRetry}${feedback ? `\n\n${feedback}` : ''}`
      const tag = `pw-${role}-${label || 'r1'}`
      // Optional per-call timeout (used by the asset selector). It is an
      // internal signal separate from the caller's cancellation signal, so a
      // timeout only degrades selection and external aborts still propagate.
      let attemptSignal = signal
      let timeoutController = null
      let timeoutTimer = null
      let onExternalAbort = null
      let timedOut = false
      if (timeoutLimit) {
        timeoutController = new AbortController()
        if (signal) {
          if (signal.aborted) timeoutController.abort()
          else {
            onExternalAbort = () => timeoutController.abort()
            signal.addEventListener('abort', onExternalAbort, { once: true })
          }
        }
        attemptSignal = timeoutController.signal
        timeoutTimer = setTimeout(() => { timedOut = true; timeoutController.abort() }, timeoutLimit)
      }
      try {
        const runPromise = Promise.resolve().then(() => this.adapter.run({
          role, label: tag, prompt: fullPrompt, schema, parent, cwd: this.cwd, signal: attemptSignal, config: this.config, network: network === true,
          ...(timeoutLimit !== null ? { timeoutMs: timeoutLimit } : {}),
        }))
        let result
        if (timeoutLimit) {
          result = await new Promise((resolve, reject) => {
            let settled = false
            const cleanup = () => attemptSignal.removeEventListener('abort', onAbort)
            const finish = (fn, value) => { if (settled) return; settled = true; cleanup(); fn(value) }
            const onAbort = () => {
              const error = new Error('子代理调用已中止')
              error.name = 'AbortError'
              finish(reject, error)
            }
            if (attemptSignal.aborted) onAbort()
            else attemptSignal.addEventListener('abort', onAbort, { once: true })
            runPromise.then((value) => finish(resolve, value), (error) => finish(reject, error))
          })
        } else {
          result = await runPromise
        }
        const value = result?.structured
        if (value === undefined || value === null) throw new WorkflowError('OUTPUT_INVALID', `子代理 ${role} 未返回结构化结果`)
        const schemaErrors = validateAgainst(schema, value)
        if (schemaErrors.length) throw new WorkflowError('OUTPUT_INVALID', `输出结构不符合要求：${schemaErrors.slice(0, 8).join('；')}`)
        const normalized = semantic ? await semantic(value) : value
        await this.log(projectDir, { phase: role, event: 'subagent_ok', role, label: tag, attempt: i })
        return normalized
      } catch (error) {
        const timedOutNow = timeoutLimit !== null && timedOut && !signal?.aborted
        const code = timedOutNow ? 'SELECTION_TIMEOUT' : (error instanceof WorkflowError ? error.code : (error?.name === 'AbortError' ? 'ABORTED' : 'SUBAGENT_FAILED'))
        const message = timedOutNow ? `子代理 ${role} 超过 ${timeoutLimit}ms 未完成，已中止本次调用。` : (error?.message ?? String(error))
        if (signal?.aborted || (!timedOutNow && code === 'ABORTED')) {
          await this.log(projectDir, { phase: role, event: 'subagent_aborted', role, label: tag, attempt: i })
          throw new WorkflowError('ABORTED', `子代理 ${role} 运行被中止。`)
        }
        lastError = timedOutNow ? new WorkflowError(code, message) : (error instanceof WorkflowError ? error : new WorkflowError(code, message))
        await this.log(projectDir, { phase: role, event: timedOutNow ? 'subagent_timeout' : 'subagent_error', role, label: tag, attempt: i, code, message: clip(message, 400) })
        // SELECTION_TIMEOUT is deliberately not retryable: the selector falls
        // back immediately instead of waiting through repeated timeouts.
        if (NON_RETRYABLE.has(code) || !['SUBAGENT_FAILED', 'OUTPUT_INVALID', 'MAX_TOKENS', 'REFUSAL'].includes(code)) throw lastError
        if (i < maxAttempts) {
          feedback = `【上一次输出未通过自动校验，请修正后重新输出】\n${clip(message, 1800)}\n请严格遵守任务与输出结构，只输出完整的结构化结果。`
          await this.log(projectDir, { phase: role, event: 'subagent_retry', role, label: tag, nextAttempt: i + 1, reason: clip(message, 240) })
        }
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer)
        if (signal && onExternalAbort) signal.removeEventListener('abort', onExternalAbort)
      }
    }
    throw new WorkflowError(lastError?.code ?? 'SUBAGENT_FAILED', `${lastError?.message ?? '子代理失败'}${maxAttempts > 1 ? `（已尝试 ${maxAttempts} 次）` : ''}`)
  }

  async verifiedFacts(projectDir) {
    const file = join(projectDir, 'facts.json')
    if (!(await pathExists(file))) return []
    const data = await readJson(file)
    return (data.facts ?? []).filter((f) => f.status === 'verified')
  }

  autoSelectionEnabled(state) {
    return state?.flags?.autoAssetSelection === true
  }

  ensureAssetSelectionState(state) {
    if (!state.assetSelections || typeof state.assetSelections !== 'object') state.assetSelections = { templates: [], cases: [], microExamples: [] }
    for (const key of Object.values(SELECTION_STATE_KEYS)) if (!Array.isArray(state.assetSelections[key])) state.assetSelections[key] = []
    if (!state.assetSelectionDone || typeof state.assetSelectionDone !== 'object') state.assetSelectionDone = { templates: false, cases: false, micro: {} }
    if (typeof state.assetSelectionDone.templates !== 'boolean') state.assetSelectionDone.templates = false
    if (typeof state.assetSelectionDone.cases !== 'boolean') state.assetSelectionDone.cases = false
    if (!state.assetSelectionDone.micro || typeof state.assetSelectionDone.micro !== 'object' || Array.isArray(state.assetSelectionDone.micro)) state.assetSelectionDone.micro = {}
    if (!Array.isArray(state.assetSelectionWarnings)) state.assetSelectionWarnings = []
  }

  async loadAssetPool(projectDir, state) {
    const file = join(projectDir, ASSET_POOL_FILE)
    if (!(await pathExists(file))) throw new WorkflowError('INTEGRITY_FAILED', '项目完整性校验失败：已启用的自动资产池文件缺失，无法继续。请从可信备份恢复项目或新建项目。')
    const pool = await readJson(file)
    if (!pool || pool.version !== 1 || !Array.isArray(pool.entries) || !pool.counts) throw new WorkflowError('STATE_CORRUPT', '资产池文件结构损坏，无法进行自动资产选择。')
    return pool
  }

  async cachedAutomaticAssets(projectDir, state, kind) {
    if (!this.autoSelectionEnabled(state)) return []
    const key = SELECTION_STATE_KEYS[kind]
    const records = state.assetSelections?.[key] ?? []
    if (!records.length) return []
    const pool = await this.loadAssetPool(projectDir, state)
    const entries = []
    for (const rec of records) {
      const entry = pool.entries.find((e) => e.kind === kind && e.ref === rec.ref && e.hash === rec.hash)
      if (entry) entries.push(entry)
    }
    return entries
  }

  /**
   * Run the independent assetSelector subagent against a compact catalog.
   * Template/case selections happen once per project. Micro selections are
   * keyed by (phase, stage, unitId, attemptNo): a successful selector call is
   * committed to the state only after the consuming role call succeeds, then
   * reused by any retry of that exact attempt. Only availability/configuration
   * errors propagate; other selection failures (including timeouts) degrade
   * to "no auto assets for this target" with a warning.
   */
  async selectAutomaticAssets(ctx, { kind, phase, stage = null, maxSelect, unitId = null, attemptNo = null, previousIssues = [], feedback = '' }) {
    const { state, projectDir, parent, signal } = ctx
    const view = (entries, records, fresh, targetKey = null) => ({
      entries, records, fresh, kind, phase, stage, unitId, attemptNo, targetKey,
    })
    if (!this.autoSelectionEnabled(state)) return view([], [], false)
    const key = SELECTION_STATE_KEYS[kind]
    if (!key) throw new WorkflowError('INTERNAL_ERROR', `未知的自动选择类型：${String(kind)}`)
    const label = ASSET_KIND_LABELS[kind]
    this.ensureAssetSelectionState(state)
    const once = SELECTION_ONCE_KEYS.has(key)
    const targetKey = kind === 'micro' ? microSelectionTargetKey({ phase, stage, unitId, attemptNo }) : null
    if (once && state.assetSelectionDone[key] === true) {
      return view(await this.cachedAutomaticAssets(projectDir, state, kind), [...(state.assetSelections[key] ?? [])], false)
    }
    if (!once && Object.hasOwn(state.assetSelectionDone.micro, targetKey)) {
      const records = state.assetSelections.microExamples.filter((r) => recordMatchesMicroTarget(r, { phase, stage, unitId, attemptNo, targetKey }))
      let entries = []
      if (records.length) {
        const pool = await this.loadAssetPool(projectDir, state)
        for (const rec of records) {
          const entry = pool.entries.find((e) => e.kind === kind && e.ref === rec.ref && e.hash === rec.hash)
          if (entry) entries.push(entry)
        }
      }
      await this.log(projectDir, { phase, event: 'asset_selection_reused', kind, stage, unitId, attemptNo, count: entries.length })
      return view(entries, records, false, targetKey)
    }
    const pool = await this.loadAssetPool(projectDir, state)
    const all = pool.entries.filter((e) => e.kind === kind)
    const candidates = kind === 'micro' && stage
      ? all.filter((e) => Array.isArray(e.asset?.stages) && e.asset.stages.includes(stage))
      : all
    const markDone = (info) => {
      if (once) state.assetSelectionDone[key] = true
      else state.assetSelectionDone.micro[targetKey] = { at: nowIso(), ...info }
    }
    const skip = async (reason) => {
      await this.log(projectDir, { phase, event: 'asset_selection_skipped', kind, stage, unitId, attemptNo, reason })
      markDone({ count: 0, refs: [], skipped: reason })
      return view([], [], false, targetKey)
    }
    if (!(maxSelect > 0)) return skip('预算已满或没有自动选择名额（autoMax<=0）')
    if (!candidates.length) return skip(kind === 'micro' && stage ? `资产池中没有适用于阶段 ${stage} 的候选` : '资产池中没有该类型的可用候选')
    const catalog = buildAssetCatalogCards(kind, candidates)
    if (catalog.truncated) {
      const message = `自动${label}目录卡超过 ${ASSET_CATALOG_LIMITS.catalogChars} 字符上限，已按 scope/kind/id 升序在条目边界截断候选（保留 ${catalog.cards.length}/${candidates.length} 个）。`
      state.warnings = uniqueStrings([...(state.warnings ?? []), message])
      await this.log(projectDir, { phase, event: 'asset_catalog_truncated', kind, stage, kept: catalog.cards.length, omitted: catalog.omitted, message })
    }
    const maxPick = Math.min(maxSelect, catalog.cards.length)
    if (!(maxPick > 0)) return skip('目录卡为空，无法选择')
    await this.log(projectDir, { phase, event: 'asset_selection_requested', kind, stage, unitId, attemptNo, candidates: catalog.cards.length, maxSelect: maxPick })
    const prompt = assetSelectorPrompt({
      kind, stage, phase, unitId, attemptNo, brief: state.brief, maxSelect: maxPick,
      cards: catalog.cards, previousIssues, feedback,
    })
    try {
      const result = await this.runRole({
        role: 'assetSelector',
        label: `${kind}-${stage ?? 'base'}-${unitId ?? 'global'}-a${attemptNo ?? 1}`,
        prompt, schema: assetSelectionSchema, network: false, projectDir, parent, signal,
        timeoutMs: this.config.assetSelectionTimeoutMs,
        semantic: (raw) => validateAssetSelection(raw, { kind, stage, maxSelect: maxPick, cards: catalog.cards }),
      })
      const byRef = new Map(catalog.cards.map((c) => [c.ref, c.entry]))
      const records = result.selections.map((sel) => {
        const entry = byRef.get(sel.ref)
        return {
          source: 'auto', kind, ref: entry.ref, scope: entry.scope, id: entry.id, version: entry.version,
          hash: entry.hash, reason: sel.reason, phase, stage, unitId, attemptNo, at: nowIso(),
          ...(targetKey ? { targetKey } : {}),
        }
      })
      if (once) {
        state.assetSelections[key].push(...records)
        state.assetSelectionDone[key] = true
        await this.log(projectDir, {
          phase, event: 'asset_selected', kind, stage, unitId, attemptNo,
          selections: records.map((r) => ({ ref: r.ref, version: r.version, hash: r.hash, reason: r.reason })),
        })
      }
      return view(records.map((r) => byRef.get(r.ref)), records, true, targetKey)
    } catch (error) {
      const code = error instanceof WorkflowError ? error.code : (error?.name === 'AbortError' ? 'ABORTED' : 'SUBAGENT_FAILED')
      if (SELECTION_FATAL.has(code) || signal?.aborted) throw error
      const reason = clip(String(error?.message ?? error), 320)
      const where = `${phase}${unitId ? ` · ${unitId} 第 ${attemptNo ?? 1} 次尝试` : stage && stage !== phase ? ` · ${stage}` : ''}`
      const message = `自动${label}选择未生效（${where}）：${reason}。本目标不注入自动资产，继续使用显式资产或内置回退。`
      state.warnings = uniqueStrings([...(state.warnings ?? []), message])
      state.assetSelectionWarnings.push({ kind, phase, stage, unitId, attemptNo, code, reason, at: nowIso() })
      if (once) state.assetSelectionDone[key] = true
      await this.log(projectDir, { phase, event: 'asset_selection_degraded', kind, stage, unitId, attemptNo, code, reason })
      return view([], [], false, targetKey)
    }
  }

  /**
   * Associate a fresh micro selection with the attempt that actually consumed
   * it. Called right after the writer/polisher/smoother role call succeeds;
   * failed calls leave no record and no "done" marker, so the next retry asks
   * the selector again without duplicating selections.
   */
  async commitAutomaticSelection(projectDir, state, selection) {
    if (!selection || selection.kind !== 'micro' || selection.fresh !== true || !selection.targetKey) return
    this.ensureAssetSelectionState(state)
    if (Object.hasOwn(state.assetSelectionDone.micro, selection.targetKey)) return
    const records = selection.records ?? []
    if (records.length) state.assetSelections.microExamples.push(...records)
    state.assetSelectionDone.micro[selection.targetKey] = { at: nowIso(), count: records.length, refs: records.map((r) => r.ref) }
    await this.log(projectDir, {
      phase: selection.phase, event: 'asset_selected', kind: 'micro', stage: selection.stage, unitId: selection.unitId, attemptNo: selection.attemptNo,
      selections: records.map((r) => ({ ref: r.ref, version: r.version, hash: r.hash, reason: r.reason })),
    })
  }

  async readDraft(projectDir, state) {
    const out = []
    for (const u of state.outline.units) {
      const info = state.writing?.units?.[u.id]
      if (!info || info.version < 1) throw new WorkflowError('STATE_CORRUPT', `段落 ${u.id} 尚未完成写作，缺少版本信息。`)
      const file = join(projectDir, 'units', `${u.id}.v${info.version}.json`)
      out.push(await readJson(file))
    }
    return out
  }

  // Micro examples are frozen into materials.json at start; reading them from
  // the project (never from the live library) keeps snapshot semantics intact.
  async microExamples(projectDir) {
    const file = join(projectDir, 'materials.json')
    if (!(await pathExists(file))) return []
    const materials = await readJson(file)
    return Array.isArray(materials.microExamples) ? materials.microExamples : []
  }

  // ------------------------------------------------------------------ cases
  async stageCases(ctx) {
    const { state, projectDir } = ctx
    const brief = state.brief
    const materials = await readJson(join(projectDir, 'materials.json'))
    const warnings = []
    const records = []
    const analyses = []
    const explicitLibraryCases = materials.libraryCases ?? []
    // Auto library cases are chosen once before the style guide is built and
    // then reused exactly like explicit library cases; their archived analysis
    // is reused (no caseAnalyst call, no scout).
    const autoMaxCases = Math.max(0, Math.min(2, 8 - materials.cases.length - explicitLibraryCases.length))
    const autoCaseSelection = await this.selectAutomaticAssets(ctx, { kind: 'case', phase: 'cases', stage: 'cases', maxSelect: autoMaxCases })
    const autoCases = autoCaseSelection.entries
    const autoCaseRefs = new Set(autoCases.map((x) => x.ref))
    const libraryCases = [...explicitLibraryCases, ...autoCases]
    for (const item of libraryCases) {
      const analysis = item.asset?.analysis
      const auto = autoCaseRefs.has(item.ref)
      if (!analysis?.accessible) {
        warnings.push(`资产库案例 ${item.ref} 缺少可读的分析，已跳过。`)
        records.push({ ref: item.ref, kind: 'library', scope: item.scope, id: item.id, version: item.version, hash: item.hash, accessible: false, ...(auto ? { auto: true } : {}) })
        continue
      }
      analyses.push({ ref: item.ref, library: true, ...(auto ? { auto: true } : {}), ...analysis })
      records.push({ ref: item.ref, kind: 'library', scope: item.scope, id: item.id, version: item.version, hash: item.hash, accessible: true, analysis, ...(auto ? { auto: true } : {}) })
    }
    const analyzeOne = async (item, label) => {
      if (item.kind === 'url' && !state.flags.caseFetchEnabled) {
        warnings.push(`范文 URL 未分析（caseFetchEnabled=false）：${item.ref}`)
        records.push({ ref: item.ref, kind: 'url', accessible: false, skipped: true })
        return
      }
      try {
        const result = await this.runRole({
          role: 'caseAnalyst', label, prompt: caseAnalystPrompt(brief, item, label), schema: caseAnalysisSchema,
          network: item.kind === 'url',
          semantic: normalizeCaseAnalysis, ...ctx,
        })
        if (!result.accessible) {
          warnings.push(`范文 ${item.ref} 无法读取或分析员未能读取正文，已跳过。`)
          records.push({ ref: item.ref, kind: item.kind, accessible: false })
          return
        }
        analyses.push({ ref: item.ref, ...result })
        records.push({ ref: item.ref, kind: item.kind, accessible: true, analysis: result })
      } catch (error) {
        // Exemplars are non-critical style references. A failed local
        // analysis degrades to the remaining analyses / built-in template and
        // is surfaced in warnings instead of blocking the whole article.
        if (FATAL_IN_CASES.has(error.code)) throw error
        warnings.push(`范文 ${item.ref} 分析子代理失败，已跳过：${String(error.message ?? error)}`)
        records.push({ ref: item.ref, kind: item.kind, accessible: false, error: clip(error.message, 300) })
      }
    }
    for (let i = 0; i < materials.cases.length; i++) await analyzeOne(materials.cases[i], `case-${i + 1}`)
    let scoutCount = 0
    if (materials.cases.length === 0 && explicitLibraryCases.length === 0 && autoCases.length === 0) {
      if (!state.flags.caseFetchEnabled) {
        warnings.push('未提供范文，且已关闭联网范文抓取（caseFetchEnabled=false）；将使用内置体裁模板作为风格指南。')
      } else {
        try {
          const scout = await this.runRole({
            role: 'caseScout', label: 'scout-1', prompt: caseScoutPrompt(brief), schema: caseScoutSchema,
            network: true,
            semantic: (raw) => ({ status: raw.status, note: cleanText(raw.note), cases: (raw.cases ?? []).filter((c) => cleanText(c.title) && isHttpUrl(cleanText(c.url))).slice(0, 3) }),
            ...ctx,
          })
          if (scout.status === 'ok' && scout.cases.length) {
            scoutCount = scout.cases.length
            for (let i = 0; i < scout.cases.length; i++) {
              const c = scout.cases[i]
              await analyzeOne({ ref: c.url.trim(), kind: 'url', title: c.title.trim() }, `scout-${i + 1}`)
            }
          } else {
            warnings.push(`联网范文检索未找到可用范文${scout.note ? `：${scout.note}` : ''}；将使用内置体裁模板。`)
          }
        } catch (error) {
          if (FATAL_IN_CASES.has(error.code)) throw error
          warnings.push(`联网范文检索失败（已降级为内置体裁模板）：${String(error.message ?? error)}`)
        }
      }
    }
    const guide = synthesizeGuide(analyses, brief.genre)
    await writeJsonAtomic(join(projectDir, 'cases.json'), { cases: records, guide, warnings, createdAt: nowIso() })
    state.cases = { guide, analysesCount: analyses.length, libraryCasesCount: libraryCases.length, scoutCount, analyzedRefs: analyses.map((a) => a.ref) }
    state.warnings = uniqueStrings([...(state.warnings ?? []), ...warnings])
    state.phase = 'facts'
    return { action: 'cases_done', message: analyses.length ? `已分析 ${analyses.length} 篇范文${libraryCases.length ? `（其中资产库案例 ${libraryCases.length} 篇）` : ''}并生成风格指南。` : '未获得可分析的范文，已使用内置体裁模板作为风格指南。' }
  }

  // ------------------------------------------------------------------ facts
  async stageFacts(ctx) {
    const { state, projectDir } = ctx
    const brief = state.brief
    const materials = await readJson(join(projectDir, 'materials.json'))
    const warnings = []
    const rawCandidates = []
    let attempted = 0
    let readable = 0
    let researchOk = false
    if (!state.flags.researchEnabled) warnings.push('联网研究已关闭（researchEnabled=false）：跳过网页来源与联网检索/研究子代理，仅使用本地材料。')

    const extractTasks = []
    materials.sources.forEach((item, i) => {
      if (item.kind === 'url' && !state.flags.researchEnabled) {
        warnings.push(`网页来源未读取（researchEnabled=false）：${item.ref}`)
        return
      }
      extractTasks.push({ item, label: `src-${i + 1}` })
    })
    if (extractTasks.length) {
      const results = await mapLimit(extractTasks, this.config.maxParallel, async ({ item, label }) => {
        try {
          const out = await this.runRole({
            role: 'factExtractor', label, prompt: factExtractorPrompt(brief, item, label), schema: sourceFactsSchema,
            network: item.kind === 'url',
            semantic: normalizeExtractedFacts, ...ctx,
          })
          return { item, out }
        } catch (error) {
          if (item.kind === 'url' && !FATAL_IN_CASES.has(error.code)) return { item, error }
          throw error
        }
      })
      for (const r of results) {
        attempted += 1
        if (r.error) {
          warnings.push(`网页来源 ${r.item.ref} 抽取失败，已跳过：${String(r.error.message ?? r.error)}`)
          continue
        }
        if (r.out.status !== 'ok') {
          warnings.push(`来源 ${r.item.ref} 无法读取或不可用${r.out.note ? `：${r.out.note}` : ''}`)
          continue
        }
        readable += 1
        const origin = r.item.kind === 'url' ? 'url_source' : 'local'
        for (const f of r.out.facts) rawCandidates.push({ ...f, sourceRef: r.item.ref, origin })
      }
    }
    if (state.flags.researchEnabled) {
      try {
        const res = await this.runRole({
          role: 'factResearcher', label: 'research-1', prompt: factResearcherPrompt(brief, rawCandidates.map((c) => c.statement)),
          schema: researchFactsSchema,
          network: true,
          semantic: (raw) => {
            const facts = []
            for (const f of raw.facts ?? []) {
              const statement = cleanText(f.statement)
              const quote = cleanText(f.quote)
              const location = cleanText(f.location)
              if (!statement || !quote || !location) continue
              facts.push({ statement: clip(statement, 800), quote: clip(quote, 1200), location: clip(location, 200), kind: f.kind, sourceUrl: cleanText(f.sourceUrl) })
            }
            return { status: raw.status, note: cleanText(raw.note), facts }
          },
          ...ctx,
        })
        if (res.status === 'ok') {
          researchOk = true
          let dropped = 0
          for (const f of res.facts) {
            if (!isHttpUrl(f.sourceUrl)) { dropped += 1; continue }
            rawCandidates.push({ statement: f.statement, quote: f.quote, location: f.location, kind: f.kind, sourceRef: f.sourceUrl, origin: 'web_research' })
          }
          if (dropped) warnings.push(`联网研究返回的 ${dropped} 条事实缺少有效 http(s) 来源链接，已丢弃。`)
        } else {
          warnings.push(`联网事实研究不可用${res.note ? `：${res.note}` : ''}`)
        }
      } catch (error) {
        if (error.code === 'ABORTED' || error.code === 'SUBAGENT_CONFIG' || error.code === 'SUBAGENTS_UNAVAILABLE' || error.code === 'BUSY' || error.code === 'ROLE_NOT_ALLOWED') throw error
        warnings.push(`联网事实研究子代理失败，已跳过：${String(error.message ?? error)}`)
      }
    }

    // Deduplicate by source + normalized statement.
    const seen = new Set()
    const candidates = []
    for (const c of rawCandidates) {
      const key = `${c.sourceRef}\u0000${c.statement.toLowerCase().replace(/\s+/g, ' ')}`
      if (seen.has(key)) continue
      seen.add(key)
      candidates.push({ ...c, factId: `F${String(candidates.length + 1).padStart(3, '0')}` })
    }
    if (candidates.length > MAX_CANDIDATE_FACTS) {
      warnings.push(`候选事实共 ${candidates.length} 条，超过上限 ${MAX_CANDIDATE_FACTS}，仅保留前 ${MAX_CANDIDATE_FACTS} 条。`)
      candidates.length = MAX_CANDIDATE_FACTS
    }
    if (attempted > 0 && readable === 0 && !researchOk) {
      throw new WorkflowError('SOURCES_UNAVAILABLE', `所有来源均无法读取或抽取失败（共尝试 ${attempted} 个），且联网研究未成功。`, { returnPhase: 'facts' })
    }
    if (!candidates.length) {
      await writeJsonAtomic(join(projectDir, 'facts.json'), { facts: [], createdAt: nowIso() })
      state.facts = { total: 0, verified: 0, unverified: 0 }
      if (materials.sources.length === 0) warnings.push('未提供来源材料，且没有联网研究事实；大纲与正文不得引用任何外部数据、事实或来源。')
      else warnings.push('没有抽取到候选事实；大纲与正文不得引用任何外部数据、事实或来源。')
      state.warnings = uniqueStrings([...(state.warnings ?? []), ...warnings])
      state.phase = 'outline_draft'
      return { action: 'facts_done', facts: { total: 0, verified: 0, unverified: 0 }, message: '无候选事实；将继续以不依赖外部数据的方式写作。' }
    }

    // Group candidates by source and verify each group independently.
    const groups = new Map()
    for (const c of candidates) {
      if (!groups.has(c.sourceRef)) groups.set(c.sourceRef, [])
      groups.get(c.sourceRef).push(c)
    }
    const localSources = new Map(materials.sources.filter((s) => s.kind === 'local').map((s) => [s.ref, s]))
    const groupList = [...groups.entries()]
    const verdicts = new Map()
    await mapLimit(groupList, this.config.maxParallel, async ([sourceRef, list], gi) => {
      const local = localSources.get(sourceRef)
      const prompt = factVerifierPrompt(brief, {
        sourceRef, sourceKind: local ? 'local' : 'url', sourceText: local?.text,
        candidates: list.map((c) => ({ factId: c.factId, statement: c.statement, quote: c.quote, location: c.location })),
      })
      try {
        const res = await this.runRole({
          role: 'factVerifier', label: `verify-${gi + 1}`, prompt, schema: verificationSchema, network: !local,
          semantic: (raw) => {
            const allowed = new Set(list.map((c) => c.factId))
            const map = new Map()
            for (const r of raw.results ?? []) {
              const fid = cleanText(r.factId)
              if (!allowed.has(fid)) throw outputError(`results 包含不属于本组的事实编号：${fid || '（空）'}。本组只允许：${[...allowed].join('、')}`)
              if (map.has(fid)) throw outputError(`results 中事实编号 ${fid} 重复，请每条候选事实只给出一个结论`)
              const reason = cleanText(r.reason)
              if ((r.verdict === 'verified' || r.verdict === 'conflicting') && !reason) throw outputError(`事实 ${fid} 的结论为 ${r.verdict} 时必须给出具体核验理由`)
              map.set(fid, { verdict: r.verdict, reason })
            }
            return map
          },
          ...ctx,
        })
        for (const c of list) {
          const v = res.get(c.factId)
          verdicts.set(c.factId, v ?? { verdict: 'unverified', reason: '核验员未返回该条结果' })
        }
      } catch (error) {
        if (local || FATAL_IN_CASES.has(error.code)) {
          if (local && !FATAL_IN_CASES.has(error.code)) {
            throw new WorkflowError('FACTS_VERIFICATION_FAILED', `本地来源 ${sourceRef} 的独立核验失败：${error.message}`, { returnPhase: 'facts' })
          }
          throw error
        }
        warnings.push(`网页来源 ${sourceRef} 的核验子代理失败，其 ${list.length} 条候选事实按未核验处理：${String(error.message ?? error)}`)
        for (const c of list) verdicts.set(c.factId, { verdict: 'unverified', reason: '核验子代理失败，保守标为未核验' })
      }
    })
    const facts = candidates.map((c) => {
      const v = verdicts.get(c.factId) ?? { verdict: 'unverified', reason: '缺少核验结果' }
      return {
        id: c.factId, statement: c.statement, quote: c.quote, location: c.location, kind: c.kind,
        sourceRef: c.sourceRef, origin: c.origin,
        status: v.verdict === 'verified' ? 'verified' : (v.verdict === 'conflicting' ? 'conflicting' : 'unverified'),
        verification: { verdict: v.verdict, reason: v.reason },
      }
    })
    const verifiedCount = facts.filter((f) => f.status === 'verified').length
    await writeJsonAtomic(join(projectDir, 'facts.json'), { facts, createdAt: nowIso() })
    state.facts = { total: facts.length, verified: verifiedCount, unverified: facts.length - verifiedCount }
    if (!verifiedCount) warnings.push('没有候选事实通过独立核验；大纲与正文不得引用任何外部事实、数据或来源。')
    else warnings.push(...facts.filter((f) => f.status !== 'verified').slice(0, 3).map((f) => `事实 ${f.id} 未通过核验（${f.status}）：${f.verification.reason || f.statement}`))
    state.warnings = uniqueStrings([...(state.warnings ?? []), ...warnings])
    state.phase = 'outline_draft'
    return { action: 'facts_done', facts: { ...state.facts }, message: `候选事实 ${facts.length} 条，独立核验通过 ${verifiedCount} 条。` }
  }

  // ----------------------------------------------------------------- outline
  async stageOutlineDraft(ctx) {
    const { state, projectDir } = ctx
    const facts = await this.verifiedFacts(projectDir)
    const explicitTemplates = (await readJson(join(projectDir, 'materials.json'))).templates ?? []
    const autoMaxTemplates = Math.max(0, Math.min(2, 3 - explicitTemplates.length))
    const autoTemplateSelection = await this.selectAutomaticAssets(ctx, {
      kind: 'template', phase: 'outline_draft', stage: 'outline', maxSelect: autoMaxTemplates,
    })
    const templates = [...explicitTemplates, ...autoTemplateSelection.entries]
    const normalized = await this.runRole({
      role: 'outlineArchitect', label: 'outline-v1',
      prompt: outlineArchitectPrompt(state.brief, state.cases.guide, facts, templates),
      schema: outlineDraftSchema, semantic: (raw) => normalizeOutlineDraft(raw, state.brief, facts), ...ctx,
    })
    const outline = makeOutline(normalized, 1)
    await writeJsonAtomic(join(projectDir, 'outline.v1.json'), outlineArtifact(outline))
    state.outline = outline
    state.phase = 'outline_review'
      return { action: 'outline_drafted', message: '结构化大纲已生成，下一步由独立审阅员按篇幅审阅（短文合并审阅，长文分工）。' }
  }

  async stageOutlineReview(ctx) {
    const { state, projectDir } = ctx
    const outline = state.outline
    const facts = await this.verifiedFacts(projectDir)
    const explicitTemplates = (await readJson(join(projectDir, 'materials.json'))).templates ?? []
    const templates = [...explicitTemplates, ...(await this.cachedAutomaticAssets(projectDir, state, 'template'))]
    const round = outline.reviewRound + 1
    const version = outline.version
    // One independent reviewer covers structure + readability for short
    // outlines (<= 5 units); longer outlines keep the two-reviewer split.
    const combined = outline.units.length <= 5
    const specs = combined
      ? [['structure', 'outlineReviewerStructure']]
      : [['structure', 'outlineReviewerStructure'], ['readability', 'outlineReviewerReadability']]
    const results = await this.runReviewCalls(specs.map(([key, role]) => () => this.runRole({
      role, label: `outline-v${version}-r${round}-${key}`,
      prompt: outlineReviewPrompt(key, state.brief, state.cases.guide, facts, outline, templates, { combined }),
      schema: outlineReviewSchema, semantic: normalizeReview, ...ctx,
    })))
    const reviews = {}
    const issues = []
    specs.forEach(([key], idx) => {
      const r = results[idx]
      reviews[key] = r
      for (const it of r.issues) issues.push({ ...it, reviewer: key })
    })
    const threshold = this.config.revisionThreshold
    const passed = reviewsPassedAtThreshold(Object.values(reviews), issues, threshold)
    await writeJsonAtomic(join(projectDir, 'reviews', `outline-v${version}-r${round}.json`), {
      version, round, passed, mode: combined ? 'combined' : 'split', reviews, issues, createdAt: nowIso(),
    })
    outline.reviewRound = round
    outline.reviews.push({ version, round, passed, issueCount: issues.length, at: nowIso() })
    outline.lastIssues = issues
    if (passed) {
      outline.lastIssues = []
      if (state.flags.requireOutlineApproval) {
        state.phase = 'awaiting_outline_approval'
        return { action: 'outline_awaiting_approval', message: `大纲（第 ${outline.version} 版）已通过独立审阅，等待用户审阅批准。` }
      }
      outline.approval = { approvedAt: nowIso(), mode: 'auto', version: outline.version, note: 'requireOutlineApproval=false' }
      initWriting(state)
      state.phase = 'writing'
      return { action: 'outline_auto_approved', message: '大纲已通过独立审阅并自动进入写作（requireOutlineApproval=false）。' }
    }
    if (outline.revisions >= this.config.maxOutlineRounds) {
      throw new WorkflowError('OUTLINE_REVIEW_FAILED', `大纲经 ${round} 轮审阅、${outline.revisions} 次修订后仍未通过（修订阈值 ${threshold}）：${describeIssues(issues, threshold) || '审阅员判定需要修改'}`, { returnPhase: 'outline_revise' })
    }
    state.phase = 'outline_revise'
    return { action: 'outline_needs_revision', message: `大纲审阅未通过（第 ${round} 轮，修订阈值 ${threshold}）：${describeIssues(issues, threshold, { limit: 3, clipChars: 160 })}`, issueCount: issues.length }
  }

  async stageOutlineRevise(ctx) {
    const { state, projectDir } = ctx
    const current = state.outline
    const facts = await this.verifiedFacts(projectDir)
    const explicitTemplates = (await readJson(join(projectDir, 'materials.json'))).templates ?? []
    const templates = [...explicitTemplates, ...(await this.cachedAutomaticAssets(projectDir, state, 'template'))]
    const normalized = await this.runRole({
      role: 'outlineReviser', label: `outline-v${current.version + 1}`,
      prompt: outlineReviserPrompt(state.brief, state.cases.guide, facts, current, current.lastIssues ?? [], current.userFeedback, templates),
      schema: outlineDraftSchema, semantic: (raw) => normalizeOutlineDraft(raw, state.brief, facts), ...ctx,
    })
    const next = makeOutline(normalized, current.version + 1, current)
    next.revisions = current.revisions + 1
    await writeJsonAtomic(join(projectDir, `outline.v${next.version}.json`), outlineArtifact(next))
    state.outline = next
    state.phase = 'outline_review'
    return { action: 'outline_revised', message: `大纲已修订为第 ${next.version} 版，等待重新审阅。` }
  }

  // ----------------------------------------------------------------- writing
  async stageWritingStep(ctx) {
    if (this.dynamicEnabled(ctx.state)) return this.stageWritingWindow(ctx)
    return this.stageLegacyWritingStep(ctx)
  }

  async stageLegacyWritingStep(ctx) {
    const { state, projectDir } = ctx
    const w = state.writing
    const units = state.outline.units
    if (w.index >= units.length) {
      state.phase = 'consistency'
      state.consistency = { revisions: 0, rounds: 0, passed: false, lastIssues: [], userFeedback: null }
      return { action: 'writing_completed', message: '全部段落已通过写作与独立审阅，下一步进行全文一致性检查。' }
    }
    const unit = units[w.index]
    const entry = w.units[unit.id]
    const facts = await this.verifiedFacts(projectDir)
    const allowedFacts = unitFacts(facts, state.outline, unit)
    const allowedIds = new Set(allowedFacts.map((f) => f.id))
    const attemptNo = (entry.attempts ?? 0) + 1
    const previousAttempt = w.currentAttempt && w.currentAttempt.unitId === unit.id ? w.currentAttempt : null
    if (previousAttempt) previousAttempt.attemptNo = attemptNo - 1
    const explicitMicro = await this.microExamples(projectDir)
    const explicitWritingCount = explicitMicro.filter((x) => Array.isArray(x?.asset?.stages) && x.asset.stages.includes('writing')).length
    const writingSelection = await this.selectAutomaticAssets(ctx, {
      kind: 'micro', phase: 'writing', stage: 'writing', unitId: unit.id, attemptNo,
      maxSelect: Math.max(0, Math.min(2, 4 - explicitWritingCount)),
      previousIssues: previousAttempt?.issues ?? [], feedback: w.userFeedback ?? '',
    })
    const microExamples = [...explicitMicro, ...writingSelection.entries]
    const prompt = writerPrompt({
      brief: state.brief, guide: state.cases.guide, outline: state.outline, unit, prevSummary: w.endingSummary,
      verifiedFacts: facts, terms: w.terms, allowedFacts, previousAttempt, feedback: w.userFeedback, microExamples,
    })
    const out = await this.runRole({
      role: 'writer', label: `${unit.id}-a${attemptNo}`, prompt, schema: writerOutputSchema,
      semantic: (raw) => {
        const text = cleanText(raw.text)
        if (!text) throw outputError('text（本段正文）不能为空')
        if (text.length > MAX_PARAGRAPH_CHARS) throw outputError(`text 过长（${text.length} 字符），请控制在 ${MAX_PARAGRAPH_CHARS} 以内`)
        const used = cleanList(raw.usedFactIds)
        const bad = used.filter((id) => !allowedIds.has(id))
        if (bad.length) throw outputError(`usedFactIds 包含未允许或未核验的事实编号：${bad.join('、')}。只能使用：${[...allowedIds].join('、') || '（无，请留空数组）'}`)
        const ending = cleanText(raw.endingSummary)
        if (!ending) throw outputError('endingSummary 不能为空，请概括本段结尾（不超过 80 字）')
        if (ending.length > 220) throw outputError('endingSummary 过长，请控制在 200 字以内')
        const terms = []
        const seenTerms = new Set()
        for (const t of raw.newTerms ?? []) {
          const term = cleanText(t.term)
          const definition = cleanText(t.definition)
          if (!term || !definition || seenTerms.has(term)) continue
          seenTerms.add(term)
          terms.push({ term: clip(term, 80), definition: clip(definition, 300) })
        }
        return { text, usedFactIds: used, endingSummary: ending, newTerms: terms, openIssues: cleanStrings(raw.openIssues) }
      },
      ...ctx,
    })
    await this.commitAutomaticSelection(projectDir, state, writingSelection)
    const wc = countWords(out.text)
    const minWords = Math.max(20, Math.floor(unit.targetWords * 0.5))
    const maxWords = Math.max(minWords + 10, Math.ceil(unit.targetWords * 1.8))
    const mechanical = []
    if (wc < minWords || wc > maxWords) mechanical.push({ severity: 'major', problem: `本段字数 ${wc} 超出允许范围 ${minWords}–${maxWords}（目标 ${unit.targetWords} 字，允许约 50%–180%）。`, suggestion: wc < minWords ? '在不编造事实的前提下补充本段要点要求的论述与解释，使内容达到目标范围。' : '删去重复、空洞或偏离本段目标的句子，保留全部要点与事实依据。' })
    const attemptRecord = { unitId: unit.id, attemptNo, text: out.text, usedFactIds: out.usedFactIds, endingSummary: out.endingSummary, newTerms: out.newTerms, openIssues: out.openIssues, wordCount: wc, at: nowIso() }

    let issues = mechanical
    let reviewSummary = ''
    if (!mechanical.length) {
      const review = await this.runRole({
        role: 'unitReviewer', label: `${unit.id}-a${attemptNo}`, prompt: unitReviewPrompt({ brief: state.brief, guide: state.cases.guide, outline: state.outline, unit, prevSummary: w.endingSummary, allowedFacts, terms: w.terms, candidate: out }),
        schema: unitReviewSchema, semantic: normalizeReview, ...ctx,
      })
      reviewSummary = review.summary
      const threshold = this.config.revisionThreshold
      const passed = reviewsPassedAtThreshold([review], review.issues, threshold)
      if (!passed) {
        issues = review.issues.length ? review.issues : [{ severity: fallbackIssueSeverity(threshold), problem: '独立审阅员判定需要修改，但未列出具体问题。', suggestion: '请对照本段目标与要点重新检查事实依据、覆盖度与衔接后重写。' }]
      } else {
        const nextVersion = entry.version + 1
        const artifact = {
          ...attemptRecord, version: nextVersion, review: reviewSummary, acceptedAt: nowIso(), sourcePhase: 'writing',
        }
        await writeJsonAtomic(join(projectDir, 'units', `${unit.id}.v${nextVersion}.json`), artifact)
        entry.status = 'accepted'
        entry.version = nextVersion
        entry.wordCount = wc
        entry.attempts = attemptNo
        w.endingSummary = out.endingSummary
        for (const t of out.newTerms) if (!w.terms.some((x) => x.term === t.term)) w.terms.push(t)
        w.index += 1
        w.currentAttempt = null
        w.unitFailures = 0
        w.userFeedback = null
        if (out.openIssues.length) {
          state.warnings = uniqueStrings([...(state.warnings ?? []), ...out.openIssues.map((issue) => `段落 ${unit.id} 写作者报告未解决问题：${issue}`)])
        }
        await this.log(projectDir, { phase: 'writing', event: 'unit_accepted', unitId: unit.id, attemptNo, version: nextVersion, wordCount: wc })
        return { action: 'unit_accepted', unitId: unit.id, attemptNo, wordCount: wc, message: `段落 ${unit.id}《${unit.title}》第 ${attemptNo} 次尝试通过独立审阅（${wc} 字）。` }
      }
    }

    // Rejected: persist the attempt, then either retry or block.
    entry.attempts = attemptNo
    w.unitFailures += 1
    w.currentAttempt = { ...attemptRecord, issues, at: nowIso() }
    await writeJsonAtomic(join(projectDir, 'attempts', `${unit.id}-attempt${attemptNo}.json`), { ...attemptRecord, issues, reviewSummary })
    await this.log(projectDir, { phase: 'writing', event: 'unit_rejected', unitId: unit.id, attemptNo, failures: w.unitFailures, issues: issues.map((it) => clip(it.problem, 160)) })
    if (w.unitFailures > this.config.maxUnitRepairs) {
      throw new WorkflowError('UNIT_REJECTED', `段落 ${unit.id}《${unit.title}》经 ${w.unitFailures} 次尝试（上限 ${this.config.maxUnitRepairs} 次返修）仍未通过（修订阈值 ${this.config.revisionThreshold}）：${describeIssues(issues, this.config.revisionThreshold)}`, { returnPhase: 'writing' })
    }
    return { action: 'unit_rejected', unitId: unit.id, attemptNo, failures: w.unitFailures, issues: issues.map((it) => ({ severity: it.severity, problem: clip(it.problem, 300), suggestion: clip(it.suggestion ?? '', 300) })), message: `段落 ${unit.id} 第 ${attemptNo} 次尝试未通过（${describeIssues(issues, this.config.revisionThreshold, { limit: 3, clipChars: 160 }) || '审阅未通过'}），将带问题重试。` }
  }

  // -------------------------------------------------- dynamic writing window
  windowContextBefore(w, win, unitId) {
    let prevSummary = w.endingSummary || ''
    const terms = (w.terms ?? []).map((t) => ({ ...t }))
    for (const id of win.unitIds ?? []) {
      if (id === unitId) break
      const d = win.drafts?.[id]
      if (!d) continue
      if (d.endingSummary) prevSummary = d.endingSummary
      for (const t of d.newTerms ?? []) if (!terms.some((x) => x.term === t.term)) terms.push({ ...t })
    }
    return { prevSummary, terms }
  }

  prefetchMatches(prefetched, unitId, context) {
    return Boolean(prefetched)
      && prefetched.unitId === unitId
      && (prefetched.prevSummary ?? '') === (context.prevSummary ?? '')
      && JSON.stringify(prefetched.terms ?? []) === JSON.stringify(context.terms ?? [])
  }

  isStructuralBatchError(error) {
    if (!error) return false
    const code = error.code
    if (['OUTPUT_INVALID', 'MAX_TOKENS', 'REFUSAL', 'SELECTION_TIMEOUT'].includes(code)) return true
    if (code === 'SUBAGENT_FAILED' && /超时|timeout|timed out|deadline|timed-out/i.test(String(error.message ?? ''))) return true
    return false
  }

  async writeWindowDraft(ctx, state, win, unitId, previousAttempt = null) {
    const { projectDir } = ctx
    const w = state.writing
    const outline = state.outline
    const unit = outline.units.find((u) => u.id === unitId)
    if (!unit) throw new WorkflowError('STATE_CORRUPT', `窗口引用了不存在的段落 ${unitId}`)
    const entry = w.units[unitId]
    const facts = await this.verifiedFacts(projectDir)
    const allowedFacts = unitFacts(facts, outline, unit)
    const allowedIds = new Set(allowedFacts.map((f) => f.id))
    const attemptNo = (entry.attempts ?? 0) + 1
    const context = this.windowContextBefore(w, win, unitId)
    const explicitMicro = await this.microExamples(projectDir)
    const explicitWritingCount = explicitMicro.filter((x) => Array.isArray(x?.asset?.stages) && x.asset.stages.includes('writing')).length
    const reuse = this.config.dynamicWindow.reuseAssetSelection === true
    const assetUnitId = reuse ? `window:${win.assetKey}` : unitId
    const assetAttemptNo = reuse ? 1 : attemptNo
    const writingSelection = await this.selectAutomaticAssets(ctx, {
      kind: 'micro', phase: 'writing', stage: 'writing', unitId: assetUnitId, attemptNo: assetAttemptNo,
      maxSelect: Math.max(0, Math.min(2, 4 - explicitWritingCount)),
      previousIssues: previousAttempt?.issues ?? [], feedback: w.userFeedback ?? '',
    })
    const microExamples = [...explicitMicro, ...writingSelection.entries]
    const prompt = writerPrompt({
      brief: state.brief, guide: state.cases.guide, outline, unit, prevSummary: context.prevSummary,
      verifiedFacts: facts, terms: context.terms, allowedFacts, previousAttempt, feedback: w.userFeedback, microExamples,
    })
    const out = await this.runRole({
      role: 'writer', label: `${unitId}-a${attemptNo}`, prompt, schema: writerOutputSchema,
      semantic: (raw) => semanticWriterOutput(raw, allowedIds), ...ctx,
    })
    await this.commitAutomaticSelection(projectDir, state, writingSelection)
    entry.attempts = attemptNo
    const wc = countWords(out.text)
    const mechanical = mechanicalWordIssues(unit, wc)
    const record = {
      unitId, attemptNo, text: out.text, usedFactIds: out.usedFactIds, endingSummary: out.endingSummary,
      newTerms: out.newTerms, openIssues: out.openIssues, wordCount: wc, at: nowIso(),
    }
    return { unit, entry, out, attemptNo, wc, mechanical, record, prevSummary: context.prevSummary, terms: context.terms }
  }

  async runWindowReview(ctx, state, win, reviewIds) {
    const { projectDir } = ctx
    const w = state.writing
    const outline = state.outline
    const facts = await this.verifiedFacts(projectDir)
    const batchTimeoutMs = this.config.dynamicWindow.batchTimeoutMs
    if (reviewIds.length === 1) {
      const unitId = reviewIds[0]
      const unit = outline.units.find((u) => u.id === unitId)
      const draft = win.drafts[unitId]
      const context = this.windowContextBefore(w, win, unitId)
      const allowedFacts = unitFacts(facts, outline, unit)
      const review = await this.runRole({
        role: 'unitReviewer', label: `${unitId}-a${draft.attemptNo}`,
        prompt: unitReviewPrompt({ brief: state.brief, guide: state.cases.guide, outline, unit, prevSummary: context.prevSummary, allowedFacts, terms: context.terms, candidate: draft }),
        schema: unitReviewSchema, semantic: normalizeReview, timeoutMs: batchTimeoutMs, ...ctx,
      })
      return { [unitId]: review }
    }
    const items = reviewIds.map((unitId) => {
      const unit = outline.units.find((u) => u.id === unitId)
      const context = this.windowContextBefore(w, win, unitId)
      return {
        unit, prevSummary: context.prevSummary, terms: context.terms,
        allowedFacts: unitFacts(facts, outline, unit), candidate: win.drafts[unitId],
      }
    })
    const result = await this.runRole({
      role: 'unitReviewerBatch', label: `window-${win.unitIds[0]}-${reviewIds.join('-')}`,
      prompt: batchUnitReviewPrompt({ brief: state.brief, guide: state.cases.guide, outline, items, feedback: w.userFeedback ?? '' }),
      schema: unitReviewBatchSchema, semantic: (raw) => normalizeBatchUnitReviews(raw, reviewIds), timeoutMs: batchTimeoutMs, ...ctx,
    })
    const map = {}
    for (const r of result) map[r.unitId] = { verdict: r.verdict, summary: r.summary, issues: r.issues }
    return map
  }

  /**
   * Structural fallback for review batches: recursively split the review
   * batch while keeping every existing draft. This never rewrites prose and
   * shares one bounded failure budget per window.
   */
  async runWindowReviewAdaptive(ctx, state, win, reviewIds) {
    const { projectDir } = ctx
    const w = state.writing
    // Remember the largest review batch that has not structurally failed in
    // this window. Repaired suffix re-reviews then go straight to the learned
    // safe batch size instead of re-failing the same oversized batches and
    // burning the shared structural-failure budget again.
    const safeMax = Number.isInteger(win.reviewMaxBatch) && win.reviewMaxBatch >= 1 ? win.reviewMaxBatch : null
    if (safeMax && reviewIds.length > safeMax) {
      const combined = {}
      let offset = 0
      while (offset < reviewIds.length) {
        const currentSafe = Number.isInteger(win.reviewMaxBatch) && win.reviewMaxBatch >= 1 ? win.reviewMaxBatch : safeMax
        const chunk = reviewIds.slice(offset, offset + currentSafe)
        offset += chunk.length
        Object.assign(combined, await this.runWindowReviewAdaptive(ctx, state, win, chunk))
      }
      return combined
    }
    try {
      return await this.runWindowReview(ctx, state, win, reviewIds)
    } catch (error) {
      if (!this.isStructuralBatchError(error)) throw error
      w.windowFailures = (w.windowFailures ?? 0) + 1
      await this.log(projectDir, { phase: 'writing', event: 'window_structural_failure', windowId: win.id, unitIds: reviewIds, failures: w.windowFailures, code: error.code })
      if (!this.config.dynamicWindow.adaptiveSplit || reviewIds.length <= 1 || w.windowFailures > this.structuralFailureLimit()) throw error
      const [first, rest] = splitUnitIds(reviewIds)
      const nextSafe = Math.max(first.length, rest?.length ?? 0)
      win.reviewMaxBatch = Math.min(win.reviewMaxBatch ?? Number.MAX_SAFE_INTEGER, Math.max(1, nextSafe))
      win.updatedAt = nowIso()
      await this.saveState(projectDir, state)
      const a = await this.runWindowReviewAdaptive(ctx, state, win, first)
      const b = await this.runWindowReviewAdaptive(ctx, state, win, rest)
      return { ...a, ...b }
    }
  }

  async stageWritingWindow(ctx) {
    const { state, projectDir } = ctx
    const w = state.writing
    const outline = state.outline
    const units = outline.units
    if (w.index >= units.length) {
      state.phase = 'consistency'
      state.consistency = { revisions: 0, rounds: 0, passed: false, lastIssues: [], userFeedback: null }
      w.window = null
      w.prefetched = null
      await this.log(projectDir, { phase: 'writing', event: 'writing_completed', unitCount: units.length })
      return { action: 'writing_completed', message: '全部段落已通过写作与独立审阅，下一步进行全文一致性检查。' }
    }
    w.windowFailures ??= 0
    w.window ??= null
    w.prefetched ??= null
    for (const u of units) {
      if (!w.units[u.id]) w.units[u.id] = { unitId: u.id, status: 'pending', version: 0, wordCount: 0, attempts: 0, failures: 0 }
      if (typeof w.units[u.id].failures !== 'number') w.units[u.id].failures = 0
    }
    const threshold = this.config.revisionThreshold
    const limit = this.config.dynamicWindow.review

    if (!w.window) {
      const effectiveMaxUnits = w.index < (w.forceSinglesUntil ?? 0) ? 1 : limit.maxUnits
      const plan = planNextWindow(units, w.index, { mode: 'writing', maxUnits: effectiveMaxUnits, maxChars: Number.MAX_SAFE_INTEGER })
      if (!plan) throw new WorkflowError('STATE_CORRUPT', '无法为剩余段落规划动态写作窗口。')
      const win = {
        id: `writing-w${w.index + 1}-${plan.unitIds.join('-')}`,
        unitIds: [...plan.unitIds],
        plannedUnitIds: [...plan.unitIds],
        assetKey: plan.unitIds.join('+'),
        drafts: {},
        reviews: {},
        pendingFailures: {},
        reviewMaxBatch: null,
        startedAt: nowIso(),
        updatedAt: nowIso(),
      }
      w.window = win
      await this.log(projectDir, {
        phase: 'writing', event: 'window_planned', windowId: win.id, unitIds: [...win.unitIds],
        relatedness: plan.relatedness, maxUnits: limit.maxUnits, maxChars: limit.maxChars,
      })
      await this.saveState(projectDir, state)
    }

    let outerGuard = 0
    while (outerGuard++ < 100) {
      const win = w.window
      if (!win || !Array.isArray(win.unitIds) || !win.unitIds.length) throw new WorkflowError('STATE_CORRUPT', '动态写作窗口状态损坏：窗口为空。')
      win.drafts ??= {}
      win.reviews ??= {}
      win.pendingFailures ??= {}

      // Draft each unit in order. Temp ending summaries/new terms stay in the
      // window until every unit passes; only then are unit artifacts committed.
      let trimmed = false
      for (let idx = 0; idx < win.unitIds.length; idx++) {
        const unitId = win.unitIds[idx]
        if (win.drafts[unitId]) continue
        const context = this.windowContextBefore(w, win, unitId)
        if (idx === 0 && this.prefetchMatches(w.prefetched, unitId, context)) {
          win.drafts[unitId] = w.prefetched.draft
          delete win.pendingFailures[unitId]
          w.prefetched = null
          win.updatedAt = nowIso()
          await this.log(projectDir, { phase: 'writing', event: 'window_draft_reused', windowId: win.id, unitId })
          await this.saveState(projectDir, state)
          continue
        }
        if (w.prefetched && w.prefetched.unitId === unitId) w.prefetched = null
        const pending = win.pendingFailures[unitId]
        const previousAttempt = pending
          ? { unitId, attemptNo: pending.attemptNo, text: pending.text, issues: pending.issues, at: pending.at }
          : null
        const res = await this.writeWindowDraft(ctx, state, win, unitId, previousAttempt)
        if (res.mechanical.length) {
          res.entry.failures = (res.entry.failures ?? 0) + 1
          w.unitFailures = res.entry.failures
          win.pendingFailures[unitId] = {
            unitId, attemptNo: res.attemptNo, text: res.out.text, issues: res.mechanical, wordCount: res.wc, at: nowIso(),
          }
          win.updatedAt = nowIso()
          await this.log(projectDir, { phase: 'writing', event: 'unit_rejected', mode: 'window', windowId: win.id, unitId, attemptNo: res.attemptNo, failures: res.entry.failures, issues: res.mechanical.map((it) => clip(it.problem, 160)) })
          await this.saveState(projectDir, state)
          if (res.entry.failures > this.config.maxUnitRepairs) {
            throw new WorkflowError('UNIT_REJECTED', `段落 ${unitId}《${res.unit.title}》经 ${res.entry.failures} 次尝试（上限 ${this.config.maxUnitRepairs} 次返修）仍未通过（修订阈值 ${threshold}）：${describeIssues(res.mechanical, threshold)}`, { returnPhase: 'writing' })
          }
          return { action: 'unit_rejected', unitId, attemptNo: res.attemptNo, failures: res.entry.failures, windowId: win.id, issues: res.mechanical.map((it) => ({ severity: it.severity, problem: clip(it.problem, 300), suggestion: clip(it.suggestion ?? '', 300) })), message: `段落 ${unitId} 第 ${res.attemptNo} 次尝试未通过机械校验（${describeIssues(res.mechanical, threshold, { limit: 3, clipChars: 160 })}），将带问题重试。` }
        }
        delete win.pendingFailures[unitId]
        const draft = { ...res.record, attemptNo: res.attemptNo }
        const previousChars = win.unitIds.slice(0, idx).reduce((sum, id) => sum + (win.drafts[id]?.text.length ?? 0), 0)
        if (idx > 0 && previousChars + draft.text.length > limit.maxChars) {
          // Actual prose exceeds the char cap: keep this draft as the next
          // window's checkpoint and review the already-fitting prefix now.
          w.prefetched = {
            unitId, draft, prevSummary: res.prevSummary, terms: res.terms, at: nowIso(),
          }
          win.unitIds = win.unitIds.slice(0, idx)
          win.updatedAt = nowIso()
          await this.log(projectDir, {
            phase: 'writing', event: 'window_char_limited', windowId: win.id, unitIds: [...win.unitIds],
            deferredUnitId: unitId, chars: previousChars, draftChars: draft.text.length, maxChars: limit.maxChars,
          })
          await this.saveState(projectDir, state)
          trimmed = true
          break
        }
        win.drafts[unitId] = draft
        win.updatedAt = nowIso()
        await this.saveState(projectDir, state)
      }
      if (trimmed) continue
      if (!win.unitIds.every((id) => win.drafts[id])) continue

      // Review and targeted repair loop for the active window.
      let reviewIds = [...win.unitIds]
      let repairedAny = false
      let reviewGuard = 0
      let committed = false
      while (reviewGuard++ < 100) {
        // Both the initial review and repaired-suffix re-reviews use the same
        // adaptive batch split. Existing drafts are never discarded: a
        // structurally failing batch is re-reviewed in smaller batches down to
        // the existing single-unit reviewer. Content repairs still happen
        // only for the failing units and the affected suffix is re-reviewed.
        const reviews = await this.runWindowReviewAdaptive(ctx, state, win, reviewIds)
        for (const [id, r] of Object.entries(reviews)) win.reviews[id] = r
        const failing = []
        for (const id of reviewIds) {
          const r = win.reviews[id]
          if (!reviewsPassedAtThreshold([r], r.issues ?? [], threshold)) failing.push(id)
        }
        if (!failing.length) {
          if (win.unitIds.every((id) => {
            const r = win.reviews[id]
            return r && reviewsPassedAtThreshold([r], r.issues ?? [], threshold)
          })) {
            committed = true
            break
          }
          // Should not happen with a suffix review, but fail closed by re-reviewing the window.
          reviewIds = [...win.unitIds]
          continue
        }
        // Content failure: increment only the failing units' budgets. Never
        // split the window for a content verdict.
        for (const id of failing) {
          const entry = w.units[id]
          entry.failures = (entry.failures ?? 0) + 1
          w.unitFailures = entry.failures
          const r = win.reviews[id]
          const rawIssues = r.issues ?? []
          const issues = rawIssues.length ? rawIssues : [{ severity: fallbackIssueSeverity(threshold), problem: '独立审阅员判定需要修改，但未列出具体问题。', suggestion: '请对照本段目标与要点重新检查事实依据、覆盖度与衔接后重写。' }]
          await this.log(projectDir, { phase: 'writing', event: 'unit_rejected', mode: 'window', windowId: win.id, unitId: id, attemptNo: win.drafts[id].attemptNo, failures: entry.failures, issues: issues.map((it) => clip(it.problem, 160)) })
          if (entry.failures > this.config.maxUnitRepairs) {
            await this.saveState(projectDir, state)
            throw new WorkflowError('UNIT_REJECTED', `段落 ${id} 经 ${entry.failures} 次尝试（上限 ${this.config.maxUnitRepairs} 次返修）仍未通过（修订阈值 ${threshold}）：${describeIssues(issues, threshold)}`, { returnPhase: 'writing' })
          }
        }
        // Repair only failing units, one writer call each. If a repair draft
        // fails the mechanical gate, retry that same unit within its budget.
        let minRepairIdx = win.unitIds.length
        for (const id of failing) {
          const idx = win.unitIds.indexOf(id)
          if (idx < minRepairIdx) minRepairIdx = idx
          const r = win.reviews[id]
          const reviewIssues = (r.issues ?? []).length ? r.issues : [{ severity: fallbackIssueSeverity(threshold), problem: '独立审阅员判定需要修改，但未列出具体问题。', suggestion: '请对照本段目标与要点重新检查事实依据、覆盖度与衔接后重写。' }]
          const oldDraft = win.drafts[id]
          let prevAttempt = { unitId: id, attemptNo: oldDraft.attemptNo, text: oldDraft.text, issues: reviewIssues, at: nowIso() }
          for (;;) {
            const res = await this.writeWindowDraft(ctx, state, win, id, prevAttempt)
            if (res.mechanical.length) {
              res.entry.failures = (res.entry.failures ?? 0) + 1
              w.unitFailures = res.entry.failures
              await this.log(projectDir, { phase: 'writing', event: 'unit_rejected', mode: 'window-repair', windowId: win.id, unitId: id, attemptNo: res.attemptNo, failures: res.entry.failures, issues: res.mechanical.map((it) => clip(it.problem, 160)) })
              if (res.entry.failures > this.config.maxUnitRepairs) {
                await this.saveState(projectDir, state)
                throw new WorkflowError('UNIT_REJECTED', `段落 ${id} 经 ${res.entry.failures} 次尝试（上限 ${this.config.maxUnitRepairs} 次返修）仍未通过（修订阈值 ${threshold}）：${describeIssues(res.mechanical, threshold)}`, { returnPhase: 'writing' })
              }
              prevAttempt = { unitId: id, attemptNo: res.attemptNo, text: res.out.text, issues: res.mechanical, at: nowIso() }
              continue
            }
            delete win.pendingFailures[id]
            win.drafts[id] = { ...res.record, attemptNo: res.attemptNo }
            delete win.reviews[id]
            win.updatedAt = nowIso()
            await this.log(projectDir, { phase: 'writing', event: 'unit_repair_drafted', windowId: win.id, unitId: id, attemptNo: res.attemptNo })
            await this.saveState(projectDir, state)
            break
          }
        }
        repairedAny = true
        w.prefetched = null
        reviewIds = win.unitIds.slice(minRepairIdx)
        await this.log(projectDir, { phase: 'writing', event: 'window_rereview', windowId: win.id, unitIds: [...reviewIds] })
      }
      if (!committed) throw new WorkflowError('STATE_CORRUPT', '动态写作窗口未能在有界轮次内完成。')

      // Whole window passed: commit all unit artifacts and advance the index.
      const committedIds = []
      for (const unitId of win.unitIds) {
        const unit = outline.units.find((u) => u.id === unitId)
        const entry = w.units[unitId]
        const draft = win.drafts[unitId]
        const review = win.reviews[unitId]
        const nextVersion = entry.version + 1
        const artifact = {
          unitId, attemptNo: draft.attemptNo, text: draft.text, usedFactIds: draft.usedFactIds,
          endingSummary: draft.endingSummary, newTerms: draft.newTerms, openIssues: draft.openIssues,
          wordCount: draft.wordCount, at: draft.at, version: nextVersion, review: review?.summary ?? '',
          acceptedAt: nowIso(), sourcePhase: 'writing', windowId: win.id,
        }
        await writeJsonAtomic(join(projectDir, 'units', `${unitId}.v${nextVersion}.json`), artifact)
        entry.status = 'accepted'
        entry.version = nextVersion
        entry.wordCount = draft.wordCount
        entry.attempts = draft.attemptNo
        entry.failures = 0
        w.endingSummary = draft.endingSummary
        for (const t of draft.newTerms ?? []) if (!w.terms.some((x) => x.term === t.term)) w.terms.push(t)
        if (draft.openIssues?.length) {
          state.warnings = uniqueStrings([...(state.warnings ?? []), ...draft.openIssues.map((issue) => `段落 ${unitId} 写作者报告未解决问题：${issue}`)])
        }
        w.index += 1
        committedIds.push(unitId)
        await this.log(projectDir, { phase: 'writing', event: 'unit_accepted', unitId, attemptNo: draft.attemptNo, version: nextVersion, wordCount: draft.wordCount, windowId: win.id })
      }
      w.window = null
      w.currentAttempt = null
      w.unitFailures = 0
      w.userFeedback = null
      w.windowFailures = 0
      if (w.index >= (w.forceSinglesUntil ?? 0)) w.forceSinglesUntil = 0
      if (repairedAny) w.prefetched = null
      await this.log(projectDir, { phase: 'writing', event: 'window_accepted', windowId: win.id, unitIds: committedIds, chars: committedIds.reduce((n, id) => n + win.drafts[id].text.length, 0) })
      const firstId = committedIds[0]
      const firstUnit = outline.units.find((u) => u.id === firstId)
      return {
        action: 'window_accepted', windowId: win.id, unitIds: committedIds, attempts: committedIds.map((id) => ({ unitId: id, attemptNo: win.drafts[id].attemptNo })),
        message: `窗口 ${win.id} 的 ${committedIds.length} 个段落（${committedIds.join('、')}）整窗通过独立审阅并已提交${firstUnit ? `，首段《${firstUnit.title}》` : ''}。`,
      }
    }
    throw new WorkflowError('STATE_CORRUPT', '动态写作窗口在有限轮次内没有进展。')
  }

  // ------------------------------------------------------------- consistency
  async stageConsistencyReview(ctx) {
    const { state, projectDir } = ctx
    const outline = state.outline
    const c = state.consistency
    const facts = await this.verifiedFacts(projectDir)
    const ordered = await this.readDraft(projectDir, state)
    const validIds = outline.units.map((u) => u.id)
    const round = c.rounds + 1
    // Short articles (<= 5 units) use one independent combined reviewer;
    // longer articles keep the three-way split. Every call still respects
    // maxParallel and sibling failures wait for all calls to settle.
    const combined = outline.units.length <= 5
    const specs = combined
      ? [['structure', 'consistencyReviewerStructure']]
      : [['fact', 'consistencyReviewerFact'], ['structure', 'consistencyReviewerStructure'], ['terminology', 'consistencyReviewerTerminology']]
    const results = await this.runReviewCalls(specs.map(([key, role]) => () => this.runRole({
      role, label: `consistency-r${round}-${key}`,
      prompt: consistencyPrompt({ role: key, brief: state.brief, guide: state.cases.guide, outline, verifiedFacts: facts, terms: state.writing.terms, orderedUnits: ordered, combined }),
      schema: consistencySchema, semantic: (raw) => normalizeConsistency(raw, validIds), ...ctx,
    })))
    const reviews = {}
    const issues = []
    specs.forEach(([key], idx) => {
      const r = results[idx]
      reviews[key] = r
      for (const it of r.issues) issues.push({ ...it, reviewer: key })
    })
    const threshold = this.config.revisionThreshold
    let passed = reviewsPassedAtThreshold(specs.map(([key]) => reviews[key]), issues, threshold)
    if (!passed && issuesAtOrAbove(issues, threshold).length === 0) {
      issues.push({ severity: fallbackIssueSeverity(threshold), category: 'logic', unitId: 'GLOBAL', quote: '', problem: `至少一位审阅员判定需要修改，但未列出达到修订阈值（${threshold}）的具体问题。`, suggestion: '请对照审阅摘要与全部 issue 检查全文一致性并修订。', reviewer: 'aggregate' })
    }
    issues.forEach((it, i) => { it.id = `C${i + 1}` })
    await writeJsonAtomic(join(projectDir, 'consistency-report.json'), { round, revisionsBefore: c.revisions, passed, mode: combined ? 'combined' : 'split', reviews, issues, createdAt: nowIso() })
    c.rounds = round
    c.lastIssues = issues
    if (passed) {
      c.passed = true
      c.passedAt = nowIso()
      c.resolvedRound = round
      for (const u of ordered) {
        await writeJsonAtomic(join(projectDir, 'baseline', `${u.unitId}.json`), {
          unitId: u.unitId, version: u.version, text: u.text, wordCount: countWords(u.text), endingSummary: u.endingSummary ?? '', acceptedAt: u.acceptedAt ?? nowIso(),
        })
      }
      const pUnits = {}
      for (const u of ordered) pUnits[u.unitId] = { attempts: 0, failures: 0, status: 'pending', finalText: '', finalIssues: [], smoothed: false }
      state.polish = { index: 0, units: pUnits, currentAttempt: null, userFeedback: null, window: null, windowFailures: 0, forceSinglesUntil: 0 }
      state.phase = 'polish'
      return { action: 'consistency_passed', message: `全文一致性检查第 ${round} 轮通过；已保存定稿基线，进入保真润色。` }
    }
    if (c.revisions >= this.config.maxConsistencyRounds) {
      throw new WorkflowError('CONSISTENCY_FAILED', `全文一致性检查第 ${round} 轮未通过（已修订 ${c.revisions} 次，上限 ${this.config.maxConsistencyRounds}，修订阈值 ${threshold}）：${describeIssues(issues, threshold)}`, { returnPhase: 'consistency_revise' })
    }
    state.phase = 'consistency_revise'
    return { action: 'consistency_needs_revision', message: `全文一致性检查第 ${round} 轮未通过（修订阈值 ${threshold}）：${describeIssues(issues, threshold, { limit: 3, clipChars: 160 })}`, issueCount: issues.length }
  }

  async stageConsistencyRevise(ctx) {
    const { state, projectDir } = ctx
    const c = state.consistency
    const outline = state.outline
    const facts = await this.verifiedFacts(projectDir)
    const ordered = await this.readDraft(projectDir, state)
    const selected = issuesAtOrAbove(c.lastIssues ?? [], this.config.revisionThreshold)
    const issues = selected.length ? selected : (c.lastIssues ?? [])
    const currentTexts = new Map(ordered.map((u) => [u.unitId, u.text]))
    const raw = await this.runRole({
      role: 'consistencyReviser', label: `consistency-rev-${c.revisions + 1}`,
      prompt: consistencyReviserPrompt({ brief: state.brief, outline, verifiedFacts: facts, orderedUnits: ordered, issues, feedback: c.userFeedback }),
      schema: revisionsSchema,
      semantic: (value) => {
        if (!Array.isArray(value.revisions) || value.revisions.length === 0) throw outputError('revisions 不能为空，至少给出一个确实修改的段落')
        const seen = new Set()
        const out = []
        for (const r of value.revisions) {
          const unitId = cleanText(r.unitId)
          if (!currentTexts.has(unitId)) throw outputError(`revisions 含无效段落编号：${unitId}。有效编号：${[...currentTexts.keys()].join('、')}`)
          if (seen.has(unitId)) throw outputError(`revisions 中段落 ${unitId} 重复出现`)
          seen.add(unitId)
          const revisedText = cleanText(r.revisedText)
          if (!revisedText) throw outputError(`段落 ${unitId} 的 revisedText 不能为空`)
          if (revisedText.length > MAX_PARAGRAPH_CHARS) throw outputError(`段落 ${unitId} 的 revisedText 过长`)
          if (revisedText === currentTexts.get(unitId).trim()) throw outputError(`段落 ${unitId} 的 revisedText 与当前正文完全相同，请实际落实问题清单中的修改`)
          out.push({ unitId, revisedText, changeSummary: clip(cleanText(r.changeSummary) || '按审阅意见修订。', 500) })
        }
        return out
      },
      ...ctx,
    })
    const applied = []
    for (const r of raw) {
      const info = state.writing.units[r.unitId]
      const prevFile = await readJson(join(projectDir, 'units', `${r.unitId}.v${info.version}.json`))
      const nextVersion = info.version + 1
      const artifact = {
        ...prevFile, unitId: r.unitId, version: nextVersion, text: r.revisedText, wordCount: countWords(r.revisedText),
        changeSummary: r.changeSummary, createdAt: nowIso(), sourcePhase: 'consistency',
      }
      delete artifact.review
      delete artifact.endingSummary
      await writeJsonAtomic(join(projectDir, 'units', `${r.unitId}.v${nextVersion}.json`), artifact)
      info.version = nextVersion
      info.wordCount = artifact.wordCount
      applied.push(r.unitId)
      await this.log(projectDir, { phase: 'consistency_revise', event: 'unit_revised', unitId: r.unitId, version: nextVersion, changeSummary: r.changeSummary })
    }
    c.revisions += 1
    c.lastIssues = []
    c.userFeedback = null
    state.phase = 'consistency'
    return { action: 'consistency_revised', revisions: c.revisions, unitIds: applied, message: `已按审阅意见修订 ${applied.length} 个段落（${applied.join('、')}），修订轮次 ${c.revisions}/${this.config.maxConsistencyRounds}；下一步重新进行全文一致性检查。` }
  }

  // ------------------------------------------------------------------ polish
  async stagePolishStep(ctx) {
    if (this.dynamicEnabled(ctx.state)) return this.stagePolishWindow(ctx)
    return this.stageLegacyPolishStep(ctx)
  }

  async stageLegacyPolishStep(ctx) {
    const { state, projectDir } = ctx
    const p = state.polish
    const outline = state.outline
    const ids = outline.units.map((u) => u.id)
    if (p.index >= ids.length) {
      state.phase = 'final_smooth'
      return { action: 'polish_completed', message: '保真润色已完成，下一步进行全文收尾衔接与最终验收。' }
    }
    const id = ids[p.index]
    const unit = outline.units.find((u) => u.id === id)
    const entry = p.units[id]
    const baseline = await readJson(join(projectDir, 'baseline', `${id}.json`))
    const facts = await this.verifiedFacts(projectDir)
    const allowedFacts = unitFacts(facts, outline, unit)
    const prevFinal = p.index > 0 ? p.units[ids[p.index - 1]].finalText : ''
    let nextOriginal = ''
    if (p.index + 1 < ids.length) nextOriginal = (await readJson(join(projectDir, 'baseline', `${ids[p.index + 1]}.json`))).text
    const attemptNo = entry.attempts + 1
    const previousAttempt = p.currentAttempt && p.currentAttempt.unitId === id ? p.currentAttempt : null
    const explicitMicro = await this.microExamples(projectDir)
    const explicitPolishCount = explicitMicro.filter((x) => Array.isArray(x?.asset?.stages) && x.asset.stages.includes('polish')).length
    const polishSelection = await this.selectAutomaticAssets(ctx, {
      kind: 'micro', phase: 'polish', stage: 'polish', unitId: id, attemptNo,
      maxSelect: Math.max(0, Math.min(2, 4 - explicitPolishCount)),
      previousIssues: previousAttempt?.issues ?? [], feedback: p.userFeedback ?? '',
    })
    const microExamples = [...explicitMicro, ...polishSelection.entries]
    const prompt = polisherPrompt({
      brief: state.brief, guide: state.cases.guide, unit: { ...unit, articleTitle: outline.title }, originalText: baseline.text,
      prevFinal, nextOriginal, allowedFacts, terms: state.writing.terms, previousAttempt, feedback: p.userFeedback, microExamples,
    })
    const out = await this.runRole({
      role: 'polisher', label: `${id}-a${attemptNo}`, prompt, schema: polishSchema,
      semantic: (raw) => {
        const polishedText = cleanText(raw.polishedText)
        if (!polishedText) throw outputError('polishedText 不能为空')
        if (polishedText.length > MAX_PARAGRAPH_CHARS) throw outputError('polishedText 过长')
        return { polishedText, changes: cleanStrings(raw.changes).map((x) => clip(x, 300)), meaningPreserved: raw.meaningPreserved }
      },
      ...ctx,
    })
    await this.commitAutomaticSelection(projectDir, state, polishSelection)
    const originalText = baseline.text
    const candidateText = out.polishedText
    let issues = []
    if (!out.meaningPreserved) issues.push('润色子代理自评未能确认保持原意（meaningPreserved=false）。')
    for (const m of checkFidelity(originalText, candidateText)) issues.push(m.problem)
    if (!issues.length && candidateText !== originalText) {
      try {
        const guard = await this.runRole({
          role: 'fidelityGuard', label: `polish-${id}-a${attemptNo}`,
          prompt: fidelityGuardPrompt({ brief: state.brief, originalText, candidateText, allowedFacts }),
          schema: fidelitySchema, semantic: normalizeFidelity, ...ctx,
        })
        const ok = guard.verdict === 'pass' && guard.drifts.length === 0
        if (!ok) {
          for (const d of guard.drifts) issues.push(`[${d.type}] ${d.problem}`)
          if (!guard.drifts.length) issues.push(`保真复核未通过：${guard.summary || '判为 fail'}`)
        }
      } catch (error) {
        if (FATAL_IN_CASES.has(error.code)) throw error
        issues.push(`保真复核子代理失败，按保守策略拒绝候选稿：${String(error.message ?? error)}`)
        await this.log(projectDir, { phase: 'polish', event: 'fidelity_guard_failed', unitId: id, attemptNo, message: clip(error.message, 300) })
      }
    }
    if (!issues.length) {
      entry.status = 'accepted'
      entry.finalText = candidateText
      entry.attempts = attemptNo
      entry.acceptedAt = nowIso()
      entry.unchanged = candidateText === originalText
      entry.source = candidateText === originalText ? 'original_unchanged' : 'polished'
      entry.finalIssues = []
      p.index += 1
      p.currentAttempt = null
      p.userFeedback = null
      await this.log(projectDir, { phase: 'polish', event: candidateText === originalText ? 'polish_unchanged' : 'polish_accepted', unitId: id, attemptNo })
      return { action: candidateText === originalText ? 'polish_unchanged' : 'polish_accepted', unitId: id, attemptNo, message: `段落 ${id} 第 ${attemptNo} 次润色通过保真复核${candidateText === originalText ? '（无需改动，保留原文）' : ''}。` }
    }
    entry.attempts = attemptNo
    entry.failures += 1
    p.currentAttempt = { unitId: id, attemptNo, originalText, polishedText: candidateText, issues, at: nowIso() }
    await appendJsonl(join(projectDir, 'polish-log.jsonl'), { at: nowIso(), event: 'rejected', unitId: id, attemptNo, failures: entry.failures, polishedText: candidateText, issues })
    await this.log(projectDir, { phase: 'polish', event: 'polish_rejected', unitId: id, attemptNo, failures: entry.failures, issues: issues.map((x) => clip(x, 200)) })
    if (entry.failures > this.config.maxPolishRetries) {
      entry.status = 'kept_original'
      entry.finalText = originalText
      entry.finalIssues = issues
      entry.acceptedAt = nowIso()
      p.index += 1
      p.currentAttempt = null
      p.userFeedback = null
      await appendJsonl(join(projectDir, 'polish-log.jsonl'), { at: nowIso(), event: 'kept_original', unitId: id, finalIssues: issues })
      state.warnings = uniqueStrings([...(state.warnings ?? []), `段落 ${id} 润色连续 ${entry.failures} 次未通过保真复核，已保留润色前原文：${issues.join('；')}`])
      await this.log(projectDir, { phase: 'polish', event: 'polish_original_kept', unitId: id, failures: entry.failures })
      return { action: 'polish_original_kept', unitId: id, attemptNo, failures: entry.failures, message: `段落 ${id} 润色连续 ${entry.failures} 次未通过保真复核，保留润色前原文并记录问题。` }
    }
    return { action: 'polish_rejected', unitId: id, attemptNo, failures: entry.failures, issues: issues.map((x) => clip(x, 300)), message: `段落 ${id} 第 ${attemptNo} 次润色未通过保真复核（${clip(issues[0], 160)}），将带问题重试。` }
  }

  // -------------------------------------------------- dynamic polish window
  polishPrevFinal(state, window, targetId) {
    const outline = state.outline
    const p = state.polish
    const idx = outline.units.findIndex((u) => u.id === targetId)
    if (idx <= 0) return ''
    const prevId = outline.units[idx - 1].id
    const prevEntry = p.units[prevId]
    if (prevEntry && ['accepted', 'kept_original'].includes(prevEntry.status) && prevEntry.finalText) return prevEntry.finalText
    if (window?.results?.[prevId]?.finalText) return window.results[prevId].finalText
    if (window?.candidates?.[prevId]?.polishedText) return window.candidates[prevId].polishedText
    return ''
  }

  async polishNextOriginal(projectDir, state, targetId) {
    const ids = state.outline.units.map((u) => u.id)
    const idx = ids.indexOf(targetId)
    if (idx < 0 || idx + 1 >= ids.length) return ''
    const base = await readJson(join(projectDir, 'baseline', `${ids[idx + 1]}.json`))
    return base.text
  }

  polishAllowedFacts(facts, outline, unit) {
    return unitFacts(facts, outline, unit)
  }

  async addPolishRejection(projectDir, state, win, id, issues, candidateText, attemptNo, originalText) {
    const p = state.polish
    const entry = p.units[id]
    entry.attempts = Math.max(entry.attempts ?? 0, attemptNo)
    entry.failures = (entry.failures ?? 0) + 1
    const at = nowIso()
    win.log ??= []
    win.log.push({ at, event: 'rejected', unitId: id, attemptNo, failures: entry.failures, polishedText: candidateText, issues })
    if (entry.failures > this.config.maxPolishRetries) {
      win.results[id] = {
        status: 'kept_original', finalText: originalText, finalIssues: [...issues], acceptedAt: at,
        unchanged: true, source: 'original_unchanged',
      }
      win.log.push({ at: nowIso(), event: 'kept_original', unitId: id, finalIssues: [...issues] })
      delete win.candidates[id]
      delete win.failures?.[id]
      state.warnings = uniqueStrings([...(state.warnings ?? []), `段落 ${id} 润色连续 ${entry.failures} 次未通过保真复核，已保留润色前原文：${issues.join('；')}`])
      await this.log(projectDir, { phase: 'polish', event: 'polish_original_kept', unitId: id, failures: entry.failures })
      return { keptOriginal: true }
    }
    win.failures ??= {}
    win.failures[id] = { unitId: id, attemptNo, originalText, polishedText: candidateText, issues: [...issues], at }
    delete win.candidates[id]
    await this.log(projectDir, { phase: 'polish', event: 'polish_rejected', unitId: id, attemptNo, failures: entry.failures, issues: issues.map((x) => clip(x, 200)) })
    return { keptOriginal: false }
  }

  async addPolishAcceptance(projectDir, state, win, id, candidate) {
    const at = nowIso()
    const unchanged = candidate.polishedText === candidate.originalText
    win.results[id] = {
      status: 'accepted', finalText: candidate.polishedText, finalIssues: [], acceptedAt: at,
      unchanged, source: unchanged ? 'original_unchanged' : 'polished',
    }
    delete win.candidates[id]
    delete win.failures?.[id]
    win.log ??= []
    await this.log(projectDir, { phase: 'polish', event: unchanged ? 'polish_unchanged' : 'polish_accepted', unitId: id, attemptNo: candidate.attemptNo })
  }

  /**
   * Run single or batch fidelity guards with structural fallback. Returns a
   * map of unitId -> normalized fidelity verdict, or { error } for units that
   * must be conservatively rejected (single-unit structural failures keep the
   * historical fallback-to-original policy rather than blocking the article).
   */
  async runPolishGuardAdaptive(ctx, state, win, ids) {
    const { projectDir } = ctx
    const p = state.polish
    if (!ids.length) return {}
    const batchTimeoutMs = this.config.dynamicWindow.batchTimeoutMs
    const single = async (id) => {
      const cand = win.candidates[id]
      const unit = state.outline.units.find((u) => u.id === id)
      const facts = await this.verifiedFacts(projectDir)
      try {
        const guard = await this.runRole({
          role: 'fidelityGuard', label: `polish-${id}-a${cand.attemptNo}`,
          prompt: fidelityGuardPrompt({
            brief: state.brief, originalText: cand.originalText, candidateText: cand.polishedText,
            allowedFacts: unitFacts(facts, state.outline, unit),
            contextNote: `这是窗口 ${win.id} 对段落 ${id} 的润色候选稿；请对照润色前原文做严格保真复核。`,
          }),
          schema: fidelitySchema, semantic: normalizeFidelity, timeoutMs: batchTimeoutMs, ...ctx,
        })
        return { [id]: guard }
      } catch (error) {
        if (FATAL_IN_CASES.has(error.code) || error.code === 'ABORTED') throw error
        if (this.isStructuralBatchError(error)) {
          p.windowFailures = (p.windowFailures ?? 0) + 1
          await this.log(projectDir, { phase: 'polish', event: 'window_structural_failure', windowId: win.id, unitIds: [id], failures: p.windowFailures, code: error.code })
          if (p.windowFailures > this.structuralFailureLimit()) {
            return { [id]: { error: `保真复核结构失败预算已用尽：${String(error.message ?? error)}` } }
          }
        }
        return { [id]: { error: String(error.message ?? error) } }
      }
    }
    if (ids.length === 1) return single(ids[0])
    const facts = await this.verifiedFacts(projectDir)
    const items = ids.map((id) => {
      const cand = win.candidates[id]
      const unit = state.outline.units.find((u) => u.id === id)
      return {
        unitId: id, originalText: cand.originalText, candidateText: cand.polishedText,
        allowedFacts: unitFacts(facts, state.outline, unit),
        contextNote: `这是窗口 ${win.id} 对段落 ${id} 的润色候选稿；请对照润色前原文做严格保真复核。`,
      }
    })
    try {
      const result = await this.runRole({
        role: 'windowFidelityGuard', label: `polish-guard-${win.unitIds[0]}-${ids.join('-')}`,
        prompt: windowFidelityGuardPrompt({ brief: state.brief, items }),
        schema: windowFidelitySchema, semantic: (raw) => normalizeBatchFidelity(raw, ids), timeoutMs: batchTimeoutMs, ...ctx,
      })
      const map = {}
      for (const r of result) map[r.unitId] = r
      return map
    } catch (error) {
      if (FATAL_IN_CASES.has(error.code) || error.code === 'ABORTED') throw error
      if (!this.isStructuralBatchError(error)) {
        const message = String(error.message ?? error)
        return Object.fromEntries(ids.map((id) => [id, { error: message }]))
      }
      p.windowFailures = (p.windowFailures ?? 0) + 1
      await this.log(projectDir, { phase: 'polish', event: 'window_structural_failure', windowId: win.id, unitIds: [...ids], failures: p.windowFailures, code: error.code })
      if (!this.config.dynamicWindow.adaptiveSplit || p.windowFailures > this.structuralFailureLimit()) {
        const message = `保真复核结构失败（已缩窗至 ${ids.length} 段仍失败）：${String(error.message ?? error)}`
        return Object.fromEntries(ids.map((id) => [id, { error: message }]))
      }
      const [first, rest] = splitUnitIds(ids)
      const a = await this.runPolishGuardAdaptive(ctx, state, win, first)
      const b = await this.runPolishGuardAdaptive(ctx, state, win, rest)
      return { ...a, ...b }
    }
  }

  async stagePolishWindow(ctx) {
    const { state, projectDir } = ctx
    const p = state.polish
    const outline = state.outline
    const ids = outline.units.map((u) => u.id)
    const batchTimeoutMs = this.config.dynamicWindow.batchTimeoutMs
    if (p.index >= ids.length) {
      p.window = null
      state.phase = 'final_smooth'
      return { action: 'polish_completed', message: '保真润色已完成，下一步进行全文收尾衔接与最终验收。' }
    }
    p.window ??= null
    p.windowFailures ??= 0
    for (const id of ids) {
      const e = p.units[id]
      if (!e) continue
      if (typeof e.failures !== 'number') e.failures = 0
      if (typeof e.attempts !== 'number') e.attempts = 0
    }
    const limit = this.config.dynamicWindow.polish
    if (!p.window) {
      const planUnits = []
      for (let i = p.index; i < outline.units.length; i++) {
        const u = outline.units[i]
        const baseline = await readJson(join(projectDir, 'baseline', `${u.id}.json`))
        planUnits.push({ ...u, text: baseline.text })
      }
      const effectiveMaxUnits = p.index < (p.forceSinglesUntil ?? 0) ? 1 : limit.maxUnits
      const plan = planNextWindow(planUnits, 0, { mode: 'polish', maxUnits: effectiveMaxUnits, maxChars: limit.maxChars })
      if (!plan) throw new WorkflowError('STATE_CORRUPT', '无法为剩余段落规划动态润色窗口。')
      // planUnits is relative to p.index; map local ids to real ids.
      const windowIds = plan.unitIds.map((id) => id)
      const win = {
        id: `polish-w${p.index + 1}-${windowIds.join('-')}`,
        unitIds: windowIds,
        plannedUnitIds: [...windowIds],
        assetKey: windowIds.join('+'),
        candidates: {}, results: {}, failures: {}, log: [],
        generationRound: 0, startedAt: nowIso(), updatedAt: nowIso(),
      }
      p.window = win
      await this.log(projectDir, {
        phase: 'polish', event: 'window_planned', windowId: win.id, unitIds: [...windowIds],
        chars: plan.chars, relatedness: plan.relatedness, maxUnits: limit.maxUnits, maxChars: limit.maxChars,
      })
      await this.saveState(projectDir, state)
    }

    let outerGuard = 0
    while (outerGuard++ < 100) {
      const win = p.window
      if (!win || !Array.isArray(win.unitIds) || !win.unitIds.length) throw new WorkflowError('STATE_CORRUPT', '动态润色窗口状态损坏：窗口为空。')
      win.candidates ??= {}
      win.results ??= {}
      win.failures ??= {}
      win.log ??= []

      const needPolish = win.unitIds.filter((id) => !win.results[id] && !win.candidates[id])
      if (needPolish.length) {
        const facts = await this.verifiedFacts(projectDir)
        const explicitMicro = await this.microExamples(projectDir)
        const explicitPolishCount = explicitMicro.filter((x) => Array.isArray(x?.asset?.stages) && x.asset.stages.includes('polish')).length
        const maxSelect = Math.max(0, Math.min(2, 4 - explicitPolishCount))
        const reuse = this.config.dynamicWindow.reuseAssetSelection === true
        const selections = {}
        let microExamples = [...explicitMicro]
        try {
          if (reuse) {
            const selection = await this.selectAutomaticAssets(ctx, {
              kind: 'micro', phase: 'polish', stage: 'polish', unitId: `window:${win.assetKey}`, attemptNo: 1,
              maxSelect, previousIssues: needPolish.flatMap((id) => win.failures[id]?.issues ?? []).slice(0, 8), feedback: p.userFeedback ?? '',
            })
            selections.all = selection
            microExamples = [...explicitMicro, ...selection.entries]
          } else {
            for (const id of needPolish) {
              const attemptNo = (p.units[id].attempts ?? 0) + 1
              const sel = await this.selectAutomaticAssets(ctx, {
                kind: 'micro', phase: 'polish', stage: 'polish', unitId: id, attemptNo,
                maxSelect, previousIssues: win.failures[id]?.issues ?? [], feedback: p.userFeedback ?? '',
              })
              selections[id] = sel
              for (const e of sel.entries) if (!microExamples.some((x) => x.ref === e.ref)) microExamples.push(e)
            }
          }
          const items = []
          for (const id of needPolish) {
            const unit = outline.units.find((u) => u.id === id)
            const baseline = await readJson(join(projectDir, 'baseline', `${id}.json`))
            const allowedFacts = unitFacts(facts, outline, unit)
            const prevFinal = this.polishPrevFinal(state, win, id) || (await (async () => {
              const idx = ids.indexOf(id)
              if (idx <= 0) return ''
              const prevId = ids[idx - 1]
              const prevEntry = p.units[prevId]
              if (prevEntry?.finalText) return prevEntry.finalText
              const prevBase = await readJson(join(projectDir, 'baseline', `${prevId}.json`))
              return prevBase.text
            })())
            const nextOriginal = await this.polishNextOriginal(projectDir, state, id)
            const pf = win.failures[id] ?? (p.currentAttempt?.unitId === id ? { ...p.currentAttempt, issues: p.currentAttempt.issues ?? [] } : null)
            const previousAttempt = pf ? { unitId: id, attemptNo: pf.attemptNo ?? p.units[id].attempts, text: pf.polishedText ?? '', polishedText: pf.polishedText ?? '', issues: pf.issues ?? [], at: pf.at } : null
            const attemptNo = (p.units[id].attempts ?? 0) + 1
            items.push({
              unit: { ...unit, articleTitle: outline.title }, originalText: baseline.text, candidateText: null,
              prevFinal, nextOriginal, allowedFacts, terms: state.writing.terms, previousAttempt, attemptNo, id,
            })
          }
          win.generationRound = (win.generationRound ?? 0) + 1
          let outputs = []
          if (items.length === 1) {
            const it = items[0]
            const out = await this.runRole({
              role: 'polisher', label: `${it.id}-a${it.attemptNo}`,
              prompt: polisherPrompt({
                brief: state.brief, guide: state.cases.guide, unit: it.unit, originalText: it.originalText,
                prevFinal: it.prevFinal, nextOriginal: it.nextOriginal, allowedFacts: it.allowedFacts, terms: it.terms,
                previousAttempt: it.previousAttempt, feedback: p.userFeedback, microExamples,
              }),
              schema: polishSchema,
              timeoutMs: batchTimeoutMs,
              semantic: (raw) => {
                const polishedText = cleanText(raw.polishedText)
                if (!polishedText) throw outputError('polishedText 不能为空')
                if (polishedText.length > MAX_PARAGRAPH_CHARS) throw outputError('polishedText 过长')
                return { polishedText, changes: cleanStrings(raw.changes).map((x) => clip(x, 300)), meaningPreserved: raw.meaningPreserved }
              },
              ...ctx,
            })
            outputs = [{ unitId: it.id, ...out }]
          } else {
            const result = await this.runRole({
              role: 'windowPolisher', label: `polish-window-${win.id}-r${win.generationRound}`,
              prompt: windowPolisherPrompt({ brief: state.brief, guide: state.cases.guide, outline, items, microExamples, feedback: p.userFeedback ?? '' }),
              schema: windowPolishSchema, semantic: (raw) => normalizeBatchPolished(raw, items.map((x) => x.id)), timeoutMs: batchTimeoutMs, ...ctx,
            })
            outputs = result
          }
          // Commit asset selections only after the consuming role succeeded.
          if (reuse && selections.all) await this.commitAutomaticSelection(projectDir, state, selections.all)
          else for (const sel of Object.values(selections)) {
            if (sel && sel !== selections.all) await this.commitAutomaticSelection(projectDir, state, sel)
          }
          for (const out of outputs) {
            const it = items.find((x) => x.id === out.unitId)
            const entry = p.units[out.unitId]
            entry.attempts = Math.max(entry.attempts ?? 0, it.attemptNo)
            win.candidates[out.unitId] = {
              unitId: out.unitId, polishedText: out.polishedText, changes: out.changes, meaningPreserved: out.meaningPreserved,
              originalText: it.originalText, attemptNo: it.attemptNo, at: nowIso(),
            }
          }
          win.updatedAt = nowIso()
          await this.log(projectDir, { phase: 'polish', event: 'window_drafted', windowId: win.id, unitIds: [...needPolish], role: items.length === 1 ? 'polisher' : 'windowPolisher' })
          await this.saveState(projectDir, state)
        } catch (error) {
          const shrinkable = this.isStructuralBatchError(error) && this.config.dynamicWindow.adaptiveSplit && win.unitIds.length > 1
          if (!shrinkable) throw error
          p.windowFailures = (p.windowFailures ?? 0) + 1
          await this.log(projectDir, { phase: 'polish', event: 'window_structural_failure', windowId: win.id, unitIds: [...needPolish], failures: p.windowFailures, code: error.code })
          if (p.windowFailures > this.structuralFailureLimit()) throw error
          // 3 -> 2+1 then 2 -> 1+1: keep a smaller prefix window and defer
          // the suffix to a later window. Any cached candidates/results for
          // the kept prefix are preserved; dropped suffix data is discarded.
          if (win.unitIds.length <= 2) {
            p.forceSinglesUntil = Math.max(p.forceSinglesUntil ?? 0, p.index + (win.plannedUnitIds?.length ?? win.unitIds.length))
          }
          const [first, rest] = splitUnitIds(win.unitIds)
          for (const id of rest) {
            delete win.candidates[id]
            delete win.results[id]
            delete win.failures[id]
          }
          win.unitIds = first
          win.updatedAt = nowIso()
          await this.log(projectDir, { phase: 'polish', event: 'window_shrunk', windowId: win.id, unitIds: [...first], deferred: rest, failures: p.windowFailures })
          await this.saveState(projectDir, state)
          continue
        }
      }

      // Validate candidates: per-unit mechanical check first, then batch/single
      // independent fidelity only for changed candidates that passed.
      const toValidate = win.unitIds.filter((id) => !win.results[id] && win.candidates[id])
      const toGuard = []
      for (const id of toValidate) {
        const cand = win.candidates[id]
        const originalText = cand.originalText
        const issues = []
        if (!cand.meaningPreserved) issues.push('润色子代理自评未能确认保持原意（meaningPreserved=false）。')
        for (const m of checkFidelity(originalText, cand.polishedText)) issues.push(m.problem)
        if (issues.length) {
          await this.addPolishRejection(projectDir, state, win, id, issues, cand.polishedText, cand.attemptNo, originalText)
          continue
        }
        if (cand.polishedText === originalText) {
          // Identical output skips only the independent fidelity subagent;
          // mechanical checks and meaningPreserved above are still enforced.
          await this.addPolishAcceptance(projectDir, state, win, id, cand)
          continue
        }
        toGuard.push(id)
      }
      if (toGuard.length) {
        const verdicts = await this.runPolishGuardAdaptive(ctx, state, win, toGuard)
        for (const id of toGuard) {
          const cand = win.candidates[id]
          if (!cand || win.results[id]) continue
          const verdict = verdicts[id]
          if (!verdict || verdict.error) {
            const message = verdict?.error ?? '未返回保真复核结果'
            const issues = [`保真复核子代理失败，按保守策略拒绝候选稿：${message}`]
            await this.log(projectDir, { phase: 'polish', event: 'fidelity_guard_failed', unitId: id, attemptNo: cand.attemptNo, message: clip(message, 300) })
            await this.addPolishRejection(projectDir, state, win, id, issues, cand.polishedText, cand.attemptNo, cand.originalText)
            continue
          }
          if (verdict.verdict === 'pass' && (verdict.drifts?.length ?? 0) === 0) {
            await this.addPolishAcceptance(projectDir, state, win, id, cand)
          } else {
            const issues = (verdict.drifts ?? []).map((d) => `[${d.type}] ${d.problem}`)
            if (!issues.length) issues.push(`保真复核未通过：${verdict.summary || '判为 fail'}`)
            await this.addPolishRejection(projectDir, state, win, id, issues, cand.polishedText, cand.attemptNo, cand.originalText)
          }
        }
      }

      const allResolved = win.unitIds.every((id) => win.results[id])
      await this.saveState(projectDir, state)
      if (!allResolved) {
        const failing = win.unitIds.filter((id) => !win.results[id]).map((id) => ({
          unitId: id, failures: p.units[id].failures ?? 0, issues: win.failures[id]?.issues ?? [],
        }))
        return {
          action: 'polish_rejected', windowId: win.id, failures: failing.map((x) => ({ unitId: x.unitId, failures: x.failures })),
          issues: failing.flatMap((x) => x.issues).slice(0, 8).map((x) => clip(x, 300)),
          message: `窗口 ${win.id} 中有 ${failing.length} 段润色未通过（${failing.map((x) => x.unitId).join('、')}），仅对这些段定向重试；已通过的段落结果保留在窗口中。`,
        }
      }

      // Whole window resolved: commit accepted / kept_original outcomes together.
      const outcomes = []
      for (const id of win.unitIds) {
        const result = win.results[id]
        const entry = p.units[id]
        const cand = win.candidates[id]
        entry.status = result.status
        entry.finalText = result.finalText
        entry.finalIssues = result.finalIssues ?? []
        entry.acceptedAt = result.acceptedAt ?? nowIso()
        entry.unchanged = result.unchanged === true
        entry.source = result.source ?? (result.unchanged ? 'original_unchanged' : 'polished')
        if (cand?.attemptNo) entry.attempts = Math.max(entry.attempts ?? 0, cand.attemptNo)
        entry.smoothed = false
        outcomes.push({ unitId: id, status: entry.status, unchanged: entry.unchanged, attempts: entry.attempts, failures: entry.failures })
      }
      for (const ev of win.log ?? []) await appendJsonl(join(projectDir, 'polish-log.jsonl'), ev)
      p.index += win.unitIds.length
      const completedIds = [...win.unitIds]
      p.window = null
      p.currentAttempt = null
      p.userFeedback = null
      p.windowFailures = 0
      if (p.index >= (p.forceSinglesUntil ?? 0)) p.forceSinglesUntil = 0
      await this.log(projectDir, { phase: 'polish', event: 'window_accepted', windowId: win.id, unitIds: completedIds, outcomes })
      return {
        action: 'polish_window_done', windowId: win.id, unitIds: completedIds, outcomes,
        message: `润色窗口 ${win.id} 完成：${outcomes.map((o) => `${o.unitId}=${o.status}`).join('、')}。`,
      }
    }
    throw new WorkflowError('STATE_CORRUPT', '动态润色窗口在有限轮次内没有进展。')
  }

  // ------------------------------------------------------- finish and verify
  async stageFinalSmooth(ctx) {
    const { state, projectDir } = ctx
    const p = state.polish
    const ids = state.outline.units.map((u) => u.id)
    const paragraphs = ids.map((unitId) => ({ unitId, text: p.units[unitId].finalText }))
    const explicitMicro = await this.microExamples(projectDir)
    const explicitSmoothCount = explicitMicro.filter((x) => Array.isArray(x?.asset?.stages) && x.asset.stages.includes('smooth')).length
    const smoothSelection = await this.selectAutomaticAssets(ctx, {
      kind: 'micro', phase: 'final_smooth', stage: 'smooth', attemptNo: 1,
      maxSelect: Math.max(0, Math.min(2, 4 - explicitSmoothCount)),
    })
    const microExamples = [...explicitMicro, ...smoothSelection.entries]
    let out
    try {
      out = await this.runRole({
        role: 'finalSmoother', label: 'smooth-r1',
        prompt: finalSmootherPrompt({ brief: state.brief, guide: state.cases.guide, terms: state.writing.terms, paragraphs, microExamples }),
        schema: smootherSchema,
        semantic: (raw) => {
          const seen = new Set()
          const list = []
          for (const r of raw.replacements ?? []) {
            const unitId = cleanText(r.unitId)
            if (!ids.includes(unitId)) throw outputError(`replacements 含无效段落编号：${unitId}`)
            if (seen.has(unitId)) throw outputError(`replacements 中段落 ${unitId} 重复`)
            seen.add(unitId)
            const polishedText = cleanText(r.polishedText)
            if (!polishedText) throw outputError(`段落 ${unitId} 的 polishedText 不能为空`)
            if (polishedText.length > MAX_PARAGRAPH_CHARS) throw outputError(`段落 ${unitId} 的 polishedText 过长`)
            list.push({ unitId, polishedText, changeSummary: clip(cleanText(r.changeSummary) || '衔接与流畅度微调。', 400) })
          }
          return list
        },
        ...ctx,
      })
    } catch (error) {
      if (FATAL_IN_CASES.has(error.code) || error.code === 'ABORTED') throw error
      const detail = String(error.message ?? error)
      const warning = `全文收尾衔接子代理未成功，已跳过收尾微调并继续最终验收：${detail}`
      state.warnings = uniqueStrings([...(state.warnings ?? []), warning])
      state.finalSmooth = { applied: 0, rejected: 0, skipped: 0, total: 0, note: 'skipped', error: detail, at: nowIso() }
      await this.log(projectDir, { phase: 'final_smooth', event: 'final_smooth_skipped', message: clip(error.message, 300) })
      state.phase = 'final_verify'
      return { action: 'final_smooth_skipped', message: warning }
    }
    await this.commitAutomaticSelection(projectDir, state, smoothSelection)
    const facts = await this.verifiedFacts(projectDir)
    let rejected = 0
    let skipped = 0
    const details = []
    const pending = []
    for (const rep of out) {
      const id = rep.unitId
      const current = p.units[id].finalText
      if (rep.polishedText === current) {
        skipped += 1
        await appendJsonl(join(projectDir, 'polish-log.jsonl'), { at: nowIso(), event: 'smooth_skipped', unitId: id })
        continue
      }
      const mechanical = checkFidelity(current, rep.polishedText)
      if (mechanical.length) {
        rejected += 1
        const issues = mechanical.map((m) => m.problem)
        details.push({ unitId: id, stage: 'mechanical', issues })
        await appendJsonl(join(projectDir, 'polish-log.jsonl'), { at: nowIso(), event: 'smooth_rejected', unitId: id, stage: 'mechanical', issues })
        await this.log(projectDir, { phase: 'final_smooth', event: 'smooth_rejected', unitId: id, stage: 'mechanical' })
        continue
      }
      try {
        const baseline = await readJson(join(projectDir, 'baseline', `${id}.json`))
        const unit = state.outline.units.find((u) => u.id === id)
        const guard = await this.runRole({
          role: 'fidelityGuard', label: `smooth-${id}`,
          prompt: fidelityGuardPrompt({
            brief: state.brief, originalText: baseline.text, candidateText: rep.polishedText,
            allowedFacts: unitFacts(facts, state.outline, unit),
            contextNote: `这是全文收尾衔接润色对段落 ${id} 的替换稿；请对原始定稿段落做严格保真复核。`,
          }),
          schema: fidelitySchema, semantic: normalizeFidelity, ...ctx,
        })
        if (guard.verdict === 'pass' && guard.drifts.length === 0) {
          pending.push({ id, ...rep })
        } else {
          rejected += 1
          const issues = guard.drifts.map((d) => `[${d.type}] ${d.problem}`)
          if (!issues.length) issues.push(`保真复核未通过：${guard.summary || '判为 fail'}`)
          details.push({ unitId: id, stage: 'fidelity', issues })
          await appendJsonl(join(projectDir, 'polish-log.jsonl'), { at: nowIso(), event: 'smooth_rejected', unitId: id, stage: 'fidelity', issues })
          await this.log(projectDir, { phase: 'final_smooth', event: 'smooth_rejected', unitId: id, stage: 'fidelity' })
        }
      } catch (error) {
        if (FATAL_IN_CASES.has(error.code) || error.code === 'ABORTED') throw error
        rejected += 1
        const issues = [`保真复核子代理失败，按保守策略保留原替换前正文：${String(error.message ?? error)}`]
        details.push({ unitId: id, stage: 'fidelity', issues })
        await appendJsonl(join(projectDir, 'polish-log.jsonl'), { at: nowIso(), event: 'smooth_rejected', unitId: id, stage: 'fidelity', issues })
        await this.log(projectDir, { phase: 'final_smooth', event: 'smooth_rejected', unitId: id, stage: 'fidelity' })
      }
    }
    // 收尾替换可能彼此指代（例如相邻段落共同调整过渡）。为了保证全篇衔接
    // 仍然自洽，本轮替换按整批原子处理：只要有一处被拒绝，其余原本通过的
    // 替换也一并撤回、保留替换前正文，并在报告与警告中明确记录。
    let applied = 0
    let withheld = 0
    if (rejected) {
      withheld = pending.length
      for (const item of pending) {
        details.push({ unitId: item.id, stage: 'batch_withheld', issues: [`同一轮另有 ${rejected} 处替换未通过复核，本处替换为保证整篇衔接一致性而未采纳。`] })
        await appendJsonl(join(projectDir, 'polish-log.jsonl'), { at: nowIso(), event: 'smooth_withheld', unitId: item.id, reason: 'batch_atomic_reject', changeSummary: item.changeSummary })
      }
      if (withheld) await this.log(projectDir, { phase: 'final_smooth', event: 'smooth_batch_withheld', rejected, withheld })
      state.warnings = uniqueStrings([...(state.warnings ?? []), `全文收尾润色有 ${rejected} 处替换未通过机械或独立保真复核；为保证整篇衔接一致性，本轮全部替换均未采纳，已保留替换前正文${withheld ? `（另有 ${withheld} 处通过的替换一并撤回）` : ''}。`])
    } else {
      for (const item of pending) {
        const at = nowIso()
        p.units[item.id].finalText = item.polishedText
        p.units[item.id].smoothed = true
        p.units[item.id].smoothedAt = at
        p.units[item.id].smoothChange = item.changeSummary
        p.units[item.id].source = 'polished'
        p.units[item.id].unchanged = false
        applied += 1
        await appendJsonl(join(projectDir, 'polish-log.jsonl'), { at, event: 'smooth_applied', unitId: item.id, changeSummary: item.changeSummary })
        await this.log(projectDir, { phase: 'final_smooth', event: 'smooth_applied', unitId: item.id })
      }
    }
    state.finalSmooth = { applied, rejected, skipped, withheld, total: out.length, atomic: true, details, at: nowIso() }
    state.phase = 'final_verify'
    return { action: 'final_smooth_done', applied, rejected, skipped, withheld, message: `收尾衔接润色完成：采纳 ${applied} 处，拒绝 ${rejected} 处，跳过无变化 ${skipped} 处${withheld ? `，因整批原子回退另有 ${withheld} 处未采纳` : ''}。` }
  }

  async stageFinalVerify(ctx) {
    const { state, projectDir } = ctx
    const p = state.polish
    const outline = state.outline
    const failures = []
    if (!state.consistency?.passed) failures.push('一致性检查尚未通过')
    if (!p) failures.push('尚未初始化润色结果')
    const finalTexts = []
    const unitReports = []
    for (const u of outline.units) {
      const e = p?.units?.[u.id]
      if (!e) { failures.push(`缺少段落 ${u.id} 的润色结果`); continue }
      if (!['accepted', 'kept_original'].includes(e.status)) failures.push(`段落 ${u.id} 润色状态为 ${e.status}，未完成`)
      const text = typeof e.finalText === 'string' ? e.finalText.trim() : ''
      if (!text) { failures.push(`段落 ${u.id} 最终正文为空`); continue }
      let baseline
      try { baseline = await readJson(join(projectDir, 'baseline', `${u.id}.json`)) } catch { failures.push(`段落 ${u.id} 缺少定稿基线`); continue }
      const drift = checkFidelity(baseline.text, text)
      if (drift.length) failures.push(`段落 ${u.id} 最终正文与定稿基线存在受保护字面量漂移：${drift.slice(0, 3).map((d) => d.problem).join('；')}`)
      finalTexts.push(text)
      unitReports.push({
        unitId: u.id, title: u.title, status: e.status,
        // 最终来源必须描述落到 final.md 的正文：即使逐段润色保留了原文，
        // 只要收尾替换被采纳，最终来源就是 polished。
        finalSource: (!e.smoothed && (e.status === 'kept_original' || e.unchanged)) ? 'original_unchanged' : 'polished',
        smoothed: Boolean(e.smoothed), wordCount: countWords(text), finalIssues: e.finalIssues ?? [],
      })
    }
    if (failures.length) throw new WorkflowError('FINAL_VERIFICATION_FAILED', `最终验收未通过：${failures.join('；')}`, { returnPhase: 'final_verify', failures })
    const markdown = `# ${outline.title}\n\n${finalTexts.join('\n\n')}\n`
    const wordCount = countWords(finalTexts.join('\n\n'))
    const at = nowIso()
    await writeTextAtomic(join(projectDir, 'final.md'), markdown)
    const report = {
      projectId: state.projectId, title: outline.title, genre: state.brief.genre, language: state.brief.language,
      completedAt: at, wordCount, unitCount: outline.units.length, outlineVersion: outline.version,
      units: unitReports, facts: state.facts,
      consistency: { rounds: state.consistency.rounds, revisions: state.consistency.revisions },
      polish: { accepted: Object.values(p.units).filter((e) => e.status === 'accepted').length, keptOriginal: Object.values(p.units).filter((e) => e.status === 'kept_original').length },
      smoothing: state.finalSmooth, warnings: uniqueStrings(state.warnings ?? []), flags: state.flags,
      assetsUsed: { templates: [], cases: [], microExamples: [], ...(state.assetsUsed ?? {}) },
      assetSelections: reportAssetSelections(state),
    }
    await writeJsonAtomic(join(projectDir, 'report.json'), report)
    state.completed = { at, finalPath: 'final.md', reportPath: 'report.json', wordCount, unitCount: outline.units.length }
    state.phase = 'completed'
    state.blocked = null
    await this.log(projectDir, { phase: 'completed', event: 'final_verified', wordCount, unitCount: outline.units.length })
    return { action: 'completed', message: `最终验收通过，成稿已写入 final.md（${wordCount} 字，${outline.units.length} 段）。` }
  }

  // --------------------------------------------------------------- advance
  async advance(projectId, { parent, signal } = {}) {
    const id = projectId ?? this.projectId
    if (!id) throw new WorkflowError('INVALID_PROJECT_ID', '缺少 projectId')
    const projectDir = this.projectDir(id)
    await this.assertProject(projectDir)
    return withProjectLock(projectDir, async () => {
      const state = await this.loadState(projectDir)
      const terminal = this.terminalResult(state, projectDir)
      if (terminal) return terminal
      const retryFeedback = state.retryFeedback ?? ''
      if (state.retryFeedback) delete state.retryFeedback
      const ctx = { state, projectDir, projectId: id, parent, signal, cwd: this.cwd, retryFeedback }
      await this.log(projectDir, { projectId: id, phase: state.phase, event: 'advance_begin' })
      let outcome
      try {
        switch (state.phase) {
          case 'cases': outcome = await this.stageCases(ctx); break
          case 'facts': outcome = await this.stageFacts(ctx); break
          case 'outline_draft': outcome = await this.stageOutlineDraft(ctx); break
          case 'outline_review': outcome = await this.stageOutlineReview(ctx); break
          case 'outline_revise': outcome = await this.stageOutlineRevise(ctx); break
          case 'writing': outcome = await this.stageWritingStep(ctx); break
          case 'consistency': outcome = await this.stageConsistencyReview(ctx); break
          case 'consistency_revise': outcome = await this.stageConsistencyRevise(ctx); break
          case 'polish': outcome = await this.stagePolishStep(ctx); break
          case 'final_smooth': outcome = await this.stageFinalSmooth(ctx); break
          case 'final_verify': outcome = await this.stageFinalVerify(ctx); break
          default: throw new WorkflowError('STATE_CORRUPT', `未知阶段：${state.phase}`)
        }
        await this.saveState(projectDir, state)
        await this.log(projectDir, { projectId: id, phase: state.phase, event: 'advance_end', action: outcome?.action ?? '', resultPhase: state.phase })
        return this.result(state, outcome, projectDir)
      } catch (error) {
        const code = error instanceof WorkflowError ? error.code : 'INTERNAL_ERROR'
        const message = error?.message ?? String(error)
        if (code === 'ABORTED') {
          await this.log(projectDir, { projectId: id, phase: state.phase, event: 'advance_aborted', message })
          // The in-memory state may hold a fresh micro selection that was
          // never committed. Report only the persisted state on abort.
          let persisted = state
          try { persisted = await this.loadState(projectDir) } catch { /* keep best-effort summary */ }
          return withAssetSelectionSummary({
            ok: false, projectId: id, phase: persisted.phase ?? state.phase, action: 'aborted', code: 'ABORTED', error: '本步被中止；阶段状态未提交，可重新调用 pw_advance 续跑。', warnings: uniqueStrings(persisted.warnings ?? state.warnings ?? []),
          }, persisted)
        }
        const returnPhase = error?.details?.returnPhase ?? state.phase
        const blocked = { code, message, returnPhase, details: error?.details ?? null, at: nowIso() }
        state.phase = 'blocked'
        state.blocked = blocked
        state.updatedAt = nowIso()
        await this.saveState(projectDir, state)
        await this.log(projectDir, { projectId: id, phase: 'blocked', event: 'blocked', code, returnPhase, message })
        return withAssetSelectionSummary({
          ok: false, projectId: id, phase: 'blocked', action: 'blocked', code, error: blocked.message, blocked,
          warnings: uniqueStrings(state.warnings ?? []),
        }, state)
      }
    })
  }

  terminalResult(state, projectDir) {
    if (state.phase === 'awaiting_outline_approval') {
      return this.result(state, { action: 'awaiting_outline_approval', message: '大纲已通过独立审阅，等待用户审阅。批准请调用 pw_approve(decision="approve")；要求修改请调用 pw_approve(decision="revise", feedback="具体修改意见")。' }, projectDir)
    }
    if (state.phase === 'completed') return this.result(state, { action: 'completed', message: '工作流已完成。' }, projectDir)
    if (state.phase === 'blocked') {
      return withAssetSelectionSummary({ ok: false, projectId: state.projectId, phase: 'blocked', action: 'blocked', code: state.blocked?.code ?? 'BLOCKED', error: state.blocked?.message ?? '工作流处于阻塞状态', blocked: state.blocked, warnings: uniqueStrings(state.warnings ?? []) }, state)
    }
    return null
  }

  /** Read-only preview used by the tool layer to ask the host for human approval. */
  async previewApproval(projectId, { decision, feedback } = {}) {
    const id = projectId ?? this.projectId
    if (!id) throw new WorkflowError('INVALID_PROJECT_ID', '缺少 projectId')
    const projectDir = this.projectDir(id)
    await this.assertProject(projectDir)
    const state = await this.loadState(projectDir)
    return buildApprovalBinding(state, { decision, feedback })
  }

  async approve(projectId, { decision, feedback } = {}, { parent, signal, hostBinding } = {}) {
    const id = projectId ?? this.projectId
    if (!id) throw new WorkflowError('INVALID_PROJECT_ID', '缺少 projectId')
    const projectDir = this.projectDir(id)
    await this.assertProject(projectDir)
    return withProjectLock(projectDir, async () => {
      const state = await this.loadState(projectDir)
      if (signal?.aborted) throw new WorkflowError('ABORTED', '操作已被中止；审批未提交。')
      const fb = typeof feedback === 'string' ? feedback.trim() : ''
      // Validates the decision against current state and computes the exact
      // binding (outline / blocked snapshot + feedback) the user must approve.
      const { binding } = buildApprovalBinding(state, { decision, feedback })
      const hostApproved = hostBinding !== undefined
      if (hostApproved && !sameApprovalBinding(binding, hostBinding)) {
        throw new WorkflowError('APPROVAL_STALE', '等待宿主审批期间，待审大纲/阻塞状态或修改意见已经变化，本次批准作废；请重新查看当前状态并再次取得用户确认。')
      }
      if (decision === 'approve') {
        state.outline.approval = { approvedAt: nowIso(), mode: 'user', version: state.outline.version, note: fb, channel: hostApproved ? 'host-approval' : 'direct' }
        state.outline.userFeedback = null
        initWriting(state)
        state.phase = 'writing'
        await this.log(projectDir, { projectId: id, phase: 'writing', event: 'outline_approved', version: state.outline.version, channel: state.outline.approval.channel, outlineHash: binding.outlineHash })
        await this.saveState(projectDir, state)
        return this.result(state, { action: 'approved', message: `用户已批准大纲第 ${state.outline.version} 版，进入写作阶段。` }, projectDir)
      }
      if (decision === 'revise') {
        state.outline.userFeedback = fb
        state.outline.revisions = 0
        state.phase = 'outline_revise'
        await this.log(projectDir, { projectId: id, phase: 'outline_revise', event: 'outline_user_revision_requested', feedback: clip(fb, 500), channel: hostApproved ? 'host-approval' : 'direct', outlineHash: binding.outlineHash })
        await this.saveState(projectDir, state)
        return this.result(state, { action: 'revision_requested', message: '已记录修改意见，下一步 pw_advance 会由大纲修订员修订并重新审阅。' }, projectDir)
      }
      if (decision === 'retry') {
        const rp = state.blocked.returnPhase
        state.retryFeedback = fb || null
        if (rp === 'outline_revise') {
          state.outline.revisions = 0
          state.outline.userFeedback = fb || `上一次未通过的原因：${clip(state.blocked.message, 600)}。请据此修订大纲。`
        } else if (rp === 'writing') {
          state.writing.unitFailures = 0
          state.writing.windowFailures = 0
          if (state.writing.window) {
            for (const id of state.writing.window.unitIds ?? []) {
              if (state.writing.units?.[id]) state.writing.units[id].failures = 0
            }
          }
          for (const id of Object.keys(state.writing.units ?? {})) {
            if (state.writing.units[id]?.status !== 'accepted') state.writing.units[id].failures = 0
          }
          if (fb) state.writing.userFeedback = fb
        } else if (rp === 'polish') {
          if (state.polish) {
            state.polish.windowFailures = 0
            if (state.polish.window) state.polish.window.failures = {}
          }
          if (fb) state.polish.userFeedback = fb
        } else if (rp === 'consistency_revise' || rp === 'consistency') {
          state.consistency.revisions = 0
          if (fb) state.consistency.userFeedback = fb
          if (!state.consistency.lastIssues?.length) state.consistency.lastIssues = [{ severity: 'major', category: 'logic', unitId: 'GLOBAL', quote: '', problem: clip(state.blocked.message, 500), suggestion: '请针对阻塞原因修订正文。', reviewer: 'retry' }]
        }
        const previous = state.blocked
        state.blocked = null
        state.phase = rp
        await this.log(projectDir, { projectId: id, phase: rp, event: 'blocked_retry', fromCode: previous.code, returnPhase: rp, feedback: fb ? clip(fb, 500) : '', channel: hostApproved ? 'host-approval' : 'direct', blockedHash: binding.blockedHash })
        await this.saveState(projectDir, state)
        return this.result(state, { action: 'retried', message: `已从阻塞恢复并重置受限预算，阶段回到 ${rp}，下一步调用 pw_advance 继续。` }, projectDir)
      }
      throw new WorkflowError('INVALID_DECISION', `decision 必须是 approve、revise 或 retry，收到：${String(decision)}`)
    })
  }

  async status(projectId) {
    const id = projectId ?? this.projectId ?? await this.readActiveProjectId()
    const projectDir = this.projectDir(id)
    const state = await this.loadState(projectDir)
    const terminal = this.terminalResult(state, projectDir)
    if (terminal) return terminal
    return this.result(state, { action: 'status', message: '' }, projectDir)
  }

  result(state, outcome, projectDir) {
    const total = state.outline?.units?.length ?? 0
    let done = 0
    if (state.writing) done = state.writing.index ?? 0
    if (state.polish) done = state.polish.index ?? 0
    if (state.phase === 'consistency' || state.phase === 'consistency_revise' || state.phase === 'final_smooth' || state.phase === 'final_verify' || state.phase === 'completed') done = total
    const base = {
      ok: true, projectId: state.projectId, title: state.outline?.title ?? '', genre: state.brief?.genre ?? '',
      phase: state.phase, action: outcome?.action ?? 'idle', message: outcome?.message ?? '',
      progress: { done, total, factsTotal: state.facts?.total ?? 0, factsVerified: state.facts?.verified ?? 0, outlineVersion: state.outline?.version ?? 0 },
      warnings: uniqueStrings(state.warnings ?? []),
      assetsUsed: { templates: [], cases: [], microExamples: [], ...(state.assetsUsed ?? {}) },
    }
    // Old (<=0.4) states have none of these fields and keep their original
    // output shape; new projects surface only a compact summary, never bodies.
    withAssetSelectionSummary(base, state)
    if (outcome) for (const [k, v] of Object.entries(outcome)) if (v !== undefined && !(k in base && ['ok', 'phase', 'message', 'action'].includes(k))) base[k] = v
    base.phase = state.phase
    if (outcome?.message) base.message = outcome.message
    if (state.phase === 'awaiting_outline_approval') base.outline = state.outline
    if (state.phase === 'blocked' && state.blocked) base.blocked = state.blocked
    if (state.phase === 'completed' && state.completed) {
      base.completed = state.completed
      base.finalPath = join(projectDir, 'final.md')
      base.reportPath = join(projectDir, 'report.json')
    }
    return base
  }
}

export function createEngine({ cwd, stateDir, config, adapter, projectId }) {
  return new ProgressiveWritingEngine({ cwd, stateDir, config, adapter, projectId })
}
