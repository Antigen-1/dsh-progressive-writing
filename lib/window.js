// Deterministic, zero-agent planning for dynamic writing/polish windows.
// Adjacent units are grouped only when their outline metadata or actual prose
// is related (shared verified facts, shared concepts, or an explicit bridge).
// Chapter/theme switches and standalone units always cut a window.

export const DYNAMIC_WINDOW_DEFAULTS = Object.freeze({
  enabled: true,
  review: Object.freeze({ maxUnits: 3, maxChars: 1800 }),
  polish: Object.freeze({ maxUnits: 3, maxChars: 1500 }),
  adaptiveSplit: true,
  reuseAssetSelection: true,
  batchTimeoutMs: 120000,
})

export const DYNAMIC_WINDOW_LIMITS = Object.freeze({
  maxUnits: [1, 30],
  maxChars: [100, 30000],
  batchTimeoutMs: [50, 600000],
})

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g
const STOP_BIGRAMS = new Set([
  '我们', '你们', '他们', '自己', '一个', '一种', '一些', '这些', '那些', '这个', '那个',
  '可以', '需要', '应该', '已经', '没有', '不是', '就是', '还是', '但是', '然而', '因此',
  '所以', '因为', '如果', '虽然', '而且', '并且', '以及', '通过', '对于', '关于', '其中',
  '这种', '那种', '这样', '那样', '什么', '怎么', '为了', '进行', '具有', '成为', '作为',
  '可能', '主要', '不同', '相同', '方面', '问题', '情况', '过程', '内容', '部分', '第一',
  '第二', '第三', '同时', '此外', '另外', '首先', '其次', '最后', '这一', '那一', '这些',
  '那些', '不是', '不能', '不会', '并不', '还要', '也要', '都是', '还是', '只是', '只有',
])

const BRIDGE_RE = /(承接|延续|接续|上一段|上文|前文|过渡|衔接|呼应|正因如此|在此基础上|由此|因此|所以|进一步|继续|另一方面|与此同时|随后|接着|相对地|与此相对|反观|转到|转向)/
const HARD_BREAK_RE = /(另起(?:一节|一段|一篇|话题|主题)?|新主题|新的主题|另一主题|另一个主题|切换(?:到|至)?(?:另|新)|转入另一|转向另一|不相关|无关联|无需承接|没有承接|自成(?:一节|一段|一篇)|独立成段|独立成篇|单独成段|独立要求|单独成篇|独立主题|分(?:篇|章)讨论|不延续上文|与上文无关)/
const STANDALONE_RE = /(独立成段|独立成篇|单独成段|独立要求|自成一段|自成一篇|独立主题|单独成篇|必须单独|自成一节|另起一节|另起一篇)/
const CHAPTER_RE = /第\s*[0-9零〇一二两三四五六七八九十百千]+\s*(?:章|节|部分|篇|部)/
const HEADING_RE = /^\s*(#{1,6})\s+(.+?)\s*$/

function cjkBigrams(run) {
  const out = []
  if (run.length === 1) return [run]
  for (let i = 0; i + 1 < run.length; i++) {
    const bg = run.slice(i, i + 2)
    if (!STOP_BIGRAMS.has(bg)) out.push(bg)
  }
  return out
}

export function textTokens(text) {
  const s = String(text ?? '').toLowerCase()
  const out = new Set()
  for (const m of s.matchAll(CJK_RE)) {
    for (const bg of cjkBigrams(m[0])) out.add(bg)
  }
  for (const word of s.replace(CJK_RE, ' ').match(/[a-z0-9]{2,}/g) ?? []) out.add(word)
  return out
}

function lexicalContainment(a, b) {
  if (!a.size || !b.size) return 0
  let shared = 0
  for (const x of a) if (b.has(x)) shared += 1
  return shared / Math.max(1, Math.min(a.size, b.size))
}

function metadataText(unit) {
  return [
    unit?.title ?? '', unit?.goal ?? '', ...(Array.isArray(unit?.keyPoints) ? unit.keyPoints : []),
  ].join(' ')
}

function bodyText(unit) {
  return [
    typeof unit?.text === 'string' ? unit.text : '',
    unit?.title ?? '', unit?.goal ?? '',
  ].join(' ')
}

export function chapterMarker(unit) {
  const title = String(unit?.title ?? '').trim()
  const titleMatch = title.match(CHAPTER_RE)
  if (titleMatch) return titleMatch[0].replace(/\s+/g, '')
  const text = typeof unit?.text === 'string' ? unit.text : ''
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const heading = trimmed.match(HEADING_RE)
    if (heading) {
      const marker = heading[2].match(CHAPTER_RE)
      return marker ? marker[0].replace(/\s+/g, '') : `heading:${heading[2]}`
    }
    const marker = trimmed.match(CHAPTER_RE)
    if (marker) return marker[0].replace(/\s+/g, '')
    break
  }
  return null
}

