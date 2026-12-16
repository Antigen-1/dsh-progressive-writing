import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { normalizeConfig } from '../lib/engine.js'
import { registerTools } from '../lib/tools.js'
import { libraryRoot } from '../lib/assets.js'
import { makeFake, makeWorkspace } from './helpers.js'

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
const TEMPLATE = {
  name: '递进论证模板',
  genre: '议论文',
  language: '中文',
  description: '从现象到主张的递进结构',
  thesisGuide: '用一个可辩护的中心主张统领全文。',
  units: [
    { title: '提出问题', goal: '交代背景与争议', keyPoints: ['现象', '分歧'], weight: 2 },
    { title: '展开论证', goal: '用证据支撑主张', keyPoints: ['证据', '限定条件'], weight: 1, transitionFromPrevious: '承接现象提出判断' },
  ],
  avoid: ['空泛口号'],
  tags: ['议论文'],
}
const CASE = {
  title: '一篇结构清晰的评论',
  genre: '评论',
  language: '中文',
  source: 'materials/case.md',
  license: 'CC BY 4.0',
  tags: ['评论'],
  text: '先给结论，再用数据支撑，最后收束观点。数据来自公开报告，结论保持克制。',
  analysis: ANALYSIS,
}

async function setup(options = {}) {
  const cwd = await makeWorkspace()
  const { fake: injectedFake, ...configOptions } = options
  const config = normalizeConfig({ globalLibraryDir: path.join(cwd, 'global-library'), ...configOptions })
  const fake = injectedFake ?? makeFake()
  const registered = []
  const ctx = {
    tools: { register: (t) => registered.push(t) },
    get: (name) => (name === 'workingDirectory' ? { ensure: async () => cwd } : undefined),
  }
  await registerTools(ctx, { config, adapter: fake })
  const t = Object.fromEntries(registered.map((x) => [x.name, x]))
  const exec = (extra = {}) => ({ agent: { id: 'asset-tool-test' }, signal: new AbortController().signal, ...extra })
  const render = (name, args, value) => t[name].output.render(args, value)[0].text
  return { cwd, config, fake, t, exec, render, stateDir: config.stateDir }
}

test('asset tools: draft → list → register → new draft → update, with rendered confirmations', async () => {
  const { config, fake, t, exec, render, cwd } = await setup()
  const before = await t.pw_asset_list.execute({}, exec())
  assert.equal(before.ok, true)
  assert.deepEqual(before.libraries.map((l) => l.scope), ['local', 'global'])
  assert.equal(before.libraries[0].integrity, 'ok')
  assert.equal(existsSync(path.join(cwd, config.stateDir, 'library')), false, 'list must be read-only')
  assert.equal(existsSync(path.join(cwd, 'global-library')), false, 'list must not create the global library')
  assert.ok(render('pw_asset_list', {}, before).includes('（空）'))

  const w1 = await t.pw_asset_write.execute({ scope: 'local', kind: 'template', id: 'argue', content: TEMPLATE }, exec())
  assert.equal(w1.ok, true, JSON.stringify(w1))
  assert.equal(w1.action, 'draft_written')
  assert.equal(w1.analysis, 'provided')
  assert.match(w1.draftHash, /^[a-f0-9]{64}$/)
  assert.equal(fake.calls.length, 0)
  assert.ok(render('pw_asset_write', {}, w1).includes(w1.draftHash))
  const listed = await t.pw_asset_list.execute({ scope: 'local' }, exec())
  assert.equal(listed.libraries[0].drafts.length, 1)
  assert.equal(listed.libraries[0].drafts[0].registered, false)
  assert.equal(listed.libraries[0].drafts[0].draftHash, w1.draftHash)
  // Overwrite without / with stale expected hash fails without touching the draft.
  const conflict = await t.pw_asset_write.execute({ scope: 'local', kind: 'template', id: 'argue', content: { ...TEMPLATE, name: '另一版' } }, exec())
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'ASSET_DRAFT_CONFLICT')
  assert.ok(render('pw_asset_write', {}, conflict).includes('ASSET_DRAFT_CONFLICT'))
  // Register with the matching draft hash.
  const reg = await t.pw_asset_register.execute({ scope: 'local', kind: 'template', id: 'argue', expectedDraftHash: w1.draftHash }, exec())
  assert.equal(reg.ok, true, JSON.stringify(reg))
  assert.equal(reg.version, 1)
  assert.ok(render('pw_asset_register', {}, reg).includes('已注册'))
  const regAgain = await t.pw_asset_register.execute({ scope: 'local', kind: 'template', id: 'argue', expectedDraftHash: w1.draftHash }, exec())
  assert.equal(regAgain.ok, false)
  assert.equal(regAgain.code, 'ASSET_DRAFT_NOT_FOUND')

  const w2 = await t.pw_asset_write.execute({ scope: 'local', kind: 'template', id: 'argue', content: { ...TEMPLATE, name: '第二版' } }, exec())
  assert.equal(w2.ok, true)
  const stale = await t.pw_asset_update.execute({ scope: 'local', kind: 'template', id: 'argue', expectedVersion: 2, changeNote: '改名', expectedDraftHash: w2.draftHash }, exec())
  assert.equal(stale.code, 'ASSET_VERSION_CONFLICT')
  const up = await t.pw_asset_update.execute({ scope: 'local', kind: 'template', id: 'argue', expectedVersion: 1, changeNote: '改名', expectedDraftHash: w2.draftHash }, exec())
  assert.equal(up.ok, true, JSON.stringify(up))
  assert.equal(up.version, 2)
  assert.ok(render('pw_asset_update', {}, up).includes('v2'))
  const after = await t.pw_asset_list.execute({ scope: 'all' }, exec())
  assert.equal(after.libraries[0].assets.length, 1)
  assert.equal(after.libraries[0].assets[0].latestVersion, 2)
  assert.equal(after.libraries[0].drafts.length, 0)
  assert.equal(after.libraries[1].assets.length, 0)
})

