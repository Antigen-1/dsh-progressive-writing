import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, open, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { canonicalJson, sha256Stable, sha256Text } from './approval.js'
import { caseAnalysisSchema, validateAgainst } from './schema.js'
import { WorkflowError, ensureDir, readJson, writeJsonAtomic, appendJsonl, isInside, toPosix } from './util.js'

export const ASSET_SCOPES = ['local', 'global']
export const ASSET_KINDS = ['template', 'case', 'micro']
export const KIND_DIR = { template: 'templates', case: 'cases', micro: 'micro-examples' }
// Micro examples are routed to the stage(s) that rewrite expression. Review
// and fact-verification roles deliberately never receive them, so examples can
// never bias fact checking or consistency review.
export const MICRO_STAGES = ['writing', 'polish', 'smooth']
export const ASSET_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/
export const PACK_FORMAT = 'pw-asset-pack/1'
export const ASSET_LIMITS = Object.freeze({
  templateUnits: 30, templateAvoid: 20, templateTags: 20, name: 120, genre: 80, language: 40,
  description: 2000, thesisGuide: 4000, unitTitle: 200, goal: 1000, keyPoints: 12, keyPoint: 500,
  transition: 600, avoid: 500, tag: 64, caseTitle: 200, source: 1000, license: 200,
  changeNote: 1000, analysisItems: 12, analysisText: 300, evidence: 24, applicability: 1000,
  microTitle: 200, microBefore: 1200, microAfter: 1200, microReason: 800, microApplicability: 600,
  microSource: 500, microLicense: 120, microStages: 3,
})

function assetError(code, message, details) {
  return new WorkflowError(code, message, details)
}
function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) }

export function defaultGlobalLibraryDir() {
  return path.join(homedir(), '.dsh', 'progressive-writing', 'library')
}

export function resolveGlobalLibraryDir(value) {
  if (value === undefined || value === null || value === '') return defaultGlobalLibraryDir()
  if (typeof value !== 'string') throw new WorkflowError('INVALID_CONFIG', 'globalLibraryDir 必须是字符串路径')
  let raw = value.trim()
  if (!raw) throw new WorkflowError('INVALID_CONFIG', 'globalLibraryDir 不能为空字符串')
  if (raw === '~') raw = homedir()
  else if (raw.startsWith('~/') || raw.startsWith('~\\')) raw = path.join(homedir(), raw.slice(2))
  if (!path.isAbsolute(raw)) throw new WorkflowError('INVALID_CONFIG', 'globalLibraryDir 必须是绝对路径或以 ~/ 开头')
  return path.resolve(raw)
}

export function libraryRoot(scope, { cwd, stateDir, config }) {
  if (scope === 'local') return path.join(path.resolve(cwd), stateDir, 'library')
  if (scope === 'global') return resolveGlobalLibraryDir(config?.globalLibraryDir)
  throw assetError('ASSET_INVALID_INPUT', `未知资产作用域：${String(scope)}（应为 local 或 global）`)
}

export function assertScope(scope) {
  if (!ASSET_SCOPES.includes(scope)) throw assetError('ASSET_INVALID_INPUT', `scope 必须是 local 或 global，收到：${String(scope)}`)
  return scope
}

export function assertKind(kind) {
  if (!ASSET_KINDS.includes(kind)) throw assetError('ASSET_INVALID_INPUT', `kind 必须是 ${ASSET_KINDS.join('、')} 之一，收到：${String(kind)}`)
  return kind
}

export function assertAssetId(id) {
  if (typeof id !== 'string' || !ASSET_ID_RE.test(id)) throw assetError('ASSET_INVALID_INPUT', '资产 id 必须是 2–63 位小写字母、数字或连字符，且以字母或数字开头')
  return id
}

function invalid(pathName, message) {
  return assetError('ASSET_INVALID_INPUT', `${pathName} ${message}`, { errors: [`${pathName}: ${message}`] })
}

function onlyKeys(raw, allowed, label) {
  if (!isPlainObject(raw)) throw invalid(label, '必须是对象')
  const unknown = Object.keys(raw).filter((k) => !allowed.includes(k))
  if (unknown.length) throw invalid(label, `含未知字段：${unknown.join(', ')}`)
}

function text(raw, key, label, { required = true, min = 0, max, default: fallback = '' } = {}) {
  const v = raw[key]
  if (v === undefined || v === null) {
    if (required) throw invalid(`${label}.${key}`, '必填')
    return fallback
  }
  if (typeof v !== 'string') throw invalid(`${label}.${key}`, '必须是字符串')
  const out = v.trim()
  if (min > 0 && out.length < min) throw invalid(`${label}.${key}`, `至少 ${min} 个字符`)
  if (max !== undefined && out.length > max) throw invalid(`${label}.${key}`, `超过上限 ${max} 字符`)
  return out
}

function textArray(raw, key, label, { required = false, minItems = 0, maxItems, maxItem, default: fallback = [] } = {}) {
  const v = raw[key]
  if (v === undefined || v === null) {
    if (required) throw invalid(`${label}.${key}`, '必填')
    return [...fallback]
  }
  if (!Array.isArray(v)) throw invalid(`${label}.${key}`, '必须是字符串数组')
  if (v.length < minItems) throw invalid(`${label}.${key}`, `至少需要 ${minItems} 项`)
  if (maxItems !== undefined && v.length > maxItems) throw invalid(`${label}.${key}`, `最多 ${maxItems} 项`)
  return v.map((item, i) => {
    if (typeof item !== 'string') throw invalid(`${label}.${key}[${i}]`, '必须是字符串')
    const s = item.trim()
    if (!s) throw invalid(`${label}.${key}[${i}]`, '不能为空')
    if (maxItem !== undefined && s.length > maxItem) throw invalid(`${label}.${key}[${i}]`, `超过上限 ${maxItem} 字符`)
    return s
  })
}

export function normalizeTemplate(raw, id, { stored = false, draft = false } = {}) {
  assertAssetId(id)
  const persisted = stored || draft
  onlyKeys(raw, persisted
    ? ['schemaVersion', 'kind', 'id', ...(stored ? ['version'] : []), 'name', 'genre', 'language', 'description', 'thesisGuide', 'units', 'avoid', 'tags']
    : ['id', 'name', 'genre', 'language', 'description', 'thesisGuide', 'units', 'avoid', 'tags'], 'template')
  if (raw.id !== undefined && raw.id !== id) throw invalid('template.id', `必须与参数 id（${id}）一致`)
  if (persisted && (raw.schemaVersion !== 1 || raw.kind !== 'template')) throw invalid('template', '资产元数据无效')
  if (stored && (!Number.isInteger(raw.version) || raw.version < 1)) throw invalid('template', '已发布资产元数据无效')
  const L = ASSET_LIMITS
  const unitsRaw = raw.units
  if (!Array.isArray(unitsRaw) || unitsRaw.length < 1) throw invalid('template.units', '至少需要 1 个段落单元')
  if (unitsRaw.length > L.templateUnits) throw invalid('template.units', `最多 ${L.templateUnits} 段`)
  const units = unitsRaw.map((u, i) => {
    const label = `template.units[${i}]`
    onlyKeys(u, persisted
      ? ['id', 'share', 'title', 'goal', 'keyPoints', 'weight', 'transitionFromPrevious']
      : ['title', 'goal', 'keyPoints', 'weight', 'transitionFromPrevious'], label)
    if (!Number.isFinite(u?.weight) || u.weight <= 0 || u.weight > 1e6) throw invalid(`${label}.weight`, '必须是大于 0 且不超过 1000000 的数字')
    const unit = {
      id: `T${String(i + 1).padStart(2, '0')}`,
      title: text(u, 'title', label, { required: true, min: 1, max: L.unitTitle }),
      goal: text(u, 'goal', label, { required: true, min: 1, max: L.goal }),
      keyPoints: textArray(u, 'keyPoints', label, { required: true, minItems: 1, maxItems: L.keyPoints, maxItem: L.keyPoint }),
      weight: u.weight,
      transitionFromPrevious: text(u, 'transitionFromPrevious', label, { required: false, max: L.transition }),
    }
    if (persisted) {
      if (u.id !== unit.id || !Number.isFinite(u.share) || u.share < 0 || u.share > 1) throw invalid(`${label}.id/share`, '与规范化形式不一致')
    }
    return unit
  })
  const sum = units.reduce((s, u) => s + u.weight, 0)
  for (const u of units) u.share = Math.round((u.weight / sum) * 1000) / 1000
  return {
    schemaVersion: 1, kind: 'template', id,
    name: text(raw, 'name', 'template', { required: true, min: 1, max: L.name }),
    genre: text(raw, 'genre', 'template', { required: true, min: 1, max: L.genre }),
    language: text(raw, 'language', 'template', { required: true, min: 1, max: L.language }),
    description: text(raw, 'description', 'template', { required: true, min: 1, max: L.description }),
    thesisGuide: text(raw, 'thesisGuide', 'template', { required: true, min: 1, max: L.thesisGuide }),
    units,
    avoid: textArray(raw, 'avoid', 'template', { maxItems: L.templateAvoid, maxItem: L.avoid }),
    tags: textArray(raw, 'tags', 'template', { maxItems: L.templateTags, maxItem: L.tag }),
  }
}

