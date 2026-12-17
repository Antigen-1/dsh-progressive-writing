// Optional auto-asset selection (0.5.0): freeze a compact, integrity-checked
// pool of published library assets at project start, render short catalog
// cards, and validate the selector subagent's structured choices. Asset bodies
// stay in this project-local snapshot; only selected assets are injected.
import { WorkflowError, clip, nowIso } from './util.js'
import { libraryRoot, listLibrary, getPublishedAsset } from './assets.js'
import { MICRO_STAGE_LABELS, neutralizeMarkup } from './prompts.js'

export const ASSET_POOL_FILE = 'asset-pool.json'
export const ASSET_KINDS_FOR_POOL = Object.freeze(['template', 'case', 'micro'])

export const ASSET_CATALOG_LIMITS = Object.freeze({
  pool: Object.freeze({ template: 8, case: 8, micro: 16 }),
  poolChars: 200000,
  templateCard: 600,
  caseCard: 600,
  microCard: 500,
  catalogChars: 8000,
})

export const ASSET_KIND_LABELS = Object.freeze({ template: '大纲模板', case: '范文案例', micro: '微调示例' })

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function compact(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function preview(value, max) {
  const text = compact(value)
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

function fitCard(text, max) {
  const safe = neutralizeMarkup(String(text ?? '').replace(/\r\n?/g, '\n').trim())
  return safe.length <= max ? safe : `${safe.slice(0, Math.max(0, max - 1))}…`
}

function joinList(items, max) {
  return preview((Array.isArray(items) ? items : []).join('；'), max)
}

function tagText(tags) {
  return Array.isArray(tags) && tags.length ? tags.join('、') : '无'
}

function templateCard(entry) {
  const a = entry.asset ?? {}
  const unitTitles = (a.units ?? []).map((u) => preview(u.title, 24)).join(' → ')
  return fitCard([
    `[${entry.ref}] 大纲模板`,
    `名称：${a.name}`,
    `体裁：${a.genre}｜语言：${a.language}｜标签：${tagText(a.tags)}`,
    `简介：${preview(a.description, 120)}`,
    `主旨建议：${preview(a.thesisGuide, 100)}`,
    `单元标题：${unitTitles}`,
  ].join('\n'), ASSET_CATALOG_LIMITS.templateCard)
}

function caseCard(entry) {
  const a = entry.asset ?? {}
  const an = a.analysis ?? {}
  return fitCard([
    `[${entry.ref}] 范文案例`,
    `标题：${a.title}`,
    `体裁：${a.genre}｜语言：${a.language}｜标签：${tagText(a.tags)}`,
    `适用边界：${preview(an.applicability, 110)}`,
    `分析摘要：`,
    `- 体裁特征：${joinList(an.genreFeatures, 60)}`,
    `- 结构推进：${joinList(an.structureMoves, 90)}`,
    `- 过渡衔接：${joinList(an.transitions, 60)}`,
    `- 语气视角：${joinList(an.tone, 50)}`,
    `- 格式特征：${joinList(an.formatFeatures, 55)}`,
  ].join('\n'), ASSET_CATALOG_LIMITS.caseCard)
}

function microCard(entry) {
  const a = entry.asset ?? {}
  const stages = (Array.isArray(a.stages) && a.stages.length ? a.stages : ['polish'])
    .map((s) => MICRO_STAGE_LABELS[s] ?? s).join('/')
  const lines = [
    `[${entry.ref}] 微调示例`,
    `标题：${a.title}`,
    `体裁：${a.genre}｜语言：${a.language}｜阶段：${stages}｜标签：${tagText(a.tags)}`,
  ]
  if (compact(a.applicability)) lines.push(`适用边界：${preview(a.applicability, 80)}`)
  lines.push(`修改前预览：${preview(a.before, 60)}`)
  lines.push(`修改后预览：${preview(a.after, 60)}`)
  lines.push(`修改理由：${preview(a.reason, 70)}`)
  return fitCard(lines.join('\n'), ASSET_CATALOG_LIMITS.microCard)
}

export function assetCard(kind, entry) {
  if (!Object.hasOwn(ASSET_KIND_LABELS, kind)) throw new WorkflowError('INVALID_INPUT', `未知的自动资产类型：${String(kind)}`)
  if (kind === 'template') return templateCard(entry)
  if (kind === 'case') return caseCard(entry)
  return microCard(entry)
}

/**
 * Stable, length-bounded catalog cards for one selector call. Candidates are
 * sorted by (scope, kind, id) and only whole entries are admitted.
 */
export function buildAssetCatalogCards(kind, candidates) {
  const sorted = [...(candidates ?? [])].sort((a, b) =>
    compareAscii(a.scope, b.scope) || compareAscii(a.kind, b.kind) || compareAscii(a.id, b.id))
  const cards = []
  let totalChars = 0
  for (const entry of sorted) {
    const card = assetCard(kind, entry)
    const extra = cards.length ? 2 : 0 // "\n\n" separator between cards
    if (totalChars + extra + card.length > ASSET_CATALOG_LIMITS.catalogChars) break
    cards.push({ ref: entry.ref, card, entry })
    totalChars += extra + card.length
  }
  return { cards, truncated: cards.length < sorted.length, omitted: sorted.length - cards.length, totalChars }
}

/**
 * Validate the selector's structured output against the exact catalog it saw.
 * Throws OUTPUT_INVALID so runRole retries according to maxSubagentRetries.
 */
export function validateAssetSelection(raw, { kind, stage, maxSelect, cards }) {
  const selections = raw?.selections
  if (!Array.isArray(selections)) throw new WorkflowError('OUTPUT_INVALID', 'selections 必须是数组')
  if (selections.length > maxSelect) throw new WorkflowError('OUTPUT_INVALID', `selections 超过本次上限 ${maxSelect}（实际 ${selections.length} 项）`)
  const byRef = new Map((cards ?? []).map((c) => [c.ref, c.entry]))
  const seen = new Set()
  const out = []
  for (let i = 0; i < selections.length; i++) {
    const item = selections[i]
    const ref = typeof item?.ref === 'string' ? item.ref.trim() : ''
    if (!ref || !byRef.has(ref)) {
      throw new WorkflowError('OUTPUT_INVALID', `selections[${i}].ref 不在本次资产目录中：${ref || '（空）'}。只能选择目录里列出的 ref，或返回空数组。`)
    }
    const entry = byRef.get(ref)
    if (entry.kind !== kind) throw new WorkflowError('OUTPUT_INVALID', `selections[${i}].ref（${ref}）类型为 ${entry.kind}，本次只允许 ${kind}`)
    if (kind === 'micro' && !(entry.asset?.stages ?? []).includes(stage)) {
      throw new WorkflowError('OUTPUT_INVALID', `selections[${i}].ref（${ref}）不适用于当前阶段 ${stage}`)
    }
    if (seen.has(ref)) throw new WorkflowError('OUTPUT_INVALID', `selections 中 ref 重复：${ref}`)
    seen.add(ref)
    const reason = typeof item?.reason === 'string' ? item.reason.trim() : ''
    if (!reason) throw new WorkflowError('OUTPUT_INVALID', `selections[${i}].reason 不能为空，请简短说明选择理由`)
    out.push({ ref, reason: clip(reason, 240) })
  }
  return { selections: out }
}

/**
 * Build the project-local pool from the latest published, integrity-valid
 * assets in both scopes. Drafts are never read. Damaged libraries/assets are
 * skipped with warnings; explicit references are excluded by (scope, id).
 */
export async function buildAssetPool({ cwd, stateDir, config, explicitRefs = [] }) {
  const explicit = new Set((explicitRefs ?? []).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))
  const warnings = []
  const candidates = []
  const createdAt = nowIso()
  const explicitRefsSorted = [...explicit].sort()
  for (const scope of ['local', 'global']) {
    const root = libraryRoot(scope, { cwd, stateDir, config })
    let lib
    try {
      lib = await listLibrary({ scope, root })
    } catch (error) {
      warnings.push(`自动资产池：读取 ${scope} 资产库失败，已跳过该作用域（${clip(String(error?.message ?? error), 180)}）。`)
      continue
    }
    if (lib.integrity === 'failed') {
      warnings.push(`自动资产池：${scope} 资产库完整性校验失败，已跳过该作用域（${clip(String(lib.error ?? '注册表损坏'), 180)}）。`)
      continue
    }
    const assets = [...(lib.assets ?? [])].filter((a) => Object.hasOwn(ASSET_KIND_LABELS, a.kind))
    for (const a of assets) {
      if (a.integrity !== 'ok') {
        warnings.push(`自动资产池：${scope}:${a.kind}:${a.id} 完整性校验失败，已跳过（${clip(String(a.integrityError ?? '哈希或内容校验未通过'), 180)}）。`)
        continue
      }
      if (explicit.has(`${scope}:${a.id}`)) continue
      let pub
      try {
        pub = await getPublishedAsset({ root, kind: a.kind, id: a.id, version: a.latestVersion })
      } catch (error) {
        warnings.push(`自动资产池：${scope}:${a.kind}:${a.id} 最新版本读取校验失败，已跳过（${clip(String(error?.message ?? error), 180)}）。`)
        continue
      }
      if (a.kind === 'case' && pub.doc?.analysis?.accessible !== true) {
        warnings.push(`自动资产池：${scope}:case:${a.id} 没有可读的案例分析，已跳过。`)
        continue
      }
      const version = pub.doc?.version ?? a.latestVersion
      candidates.push({
        ref: `${scope}:${a.id}@${version}`, scope, kind: a.kind, id: a.id,
        version, hash: pub.hash, asset: pub.doc,
      })
    }
  }
  candidates.sort((a, b) => compareAscii(a.scope, b.scope) || compareAscii(a.kind, b.kind) || compareAscii(a.id, b.id))
  const counts = { template: 0, case: 0, micro: 0 }
  const omittedByKind = { template: 0, case: 0, micro: 0 }
  const entries = []
  let totalTruncated = false
  // totalChars is the length of the complete compact JSON serialization of the
  // final pool (including wrapper fields, counts, warnings and totalChars
  // itself), so serialize the real object instead of summing entry sizes.
  const finalize = (currentEntries, currentCounts, totalTruncatedFlag) => {
    const kindOmitted = ASSET_KINDS_FOR_POOL.reduce((n, k) => n + omittedByKind[k], 0)
    const totalOmitted = Math.max(0, candidates.length - currentEntries.length - kindOmitted)
    const finalWarnings = [...warnings]
    for (const kind of ASSET_KINDS_FOR_POOL) {
      if (omittedByKind[kind]) finalWarnings.push(`自动资产池：${ASSET_KIND_LABELS[kind]}候选超过上限 ${ASSET_CATALOG_LIMITS.pool[kind]} 个，已按 scope/kind/id 升序在条目边界截断，省略 ${omittedByKind[kind]} 个。`)
    }
    if (totalTruncatedFlag) finalWarnings.push(`自动资产池：快照总字符将超过 ${ASSET_CATALOG_LIMITS.poolChars} 上限，已按 scope/kind/id 升序在条目边界截断，省略剩余 ${totalOmitted} 个候选。`)
    const truncated = kindOmitted > 0 || totalTruncatedFlag
    let totalChars = 0
    let pool = null
    for (let pass = 0; pass < 16; pass++) {
      pool = {
        version: 1, createdAt,
        explicitRefs: [...explicitRefsSorted],
        entries: [...currentEntries], counts: { ...currentCounts }, totalChars,
        truncated,
        omitted: { byKind: { ...omittedByKind }, total: totalOmitted },
        warnings: [...finalWarnings],
      }
      const actual = JSON.stringify(pool).length
      if (actual === totalChars) return { pool, length: actual }
      totalChars = actual
    }
    throw new WorkflowError('ASSET_POOL_UNSTABLE', '自动资产池序列化长度无法收敛。')
  }
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i]
    if (counts[cand.kind] >= ASSET_CATALOG_LIMITS.pool[cand.kind]) { omittedByKind[cand.kind] += 1; continue }
    const trialEntries = [...entries, cand]
    const trialCounts = { ...counts, [cand.kind]: counts[cand.kind] + 1 }
    const trial = finalize(trialEntries, trialCounts, false)
    if (trial.length > ASSET_CATALOG_LIMITS.poolChars) { totalTruncated = true; break }
    entries.push(cand)
    counts[cand.kind] += 1
  }
  let result = finalize(entries, counts, totalTruncated)
  if (result.length > ASSET_CATALOG_LIMITS.poolChars) {
    // The truncation warning itself takes space; drop whole trailing entries
    // until the real serialized pool (warning included) fits the budget.
    totalTruncated = true
    result = finalize(entries, counts, true)
    while (entries.length && result.length > ASSET_CATALOG_LIMITS.poolChars) {
      const dropped = entries.pop()
      counts[dropped.kind] -= 1
      result = finalize(entries, counts, true)
    }
  }
  return result.pool
}
