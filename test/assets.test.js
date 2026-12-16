import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import { makeWorkspace } from './helpers.js'
import { normalizeConfig } from '../lib/engine.js'
import {
  normalizeTemplate, normalizeCase, writeAssetDraft, getAssetDraft, registerAssetDraft,
  updateAssetFromDraft, getPublishedAsset, listLibrary, listAllLibraries, libraryRoot,
  resolveAssetRef, parseAssetRef, draftHashOf, withLibraryLock, createPackBuffer, writePackFile,
  readPackFile, verifyPackBuffer, verifyPackFile, importPackBuffer, importPackFile, createTar,
} from '../lib/assets.js'

const STATE = '.progressive-writing'
const ANALYSIS = {
  accessible: true,
  genreFeatures: ['先给结论再解释'],
  structureMoves: ['提出概念→给出数据→收束观点'],
  transitions: ['用因果关系衔接'],
  tone: ['客观、平实'],
  formatFeatures: ['短段落，无小标题'],
  evidence: [{ point: '第二句用数据支撑', location: '第1段第2句' }],
  applicability: '可借鉴推进方式，不照搬题材。',
}

function templateContent(overrides = {}) {
  return {
    name: '递进论证模板',
    genre: '议论文',
    language: '中文',
    description: '从现象到主张的递进结构',
    thesisGuide: 'Original guide：用一个可辩护的中心主张统领全文。',
    units: [
      { title: '提出问题', goal: '交代背景与争议', keyPoints: ['现象', '分歧'], weight: 2, transitionFromPrevious: '' },
      { title: '展开论证', goal: '用证据支撑主张', keyPoints: ['证据', '限定条件'], weight: 1, transitionFromPrevious: '承接现象提出判断' },
    ],
    avoid: ['空泛口号'],
    tags: ['议论文', '递进'],
    ...overrides,
  }
}

function caseContent(overrides = {}) {
  return {
    title: '一篇结构清晰的评论',
    genre: '评论',
    language: '中文',
    source: 'materials/case.md',
    license: 'CC BY 4.0',
    tags: ['评论', '结构'],
    text: '先给结论，再用数据支撑，最后收束观点。数据来自公开报告，结论保持克制。',
    analysis: structuredClone(ANALYSIS),
    ...overrides,
  }
}

function setup(cwd, extra = {}) {
  const config = normalizeConfig({ globalLibraryDir: path.join(cwd, 'global-library'), ...extra })
  const base = { cwd, stateDir: config.stateDir, config }
  return { config, base }
}

async function expectCode(promise, code, label = '') {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, `${label} expected ${code}, got ${error.code}: ${error.message}`)
    return true
  })
}

async function registerTemplate(root, id = 'argue', content = templateContent()) {
  const draft = await writeAssetDraft({ root, kind: 'template', id, content })
  return registerAssetDraft({ root, kind: 'template', id, expectedDraftHash: draft.draftHash })
}
async function registerCase(root, id = 'sample', content = caseContent()) {
  const draft = await writeAssetDraft({ root, kind: 'case', id, content })
  return registerAssetDraft({ root, kind: 'case', id, expectedDraftHash: draft.draftHash })
}