function normalizeAnalysis(raw) {
  if (!isPlainObject(raw)) throw invalid('case.analysis', '必须是对象（可由 pw_asset_analysis 生成）')
  const errors = validateAgainst(caseAnalysisSchema, raw)
  if (errors.length) throw assetError('ASSET_INVALID_INPUT', `case.analysis 不符合结构：${errors.slice(0, 5).join('；')}`, { errors })
  if (raw.accessible !== true) throw invalid('case.analysis.accessible', '归档案例必须可分析（accessible=true）')
  const L = ASSET_LIMITS
  const arr = (key) => textArray(raw, key, 'case.analysis', { required: true, maxItems: L.analysisItems, maxItem: L.analysisText })
  const evidence = raw.evidence
  if (evidence.length > L.evidence) throw invalid('case.analysis.evidence', `最多 ${L.evidence} 项`)
  return {
    accessible: true,
    genreFeatures: arr('genreFeatures'), structureMoves: arr('structureMoves'), transitions: arr('transitions'),
    tone: arr('tone'), formatFeatures: arr('formatFeatures'),
    evidence: evidence.map((e, i) => ({
      point: text(e, 'point', `case.analysis.evidence[${i}]`, { required: true, min: 1, max: L.analysisText }),
      location: text(e, 'location', `case.analysis.evidence[${i}]`, { required: true, min: 1, max: 160 }),
    })),
    applicability: text(raw, 'applicability', 'case.analysis', { required: true, min: 1, max: L.applicability }),
  }
}

export function normalizeCase(raw, id, { maxCaseChars = 24000, stored = false, draft = false } = {}) {
  assertAssetId(id)
  const persisted = stored || draft
  onlyKeys(raw, persisted
    ? ['schemaVersion', 'kind', 'id', ...(stored ? ['version'] : []), 'title', 'genre', 'language', 'source', 'license', 'tags', 'text', 'analysis', 'textHash']
    : ['id', 'title', 'genre', 'language', 'source', 'license', 'tags', 'text', 'analysis', 'textHash'], 'case')
  if (raw.id !== undefined && raw.id !== id) throw invalid('case.id', `必须与参数 id（${id}）一致`)
  if (persisted && (raw.schemaVersion !== 1 || raw.kind !== 'case')) throw invalid('case', '资产元数据无效')
  if (stored && (!Number.isInteger(raw.version) || raw.version < 1)) throw invalid('case', '已发布资产元数据无效')
  const L = ASSET_LIMITS
  const body = text(raw, 'text', 'case', { required: true, min: 1, max: Math.max(1, maxCaseChars) })
  const textHash = sha256Text(body)
  if (raw.textHash !== undefined && raw.textHash !== textHash) throw invalid('case.textHash', '与 text 的 sha256 不一致')
  return {
    schemaVersion: 1, kind: 'case', id,
    title: text(raw, 'title', 'case', { required: true, min: 1, max: L.caseTitle }),
    genre: text(raw, 'genre', 'case', { required: true, min: 1, max: L.genre }),
    language: text(raw, 'language', 'case', { required: true, min: 1, max: L.language }),
    source: text(raw, 'source', 'case', { required: true, min: 1, max: L.source }),
    license: text(raw, 'license', 'case', { required: false, max: L.license }),
    tags: textArray(raw, 'tags', 'case', { maxItems: L.templateTags, maxItem: L.tag }),
    text: body, textHash,
    analysis: raw.analysis === undefined || raw.analysis === null ? null : normalizeAnalysis(raw.analysis),
  }
}

// Compare examples by what the reader sees: canonical Unicode composition and
// whitespace runs (spaces, tabs, newlines, full-width spaces) collapsed to one
// space. Only the comparison uses this key; stored text keeps its original
// internal whitespace after the usual outer trim in text().
function microComparisonKey(value) {
  return value.normalize('NFC').replace(/\s+/gu, ' ').trim()
}

export function normalizeMicro(raw, id, { stored = false, draft = false } = {}) {
  assertAssetId(id)
  const persisted = stored || draft
  const contentKeys = ['title', 'genre', 'language', 'stages', 'before', 'after', 'reason', 'applicability', 'source', 'license', 'tags']
  onlyKeys(raw, persisted
    ? ['schemaVersion', 'kind', 'id', ...(stored ? ['version'] : []), ...contentKeys]
    : ['id', ...contentKeys], 'micro')
  if (raw.id !== undefined && raw.id !== id) throw invalid('micro.id', `必须与参数 id（${id}）一致`)
  if (persisted && (raw.schemaVersion !== 1 || raw.kind !== 'micro')) throw invalid('micro', '资产元数据无效')
  if (stored && (!Number.isInteger(raw.version) || raw.version < 1)) throw invalid('micro', '已发布资产元数据无效')
  const L = ASSET_LIMITS
  const before = text(raw, 'before', 'micro', { required: true, min: 1, max: L.microBefore })
  const after = text(raw, 'after', 'micro', { required: true, min: 1, max: L.microAfter })
  if (microComparisonKey(before) === microComparisonKey(after)) throw invalid('micro.after', '必须与 micro.before 不同（微调示例要展示实际改动；比较时忽略首尾/连续空白差异与 Unicode 组合形式）')
  let stages = ['polish']
  if (raw.stages !== undefined && raw.stages !== null) {
    if (!Array.isArray(raw.stages) || raw.stages.length < 1) throw invalid('micro.stages', `必须是非空数组，元素取自 ${MICRO_STAGES.join('、')}`)
    if (raw.stages.length > L.microStages) throw invalid('micro.stages', `最多 ${L.microStages} 项`)
    const seen = new Set()
    stages = raw.stages.map((s, i) => {
      if (typeof s !== 'string') throw invalid(`micro.stages[${i}]`, '必须是字符串')
      const v = s.trim()
      if (!MICRO_STAGES.includes(v)) throw invalid(`micro.stages[${i}]`, `必须是 ${MICRO_STAGES.join('、')} 之一`)
      if (seen.has(v)) throw invalid(`micro.stages[${i}]`, `不能重复：${v}`)
      seen.add(v)
      return v
    })
  }
  return {
    schemaVersion: 1, kind: 'micro', id,
    title: text(raw, 'title', 'micro', { required: true, min: 1, max: L.microTitle }),
    genre: text(raw, 'genre', 'micro', { required: true, min: 1, max: L.genre }),
    language: text(raw, 'language', 'micro', { required: true, min: 1, max: L.language }),
    stages,
    before, after,
    reason: text(raw, 'reason', 'micro', { required: true, min: 1, max: L.microReason }),
    applicability: text(raw, 'applicability', 'micro', { required: false, max: L.microApplicability }),
    source: text(raw, 'source', 'micro', { required: false, max: L.microSource }),
    license: text(raw, 'license', 'micro', { required: false, max: L.microLicense }),
    tags: textArray(raw, 'tags', 'micro', { maxItems: L.templateTags, maxItem: L.tag }),
  }
}

export function validateAsset(raw, kind, id, options = {}) {
  assertKind(kind)
  const normalizer = kind === 'template' ? normalizeTemplate : kind === 'case' ? normalizeCase : normalizeMicro
  if (!options.stored && !options.draft) return normalizer(raw, id, options)
  const { stored, draft, ...rest } = options
  if (draft) return normalizer(raw, id, { ...rest, draft: true })
  const normalized = normalizer(raw, id, { ...rest, stored: true })
  const expected = { ...normalized, version: raw.version }
  if (canonicalJson(expected) !== canonicalJson(raw)) throw invalid(kind, '已发布资产的规范化形式不一致')
  return normalized
}

// ---------------------------------------------------------------------------
// Registry and file layout
// ---------------------------------------------------------------------------
const inProcessLocks = new Map()