test('case write auto-analyzes via independent offline subagent only when analysis is omitted', async () => {
  const { fake, t, exec, render, config, cwd } = await setup()
  const provided = await t.pw_asset_write.execute({ scope: 'local', kind: 'case', id: 'provided', content: CASE }, exec())
  assert.equal(provided.ok, true, JSON.stringify(provided))
  assert.equal(provided.analysis, 'provided')
  assert.equal(fake.counts.caseAnalyst, 0)
  const without = { ...CASE }
  delete without.analysis
  const auto = await t.pw_asset_write.execute({ scope: 'local', kind: 'case', id: 'auto', content: without }, exec())
  assert.equal(auto.ok, true, JSON.stringify(auto))
  assert.equal(auto.analysis, 'generated')
  assert.equal(fake.counts.caseAnalyst, 1)
  const call = fake.callsOf('caseAnalyst')[0]
  assert.equal(call.network, false)
  assert.ok(call.prompt.includes('先给结论，再用数据支撑'))
  assert.equal(call.schema.properties.accessible.type, 'boolean')
  assert.ok(render('pw_asset_write', {}, auto).includes('离线子代理'))
  const listed = await t.pw_asset_list.execute({ scope: 'local' }, exec())
  assert.deepEqual(listed.libraries[0].drafts.map((d) => d.id).sort(), ['auto', 'provided'])
  const root = libraryRoot('local', { cwd, stateDir: config.stateDir, config })
  const raw = JSON.parse(await readFile(path.join(root, 'drafts', 'cases', 'auto.json'), 'utf8'))
  assert.equal(raw.asset.analysis.accessible, true)
  assert.equal(raw.asset.analysis.applicability, '可借鉴“概念→数据→观点”的推进方式，不照搬范文题材。')
  assert.equal(raw.asset.text, CASE.text)
})