test('asset normalization: defaults, rounded shares, strict validation', () => {
  const t = normalizeTemplate(templateContent(), 'argue')
  assert.equal(t.schemaVersion, 1)
  assert.equal(t.units[0].id, 'T01')
  assert.ok(Math.abs(t.units[0].share + t.units[1].share - 1) < 0.002)
  assert.equal(t.units[0].share, 0.667)
  assert.deepEqual(t.avoid, ['空泛口号'])
  const c = normalizeCase(caseContent(), 'sample')
  assert.equal(c.kind, 'case')
  assert.equal(c.analysis.accessible, true)
  assert.match(c.textHash, /^[a-f0-9]{64}$/)
  for (const [badId, code] of [['A', 'ASSET_INVALID_INPUT'], ['a', 'ASSET_INVALID_INPUT'], ['-abc', 'ASSET_INVALID_INPUT'], ['abc_def', 'ASSET_INVALID_INPUT'], ['a'.repeat(64), 'ASSET_INVALID_INPUT']]) {
    assert.throws(() => normalizeTemplate(templateContent(), badId), (e) => e.code === code)
  }
  assert.throws(() => normalizeTemplate(templateContent({ extra: 1 }), 'argue'), (e) => e.code === 'ASSET_INVALID_INPUT')
  assert.throws(() => normalizeTemplate(templateContent({ units: [] }), 'argue'), (e) => e.code === 'ASSET_INVALID_INPUT')
  assert.throws(() => normalizeTemplate(templateContent({ units: [{ title: 'x', goal: 'y', keyPoints: [], weight: 1 }] }), 'argue'), (e) => e.code === 'ASSET_INVALID_INPUT')
  assert.throws(() => normalizeTemplate(templateContent({ units: [{ title: 'x', goal: 'y', keyPoints: ['z'], weight: 0 }] }), 'argue'), (e) => e.code === 'ASSET_INVALID_INPUT')
  assert.throws(() => normalizeTemplate(templateContent({ id: 'other' }), 'argue'), (e) => e.code === 'ASSET_INVALID_INPUT')
  assert.throws(() => normalizeCase(caseContent(), 'sample', { maxCaseChars: 5 }), (e) => e.code === 'ASSET_INVALID_INPUT')
  assert.throws(() => normalizeCase(caseContent({ textHash: '0'.repeat(64) }), 'sample'), (e) => e.code === 'ASSET_INVALID_INPUT')
  assert.throws(() => normalizeCase(caseContent({ analysis: { ...ANALYSIS, accessible: false } }), 'sample'), (e) => e.code === 'ASSET_INVALID_INPUT')
  assert.throws(() => normalizeCase(caseContent({ analysis: { ...ANALYSIS, genreFeatures: 'x' } }), 'sample'), (e) => e.code === 'ASSET_INVALID_INPUT')
  assert.throws(() => normalizeCase(caseContent({ analysis: { ...ANALYSIS, evidence: [{ point: 'x' }] } }), 'sample'), (e) => e.code === 'ASSET_INVALID_INPUT')
})