function emptyRegistry() { return { schemaVersion: 1, assets: Object.fromEntries(ASSET_KINDS.map((k) => [k, {}])) } }
function registryFile(root) { return path.join(root, 'registry.json') }
function draftsDir(root) { return path.join(root, 'drafts') }
function draftFile(root, kind, id) { return path.join(draftsDir(root), KIND_DIR[kind], `${id}.json`) }
function publishedFile(root, kind, id, version) { return path.join(root, KIND_DIR[kind], id, `v${version}.json`) }

function checkRegistry(raw) {
  if (!isPlainObject(raw) || raw.schemaVersion !== 1 || !isPlainObject(raw.assets)) throw new Error('注册表缺少 schemaVersion/assets')
  const extra = Object.keys(raw).filter((k) => !['schemaVersion', 'assets'].includes(k))
  if (extra.length) throw new Error(`注册表含未知字段：${extra.join(', ')}`)
  const unknownKinds = Object.keys(raw.assets).filter((k) => !ASSET_KINDS.includes(k))
  if (unknownKinds.length) throw new Error(`注册表含未知类别：${unknownKinds.join(', ')}`)
  const reg = emptyRegistry()
  for (const kind of ASSET_KINDS) {
    const bucket = raw.assets[kind] ?? {}
    if (!isPlainObject(bucket)) throw new Error(`注册表 assets.${kind} 必须是对象`)
    for (const [id, entry] of Object.entries(bucket)) {
      assertAssetId(id)
      if (!isPlainObject(entry) || !Array.isArray(entry.versions) || !entry.versions.length) throw new Error(`注册表条目 ${kind}:${id} 缺少版本历史`)
      let last = 0
      const seen = new Set()
      const versions = entry.versions.map((v) => {
        if (!isPlainObject(v) || !Number.isInteger(v.version) || v.version !== last + 1 || typeof v.hash !== 'string' || !/^[a-f0-9]{64}$/.test(v.hash) || typeof v.createdAt !== 'string' || typeof v.changeNote !== 'string') throw new Error(`注册表条目 ${kind}:${id} 的版本历史无效`)
        if (seen.has(v.hash)) throw new Error(`注册表条目 ${kind}:${id} 存在重复内容哈希`)
        seen.add(v.hash); last = v.version
        return { version: v.version, hash: v.hash, changeNote: v.changeNote, createdAt: v.createdAt }
      })
      reg.assets[kind][id] = { latestVersion: last, versions }
    }
  }
  return reg
}

async function loadRegistry(root, { forWrite = false } = {}) {
  const file = registryFile(root)
  let rawText
  try { rawText = await readFile(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { registry: emptyRegistry(), existed: false }
    throw assetError('ASSET_IO_ERROR', `无法读取资产库注册表：${error.message}`)
  }
  try { return { registry: checkRegistry(JSON.parse(rawText)), existed: true, rawText } } catch (error) {
    if (forWrite) throw assetError('ASSET_INTEGRITY_FAILED', `资产库注册表损坏：${error.message}`)
    throw assetError('ASSET_INTEGRITY_FAILED', `资产库注册表损坏：${error.message}`)
  }
}

async function saveRegistry(root, registry) {
  const clean = emptyRegistry()
  for (const kind of ASSET_KINDS) {
    for (const id of Object.keys(registry.assets[kind]).sort()) clean.assets[kind][id] = registry.assets[kind][id]
  }
  await ensureDir(root)
  await writeJsonAtomic(registryFile(root), clean)
}

export function draftHashOf(asset) { return sha256Stable(asset) }

async function readDraftFile(root, kind, id) {
  const file = draftFile(root, kind, id)
  let raw
  try { raw = await readFile(file, 'utf8') } catch (error) { if (error.code === 'ENOENT') return null; throw assetError('ASSET_IO_ERROR', `无法读取草稿：${error.message}`) }
  let parsed
  try { parsed = JSON.parse(raw) } catch { throw assetError('ASSET_INTEGRITY_FAILED', `草稿 ${kind}:${id} 不是有效 JSON`) }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.asset) || parsed.asset.kind !== kind || parsed.asset.id !== id) throw assetError('ASSET_INTEGRITY_FAILED', `草稿 ${kind}:${id} 结构损坏`)
  // Drafts are written in normalized form. Re-validate them on every read so a
  // hand-edited draft with a recomputed self-hash cannot smuggle an invalid asset
  // into the published library.
  let normalized
  try {
    normalized = validateAsset(parsed.asset, kind, id, { maxCaseChars: Infinity, draft: true })
  } catch (error) {
    throw assetError('ASSET_INTEGRITY_FAILED', `草稿 ${kind}:${id} 内容校验失败：${error.message}`)
  }
  if (canonicalJson(normalized) !== canonicalJson(parsed.asset)) throw assetError('ASSET_INTEGRITY_FAILED', `草稿 ${kind}:${id} 不是规范化形式`)
  const hash = draftHashOf(parsed.asset)
  if (parsed.draftHash !== hash) throw assetError('ASSET_INTEGRITY_FAILED', `草稿 ${kind}:${id} 哈希不一致，可能已被篡改`)
  return { asset: parsed.asset, draftHash: hash, updatedAt: parsed.updatedAt ?? '' }
}

async function readPublishedUnsafe(root, kind, id, version) {
  const file = publishedFile(root, kind, id, version)
  let raw
  try { raw = await readFile(file, 'utf8') } catch (error) { if (error.code === 'ENOENT') throw assetError('ASSET_INTEGRITY_FAILED', `资产 ${kind}:${id} v${version} 的发布文件缺失`); throw assetError('ASSET_IO_ERROR', `无法读取发布资产：${error.message}`) }
  let doc
  try { doc = JSON.parse(raw) } catch { throw assetError('ASSET_INTEGRITY_FAILED', `资产 ${kind}:${id} v${version} 不是有效 JSON`) }
  if (!isPlainObject(doc) || doc.schemaVersion !== 1 || doc.kind !== kind || doc.id !== id || doc.version !== version) throw assetError('ASSET_INTEGRITY_FAILED', `资产 ${kind}:${id} v${version} 元数据不匹配`)
  return { doc, hash: sha256Stable(doc) }
}

function lockPath(root) { return path.join(root, '.registry.lock') }
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function acquireFileLock(root, timeoutMs = 8000) {
  await ensureDir(root)
  const file = lockPath(root)
  const token = `${process.pid}-${randomBytes(4).toString('hex')}`
  const deadline = Date.now() + timeoutMs
  const isStale = async () => {
    try {
      const info = JSON.parse(await readFile(file, 'utf8'))
      // A live owner is never evicted by age alone. Malformed/truncated locks
      // are only considered stale after a short grace period.
      return Number.isInteger(info.pid) ? !pidAlive(info.pid) : Date.now() - (await stat(file)).mtimeMs > 4000
    } catch (error) {
      if (error?.code === 'ENOENT') return false
      try { return Date.now() - (await stat(file)).mtimeMs > 4000 } catch { return false }
    }
  }
  // Stale recovery is serialized through a second exclusive file. Without
  // this gate two waiters could both unlink the same dead lock and one could
  // remove the fresh lock created by the other, admitting both writers.
  const reclaimStale = async () => {
    const reapFile = `${file}.reap`
    for (;;) {
      let handle
      try {
        handle = await open(reapFile, 'wx')
        await handle.writeFile(JSON.stringify({ pid: process.pid, token }))
        await handle.close()
        break
      } catch (error) {
        await handle?.close().catch(() => undefined)
        if (error.code !== 'EEXIST') throw assetError('ASSET_IO_ERROR', `无法锁定资产库：${error.message}`)
        let reapStale = false
        try {
          const info = JSON.parse(await readFile(reapFile, 'utf8'))
          reapStale = Number.isInteger(info.pid) && !pidAlive(info.pid)
        } catch {
          try { reapStale = Date.now() - (await stat(reapFile)).mtimeMs > 4000 } catch { reapStale = false }
        }
        if (reapStale) { try { await unlink(reapFile) } catch { /* raced */ }; continue }
        if (Date.now() >= deadline) throw assetError('ASSET_IO_ERROR', '资产库正被占用，请稍后重试')
        await sleep(25 + Math.floor(Math.random() * 25))
      }
    }
    try {
      // Re-check ownership under the gate: only remove the lock if it is
      // still the stale one; a fresh owner may have appeared meanwhile.
      if (await isStale()) await unlink(file).catch((error) => { if (error.code !== 'ENOENT') throw error })
    } finally {
      try {
        const cur = JSON.parse(await readFile(reapFile, 'utf8'))
        if (cur.token === token) await unlink(reapFile)
      } catch { /* already gone */ }
    }
  }
  for (;;) {
    try {
      const fh = await open(file, 'wx')
      await fh.writeFile(JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() }))
      await fh.close()
      return async () => {
        try {
          const cur = JSON.parse(await readFile(file, 'utf8'))
          if (cur.token === token) await unlink(file)
        } catch { /* lock already gone or replaced */ }
      }
    } catch (error) {
      if (error.code !== 'EEXIST') throw assetError('ASSET_IO_ERROR', `无法锁定资产库：${error.message}`)
      if (await isStale()) { await reclaimStale(); continue }
      if (Date.now() >= deadline) throw assetError('ASSET_IO_ERROR', '资产库正被占用，请稍后重试')
      await sleep(25 + Math.floor(Math.random() * 25))
    }
  }
}

