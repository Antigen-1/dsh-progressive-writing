// Deterministic helpers shared by the workflow engine: atomic file I/O,
// project locking, text metrics and the mechanical fidelity gate.
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile, appendFile, unlink } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'

export class WorkflowError extends Error {
  constructor(code, message, details = undefined) {
    super(message)
    this.name = 'WorkflowError'
    this.code = code
    this.details = details
  }
}

export function nowIso(now = new Date()) {
  return new Date(now).toISOString()
}

export function clip(text, max = 2000) {
  const s = String(text ?? '')
  return s.length <= max ? s : `${s.slice(0, max)}…[截断 ${s.length - max} 字符]`
}

export async function ensureDir(dir) {
  await mkdir(dir, { recursive: true })
}

export async function writeJsonAtomic(file, value) {
  await ensureDir(dirname(file))
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  try {
    await rename(tmp, file)
  } catch (error) {
    // Windows may refuse rename-over-existing under concurrent scanners.
    if (error && (error.code === 'EPERM' || error.code === 'EEXIST' || error.code === 'EACCES')) {
      await rm(file, { force: true })
      await rename(tmp, file)
    } else {
      await rm(tmp, { force: true })
      throw error
    }
  }
}

export async function writeTextAtomic(file, text) {
  await ensureDir(dirname(file))
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tmp, text, 'utf8')
  try {
    await rename(tmp, file)
  } catch (error) {
    if (error && (error.code === 'EPERM' || error.code === 'EEXIST' || error.code === 'EACCES')) {
      await rm(file, { force: true })
      await rename(tmp, file)
    } else {
      await rm(tmp, { force: true })
      throw error
    }
  }
}

export async function readJson(file) {
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') throw new WorkflowError('NOT_FOUND', `文件不存在：${file}`)
    throw error
  }
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new WorkflowError('CORRUPT_JSON', `JSON 无法解析：${file}（${error.message}）`)
  }
}

export async function appendJsonl(file, value) {
  await ensureDir(dirname(file))
  await appendFile(file, `${JSON.stringify(value)}\n`, 'utf8')
}

export async function pathExists(p) {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

export function isInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !rel.includes(`:${sep}`))
}

export function toPosix(p) {
  return p.split(sep).join('/')
}