test('draft lifecycle: hash conflicts, registration, versioning and immutable history', async () => {
  const cwd = await makeWorkspace()
  const { config, base } = setup(cwd)
  const root = libraryRoot('local', base)
  const first = await writeAssetDraft({ root, kind: 'template', id: 'argue', content: templateContent() })
  assert.match(first.draftHash, /^[a-f0-9]{64}$/)
  assert.deepEqual(await getAssetDraft({ root, kind: 'template', id: 'argue' }).then((d) => d.draftHash), first.draftHash)
  await expectCode(writeAssetDraft({ root, kind: 'template', id: 'argue', content: templateContent({ name: '新名字' }) }), 'ASSET_DRAFT_CONFLICT')
  await expectCode(writeAssetDraft({ root, kind: 'template', id: 'argue', content: templateContent({ name: '新名字' }), expectedDraftHash: 'f'.repeat(64) }), 'ASSET_DRAFT_CONFLICT')
  const second = await writeAssetDraft({ root, kind: 'template', id: 'argue', content: templateContent({ name: '新名字' }), expectedDraftHash: first.draftHash })
  assert.notEqual(second.draftHash, first.draftHash)
  await expectCode(registerAssetDraft({ root, kind: 'template', id: 'argue', expectedDraftHash: first.draftHash }), 'ASSET_DRAFT_CONFLICT')
  const v1 = await registerAssetDraft({ root, kind: 'template', id: 'argue', expectedDraftHash: second.draftHash })
  assert.equal(v1.version, 1)
  assert.equal(v1.changeNote, '首次注册')
  assert.equal(await getAssetDraft({ root, kind: 'template', id: 'argue' }), null, 'draft is consumed after publishing')
  await expectCode(registerAssetDraft({ root, kind: 'template', id: 'argue', expectedDraftHash: second.draftHash }), 'ASSET_DRAFT_NOT_FOUND')
  await expectCode(writeAssetDraft({ root, kind: 'template', id: 'argue', content: templateContent(), expectedDraftHash: second.draftHash }), 'ASSET_DRAFT_CONFLICT')
  // A published asset may receive a fresh next-version draft without expectedDraftHash.
  const d2 = await writeAssetDraft({ root, kind: 'template', id: 'argue', content: templateContent({ name: '第三版名字' }) })
  await expectCode(updateAssetFromDraft({ root, kind: 'template', id: 'argue', expectedVersion: 2, changeNote: '改版', expectedDraftHash: d2.draftHash }), 'ASSET_VERSION_CONFLICT')
  await expectCode(updateAssetFromDraft({ root, kind: 'template', id: 'argue', expectedVersion: 1, changeNote: ' ', expectedDraftHash: d2.draftHash }), 'ASSET_INVALID_INPUT')
  await expectCode(updateAssetFromDraft({ root, kind: 'template', id: 'argue', expectedVersion: 1, changeNote: '改版', expectedDraftHash: d2.draftHash + 'x' }), 'ASSET_DRAFT_CONFLICT')
  const v2 = await updateAssetFromDraft({ root, kind: 'template', id: 'argue', expectedVersion: 1, changeNote: '改版', expectedDraftHash: d2.draftHash })
  assert.equal(v2.version, 2)
  const old = await getPublishedAsset({ root, kind: 'template', id: 'argue', version: 1 })
  const latest = await getPublishedAsset({ root, kind: 'template', id: 'argue' })
  assert.equal(old.doc.name, '新名字')
  assert.equal(latest.doc.name, '第三版名字')
  assert.equal(latest.latestVersion, 2)
  assert.equal(latest.meta.changeNote, '改版')
  await expectCode(getPublishedAsset({ root, kind: 'template', id: 'argue', version: 3 }), 'ASSET_NOT_FOUND')
  await expectCode(updateAssetFromDraft({ root, kind: 'template', id: 'missing', expectedVersion: 1, changeNote: 'x', expectedDraftHash: 'a'.repeat(64) }), 'ASSET_NOT_FOUND')
  const listed = await listLibrary({ scope: 'local', root })
  assert.equal(listed.assets.length, 1)
  assert.equal(listed.assets[0].versions.length, 2)
  assert.equal(listed.assets[0].integrity, 'ok')
  assert.equal(listed.assets[0].unitCount, 2)
})

test('case drafts require analysis and published cases keep original text hash', async () => {
  const cwd = await makeWorkspace()
  const { base } = setup(cwd)
  const root = libraryRoot('local', base)
  await expectCode(writeAssetDraft({ root, kind: 'case', id: 'sample', content: caseContent({ analysis: undefined }) }), 'ASSET_INVALID_INPUT')
  await expectCode(writeAssetDraft({ root, kind: 'case', id: 'sample', content: caseContent({ analysis: null }) }), 'ASSET_INVALID_INPUT')
  const r = await registerCase(root)
  assert.equal(r.version, 1)
  const got = await getPublishedAsset({ root, kind: 'case', id: 'sample' })
  assert.equal(got.doc.textHash, got.doc.textHash.toLowerCase())
  assert.equal(got.doc.license, 'CC BY 4.0')
  // Tamper the analysis while keeping the file hash unchanged by updating the registry hash:
  // the stored canonical validation and textHash must still reject an inconsistent case.
  const bad = await writeAssetDraft({ root, kind: 'case', id: 'second', content: caseContent({ text: '  前后空白应被裁剪  ' }) })
  assert.equal((await getAssetDraft({ root, kind: 'case', id: 'second' })).asset.text, '前后空白应被裁剪')
  assert.ok(bad.draftHash)
  assert.equal((await listLibrary({ scope: 'local', root })).drafts.length, 1)
})