// Serialize writers in this process, then take an inter-process lock file.
export async function withLibraryLock(root, fn) {
  const key = path.resolve(root)
  const previous = inProcessLocks.get(key) ?? Promise.resolve()
  let releaseQueue
  const current = new Promise((resolve) => { releaseQueue = resolve })
  const tail = previous.then(() => current)
  inProcessLocks.set(key, tail)
  await previous
  let releaseFile = null
  try {
    releaseFile = await acquireFileLock(key)
    await ensureDir(key)
    await appendJsonl(path.join(key, 'journal.jsonl'), { at: new Date().toISOString(), action: 'lock_acquired', pid: process.pid })
    return await fn()
  } finally {
    if (releaseFile) await releaseFile()
    releaseQueue()
    if (inProcessLocks.get(key) === tail) inProcessLocks.delete(key)
  }
}

async function appendAssetLog(root, entry) {
  await appendJsonl(path.join(root, 'journal.jsonl'), { at: new Date().toISOString(), ...entry }).catch(() => undefined)
}

// ---------------------------------------------------------------------------
// Public store operations
// ---------------------------------------------------------------------------
export async function writeAssetDraft({ root, kind, id, content, expectedDraftHash, maxCaseChars }) {
  assertKind(kind); assertAssetId(id)
  if (!isPlainObject(content)) throw assetError('ASSET_INVALID_INPUT', 'content 必须是对象')
  if (expectedDraftHash !== undefined && expectedDraftHash !== null && (typeof expectedDraftHash !== 'string' || !expectedDraftHash)) throw assetError('ASSET_INVALID_INPUT', 'expectedDraftHash 必须是非空字符串')
  // Case without analysis may arrive with analysis:null; normalize validates first, then the tool fills it before calling again.
  const normalized = validateAsset(content, kind, id, { maxCaseChars })
  if (kind === 'case' && !normalized.analysis) throw assetError('ASSET_INVALID_INPUT', '案例草稿必须包含已校验的 analysis；pw_asset_write 省略 analysis 时会自动调用离线分析子代理')
  return withLibraryLock(root, async () => {
    const existing = await readDraftFile(root, kind, id)
    if (existing && existing.draftHash !== expectedDraftHash) throw assetError('ASSET_DRAFT_CONFLICT', `草稿 ${kind}:${id} 已存在且哈希不同；请先读取最新草稿并带上 expectedDraftHash`, { expectedDraftHash: existing.draftHash })
    if (!existing && expectedDraftHash) throw assetError('ASSET_DRAFT_CONFLICT', `草稿 ${kind}:${id} 已不存在（可能已发布）；撰写新版本草稿时请不要传 expectedDraftHash`, { expectedDraftHash })
    const draftHash = draftHashOf(normalized)
    const updatedAt = new Date().toISOString()
    await writeJsonAtomic(draftFile(root, kind, id), { asset: normalized, draftHash, updatedAt })
    await appendAssetLog(root, { action: 'draft_write', kind, id, draftHash })
    return { scopeRoot: root, kind, id, draftHash, updatedAt, asset: normalized }
  })
}

export async function getAssetDraft({ root, kind, id }) {
  assertKind(kind); assertAssetId(id)
  return readDraftFile(root, kind, id)
}

export async function registerAssetDraft({ root, kind, id, expectedDraftHash }) {
  assertKind(kind); assertAssetId(id)
  if (typeof expectedDraftHash !== 'string' || !expectedDraftHash) throw assetError('ASSET_INVALID_INPUT', 'expectedDraftHash 必填；请使用 pw_asset_write 返回的 draftHash')
  return withLibraryLock(root, async () => {
    const draft = await readDraftFile(root, kind, id)
    if (!draft) throw assetError('ASSET_DRAFT_NOT_FOUND', `未找到草稿 ${kind}:${id}`)
    if (draft.draftHash !== expectedDraftHash) throw assetError('ASSET_DRAFT_CONFLICT', `草稿 ${kind}:${id} 已变化，expectedDraftHash 与当前草稿不一致`, { expectedDraftHash: draft.draftHash })
    const { registry } = await loadRegistry(root, { forWrite: true })
    if (registry.assets[kind][id]) throw assetError('ASSET_ALREADY_REGISTERED', `资产 ${kind}:${id} 已注册（最新 v${registry.assets[kind][id].latestVersion}）；修改请使用 pw_asset_update`)
    if (kind === 'case' && !draft.asset.analysis) throw assetError('ASSET_INVALID_INPUT', '案例草稿缺少 analysis；请先通过 pw_asset_write 重新撰写（可自动分析）或 CLI 补充 analysis')
    const target = publishedFile(root, kind, id, 1)
    if (existsSync(target)) throw assetError('ASSET_INTEGRITY_FAILED', `目标发布文件已存在但未登记：${kind}:${id} v1，请检查资产库完整性`)
    const createdAt = new Date().toISOString()
    const doc = { ...draft.asset, version: 1 }
    const hash = sha256Stable(doc)
    await ensureDir(path.dirname(target))
    await writeJsonAtomic(target, doc)
    try {
      registry.assets[kind][id] = { latestVersion: 1, versions: [{ version: 1, hash, changeNote: '首次注册', createdAt }] }
      await saveRegistry(root, registry)
    } catch (error) {
      await unlink(target).catch(() => undefined)
      throw error instanceof WorkflowError ? error : assetError('ASSET_IO_ERROR', `写入注册表失败，已回滚：${error.message}`)
    }
    await unlink(draftFile(root, kind, id)).catch(() => undefined)
    await appendAssetLog(root, { action: 'register', kind, id, version: 1, hash })
    return { kind, id, version: 1, hash, createdAt, changeNote: '首次注册' }
  })
}

export async function updateAssetFromDraft({ root, kind, id, expectedVersion, changeNote, expectedDraftHash }) {
  assertKind(kind); assertAssetId(id)
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) throw assetError('ASSET_INVALID_INPUT', 'expectedVersion 必须是正整数（当前最新版本号；首次注册请用 pw_asset_register）')
  if (typeof changeNote !== 'string' || !changeNote.trim() || changeNote.trim().length > ASSET_LIMITS.changeNote) throw assetError('ASSET_INVALID_INPUT', `changeNote 必填，1–${ASSET_LIMITS.changeNote} 字符`)
  if (typeof expectedDraftHash !== 'string' || !expectedDraftHash) throw assetError('ASSET_INVALID_INPUT', 'expectedDraftHash 必填；请使用 pw_asset_write 返回的 draftHash')
  return withLibraryLock(root, async () => {
    const { registry } = await loadRegistry(root, { forWrite: true })
    const entry = registry.assets[kind][id]
    if (!entry) throw assetError('ASSET_NOT_FOUND', `资产 ${kind}:${id} 尚未注册；首次收录请使用 pw_asset_register`)
    if (entry.latestVersion !== expectedVersion) throw assetError('ASSET_VERSION_CONFLICT', `版本冲突：${kind}:${id} 当前最新为 v${entry.latestVersion}，不是 v${expectedVersion}`, { latestVersion: entry.latestVersion, expectedVersion })
    const draft = await readDraftFile(root, kind, id)
    if (!draft) throw assetError('ASSET_DRAFT_NOT_FOUND', `未找到草稿 ${kind}:${id}；修改资产请先用 pw_asset_write 撰写新版本`)
    if (draft.draftHash !== expectedDraftHash) throw assetError('ASSET_DRAFT_CONFLICT', `草稿 ${kind}:${id} 已变化，expectedDraftHash 与当前草稿不一致`, { expectedDraftHash: draft.draftHash })
    // Verify the existing chain before appending so a corrupted library is not extended.
    for (const v of entry.versions) {
      const file = await readPublishedUnsafe(root, kind, id, v.version)
      if (file.hash !== v.hash) throw assetError('ASSET_INTEGRITY_FAILED', `资产 ${kind}:${id} v${v.version} 哈希与注册表不一致，拒绝继续修改`)
    }
    const next = entry.latestVersion + 1
    const target = publishedFile(root, kind, id, next)
    if (existsSync(target)) throw assetError('ASSET_INTEGRITY_FAILED', `发布文件 v${next} 已存在但未登记，拒绝覆盖`)
    const createdAt = new Date().toISOString()
    const doc = { ...draft.asset, version: next }
    const hash = sha256Stable(doc)
    const note = changeNote.trim()
    await ensureDir(path.dirname(target))
    await writeJsonAtomic(target, doc)
    const previous = structuredClone(entry)
    try {
      entry.latestVersion = next
      entry.versions.push({ version: next, hash, changeNote: note, createdAt })
      await saveRegistry(root, registry)
    } catch (error) {
      await unlink(target).catch(() => undefined)
      // Registry was replaced atomically; restore the previous entry in case save failed midway.
      try { registry.assets[kind][id] = previous; await saveRegistry(root, registry) } catch { /* original file is intact if atomic write failed */ }
      throw error instanceof WorkflowError ? error : assetError('ASSET_IO_ERROR', `写入注册表失败，已回滚：${error.message}`)
    }
    await unlink(draftFile(root, kind, id)).catch(() => undefined)
    await appendAssetLog(root, { action: 'update', kind, id, version: next, hash, changeNote: note })
    return { kind, id, version: next, hash, createdAt, changeNote: note }
  })
}