export function isHttpUrl(value) {
  try {
    const u = new URL(value)
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

export function uniqueStrings(list) {
  const seen = new Set()
  const out = []
  for (const item of list ?? []) {
    if (typeof item !== 'string') continue
    const v = item.trim()
    if (!v || seen.has(v)) continue
    seen.add(v)
    out.push(v)
  }
  return out
}

// ---------------------------------------------------------------------------
// Text metrics. "字数" counts CJK characters individually plus Latin/digit
// word tokens as one each; this matches common Chinese writing expectations
// while still giving meaningful numbers for English drafts.
// ---------------------------------------------------------------------------
export function countWords(text) {
  const s = String(text ?? '')
  const cjk = s.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) ?? []
  const rest = s.replace(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g, ' ')
  const tokens = rest.match(/[A-Za-z0-9]+(?:['’\-][A-Za-z0-9]+)*/g) ?? []
  return cjk.length + tokens.length
}

// Protected literal tokens in prose. Polishing must keep these verbatim so
// that data, dates, decimals, percentages, citation markers and quoted spans
// cannot silently drift.
const NUMBER_RE = /\d+(?:[.,]\d+)*(?:\s?(?:%|％|‰|°C|°F|℃|倍|万|亿|千|百|年|月|日|天|周|小时|分钟|秒|毫秒|公里|公里|千米|米|厘米|毫米|千克|公斤|克|毫克|毫升|升|元|美元|欧元|英镑|岁|例|人|名|次|项|个|种|项))?/g
// Chinese-numeral quantities are equally load-bearing for fidelity. Match
// percentages/fractions and numerals carrying a unit. Bare characters such as
// "一" in "一致/一定/进一步" or "十分" in "十分重要" are deliberately not
// protected; the gate stays conservative without flagging ordinary prose.
const CN_NUM = '零〇一二两三四五六七八九十百千万亿点'
const CN_UNIT = '倍|成|折|个百分点|百分点|°C|°F|℃|小时|分钟|秒钟|秒|毫秒|天|周|年|月|日|公里|千米|厘米|毫米|米|公斤|千克|毫克|克|吨|升|毫升|元|美元|欧元|英镑|岁|例|人|名|次|项|个|种|类|位|家|所|台|辆|架|艘|册|页|行|步|层|级|轮|局|场|届|期|号|度|摄氏度|%|％|‰'
const CN_NUMBER_RE = new RegExp(
  `(?:[百千万]分之[${CN_NUM}]+|[${CN_NUM}]+分之[${CN_NUM}]+|[${CN_NUM}]+(?:多|余|来)?(?:${CN_UNIT}))`,
  'g',
)

// Chinese numerals are also ordinary morphemes. Drop the most common fixed
// phrases that are not quantities, so benign style edits are not rejected.
function isIdiomaticCnQuantity(token, start, s) {
  const prev = s[start - 1]
  const next = s[start + token.length]
  if (token === '一步' && (prev === '进' || prev === '步' || next === '步' || next === '一')) return true
  if (token === '一度' && /^(?:认为|来|曾|被|遭到|受到|引起|引发|成为|表示|指出|轰动|流行|出现|给|对)/.test(s.slice(start + token.length))) return true
  if (token === '一成' && s.startsWith('不变', start + token.length)) return true
  if (token === '三折' && prev === '波') return true
  if (token === '一天' && s.startsWith('到晚', start + token.length)) return true
  return false
}

export function extractNumbers(text) {
  const s = String(text ?? '')
  const out = []
  for (const m of s.matchAll(new RegExp(`${NUMBER_RE.source}|${CN_NUMBER_RE.source}`, 'g'))) {
    if (isIdiomaticCnQuantity(m[0], m.index, s)) continue
    out.push(m[0].replace(/\s+/g, ''))
  }
  return out
}

export function extractQuoted(text) {
  const s = String(text ?? '')
  const out = []
  const patterns = [
    /“([^”\n]{1,400})”/g,
    /「([^」\n]{1,400})」/g,
    /『([^』\n]{1,400})』/g,
    /《([^》\n]{1,400})》/g,
    /"([^"\n]{1,400})"/g,
  ]
  for (const re of patterns) {
    for (const m of s.matchAll(re)) out.push(`${m[0][0]}${m[1]}${m[0][m[0].length - 1]}`)
  }
  return out
}

export function extractCitations(text) {
  const s = String(text ?? '')
  return [...s.matchAll(/\[\^?\d+(?:[-,]\s*\d+)*\]|【[^】\n]{1,30}】/g)].map(m => m[0].replace(/\s+/g, ''))
}

function multisetDiff(a, b) {
  const counts = new Map()
  for (const x of a) counts.set(x, (counts.get(x) ?? 0) + 1)
  for (const x of b) counts.set(x, (counts.get(x) ?? 0) - 1)
  const missing = []
  const extra = []
  for (const [x, n] of counts) {
    if (n > 0) for (let i = 0; i < n; i++) missing.push(x)
    if (n < 0) for (let i = 0; i < -n; i++) extra.push(x)
  }
  return { missing, extra }
}

/**
 * Mechanical fidelity check between a source paragraph and a rewritten one.
 * Returns [] when every protected literal (numbers, quoted spans, citations)
 * is preserved as a multiset. Intentionally conservative: conversions such as
 * "30%" -> "百分之三十" are rejected and must keep the original literal.
 */
export function checkFidelity(original, candidate) {
  const issues = []
  const numDiff = multisetDiff(extractNumbers(original), extractNumbers(candidate))
  for (const n of numDiff.missing) issues.push({ type: 'number', original: n, polished: '', problem: `丢失或改写了数字/量词“${n}”` })
  for (const n of numDiff.extra) issues.push({ type: 'number', original: '', polished: n, problem: `新增或改写了数字/量词“${n}”` })
  const quoteDiff = multisetDiff(extractQuoted(original), extractQuoted(candidate))
  for (const q of quoteDiff.missing) issues.push({ type: 'quote', original: q, polished: '', problem: `改动了引文/书名“${clip(q, 80)}”` })
  for (const q of quoteDiff.extra) issues.push({ type: 'quote', original: '', polished: q, problem: `新增或改动了引文/书名“${clip(q, 80)}”` })
  const citeDiff = multisetDiff(extractCitations(original), extractCitations(candidate))
  for (const c of citeDiff.missing) issues.push({ type: 'citation', original: c, polished: '', problem: `丢失引用标记“${c}”` })
  for (const c of citeDiff.extra) issues.push({ type: 'citation', original: '', polished: c, problem: `新增引用标记“${c}”` })
  return issues
}

// ---------------------------------------------------------------------------
// Limited-concurrency map that preserves input order.
// ---------------------------------------------------------------------------
export async function mapLimit(items, limit, fn) {
  const list = [...items]
  const width = Math.max(1, Math.min(Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 1, list.length || 1))
  const results = new Array(list.length)
  let next = 0
  async function worker() {
    for (;;) {
      const i = next++
      if (i >= list.length) return
      results[i] = await fn(list[i], i)
    }
  }
  await Promise.all(Array.from({ length: width }, worker))
  return results
}

// ---------------------------------------------------------------------------
// Per-project lock. In-process calls fail fast with BUSY; cross-process calls
// use an exclusive lock file with dead-owner / stale-age recovery.
// ---------------------------------------------------------------------------
const activeLocks = new Set()
const STALE_LOCK_MS = 60 * 60 * 1000

export async function withProjectLock(projectDir, fn) {
  const key = resolve(projectDir)
  if (activeLocks.has(key)) throw new WorkflowError('BUSY', '该项目已有一次 pw_advance / pw_approve 正在执行，请等待其完成后查看 pw_status。')
  activeLocks.add(key)
  const lockFile = join(projectDir, 'state.lock')
  await ensureDir(projectDir)
  let acquired = false
  try {
    for (let attempt = 0; attempt < 2 && !acquired; attempt++) {
      try {
        await writeFile(lockFile, JSON.stringify({ pid: process.pid, startedAt: Date.now(), at: nowIso() }), { encoding: 'utf8', flag: 'wx' })
        acquired = true
      } catch (error) {
        if (!error || error.code !== 'EEXIST') throw error
        let holder = null
        try {
          holder = JSON.parse(await readFile(lockFile, 'utf8'))
        } catch {
          holder = null
        }
        const age = holder && Number.isFinite(holder.startedAt) ? Date.now() - holder.startedAt : Infinity
        let alive = false
        if (holder && Number.isInteger(holder.pid) && holder.pid > 0) {
          try {
            process.kill(holder.pid, 0)
            alive = true
          } catch {
            alive = false
          }
        }
        if (!alive || age > STALE_LOCK_MS) {
          await rm(lockFile, { force: true })
          continue
        }
        throw new WorkflowError('BUSY', `该项目正被另一个进程（pid=${holder?.pid}）推进，请稍后重试。`)
      }
    }
    if (!acquired) throw new WorkflowError('BUSY', '无法获取项目锁，请稍后重试。')
    return await fn()
  } finally {
    if (acquired) await unlink(lockFile).catch(() => {})
    activeLocks.delete(key)
  }
}

export async function listFilesRecursive(dir, filter, base = dir, out = [], limit = 200) {
  if (out.length >= limit) return out
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (out.length >= limit) break
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      await listFilesRecursive(full, filter, base, out, limit)
    } else if (entry.isFile() && filter(full)) {
      out.push(full)
    }
  }
  return out
}