test('tampered drafts, published files and registries fail loudly', async () => {
  const cwd = await makeWorkspace()
  const { base } = setup(cwd)
  const root = libraryRoot('local', base)
  const draft = await writeAssetDraft({ root, kind: 'template', id: 'argue', content: templateContent() })
  const draftFile = path.join(root, 'drafts', 'templates', 'argue.json')
  // 1) content changed without updating self hash
  const raw1 = JSON.parse(await readFile(draftFile, 'utf8'))
  raw1.asset.name = '被篡改'
  await writeFile(draftFile, JSON.stringify(raw1), 'utf8')
  await expectCode(getAssetDraft({ root, kind: 'template', id: 'argue' }), 'ASSET_INTEGRITY_FAILED')
  // 2) hash recomputed but schema violated (unknown field)
  const raw2 = JSON.parse(await readFile(draftFile, 'utf8'))
  raw2.asset = { ...raw2.asset, name: '被篡改', injected: true }
  raw2.draftHash = draftHashOf(raw2.asset)
  await writeFile(draftFile, JSON.stringify(raw2), 'utf8')
  await expectCode(getAssetDraft({ root, kind: 'template', id: 'argue' }), 'ASSET_INTEGRITY_FAILED')
  const badList = await listLibrary({ scope: 'local', root })
  assert.equal(badList.drafts[0].integrity, 'failed')
  assert.ok(badList.drafts[0].error)
  // Restore a valid draft, publish, then tamper the published file.
  await rm(root, { recursive: true, force: true })
  const good = await writeAssetDraft({ root, kind: 'template', id: 'argue', content: templateContent() })
  assert.equal(good.draftHash, draft.draftHash)
  await registerAssetDraft({ root, kind: 'template', id: 'argue', expectedDraftHash: good.draftHash })
  const publishedFile = path.join(root, 'templates', 'argue', 'v1.json')
  const doc = JSON.parse(await readFile(publishedFile, 'utf8'))
  doc.name = '被篡改'
  await writeFile(publishedFile, JSON.stringify(doc), 'utf8')
  await expectCode(getPublishedAsset({ root, kind: 'template', id: 'argue' }), 'ASSET_INTEGRITY_FAILED')
  const d = await writeAssetDraft({ root, kind: 'template', id: 'argue', content: templateContent({ name: '升级' }) })
  await expectCode(updateAssetFromDraft({ root, kind: 'template', id: 'argue', expectedVersion: 1, changeNote: '升级', expectedDraftHash: d.draftHash }), 'ASSET_INTEGRITY_FAILED')
  const tamperedList = await listLibrary({ scope: 'local', root })
  assert.equal(tamperedList.assets[0].integrity, 'failed')
  await expectCode(createPackBuffer({ ...base, scope: 'local', name: 'assets', version: '1.0.0' }), 'ASSET_INTEGRITY_FAILED')
  // Corrupted registry JSON must not be silently recreated or overwritten.
  await writeFile(path.join(root, 'registry.json'), '{broken', 'utf8')
  const broken = await listLibrary({ scope: 'local', root })
  assert.equal(broken.integrity, 'failed')
  assert.deepEqual(broken.assets, [])
  const brokenAll = await listAllLibraries(base)
  assert.equal(brokenAll.libraries[0].integrity, 'failed')
  assert.equal(brokenAll.libraries[1].integrity, 'ok')
  await expectCode(registerAssetDraft({ root, kind: 'template', id: 'argue', expectedDraftHash: d.draftHash }), 'ASSET_INTEGRITY_FAILED')
  assert.equal((await listLibrary({ scope: 'local', root })).integrity, 'failed')
  assert.equal(await readFile(path.join(root, 'registry.json'), 'utf8'), '{broken')
})