test('case auto-analysis retries schema failures, reports typed failure, and writes nothing on failure or abort', async () => {
  const bad = { accessible: 'yes', genreFeatures: [], structureMoves: [], transitions: [], tone: [], formatFeatures: [], evidence: [], applicability: '' }
  const retryFake = makeFake({ caseAnalyst: [bad, undefined] })
  const s1 = await setup({ fake: retryFake, maxSubagentRetries: 1 })
  const content = { ...CASE }
  delete content.analysis
  const ok = await s1.t.pw_asset_write.execute({ scope: 'local', kind: 'case', id: 'retry-ok', content }, s1.exec())
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.equal(ok.analysis, 'generated')
  assert.equal(s1.fake.counts.caseAnalyst, 2)
  assert.ok(s1.fake.callsOf('caseAnalyst')[1].prompt.includes('上一次输出未通过结构校验'))

  const alwaysBad = makeFake({ caseAnalyst: bad })
  const s2 = await setup({ fake: alwaysBad, maxSubagentRetries: 1 })
  const failed = await s2.t.pw_asset_write.execute({ scope: 'local', kind: 'case', id: 'retry-bad', content }, s2.exec())
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'ASSET_ANALYSIS_FAILED')
  assert.equal(alwaysBad.counts.caseAnalyst, 2)
  assert.ok(s2.render('pw_asset_write', {}, failed).includes('未写入任何草稿'))
  const root2 = libraryRoot('local', { cwd: s2.cwd, stateDir: s2.config.stateDir, config: s2.config })
  assert.equal(existsSync(path.join(root2, 'drafts', 'cases', 'retry-bad.json')), false)
  assert.equal((await s2.t.pw_asset_list.execute({ scope: 'local' }, s2.exec())).libraries[0].drafts.length, 0)
  // Pre-validation stops obviously malformed content before any subagent call.
  const invalid = await s2.t.pw_asset_write.execute({ scope: 'local', kind: 'case', id: 'bad-base', content: { ...content, text: '' } }, s2.exec())
  assert.equal(invalid.ok, false)
  assert.equal(invalid.code, 'ASSET_INVALID_INPUT')
  assert.equal(alwaysBad.counts.caseAnalyst, 2)

  // Aborted signal: adapter still called in this injected fake, but no draft is written because auto analyze checks signal first.
  const s3 = await setup()
  const controller = new AbortController()
  controller.abort()
  const aborted = await s3.t.pw_asset_write.execute({ scope: 'local', kind: 'case', id: 'aborted', content }, s3.exec({ signal: controller.signal }))
  assert.equal(aborted.ok, false)
  assert.equal(aborted.code, 'ABORTED')
  assert.equal(s3.fake.counts.caseAnalyst, 0)
  // Unknown fields in the content still fail typed.
  const extra = await s3.t.pw_asset_write.execute({ scope: 'local', kind: 'template', id: 'extra', content: { ...TEMPLATE, injected: true } }, s3.exec())
  assert.equal(extra.code, 'ASSET_INVALID_INPUT')
})

