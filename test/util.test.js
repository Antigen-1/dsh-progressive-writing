import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import {
  WorkflowError, appendJsonl, checkFidelity, clip, countWords, ensureDir, extractCitations, extractNumbers, extractQuoted,
  isHttpUrl, isInside, listFilesRecursive, mapLimit, nowIso, pathExists, readJson, toPosix, uniqueStrings,
  withProjectLock, writeJsonAtomic, writeTextAtomic,
} from '../lib/util.js'

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'pw-util-'))
}

test('clip and nowIso', () => {
  assert.equal(clip('abc', 5), 'abc')
  assert.equal(clip('abcdefgh', 5), 'abcde…[截断 3 字符]')
  assert.equal(clip(null, 5), '')
  assert.equal(nowIso(new Date('2026-01-02T03:04:05Z')), '2026-01-02T03:04:05.000Z')
  assert.match(nowIso(), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
})

test('countWords counts CJK characters individually and Latin/digit tokens as one', () => {
  assert.equal(countWords('你好，世界！'), 4)
  assert.equal(countWords('Hello world, it is 2026.'), 5)
  // 6 CJK characters + 4 Latin/digit tokens (DSH, v1, 2, 3)
  assert.equal(countWords('DSH 插件 v1.2 有 3 个工具'), 10)
  assert.equal(countWords(''), 0)
  assert.equal(countWords(undefined), 0)
  // 2 CJK characters + 1 hyphenated Latin compound token
  assert.equal(countWords('状态-of-the-art'), 3)
})

test('extractNumbers protects decimals, percentages, units and whitespace variants', () => {
  assert.deepEqual(extractNumbers('效率约为 3%，产量提高12%，投入为 1.5 倍。'), ['3%', '12%', '1.5倍'])
  assert.deepEqual(extractNumbers('增长 30 %，温度 25 °C，历时 3 年，共 12 例。'), ['30%', '25°C', '3年', '12例'])
  assert.deepEqual(extractNumbers('没有数字'), [])
  assert.deepEqual(extractNumbers('1000'), ['1000'])
  // The unit must be directly attached (optional whitespace) to the number.
  assert.deepEqual(extractNumbers('2 个苹果与 5 只梨'), ['2个', '5'])
})

test('extractQuoted and extractCitations collect literal protected spans', () => {
  assert.deepEqual(extractQuoted('他说“效率就是一切”，又引用《光合作用》与"quoted text"。'), ['“效率就是一切”', '《光合作用》', '"quoted text"'])
  assert.deepEqual(extractQuoted('「单引号」和『双引号』'), ['「单引号」', '『双引号』'])
  assert.deepEqual(extractCitations('已有研究[1]和[2-4]支持，另见 [^5] 与【注释】。'), ['[1]', '[2-4]', '[^5]', '【注释】'])
  assert.deepEqual(extractCitations('[1, 3] 多参考'), ['[1,3]'])
})

test('checkFidelity passes identical texts and flags missing/extra/altered protected literals', () => {
  const original = '典型作物效率约为3%，"引文A"与《书名B》见[1]。'
  assert.deepEqual(checkFidelity(original, original), [])
  // pure wording changes are allowed
  assert.deepEqual(checkFidelity('效率约为3%。', '效率大约是3%。'), [])
  const droppedNumber = checkFidelity(original, '典型作物效率约为，且见[1]和"引文A"与《书名B》。')
  assert.equal(droppedNumber.length, 1)
  assert.equal(droppedNumber[0].type, 'number')
  assert.ok(droppedNumber[0].problem.includes('丢失或改写'))
  const converted = checkFidelity('增长30%。', '增长百分之三十。')
  assert.equal(converted.length, 2, 'converting a digit literal into Chinese numerals is rejected on both sides')
  assert.ok(converted.every((i) => i.type === 'number'))
  assert.ok(converted.some((i) => i.original === '30%' && i.problem.includes('丢失或改写')))
  assert.ok(converted.some((i) => i.polished === '百分之三十' && i.problem.includes('新增或改写')))
  const addedNumber = checkFidelity('增长三成。', '增长30%。')
  assert.ok(addedNumber.some((i) => i.type === 'number' && i.problem.includes('新增或改写')))
  const quote = checkFidelity('他说“效率就是一切”。', '他说效率就是一切。')
  assert.equal(quote.length, 1)
  assert.equal(quote[0].type, 'quote')
  const cite = checkFidelity('见[1]。', '见[2]。')
  assert.equal(cite.filter((i) => i.type === 'citation').length, 2)
  // multiset semantics: duplicate literals must be preserved with the same multiplicity
  const dup = checkFidelity('3% 和 3%。', '3% 提升很多。')
  assert.equal(dup.filter((i) => i.original === '3%').length, 1)
})

test('checkFidelity protects Chinese numeral quantities without flagging ordinary prose', () => {
  const original = '效率提高了三倍，约三分之一成本，百分比为百分之三十。'
  assert.deepEqual(checkFidelity(original, original), [])
  const drifted = checkFidelity(original, '效率提高了十倍，约一半成本，百分比为百分之五十。')
  assert.ok(drifted.some((i) => i.type === 'number' && i.original === '三倍'))
  assert.ok(drifted.some((i) => i.type === 'number' && i.original === '三分之一'))
  assert.ok(drifted.some((i) => i.type === 'number' && i.original === '百分之三十'))
  // Common non-numeric uses of 一/十 must not be mistaken for quantities.
  assert.deepEqual(extractNumbers('这一点十分重要，进一步说明一致的观点，一度被认为是一成不变的做法。'), [])
  assert.deepEqual(checkFidelity('这一点十分重要。', '这一点非常关键。').filter((i) => i.type === 'number'), [])
})

test('uniqueStrings trims, drops blanks/non-strings, preserves first occurrence order', () => {
  assert.deepEqual(uniqueStrings([' b ', 'a', 'b', '', null, 3, 'a ', 'c']), ['b', 'a', 'c'])
  assert.deepEqual(uniqueStrings(undefined), [])
})

test('path helpers: isInside, isHttpUrl, toPosix, pathExists', async () => {
  const base = await tempDir()
  assert.equal(isInside(base, join(base, 'x', 'y.txt')), true)
  assert.equal(isInside(base, base), true)
  assert.equal(isInside(base, join(base, '..', 'outside.txt')), false)
  assert.equal(isInside(join(base, 'root'), join(base, 'root2', 'file')), false, 'prefix collision must not count as inside')
  assert.equal(isHttpUrl('https://example.com/a'), true)
  assert.equal(isHttpUrl('http://example.com'), true)
  assert.equal(isHttpUrl('file:///c:/a.txt'), false)
  assert.equal(isHttpUrl('not a url'), false)
  assert.equal(toPosix(['a', 'b'].join(sep)), 'a/b')
  assert.equal(await pathExists(base), true)
  assert.equal(await pathExists(join(base, 'missing')), false)
  await rm(base, { recursive: true, force: true })
})

test('atomic JSON/text writes, appendJsonl, and read errors', async () => {
  const base = await tempDir()
  const jsonFile = join(base, 'nested', 'data.json')
  await writeJsonAtomic(jsonFile, { a: 1, b: ['x'] })
  assert.deepEqual(await readJson(jsonFile), { a: 1, b: ['x'] })
  await writeJsonAtomic(jsonFile, { a: 2 })
  assert.deepEqual(await readJson(jsonFile), { a: 2 })
  const textFile = join(base, 'nested', 'out.txt')
  await writeTextAtomic(textFile, '一号\n')
  await writeTextAtomic(textFile, '二号\n')
  assert.equal(await readFile(textFile, 'utf8'), '二号\n')
  const jsonl = join(base, 'nested', 'log.jsonl')
  await appendJsonl(jsonl, { n: 1 })
  await appendJsonl(jsonl, { n: 2 })
  assert.deepEqual((await readFile(jsonl, 'utf8')).trim().split('\n').map((l) => JSON.parse(l)), [{ n: 1 }, { n: 2 }])
  await assert.rejects(readJson(join(base, 'missing.json')), (e) => e instanceof WorkflowError && e.code === 'NOT_FOUND')
  await writeFile(join(base, 'bad.json'), '{not json', 'utf8')
  await assert.rejects(readJson(join(base, 'bad.json')), (e) => e instanceof WorkflowError && e.code === 'CORRUPT_JSON')
  assert.equal((await readFile(jsonFile, 'utf8')).endsWith('\n'), true)
  await rm(base, { recursive: true, force: true })
})

test('mapLimit caps concurrency and preserves order', async () => {
  let active = 0
  let peak = 0
  const items = [30, 5, 20, 10, 15, 1]
  const result = await mapLimit(items, 2, async (ms) => {
    active += 1
    peak = Math.max(peak, active)
    await new Promise((r) => setTimeout(r, ms))
    active -= 1
    return ms * 2
  })
  assert.deepEqual(result, items.map((x) => x * 2))
  assert.equal(peak, 2)
  assert.deepEqual(await mapLimit([], 3, async () => { throw new Error('should not run') }), [])
  assert.deepEqual(await mapLimit([1, 2, 3], 0, async (x) => x + 1), [2, 3, 4], 'invalid limit falls back to sequential')
})

test('withProjectLock: exclusivity, BUSY on re-entry, release, dead-owner recovery', async () => {
  const base = await tempDir()
  const dir = join(base, 'proj')
  await ensureDir(dir)
  let release
  const gate = new Promise((r) => { release = r })
  let entered
  const enteredPromise = new Promise((r) => { entered = r })
  const first = withProjectLock(dir, async () => {
    entered()
    await gate
    return 'first'
  })
  await enteredPromise
  assert.equal(await pathExists(join(dir, 'state.lock')), true)
  await assert.rejects(withProjectLock(dir, async () => 'second'), (e) => e instanceof WorkflowError && e.code === 'BUSY')
  // Another engine instance in the same process is also rejected via activeLocks.
  release()
  assert.equal(await first, 'first')
  assert.equal(await pathExists(join(dir, 'state.lock')), false)
  assert.equal(await withProjectLock(dir, async () => 'after'), 'after')

  // A lock held by another live process (simulated with our own pid) is BUSY.
  await writeFile(join(dir, 'state.lock'), JSON.stringify({ pid: process.pid, startedAt: Date.now(), at: nowIso() }), 'utf8')
  await assert.rejects(withProjectLock(dir, async () => 'x'), (e) => e instanceof WorkflowError && e.code === 'BUSY' && e.message.includes('另一个进程'))
  await rm(join(dir, 'state.lock'), { force: true })

  // A lock whose owner is dead is recovered.
  await writeFile(join(dir, 'state.lock'), JSON.stringify({ pid: 2147483646, startedAt: Date.now(), at: nowIso() }), 'utf8')
  assert.equal(await withProjectLock(dir, async () => 'recovered'), 'recovered')
  assert.equal(await pathExists(join(dir, 'state.lock')), false)

  // An error inside fn still releases the lock.
  await assert.rejects(withProjectLock(dir, async () => { throw new Error('boom') }), /boom/)
  assert.equal(await pathExists(join(dir, 'state.lock')), false)
  assert.equal(await withProjectLock(dir, async () => 'usable'), 'usable')
  await rm(base, { recursive: true, force: true })
})

test('listFilesRecursive sorts, filters, skips node_modules/.git, and respects limit', async () => {
  const base = await tempDir()
  await mkdir(join(base, 'src', 'nested'), { recursive: true })
  await mkdir(join(base, 'node_modules', 'pkg'), { recursive: true })
  await mkdir(join(base, '.git'), { recursive: true })
  await writeFile(join(base, 'b.md'), 'b', 'utf8')
  await writeFile(join(base, 'a.txt'), 'a', 'utf8')
  await writeFile(join(base, 'src', 'nested', 'c.md'), 'c', 'utf8')
  await writeFile(join(base, 'node_modules', 'pkg', 'd.md'), 'd', 'utf8')
  await writeFile(join(base, '.git', 'e.md'), 'e', 'utf8')
  const all = await listFilesRecursive(base, (f) => f.endsWith('.md') || f.endsWith('.txt'))
  assert.deepEqual(all.map((f) => toPosix(f).slice(toPosix(base).length + 1)), ['a.txt', 'b.md', 'src/nested/c.md'])
  const limited = await listFilesRecursive(base, () => true, base, [], 2)
  assert.equal(limited.length, 2)
  const none = await listFilesRecursive(join(base, 'missing'), () => true)
  assert.deepEqual(none, [])
  await rm(base, { recursive: true, force: true })
})