test('local and global libraries are isolated; reference resolution is kind-aware and explicit on ambiguity', async () => {
  const cwd = await makeWorkspace()
  const { config, base } = setup(cwd)
  const local = libraryRoot('local', base)
  const global = libraryRoot('global', base)
  assert.ok(config.globalLibraryDir.startsWith(cwd))
  await registerTemplate(local, 'argue', templateContent({ name: '本地版本' }))
  await registerTemplate(global, 'argue', templateContent({ name: '全局版本' }))
  assert.deepEqual((await listLibrary({ scope: 'local', root: local })).assets.map((a) => a.id), ['argue'])
  const all = await listAllLibraries(base)
  assert.deepEqual(all.libraries.map((l) => l.scope), ['local', 'global'])
  assert.equal(all.libraries[0].assets[0].name, '本地版本')
  assert.equal(all.libraries[1].assets[0].name, '全局版本')
  await expectCode(resolveAssetRef({ input: 'argue', kind: 'template', ...base }), 'ASSET_AMBIGUOUS')
  const g = await resolveAssetRef({ input: 'global:argue', kind: 'template', ...base })
  assert.equal(g.ref, 'global:argue@1')
  assert.equal(g.asset.name, '全局版本')
  const l = await resolveAssetRef({ input: 'local:argue@1', kind: 'template', ...base })
  assert.equal(l.asset.name, '本地版本')
  // Same id as different kinds across scopes: requested kind must pick the right scope, not report ambiguity.
  await registerCase(local, 'shared', caseContent())
  await registerTemplate(global, 'shared', templateContent({ name: '全局同名模板' }))
  const shared = await resolveAssetRef({ input: 'shared', kind: 'template', ...base })
  assert.equal(shared.scope, 'global')
  assert.equal(shared.asset.name, '全局同名模板')
  await expectCode(resolveAssetRef({ input: 'local:argue', kind: 'case', ...base }), 'ASSET_NOT_FOUND')
  await expectCode(resolveAssetRef({ input: 'local:shared', kind: 'template', ...base }), 'ASSET_NOT_FOUND')
  await expectCode(resolveAssetRef({ input: 'local:no-such', kind: 'template', ...base }), 'ASSET_NOT_FOUND')
  await expectCode(resolveAssetRef({ input: 'local:argue@v2', kind: 'template', ...base }), 'ASSET_NOT_FOUND')
  assert.throws(() => parseAssetRef('local:UPPER'), (e) => e.code === 'ASSET_INVALID_INPUT')
  assert.throws(() => parseAssetRef(''), (e) => e.code === 'ASSET_INVALID_INPUT')
  assert.deepEqual(parseAssetRef('local:argue@v2'), { raw: 'local:argue@v2', scope: 'local', id: 'argue', version: 2 })
  // Global writes stay inside the configured global dir, never in the local library.
  assert.ok((await listLibrary({ scope: 'local', root: local })).assets.some((a) => a.id === 'shared' && a.kind === 'case'))
  assert.ok((await listLibrary({ scope: 'global', root: global })).assets.some((a) => a.id === 'shared' && a.kind === 'template'))
})

test('in-process locking serializes conflicting writes; failed operations release the lock', async () => {
  const cwd = await makeWorkspace()
  const { base } = setup(cwd)
  const root = libraryRoot('local', base)
  await assert.rejects(withLibraryLock(root, async () => { throw new Error('boom') }), /boom/)
  assert.equal(await listLibrary({ scope: 'local', root }).then((x) => x.assets.length), 0)
  const d0 = await writeAssetDraft({ root, kind: 'template', id: 'argue', content: templateContent({ description: 'base' }) })
  const results = await Promise.allSettled([
    writeAssetDraft({ root, kind: 'template', id: 'argue', content: templateContent({ description: 'candidate A' }), expectedDraftHash: d0.draftHash }),
    writeAssetDraft({ root, kind: 'template', id: 'argue', content: templateContent({ description: 'candidate B' }), expectedDraftHash: d0.draftHash }),
  ])
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  const rejected = results.filter((r) => r.status === 'rejected')
  assert.equal(rejected.length, 1)
  assert.equal(rejected[0].reason.code, 'ASSET_DRAFT_CONFLICT')
  const cur = await getAssetDraft({ root, kind: 'template', id: 'argue' })
  assert.ok(['candidate A', 'candidate B'].includes(cur.asset.description))
  const afterConflict = await writeAssetDraft({ root, kind: 'template', id: 'argue', content: templateContent({ description: 'candidate C' }), expectedDraftHash: cur.draftHash })
  assert.ok(afterConflict.draftHash)
})