export function isStandaloneUnit(unit) {
  const hay = [
    unit?.title ?? '', unit?.goal ?? '', ...(Array.isArray(unit?.keyPoints) ? unit.keyPoints : []),
    unit?.transitionFromPrevious ?? '',
  ].join(' ')
  return STANDALONE_RE.test(hay)
}

/** Return the exact reason a window boundary is forced, or null. */
export function forcedBoundary(prev, next) {
  if (!prev || !next) return null
  if (isStandaloneUnit(prev) || isStandaloneUnit(next)) return 'standalone'
  const pMarker = chapterMarker(prev)
  const nMarker = chapterMarker(next)
  if (nMarker && nMarker !== pMarker) return 'chapter'
  return null
}

/**
 * Adjacent relatedness in [0,1]. A score >= 0.35 means the pair may share a
 * window. Shared verified facts or an explicit transition bridge are strong
 * signals; concept overlap only qualifies above a mode-specific threshold;
 * weak pairs stay in single-unit windows.
 */
export function adjacentRelatedness(prev, next, { mode = 'writing' } = {}) {
  if (!prev || !next) return 0
  if (forcedBoundary(prev, next)) return 0
  const transition = String(next.transitionFromPrevious ?? '')
  if (HARD_BREAK_RE.test(transition)) return 0
  let score = 0
  const prevFacts = new Set(Array.isArray(prev.factIds) ? prev.factIds : [])
  const nextFacts = new Set(Array.isArray(next.factIds) ? next.factIds : [])
  let sharedFacts = false
  for (const id of prevFacts) if (nextFacts.has(id)) { sharedFacts = true; break }
  if (sharedFacts) score += 0.5
  const prevText = metadataText(prev)
  const nextText = metadataText(next)
  const prevTokens = textTokens(mode === 'polish' ? bodyText(prev) : prevText)
  const nextTokens = textTokens(mode === 'polish' ? bodyText(next) : nextText)
  const sim = lexicalContainment(prevTokens, nextTokens)
  const threshold = mode === 'polish' ? 0.10 : 0.18
  if (sim >= threshold) score += 0.35 + Math.min(0.25, sim * 0.5)
  const leading = mode === 'polish' ? String(next.text ?? '').slice(0, 80) : ''
  if (BRIDGE_RE.test(transition) || BRIDGE_RE.test(leading)) score += 0.45
  const pMarker = chapterMarker(prev)
  const nMarker = chapterMarker(next)
  if (pMarker && pMarker === nMarker) score += 0.1
  return Math.min(1, Math.round(score * 1000) / 1000)
}

export function canJoinAdjacent(prev, next, opts = {}) {
  return adjacentRelatedness(prev, next, opts) >= 0.35
}

export function unitWindowLength(unit, mode = 'writing') {
  if (typeof unit?.text === 'string') return unit.text.length
  if (mode === 'polish') return 0
  return Number.isFinite(unit?.targetWords) && unit.targetWords > 0 ? unit.targetWords : 0
}

/**
 * Plan the next contiguous window starting at `start`. The first unit is
 * always included; each following unit must be related to its predecessor and
 * fit both the unit-count and character limits. A single unit larger than
 * maxChars still forms a one-unit window because it cannot be split further.
 */
export function planNextWindow(units, start, { mode = 'writing', maxUnits = 3, maxChars = 1800 } = {}) {
  const list = Array.isArray(units) ? units : []
  if (!Number.isInteger(start) || start < 0 || start >= list.length) return null
  const first = list[start]
  const firstLen = unitWindowLength(first, mode)
  const ids = [first.id]
  let chars = firstLen
  let i = start + 1
  for (; i < list.length && ids.length < maxUnits; i++) {
    const prev = list[i - 1]
    const next = list[i]
    if (!canJoinAdjacent(prev, next, { mode })) break
    const len = unitWindowLength(next, mode)
    if (ids.length > 0 && chars + len > maxChars) break
    ids.push(next.id)
    chars += len
  }
  return {
    unitIds: ids,
    start,
    end: start + ids.length,
    chars,
    relatedness: ids.length > 1
      ? ids.slice(1).map((_, k) => adjacentRelatedness(list[start + k], list[start + k + 1], { mode }))
      : [],
  }
}

/** Balanced shrink for 3 -> 2+1 (and 2 -> 1+1, 4 -> 2+2, ...). */
export function splitUnitIds(ids) {
  const list = [...ids]
  if (list.length <= 1) return [list, []]
  const cut = Math.ceil(list.length / 2)
  return [list.slice(0, cut), list.slice(cut)]
}