export async function getPublishedAsset({ root, kind, id, version }) {
  assertKind(kind); assertAssetId(id)
  const { registry } = await loadRegistry(root)
  const entry = registry.assets[kind][id]
  if (!entry) throw assetError('ASSET_NOT_FOUND', `资产 ${kind}:${id} 未注册`)
  let v = version
  if (v === undefined || v === null) v = entry.latestVersion
  if (!Number.isInteger(v) || v < 1) throw assetError('ASSET_INVALID_INPUT', 'version 必须是正整数')
  const meta = entry.versions.find((x) => x.version === v)
  if (!meta) throw assetError('ASSET_NOT_FOUND', `资产 ${kind}:${id} 没有版本 v${v}（最新 v${entry.latestVersion}）`, { latestVersion: entry.latestVersion })
  const file = await readPublishedUnsafe(root, kind, id, v)
  if (file.hash !== meta.hash) throw assetError('ASSET_INTEGRITY_FAILED', `资产 ${kind}:${id} v${v} 哈希与注册表不一致，文件可能被篡改`)
  let normalized
  try { normalized = validateAsset(file.doc, kind, id, { maxCaseChars: Infinity, stored: true }) } catch (error) { throw assetError('ASSET_INTEGRITY_FAILED', `资产 ${kind}:${id} v${v} 内容校验失败：${error.message}`) }
  if (kind === 'case' && sha256Text(normalized.text) !== normalized.textHash) throw assetError('ASSET_INTEGRITY_FAILED', `资产 case:${id} v${v} 原文哈希不一致`)
  return { doc: file.doc, hash: file.hash, meta, latestVersion: entry.latestVersion }
}

export async function listLibrary({ scope, root }) {
  assertScope(scope)
  let reg
  try { reg = (await loadRegistry(root)).registry } catch (error) {
    if (error instanceof WorkflowError) return { scope, root, integrity: 'failed', error: error.message, assets: [], drafts: [] }
    throw error
  }
  const assets = []
  for (const kind of ASSET_KINDS) {
    for (const id of Object.keys(reg.assets[kind]).sort()) {
      const entry = reg.assets[kind][id]
      let integrity = 'ok'
      let integrityError
      try {
        for (const v of entry.versions) {
          const file = await readPublishedUnsafe(root, kind, id, v.version)
          if (file.hash !== v.hash) throw assetError('ASSET_INTEGRITY_FAILED', `v${v.version} 哈希与注册表不一致`)
        }
      } catch (error) { integrity = 'failed'; integrityError = error.message }
      const doc = integrity === 'ok' ? (await readPublishedUnsafe(root, kind, id, entry.latestVersion)).doc : undefined
      const summary = !doc ? {} : kind === 'template'
        ? { title: doc.title, name: doc.name, genre: doc.genre, language: doc.language, tags: doc.tags ?? [], unitCount: doc.units.length }
        : kind === 'case'
          ? { title: doc.title, name: undefined, genre: doc.genre, language: doc.language, tags: doc.tags ?? [], source: doc.source, license: doc.license, textHash: doc.textHash, chars: doc.text.length }
          : { title: doc.title, name: undefined, genre: doc.genre, language: doc.language, tags: doc.tags ?? [], stages: [...doc.stages], beforeChars: doc.before.length, afterChars: doc.after.length, source: doc.source, license: doc.license }
      assets.push({
        scope, kind, id, latestVersion: entry.latestVersion,
        versions: entry.versions.map((v) => ({ ...v })),
        ...summary,
        integrity, ...(integrityError ? { integrityError } : {}),
      })
    }
  }
  const drafts = []
  for (const kind of ASSET_KINDS) {
    let names = []
    try { names = (await readdir(path.join(draftsDir(root), KIND_DIR[kind]))).filter((n) => n.endsWith('.json')).sort() } catch (error) { if (error.code !== 'ENOENT') throw assetError('ASSET_IO_ERROR', `无法读取草稿目录：${error.message}`) }
    for (const name of names) {
      const id = name.slice(0, -5)
      if (!ASSET_ID_RE.test(id)) continue
      try {
        const draft = await readDraftFile(root, kind, id)
        if (draft) drafts.push({ scope, kind, id, draftHash: draft.draftHash, updatedAt: draft.updatedAt, registered: Boolean(reg.assets[kind][id]) })
      } catch (error) { drafts.push({ scope, kind, id, draftHash: null, text: null, integrity: 'failed', error: error.message }) }
    }
  }
  for (const a of assets) if (typeof a.name !== 'string') delete a.name
  return { scope, root, integrity: 'ok', assets, drafts }
}

export async function listAllLibraries({ cwd, stateDir, config }) {
  return { libraries: [
    await listLibrary({ scope: 'local', root: libraryRoot('local', { cwd, stateDir, config }) }),
    await listLibrary({ scope: 'global', root: libraryRoot('global', { cwd, stateDir, config }) }),
  ] }
}

export function parseAssetRef(input) {
  if (typeof input !== 'string' || !input.trim()) throw assetError('ASSET_INVALID_INPUT', '资产引用必须是非空字符串（scope:id@version，scope 可省略）')
  const raw = input.trim()
  const m = /^(?:(local|global):)?([a-z0-9][a-z0-9-]{1,62})(?:@v?([1-9][0-9]{0,5}))?$/.exec(raw)
  if (!m) throw assetError('ASSET_INVALID_INPUT', `资产引用格式无效：${raw}（应为 scope:id@version，例如 local:analysis-template@1 或 global:op-ed-style）`)
  return { raw, scope: m[1] ?? null, id: m[2], version: m[3] ? Number(m[3]) : null }
}

export async function resolveAssetRef({ input, kind, cwd, stateDir, config }) {
  assertKind(kind)
  const parsed = parseAssetRef(input)
  const roots = { local: libraryRoot('local', { cwd, stateDir, config }), global: libraryRoot('global', { cwd, stateDir, config }) }
  let scope = parsed.scope
  if (!scope) {
      const candidates = []
      const wrongKindScopes = []
      const wrongKinds = new Set()
      for (const s of ASSET_SCOPES) {
        try {
          const { registry } = await loadRegistry(roots[s])
          if (registry.assets[kind][parsed.id]) candidates.push(s)
          else {
            const other = ASSET_KINDS.find((k) => k !== kind && registry.assets[k][parsed.id])
            if (other) { wrongKindScopes.push(s); wrongKinds.add(other) }
          }
        } catch (error) { if (error instanceof WorkflowError && error.code === 'ASSET_INTEGRITY_FAILED') candidates.push(s); else throw error }
      }
      if (!candidates.length) {
        if (wrongKindScopes.length) throw assetError('ASSET_NOT_FOUND', `${parsed.id} 不是 ${kind}，而是 ${[...wrongKinds].join('、')}（存在于 ${wrongKindScopes.join('、')}）；请检查 kind`)
        throw assetError('ASSET_NOT_FOUND', `未找到 ${kind}:${parsed.id}（local 与 global 均未注册）`)
      }
    if (candidates.length > 1) throw assetError('ASSET_AMBIGUOUS', `资产 ${parsed.id} 同时存在于 local 与 global；请显式写为 local:${parsed.id} 或 global:${parsed.id}`)
    scope = candidates[0]
  }
  const root = roots[scope]
  const { registry } = await loadRegistry(root)
  if (!registry.assets[kind][parsed.id]) {
    const other = ASSET_KINDS.find((k) => k !== kind && registry.assets[k][parsed.id])
    if (other) throw assetError('ASSET_NOT_FOUND', `${scope}:${parsed.id} 是 ${other} 而不是 ${kind}`)
    throw assetError('ASSET_NOT_FOUND', `${scope} 资产库中未注册 ${kind}:${parsed.id}`)
  }
  const result = await getPublishedAsset({ root, kind, id: parsed.id, version: parsed.version })
  return {
    ref: `${scope}:${parsed.id}@${result.doc.version}`, scope, kind, id: parsed.id,
    version: result.doc.version, latestVersion: result.latestVersion, hash: result.hash,
    asset: result.doc, root,
  }
}