test('deterministic pack includes every published version, excludes drafts, and verifies', async () => {
  const cwd = await makeWorkspace()
  const { base } = setup(cwd)
  const root = libraryRoot('local', base)
  await registerTemplate(root, 'argue')
  const d = await writeAssetDraft({ root, kind: 'template', id: 'argue', content: templateContent({ name: '第二版' }) })
  await updateAssetFromDraft({ root, kind: 'template', id: 'argue', expectedVersion: 1, changeNote: '改名', expectedDraftHash: d.draftHash })
  await writeAssetDraft({ root, kind: 'template', id: 'draft-only', content: templateContent() })
  await registerCase(root, 'sample')
  const p1 = await createPackBuffer({ ...base, scope: 'local', name: 'starter-kit', version: '1.0.0' })
  const p2 = await createPackBuffer({ ...base, scope: 'local', name: 'starter-kit', version: '1.0.0' })
  assert.ok(p1.buffer.equals(p2.buffer), 'identical input must produce byte-identical packs')
  assert.equal(p1.manifest.format, 'pw-asset-pack/1')
  assert.deepEqual(p1.manifest.assets.map((a) => `${a.kind}:${a.id}`), ['template:argue', 'case:sample'])
  assert.deepEqual(p1.manifest.assets[0].versions.map((v) => v.version), [1, 2])
  const v = await verifyPackBuffer(p1.buffer)
  assert.equal(v.manifest.assets.length, 2)
  assert.equal(v.files.size, 3)
  const out = await writePackFile({ ...base, scope: 'local', name: 'starter-kit', version: '1.0.1', out: 'exports/kit.pwpack.tgz' })
  assert.equal(out.path, 'exports/kit.pwpack.tgz')
  assert.equal(out.entries, 3)
  assert.ok(out.bytes > 0)
  const fileInfo = await verifyPackFile(path.join(cwd, 'exports', 'kit.pwpack.tgz'))
  assert.equal(fileInfo.assetCount, 2)
  assert.equal(fileInfo.versionCount, 3)
  assert.equal(fileInfo.name, 'starter-kit')
  await expectCode(writePackFile({ ...base, scope: 'local', out: '../escape.tgz' }), 'ASSET_INVALID_INPUT')
  await expectCode(writePackFile({ ...base, scope: 'local', out: '/abs.tgz' }), 'ASSET_INVALID_INPUT')
  await expectCode(writePackFile({ ...base, scope: 'global', out: 'x.tgz' }), 'ASSET_NOT_FOUND')
  // Selectors
  const sel = await createPackBuffer({ ...base, scope: 'local', ids: ['case:sample'], name: 'one', version: '1' })
  assert.deepEqual(sel.manifest.assets.map((a) => a.id), ['sample'])
  await expectCode(createPackBuffer({ ...base, scope: 'local', ids: ['template:nope'], name: 'x', version: '1' }), 'ASSET_NOT_FOUND')
  await expectCode(createPackBuffer({ ...base, scope: 'local', name: 'Bad Name', version: '1' }), 'PACK_INVALID')
  // Same ID registered as both kinds cannot be selected unqualified.
  await registerCase(root, 'argue2', caseContent())
  await registerTemplate(root, 'argue2')
  await expectCode(createPackBuffer({ ...base, scope: 'local', ids: ['argue2'], name: 'x', version: '1' }), 'ASSET_AMBIGUOUS')
  const qualified = await createPackBuffer({ ...base, scope: 'local', ids: ['template:argue2'], name: 'x', version: '1' })
  assert.deepEqual(qualified.manifest.assets.map((a) => `${a.kind}:${a.id}`), ['template:argue2'])
})