test('asset pack tool: pack, verify, import with scope checks and workspace-confined paths', async () => {
  const { t, exec, render, cwd, config } = await setup({ stateDir: '.pw-custom' })
  const w = await t.pw_asset_write.execute({ scope: 'local', kind: 'template', id: 'argue', content: TEMPLATE }, exec())
  await t.pw_asset_register.execute({ scope: 'local', kind: 'template', id: 'argue', expectedDraftHash: w.draftHash }, exec())
  const wc = await t.pw_asset_write.execute({ scope: 'local', kind: 'case', id: 'sample', content: CASE }, exec())
  await t.pw_asset_register.execute({ scope: 'local', kind: 'case', id: 'sample', expectedDraftHash: wc.draftHash }, exec())
  // Default output under configured stateDir; selectors narrow the pack.
  const pack = await t.pw_asset_pack.execute({ action: 'pack', scope: 'local', ids: ['template:argue'], name: 'starter', version: '1.2.3' }, exec())
  assert.equal(pack.ok, true, JSON.stringify(pack))
  assert.equal(pack.action, 'packed')
  assert.equal(pack.path, '.pw-custom/packages/starter.pwpack.tgz')
  assert.equal(pack.manifest.assets.length, 1)
  assert.equal(pack.bytes > 0, true)
  assert.ok(render('pw_asset_pack', {}, pack).includes('starter@1.2.3'))
  const verify = await t.pw_asset_pack.execute({ action: 'verify', file: pack.path }, exec())
  assert.equal(verify.ok, true, JSON.stringify(verify))
  assert.equal(verify.assetCount, 1)
  assert.equal(verify.versionCount, 1)
  assert.ok(render('pw_asset_pack', {}, verify).includes('资产包校验通过'))
  // Import to global target; local target already has identical content so it would be idempotent.
  const imported = await t.pw_asset_pack.execute({ action: 'import', scope: 'global', file: pack.path }, exec())
  assert.equal(imported.ok, true, JSON.stringify(imported))
  assert.equal(imported.imported.length, 1)
  assert.equal(imported.imported[0].kind, 'template')
  assert.ok(render('pw_asset_pack', {}, imported).includes('global'))
  const globalList = await t.pw_asset_list.execute({ scope: 'global' }, exec())
  assert.deepEqual(globalList.libraries[0].assets.map((a) => a.id), ['argue'])
  assert.equal(globalList.libraries[0].assets[0].name, '递进论证模板')
  const again = await t.pw_asset_pack.execute({ action: 'import', scope: 'global', file: pack.path }, exec())
  assert.equal(again.imported.length, 0)
  assert.deepEqual(again.skipped, ['template:argue'])
  // Missing required per-action scope.
  assert.equal((await t.pw_asset_pack.execute({ action: 'pack' }, exec())).code, 'ASSET_INVALID_INPUT')
  assert.equal((await t.pw_asset_pack.execute({ action: 'import', file: pack.path }, exec())).code, 'ASSET_INVALID_INPUT')
  // Workspace-confined file arguments.
  for (const file of ['', '../outside.tgz', '/abs.tgz', 'C:/x.tgz', 'a\0b']) {
    const bad = await t.pw_asset_pack.execute({ action: 'verify', file }, exec())
    assert.equal(bad.ok, false)
    assert.equal(bad.code, 'ASSET_INVALID_INPUT', `file=${JSON.stringify(file)}`)
  }
  const escape = await t.pw_asset_pack.execute({ action: 'pack', scope: 'local', out: '../escape.tgz' }, exec())
  assert.equal(escape.code, 'ASSET_INVALID_INPUT')
  assert.equal((await t.pw_asset_pack.execute({ action: 'verify', file: '.pw-custom/nope.tgz' }, exec())).code, 'PACK_NOT_FOUND')
  assert.equal((await t.pw_asset_pack.execute({ action: 'explode' }, exec())).code, 'ASSET_INVALID_INPUT')
  // Tampered pack reported as structural failure, never imported.
  const raw = await readFile(path.join(cwd, pack.path))
  raw[raw.length - 5] ^= 0x01
  await writeFile(path.join(cwd, '.pw-custom', 'bad.tgz'), raw)
  const badVerify = await t.pw_asset_pack.execute({ action: 'verify', file: '.pw-custom/bad.tgz' }, exec())
  assert.equal(badVerify.ok, false)
  assert.ok(['PACK_INTEGRITY_FAILED', 'PACK_INVALID'].includes(badVerify.code), JSON.stringify(badVerify))
  const badImport = await t.pw_asset_pack.execute({ action: 'import', scope: 'local', file: '.pw-custom/bad.tgz' }, exec())
  assert.equal(badImport.ok, false)
})

test('asset tools return typed failures for unexpected I/O errors and isolate scopes', async () => {
  const { t, exec, cwd, config, fake } = await setup()
  const w = await t.pw_asset_write.execute({ scope: 'global', kind: 'template', id: 'g-template', content: TEMPLATE }, exec())
  assert.equal(w.ok, true)
  // Local library is still empty.
  const local = await t.pw_asset_list.execute({ scope: 'local' }, exec())
  assert.equal(local.libraries[0].assets.length, 0)
  assert.equal(local.libraries[0].drafts.length, 0)
  const global = await t.pw_asset_list.execute({ scope: 'global' }, exec())
  assert.equal(global.libraries[0].drafts.length, 1)
  // A directory where a draft file should be makes the read fail as typed integrity error (not crash).
  const root = libraryRoot('local', { cwd, stateDir: config.stateDir, config })
  const draftDir = path.join(root, 'drafts', 'templates', 'broken.json')
  await mkdir(draftDir, { recursive: true })
  const broken = await t.pw_asset_list.execute({ scope: 'local' }, exec())
  assert.equal(broken.ok, true)
  const d = broken.libraries[0].drafts.find((x) => x.id === 'broken')
  assert.ok(d)
  assert.equal(d.integrity, 'failed')
  assert.ok(String(d.error).length > 0)
  // Invalid enum-like arguments never reach the store.
  const badScope = await t.pw_asset_write.execute({ scope: 'remote', kind: 'template', id: 'abc', content: TEMPLATE }, exec())
  assert.equal(badScope.code, 'ASSET_INVALID_INPUT')
  assert.equal(fake.calls.length, 0)
  await rm(draftDir, { recursive: true, force: true })
})