// ---------------------------------------------------------------------------
// Deterministic .pwpack.tgz (ustar + gzip, no third-party dependencies)
// ---------------------------------------------------------------------------
const MAX_PACK_BYTES = 16 * 1024 * 1024
const MAX_PACK_RAW = 64 * 1024 * 1024
const MAX_PACK_ENTRIES = 5000
const MAX_PACK_FILE = 8 * 1024 * 1024

function packError(code, message, details) { return assetError(code, message, details) }

function octal(value, width) {
  const s = value.toString(8)
  if (s.length > width - 1) throw packError('PACK_INVALID', 'tar 字段超出上限')
  return s.padStart(width - 1, '0') + '\0'
}

export function createTar(entries) {
  const chunks = []
  for (const { name, data } of entries) {
    if (Buffer.byteLength(name) > 100) throw packError('PACK_INVALID', `tar 条目名过长：${name}`)
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')
    const header = Buffer.alloc(512, 0)
    header.write(name, 0, 100, 'utf8')
    header.write('0000644\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(octal(buf.length, 12), 124, 12, 'ascii')
    header.write('00000000000\0', 136, 12, 'ascii')
    header.fill(0x20, 148, 156)
    header.write('0', 156, 1, 'ascii')
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let sum = 0
    for (const b of header) sum += b
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
    chunks.push(header, buf)
    const pad = (512 - (buf.length % 512)) % 512
    if (pad) chunks.push(Buffer.alloc(pad, 0))
  }
  chunks.push(Buffer.alloc(1024, 0))
  return Buffer.concat(chunks)
}

export function readTar(raw) {
  if (!Buffer.isBuffer(raw) || raw.length < 1536 || raw.length % 512 !== 0) throw packError('PACK_INVALID', 'tar 结构长度无效')
  const entries = []
  let offset = 0
  let ended = false
  while (offset < raw.length) {
    const header = raw.subarray(offset, offset + 512)
    if (header.every((b) => b === 0)) {
      ended = true
      offset += 512
      // Standard archives end with at least two zero blocks; only zero padding may follow.
      if (offset > raw.length || !raw.subarray(offset).every((b) => b === 0)) throw packError('PACK_INVALID', 'tar 结束块之后存在多余数据')
      break
    }
    if (entries.length >= MAX_PACK_ENTRIES) throw packError('PACK_INVALID', '包内条目过多')
    let sum = 0
    for (let i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 0x20 : header[i]
    const declared = header.subarray(148, 156).toString('ascii').replace(/\0.*$/, '').trim()
    if (!/^[0-7]+$/.test(declared) || parseInt(declared, 8) !== sum) throw packError('PACK_INVALID', 'tar 头部校验和无效')
    if (header.subarray(257, 262).toString('ascii') !== 'ustar') throw packError('PACK_INVALID', '仅支持 ustar 格式')
    const type = header.subarray(156, 157).toString('ascii')
    if (type !== '0' && type !== '\0') throw packError('PACK_INVALID', '包内只允许普通文件')
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const mode = header.subarray(100, 108).toString('ascii').replace(/\0.*$/, '').trim()
    if (!/^[0-7]+$/.test(mode) || parseInt(mode, 8) !== 0o644) throw packError('PACK_INVALID', `包内文件权限异常：${name}`)
    const sizeStr = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim()
    if (!/^[0-7]+$/.test(sizeStr)) throw packError('PACK_INVALID', `tar 文件大小无效：${name}`)
    const size = parseInt(sizeStr, 8)
    if (!safePackPath(name)) throw packError('PACK_INVALID', `包内路径不安全：${name}`)
    if (size > MAX_PACK_FILE) throw packError('PACK_INVALID', `包内单文件过大：${name}`)
    const start = offset + 512
    if (start + size > raw.length) throw packError('PACK_INVALID', `tar 文件数据截断：${name}`)
    const data = raw.subarray(start, start + size)
    entries.push({ name, data: Buffer.from(data) })
    offset = start + Math.ceil(size / 512) * 512
    if (offset > raw.length) throw packError('PACK_INVALID', `tar 填充截断：${name}`)
  }
  if (!ended) throw packError('PACK_INVALID', 'tar 缺少结束块')
  return entries
}

function safePackPath(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 200 && !name.startsWith('/') && !name.includes('\\') && !name.includes('\0') && !/[\x00-\x1f]/.test(name) && name.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..')
}

function packAssetPath(kind, id, version) { return `${KIND_DIR[kind]}/${id}/v${version}.json` }

function validatePackName(name) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) throw packError('PACK_INVALID', '包名必须是 1–63 位小写字母、数字或连字符，且以字母或数字开头')
  return name
}
function validatePackVersion(version) {
  if (typeof version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/.test(version)) throw packError('PACK_INVALID', '包版本必须是 1–40 位字母、数字或 .+- 组成')
  return version
}

function parseSelectors(ids) {
  if (ids === undefined || ids === null) return null
  const example = ASSET_KINDS.map((k) => `${k}:id`).join(' 或 ')
  if (!Array.isArray(ids)) throw packError('ASSET_INVALID_INPUT', `ids 必须是字符串数组，元素形如 ${example}`)
  const out = []
  const seen = new Set()
  for (const raw of ids) {
    if (typeof raw !== 'string') throw packError('ASSET_INVALID_INPUT', 'ids 元素必须是字符串')
    const m = new RegExp(`^(?:(${ASSET_KINDS.join('|')}):)?([a-z0-9][a-z0-9-]{1,62})$`).exec(raw.trim())
    if (!m) throw packError('ASSET_INVALID_INPUT', `资产选择器无效：${raw}（应为 ${ASSET_KINDS.map((k) => `${k}:<id>`).join(' 或 ')}）`)
    const key = m[1] ? `${m[1]}:${m[2]}` : m[2]
    if (!seen.has(key)) { seen.add(key); out.push({ kind: m[1] ?? null, id: m[2] }) }
  }
  return out.length ? out : null
}