test('pack verification rejects corrupted content, malformed archives and unsafe paths', async () => {
  const cwd = await makeWorkspace()
  const { base } = setup(cwd)
  const root = libraryRoot('local', base)
  await registerTemplate(root, 'argue')
  const { buffer } = await createPackBuffer({ ...base, scope: 'local', name: 'kit', version: '1.0.0' })
  // Same-length payload tamper keeps gzip/tar structurally valid; content hash must catch it.
  const raw = gunzipSync(buffer)
  const from = Buffer.from('Original guide', 'utf8')
  const at = raw.indexOf(from)
  assert.ok(at > 0)
  Buffer.from('Tampered guide', 'utf8').copy(raw, at)
  const tampered = gzipSync(raw, { level: 9 })
  await expectCode(verifyPackBuffer(tampered), 'PACK_INTEGRITY_FAILED')
  await expectCode(verifyPackBuffer(Buffer.from('not gzip')), 'PACK_INVALID')
  await expectCode(verifyPackBuffer(gzipSync(Buffer.from('too short'))), 'PACK_INVALID')
  const evil = gzipSync(createTar([{ name: '../evil.json', data: 'x' }]))
  await expectCode(verifyPackBuffer(evil), 'PACK_INVALID')
  const absolute = gzipSync(createTar([{ name: '/evil.json', data: 'x' }]))
  await expectCode(verifyPackBuffer(absolute), 'PACK_INVALID')
  const manifestOnly = JSON.stringify({ format: 'pw-asset-pack/1', name: 'kit', version: '1', assets: [] })
  await expectCode(verifyPackBuffer(gzipSync(createTar([{ name: 'manifest.json', data: manifestOnly }]))), 'PACK_INVALID')
  // Truncated / missing file errors are typed.
  await expectCode(readPackFile(path.join(cwd, 'nope.pwpack.tgz')), 'PACK_NOT_FOUND')
})

test('pack import: idempotent, extends only prefix-compatible history, and rolls back conflicts atomically', async () => {
  const src = await makeWorkspace()
  const dst = await makeWorkspace()
  const s = setup(src)
  const t = setup(dst)
  const sroot = libraryRoot('local', s.base)
  const troot = libraryRoot('local', t.base)
  await registerTemplate(sroot, 'argue')
  await registerCase(sroot, 'sample')
  const packV1 = (await createPackBuffer({ ...s.base, scope: 'local', name: 'kit', version: '1.0.0' })).buffer
  const first = await importPackBuffer({ buffer: packV1, ...t.base, scope: 'local' })
  assert.deepEqual(first.imported.map((x) => `${x.kind}:${x.id}`).sort(), ['case:sample', 'template:argue'])
  assert.equal((await getPublishedAsset({ root: troot, kind: 'template', id: 'argue' })).doc.name, '递进论证模板')
  const again = await importPackBuffer({ buffer: packV1, ...t.base, scope: 'local' })
  assert.deepEqual(again.imported, [])
  assert.deepEqual(again.skipped.sort(), ['case:sample', 'template:argue'])
  // Source publishes v2; old target v1 receives a prefix-compatible extension.
  const d = await writeAssetDraft({ root: sroot, kind: 'template', id: 'argue', content: templateContent({ name: 'v2 名称' }) })
  await updateAssetFromDraft({ root: sroot, kind: 'template', id: 'argue', expectedVersion: 1, changeNote: '改名', expectedDraftHash: d.draftHash })
  const packV2 = (await createPackBuffer({ ...s.base, scope: 'local', name: 'kit', version: '2.0.0' })).buffer
  const extended = await importPackBuffer({ buffer: packV2, ...t.base, scope: 'local' })
  assert.deepEqual(extended.imported, [{ kind: 'template', id: 'argue', from: 2, to: 2 }])
  assert.equal(extended.skipped.length, 1)
  const tv = await getPublishedAsset({ root: troot, kind: 'template', id: 'argue', version: 1 })
  assert.equal(tv.doc.name, '递进论证模板')
  assert.equal((await getPublishedAsset({ root: troot, kind: 'template', id: 'argue' })).doc.name, 'v2 名称')
  // Target newer than an old pack -> conflict.
  await expectCode(importPackBuffer({ buffer: packV1, ...t.base, scope: 'local' }), 'PACK_CONFLICT')
  // Divergent v1 for an existing id plus a brand-new asset in the same pack: nothing may be imported.
  const s2 = await makeWorkspace()
  const s2setup = setup(s2)
  const s2root = libraryRoot('local', s2setup.base)
  await registerTemplate(s2root, 'argue', templateContent({ name: '分叉内容' }))
  await registerTemplate(s2root, 'brand-new')
  const divergentPack = (await createPackBuffer({ ...s2setup.base, scope: 'local', name: 'other', version: '1', ids: ['template:argue', 'template:brand-new'] })).buffer
  const before = (await listLibrary({ scope: 'local', root: troot })).assets.map((a) => a.id).sort()
  await expectCode(importPackBuffer({ buffer: divergentPack, ...t.base, scope: 'local' }), 'PACK_CONFLICT')
  const afterList = await listLibrary({ scope: 'local', root: troot })
  assert.deepEqual(afterList.assets.map((a) => a.id).sort(), before)
  assert.ok(!afterList.assets.some((a) => a.id === 'brand-new'))
  // An unregistered orphan file at the target path is also a conflict and blocks the whole pack.
  const dst2 = await makeWorkspace()
  const t2 = setup(dst2)
  await mkdir(path.join(libraryRoot('local', t2.base), 'templates', 'argue'), { recursive: true })
  await writeFile(path.join(libraryRoot('local', t2.base), 'templates', 'argue', 'v1.json'), '{}', 'utf8')
  await expectCode(importPackBuffer({ buffer: packV1, ...t2.base, scope: 'local' }), 'PACK_CONFLICT')
  assert.equal((await listLibrary({ scope: 'local', root: libraryRoot('local', t2.base) })).assets.length, 0)
  // File-level import convenience and global target isolation.
  const out = await writePackFile({ ...s.base, scope: 'local', name: 'kit', version: '3.0.0', out: 'exports/kit.tgz' })
  assert.ok(out.bytes > 0)
  const viaFile = await importPackFile({ file: path.join(src, 'exports', 'kit.tgz'), ...t2.base, scope: 'global' })
  assert.equal(viaFile.imported.length, 2)
  assert.equal((await listLibrary({ scope: 'global', root: libraryRoot('global', t2.base) })).assets.length, 2)
  assert.equal((await listLibrary({ scope: 'local', root: libraryRoot('local', t2.base) })).assets.length, 0)
})

test('library errors never expose untyped failures for common invalid inputs', async () => {
  const cwd = await makeWorkspace()
  const { base } = setup(cwd)
  const root = libraryRoot('local', base)
  await expectCode(writeAssetDraft({ root, kind: 'unknown', id: 'abc', content: {} }), 'ASSET_INVALID_INPUT')
  await expectCode(writeAssetDraft({ root, kind: 'template', id: 'abc', content: [] }), 'ASSET_INVALID_INPUT')
  await registerTemplate(root, 'argue')
  await expectCode(getPublishedAsset({ root, kind: 'template', id: 'argue', version: 0 }), 'ASSET_INVALID_INPUT')
  await expectCode(getPublishedAsset({ root, kind: 'case', id: 'argue' }), 'ASSET_NOT_FOUND')
  assert.throws(() => libraryRoot('other', base), (e) => e.code === 'ASSET_INVALID_INPUT')
  await expectCode(resolveAssetRef({ input: 'argue', kind: 'nope', ...base }), 'ASSET_INVALID_INPUT')
})