export async function createPackBuffer({ cwd, stateDir, config, scope, name, version, ids }) {
  assertScope(scope)
  validatePackName(name)
  validatePackVersion(version)
  const root = libraryRoot(scope, { cwd, stateDir, config })
  const { registry } = await loadRegistry(root)
  const selectors = parseSelectors(ids)
  const selected = []
  const chosen = new Set()
  const choose = (kind, id) => {
    const key = `${kind}:${id}`
    if (!chosen.has(key)) { chosen.add(key); selected.push({ kind, id }) }
  }
  if (selectors) {
    for (const sel of selectors) {
      if (sel.kind) {
        if (!registry.assets[sel.kind][sel.id]) throw assetError('ASSET_NOT_FOUND', `${scope} 资产库中未找到 ${sel.kind}:${sel.id}`)
        choose(sel.kind, sel.id)
      } else {
        const kinds = ASSET_KINDS.filter((k) => registry.assets[k][sel.id])
        if (!kinds.length) throw assetError('ASSET_NOT_FOUND', `${scope} 资产库中未找到 ${sel.id}`)
        if (kinds.length > 1) throw assetError('ASSET_AMBIGUOUS', `${sel.id} 同时命名了 ${kinds.join('、')}；请使用 ${kinds.map((k) => `${k}:${sel.id}`).join(' 或 ')}`)
        choose(kinds[0], sel.id)
      }
    }
  } else {
    for (const kind of ASSET_KINDS) for (const id of Object.keys(registry.assets[kind]).sort()) selected.push({ kind, id })
  }
  if (!selected.length) throw assetError('ASSET_NOT_FOUND', `${scope} 资产库为空，没有可打包的已注册资产`)
  selected.sort((a, b) => (a.kind === b.kind ? a.id.localeCompare(b.id) : ASSET_KINDS.indexOf(a.kind) - ASSET_KINDS.indexOf(b.kind)))
  const manifestAssets = []
  const files = []
  for (const { kind, id } of selected) {
    const entry = registry.assets[kind][id]
    const versions = []
    for (const meta of entry.versions) {
      const file = await readPublishedUnsafe(root, kind, id, meta.version)
      if (file.hash !== meta.hash) throw assetError('ASSET_INTEGRITY_FAILED', `资产 ${kind}:${id} v${meta.version} 哈希与注册表不一致，拒绝打包`)
      const canonical = `${canonicalJson(file.doc)}\n`
      versions.push({ version: meta.version, hash: meta.hash, changeNote: meta.changeNote, createdAt: meta.createdAt })
      files.push({ name: packAssetPath(kind, id, meta.version), data: canonical })
    }
    manifestAssets.push({ kind, id, versions })
  }
  const manifest = { format: PACK_FORMAT, name, version, assets: manifestAssets }
  const entries = [{ name: 'manifest.json', data: `${canonicalJson(manifest)}\n` }, ...files]
  entries.sort((a, b) => (a.name === b.name ? 0 : a.name < b.name ? -1 : 1))
  const tar = createTar(entries)
  const { gzipSync } = await import('node:zlib')
  const gz = gzipSync(tar, { level: 9 })
  if (gz.length > MAX_PACK_BYTES) throw packError('PACK_INVALID', '生成的资产包超过大小上限')
  return { buffer: gz, manifest, bytes: gz.length }
}

// Resolve a workspace-relative file path and enforce the boundary after
// following every existing symlink/junction component. The returned path is
// the real (canonical) target so callers never write through a link that
// points outside the workspace.
export async function resolveWorkspaceFilePath(cwd, file) {
  if (typeof file !== 'string' || !file.trim()) throw assetError('ASSET_INVALID_INPUT', '路径必填（工作区内相对路径）')
  const rel = file.trim().replace(/\\/g, '/')
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.includes('\0')) throw assetError('ASSET_INVALID_INPUT', '路径必须是工作区内的相对路径')
  const workspace = path.resolve(cwd)
  const lexical = path.resolve(workspace, rel)
  if (!isInside(workspace, lexical) || lexical === workspace) throw assetError('ASSET_INVALID_INPUT', '路径必须位于工作区内')
  let realWorkspace
  try { realWorkspace = await realpath(workspace) } catch (error) { throw assetError('ASSET_IO_ERROR', `无法解析工作区路径：${error.message}`) }
  let probe = lexical
  for (;;) {
    try {
      const realProbe = await realpath(probe)
      const candidate = path.resolve(realProbe, path.relative(probe, lexical))
      if (!isInside(realWorkspace, candidate) || candidate === realWorkspace) throw assetError('ASSET_INVALID_INPUT', '路径必须位于工作区内（不能经符号链接/junction 指向工作区外）')
      return candidate
    } catch (error) {
      if (error instanceof WorkflowError) throw error
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw assetError('ASSET_IO_ERROR', `无法解析路径：${error.message}`)
      const parent = path.dirname(probe)
      if (parent === probe) throw assetError('ASSET_INVALID_INPUT', '路径必须位于工作区内')
      probe = parent
    }
  }
}

export async function writePackFile({ cwd, stateDir, config, scope, name = 'assets', version = '1.0.0', ids, out }) {
  const { buffer, manifest, bytes } = await createPackBuffer({ cwd, stateDir, config, scope, name, version, ids })
  const workspace = path.resolve(cwd)
  let target
  if (out === undefined || out === null || out === '') target = await resolveWorkspaceFilePath(workspace, `${stateDir}/packages/${name}.pwpack.tgz`)
  else {
    if (typeof out !== 'string' || !out.trim()) throw packError('ASSET_INVALID_INPUT', 'out 必须是工作区内的相对路径')
    try { target = await resolveWorkspaceFilePath(workspace, out) } catch (error) { throw packError('ASSET_INVALID_INPUT', `out ${error.message}`) }
  }
  await ensureDir(path.dirname(target))
  const tmp = `${target}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  await writeFile(tmp, buffer, { flag: 'wx' })
  await rename(tmp, target).catch(async (error) => { await unlink(tmp).catch(() => undefined); throw assetError('ASSET_IO_ERROR', `写入资产包失败：${error.message}`) })
  return { ok: true, scope, manifest, bytes, entries: manifest.assets.reduce((s, a) => s + a.versions.length, 0), path: toPosix(path.relative(workspace, target)) }
}

export async function readPackFile(file) {
  let buffer
  try {
    const info = await stat(file)
    if (!info.isFile()) throw packError('PACK_INVALID', '资产包不是普通文件')
    if (info.size > MAX_PACK_BYTES) throw packError('PACK_INVALID', '资产包超过大小上限')
    buffer = await readFile(file)
  } catch (error) {
    if (error instanceof WorkflowError) throw error
    if (error.code === 'ENOENT') throw packError('PACK_NOT_FOUND', `找不到资产包：${file}`)
    throw assetError('ASSET_IO_ERROR', `读取资产包失败：${error.message}`)
  }
  return buffer
}

export async function verifyPackBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) throw packError('PACK_INVALID', '资产包必须是二进制 Buffer')
  if (!buffer.length) throw packError('PACK_INVALID', '资产包为空')
  if (buffer.length > MAX_PACK_BYTES) throw packError('PACK_INVALID', '资产包超过大小上限')
  if (buffer[0] !== 0x1f || buffer[1] !== 0x8b) throw packError('PACK_INVALID', '不是 gzip 压缩的 .pwpack.tgz')
  let raw
  try {
    const { gunzipSync } = await import('node:zlib')
    raw = gunzipSync(buffer, { maxOutputLength: MAX_PACK_RAW + 1 })
  } catch (error) { throw packError('PACK_INTEGRITY_FAILED', `gzip 解压失败：${error.message}`) }
  if (raw.length > MAX_PACK_RAW) throw packError('PACK_INVALID', '解压后超过包大小上限')
  const entries = readTar(raw)
  const names = new Set()
  let totalBytes = 0
  for (const e of entries) {
    if (names.has(e.name)) throw packError('PACK_INVALID', `包内存在重复条目：${e.name}`)
    names.add(e.name)
    totalBytes += e.data.length
    if (totalBytes > MAX_PACK_RAW) throw packError('PACK_INVALID', '包内文件总大小超过上限')
  }
  const manifestEntry = entries.find((e) => e.name === 'manifest.json')
  if (!manifestEntry) throw packError('PACK_INVALID', '包内缺少 manifest.json')
  let manifest
  try { manifest = JSON.parse(manifestEntry.data.toString('utf8')) } catch { throw packError('PACK_INVALID', 'manifest.json 不是有效 JSON') }
  if (!isPlainObject(manifest)) throw packError('PACK_INVALID', 'manifest 必须是对象')
  const unknown = Object.keys(manifest).filter((k) => !['format', 'name', 'version', 'assets'].includes(k))
  if (unknown.length) throw packError('PACK_INVALID', `manifest 含未知字段：${unknown.join(', ')}`)
  if (manifest.format !== PACK_FORMAT) throw packError('PACK_INVALID', `不支持的资产包格式：${String(manifest.format)}（需要 ${PACK_FORMAT}）`)
  try { validatePackName(manifest.name); validatePackVersion(manifest.version) } catch (error) { throw packError('PACK_INVALID', `manifest 元数据无效：${error.message}`) }
  if (!Array.isArray(manifest.assets) || !manifest.assets.length) throw packError('PACK_INVALID', 'manifest.assets 必须是非空数组')
  const expected = new Map([['manifest.json', manifestEntry.data]])
  const assets = []
  const seenKeys = new Set()
  for (let i = 0; i < manifest.assets.length; i++) {
    const a = manifest.assets[i]
    const label = `manifest.assets[${i}]`
    if (!isPlainObject(a)) throw packError('PACK_INVALID', `${label} 必须是对象`)
    const extra = Object.keys(a).filter((k) => !['kind', 'id', 'versions'].includes(k))
    if (extra.length) throw packError('PACK_INVALID', `${label} 含未知字段：${extra.join(', ')}`)
    if (!ASSET_KINDS.includes(a.kind)) throw packError('PACK_INVALID', `${label}.kind 无效`)
    if (typeof a.id !== 'string' || !ASSET_ID_RE.test(a.id)) throw packError('PACK_INVALID', `${label}.id 无效`)
    const key = `${a.kind}:${a.id}`
    if (seenKeys.has(key)) throw packError('PACK_INVALID', `manifest 重复资产：${key}`)
    seenKeys.add(key)
    if (!Array.isArray(a.versions) || !a.versions.length) throw packError('PACK_INVALID', `${key} 缺少版本`)
    for (let j = 0; j < a.versions.length; j++) {
      const v = a.versions[j]
      const vl = `${key} versions[${j}]`
      if (!isPlainObject(v)) throw packError('PACK_INVALID', `${vl} 必须是对象`)
      const ve = Object.keys(v).filter((k) => !['version', 'hash', 'changeNote', 'createdAt'].includes(k))
      if (ve.length) throw packError('PACK_INVALID', `${vl} 含未知字段：${ve.join(', ')}`)
      if (v.version !== j + 1) throw packError('PACK_INVALID', `${key} 的版本必须从 1 开始连续递增`)
      if (typeof v.hash !== 'string' || !/^[a-f0-9]{64}$/.test(v.hash)) throw packError('PACK_INVALID', `${key} v${v.version} 哈希格式无效`)
      if (typeof v.changeNote !== 'string' || typeof v.createdAt !== 'string' || !Number.isFinite(Date.parse(v.createdAt))) throw packError('PACK_INVALID', `${key} v${v.version} 元数据无效`)
      if (a.versions.slice(0, j).some((prev) => prev.hash === v.hash)) throw packError('PACK_INVALID', `${key} 存在重复内容哈希`)
      expected.set(packAssetPath(a.kind, a.id, v.version), null)
    }
    assets.push({ kind: a.kind, id: a.id, versions: a.versions.map((v) => ({ ...v })) })
  }
  for (const name of names) if (!expected.has(name)) throw packError('PACK_INVALID', `包内存在未登记的多余文件：${name}`)
  if (expected.size !== names.size) throw packError('PACK_INTEGRITY_FAILED', '包内缺少 manifest 登记的文件')
  const files = new Map()
  for (const a of assets) {
    for (const v of a.versions) {
      const name = packAssetPath(a.kind, a.id, v.version)
      const entry = entries.find((e) => e.name === name)
      if (!entry) throw packError('PACK_INTEGRITY_FAILED', `包内缺少文件：${name}`)
      let doc
      try { doc = JSON.parse(entry.data.toString('utf8')) } catch { throw packError('PACK_INTEGRITY_FAILED', `${name} 不是有效 JSON`) }
      if (!isPlainObject(doc) || doc.schemaVersion !== 1 || doc.kind !== a.kind || doc.id !== a.id || doc.version !== v.version) throw packError('PACK_INTEGRITY_FAILED', `${name} 的资产元数据与 manifest 不一致`)
      const hash = sha256Stable(doc)
      if (hash !== v.hash) throw packError('PACK_INTEGRITY_FAILED', `${name} 内容哈希与 manifest 不一致`)
      try {
        const normalized = validateAsset(doc, a.kind, a.id, { maxCaseChars: Infinity, stored: true })
        if (a.kind === 'case' && sha256Text(normalized.text) !== normalized.textHash) throw new Error('原文哈希不一致')
      } catch (error) { throw packError('PACK_INTEGRITY_FAILED', `${name} 内容校验失败：${error.message}`) }
      files.set(name, { doc, hash, data: entry.data })
    }
  }
  // Stored canonically as `<canonicalJson>\n`; reject whitespace-smuggled or non-canonical files as well.
  for (const [name, f] of files) if (f.data.toString('utf8') !== `${canonicalJson(f.doc)}\n`) throw packError('PACK_INTEGRITY_FAILED', `${name} 不是规范 JSON`)
  return { manifest: { format: manifest.format, name: manifest.name, version: manifest.version, assets }, files }
}

export async function verifyPackFile(file) {
  const buffer = await readPackFile(file)
  const verified = await verifyPackBuffer(buffer)
  const m = verified.manifest
  return { ok: true, name: m.name, version: m.version, format: m.format, assets: m.assets.map((a) => ({ kind: a.kind, id: a.id, versions: a.versions.map((v) => v.version) })), assetCount: m.assets.length, versionCount: [...verified.files.values()].length }
}

export async function importPackBuffer({ buffer, cwd, stateDir, config, scope }) {
  assertScope(scope)
  const verified = await verifyPackBuffer(buffer)
  const root = libraryRoot(scope, { cwd, stateDir, config })
  return withLibraryLock(root, async () => {
    const { registry, existed, rawText } = await loadRegistry(root, { forWrite: true })
    const plan = []
    const skipped = []
    const conflicts = []
    for (const a of verified.manifest.assets) {
      const key = `${a.kind}:${a.id}`
      const current = registry.assets[a.kind][a.id]
      if (!current) { plan.push(a); continue }
      if (current.latestVersion > a.versions.length) { conflicts.push(`${key}：目标库已更新到 v${current.latestVersion}，包内最高仅 v${a.versions.length}`); continue }
      // Never extend a damaged chain: verify every existing published version
      // (existence, hash and content structure) before deciding to skip or append.
      for (const have of current.versions) {
        await getPublishedAsset({ root, kind: a.kind, id: a.id, version: have.version })
      }
      let prefixOk = true
      for (let i = 0; i < current.versions.length; i++) {
        const have = current.versions[i]
        const incoming = a.versions[i]
        if (!incoming || have.version !== incoming.version || have.hash !== incoming.hash) { prefixOk = false; break }
      }
      if (!prefixOk) { conflicts.push(`${key}：已有版本历史与包内同版本内容不一致`); continue }
      if (current.latestVersion === a.versions.length) skipped.push(key)
      else plan.push({ kind: a.kind, id: a.id, from: current.latestVersion + 1, versions: a.versions })
    }
    if (conflicts.length) throw packError('PACK_CONFLICT', `导入冲突，已整包拒绝：${conflicts.join('；')}`, { conflicts })
    // Precondition: no planned target file may already exist, including orphans from a failed run.
    for (const a of plan) {
      const start = a.from ?? 1
      for (let v = start; v <= a.versions.length; v++) {
        if (existsSync(publishedFile(root, a.kind, a.id, v))) throw packError('PACK_CONFLICT', `目标位置已存在未登记的发布文件：${a.kind}:${a.id} v${v}`)
      }
    }
    const createdFiles = []
    let registryTouched = false
    try {
      for (const a of plan) {
        const start = a.from ?? 1
        for (let v = start; v <= a.versions.length; v++) {
          const meta = a.versions[v - 1]
          const entry = verified.files.get(packAssetPath(a.kind, a.id, v))
          const target = publishedFile(root, a.kind, a.id, v)
          await ensureDir(path.dirname(target))
          await writeFile(target, entry.data, { flag: 'wx' })
          createdFiles.push(target)
          const cur = registry.assets[a.kind][a.id]
          const nextMeta = { version: meta.version, hash: meta.hash, changeNote: meta.changeNote, createdAt: meta.createdAt }
          if (cur) { cur.latestVersion = v; cur.versions.push(nextMeta) } else { registry.assets[a.kind][a.id] = { latestVersion: v, versions: [nextMeta] } }
        }
      }
      if (plan.length) { registryTouched = true; await saveRegistry(root, registry) }
    } catch (error) {
      for (const file of createdFiles.reverse()) await unlink(file).catch(() => undefined)
      if (registryTouched) {
        try {
          if (existed) await writeFile(registryFile(root), rawText, { encoding: 'utf8' })
          else await unlink(registryFile(root)).catch(() => undefined)
        } catch { /* best effort rollback; report original error */ }
      }
      if (error instanceof WorkflowError) throw error
      throw assetError('ASSET_IO_ERROR', `导入失败，已回滚新增文件：${error.message}`)
    }
    await appendAssetLog(root, { action: 'import', pack: `${verified.manifest.name}@${verified.manifest.version}`, imported: plan.map((a) => `${a.kind}:${a.id}`), skipped })
    return {
      ok: true, scope, name: verified.manifest.name, version: verified.manifest.version,
      imported: plan.map((a) => ({ kind: a.kind, id: a.id, from: a.from ?? 1, to: a.versions.length })),
      skipped, text: plan.length ? `已导入/补全 ${plan.length} 项资产` : '包内资产均已存在且完全一致，未做更改',
    }
  })
}

export async function importPackFile({ file, cwd, stateDir, config, scope }) {
  const buffer = await readPackFile(file)
  return importPackBuffer({ buffer, cwd, stateDir, config, scope })
}
