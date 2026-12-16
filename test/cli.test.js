import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, mkdir, stat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { gzipSync, gunzipSync } from 'node:zlib'
import { makeWorkspace } from './helpers.js'
import { runCli } from '../bin/dsh-pw-assets.js'

const execFileP = promisify(execFile)
const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'dsh-pw-assets.js')

const TEMPLATE = {
  name: 'CLI 测试模板',
  genre: '议论文',
  language: '中文',
  description: '用于离线 CLI 测试的模板',
  thesisGuide: '先提出主张，再给出两条理由。',
  units: [
    { title: '引入', goal: '交代问题', keyPoints: ['现象'], weight: 1 },
    { title: '论证', goal: '说明理由', keyPoints: ['理由一', '理由二'], weight: 2, transitionFromPrevious: '承接现象' },
  ],
  tags: ['测试'],
}
const ANALYSIS = {
  accessible: true,
  genreFeatures: ['直接'],
  structureMoves: ['总—分'],
  transitions: ['因果'],
  tone: ['平实'],
  formatFeatures: ['短段'],
  evidence: [{ point: '举例', location: '第1段' }],
  applicability: '仅用于 CLI 测试。',
}
const CASE = {
  title: 'CLI 测试案例', genre: '评论', language: '中文', source: 'cli-fixture.json', tags: [],
  text: '这是一段用于测试的范文原文，观点清楚，语言平实。', analysis: ANALYSIS,
}

async function run(argv, cwd, env = {}) {
  let out = ''
  let err = ''
  const code = await runCli(argv, {
    cwd,
    env,
    stdout: { write: (s) => { out += s } },
    stderr: { write: (s) => { err += s } },
  })
  let json
  try { json = JSON.parse(out) } catch { /* non-json */ }
  return { code, out, err, json }
}

test('CLI help, usage errors and exit codes are stable', async () => {
  const cwd = await makeWorkspace()
  const bin = await execFileP(process.execPath, [CLI, '--help'], { cwd, encoding: 'utf8' })
  assert.ok(bin.stdout.includes('dsh-pw-assets') && bin.stdout.includes('pwpack'))
  assert.equal(bin.stderr, '')
  const noArgs = await run([], cwd)
  assert.equal(noArgs.code, 2)
  assert.ok(noArgs.out.includes('用法'))
  const unknown = await run(['frobnicate'], cwd)
  assert.equal(unknown.code, 2)
  assert.ok(unknown.err.includes('未知命令'))
  const badOption = await run(['list', '--bogus', 'x'], cwd)
  assert.equal(badOption.code, 2)
  const missingValue = await run(['write', 'local', 'template', 'x', '--file'], cwd)
  assert.equal(missingValue.code, 2)
  assert.ok(missingValue.err.includes('缺少值'))
  const badScope = await run(['write', 'remote', 'template', 'abc', '--file', 'x.json'], cwd)
  assert.equal(badScope.code, 2)
  const tooMany = await run(['list', 'local', 'extra'], cwd)
  assert.equal(tooMany.code, 2)
  const badState = await run(['list', '--state-dir', '../evil'], cwd)
  assert.equal(badState.code, 2)
  const badGlobal = await run(['list', '--global-dir', 'relative/path'], cwd)
  assert.equal(badGlobal.code, 2)
  assert.ok(badGlobal.err.includes('INVALID_CONFIG'))
  const jsonErr = await run(['list', '--global-dir', 'relative/path', '--json'], cwd)
  assert.equal(jsonErr.code, 2)
  assert.equal(JSON.parse(jsonErr.err).ok, false)
})

test('CLI full offline flow: write only drafts, explicit register/update, list, pack, verify, import', async () => {
  const cwd = await makeWorkspace()
  const globalDir = path.join(cwd, 'global-library')
  const common = ['--cwd', cwd, '--global-dir', globalDir, '--json']
  await writeFile(path.join(cwd, 'template.json'), JSON.stringify(TEMPLATE), 'utf8')
  await writeFile(path.join(cwd, 'case-no-analysis.json'), JSON.stringify({ ...CASE, analysis: undefined }), 'utf8')
  await writeFile(path.join(cwd, 'case.json'), JSON.stringify(CASE), 'utf8')
  await writeFile(path.join(cwd, 'broken.json'), '{not json', 'utf8')

  // list is read-only and does not create either library.
  const empty = await run(['list', ...common], cwd)
  assert.equal(empty.code, 0, empty.err)
  assert.equal(empty.json.ok, true)
  assert.deepEqual(empty.json.libraries.map((l) => l.scope), ['local', 'global'])
  assert.equal(empty.json.libraries[0].integrity, 'ok')
  await assert.rejects(stat(path.join(cwd, '.progressive-writing', 'library')))

  // write: only writes a draft, never publishes.
  const w = await run(['write', 'local', 'template', 'argue', '--file', 'template.json', ...common], cwd)
  assert.equal(w.code, 0, w.err)
  assert.equal(w.json.action, 'draft_written')
  assert.match(w.json.draftHash, /^[a-f0-9]{64}$/)
  const draftFile = path.join(cwd, '.progressive-writing', 'library', 'drafts', 'templates', 'argue.json')
  assert.ok((await stat(draftFile)).isFile())
  await assert.rejects(stat(path.join(cwd, '.progressive-writing', 'library', 'templates', 'argue', 'v1.json')))
  const listedDraft = await run(['list', 'local', ...common], cwd)
  assert.equal(listedDraft.json.libraries[0].drafts.length, 1)
  assert.equal(listedDraft.json.libraries[0].assets.length, 0)

  // write conflicts and malformed input produce nonzero exits with typed codes.
  const wNoHash = await run(['write', 'local', 'template', 'argue', '--file', 'template.json', ...common], cwd)
  assert.equal(wNoHash.code, 1)
  assert.equal(JSON.parse(wNoHash.err).code, 'ASSET_DRAFT_CONFLICT')
  const caseMissing = await run(['write', 'local', 'case', 'sample', '--file', 'case-no-analysis.json', ...common], cwd)
  assert.equal(caseMissing.code, 1)
  assert.equal(JSON.parse(caseMissing.err).code, 'ASSET_INVALID_INPUT')
  assert.ok(JSON.parse(caseMissing.err).error.includes('analysis'))
  const broken = await run(['write', 'local', 'template', 'argue', '--file', 'broken.json', ...common], cwd)
  assert.equal(broken.code, 1)
  const noFile = await run(['write', 'local', 'template', 'argue', '--file', 'missing.json', ...common], cwd)
  assert.equal(noFile.code, 1)
  assert.ok(noFile.err.includes('无法读取或解析'))

  // register: wrong hash fails, correct hash publishes v1 and consumes draft.
  const badReg = await run(['register', 'local', 'template', 'argue', '--draft-hash', '0'.repeat(64), ...common], cwd)
  assert.equal(badReg.code, 1)
  assert.equal(JSON.parse(badReg.err).code, 'ASSET_DRAFT_CONFLICT')
  const reg = await run(['register', 'local', 'template', 'argue', '--draft-hash', w.json.draftHash, ...common], cwd)
  assert.equal(reg.code, 0, reg.err)
  assert.equal(reg.json.version, 1)
  assert.equal(reg.json.action, 'registered')
  await assert.rejects(stat(draftFile))
  const humanReg = await run(['register', 'local', 'template', 'argue', '--draft-hash', w.json.draftHash], cwd)
  assert.equal(humanReg.code, 1)
  assert.ok(humanReg.err.includes('✗'))

  // case with analysis works via CLI, no model call.
  const cw = await run(['write', 'local', 'case', 'sample', '--file', 'case.json', ...common], cwd)
  assert.equal(cw.code, 0, cw.err)
  const cr = await run(['register', 'local', 'case', 'sample', '--draft-hash', cw.json.draftHash, ...common], cwd)
  assert.equal(cr.code, 0, cr.err)

  // new draft → update with wrong version then correct version.
  // Registering consumed the old draft, so the v2 draft is written without expectedDraftHash.
  await writeFile(path.join(cwd, 'template-v2.json'), JSON.stringify({ ...TEMPLATE, name: 'CLI 测试模板（修订）' }), 'utf8')
  const w2 = await run(['write', 'local', 'template', 'argue', '--file', 'template-v2.json', ...common], cwd)
  assert.equal(w2.code, 0, w2.err)
  assert.notEqual(w2.json.draftHash, w.json.draftHash)
  const staleExpected = await run(['write', 'local', 'template', 'argue', '--file', 'template-v2.json', '--expected-draft-hash', w2.json.draftHash, ...common], cwd)
  assert.equal(staleExpected.code, 0, staleExpected.err)
  const badUp = await run(['update', 'local', 'template', 'argue', '--expected-version', '2', '--change-note', '改版', '--draft-hash', w2.json.draftHash, ...common], cwd)
  assert.equal(badUp.code, 1)
  assert.equal(JSON.parse(badUp.err).code, 'ASSET_VERSION_CONFLICT')
  const badVersion = await run(['update', 'local', 'template', 'argue', '--expected-version', 'abc', '--change-note', '改版', '--draft-hash', w2.json.draftHash, ...common], cwd)
  assert.equal(badVersion.code, 2)
  const badNote = await run(['update', 'local', 'template', 'argue', '--expected-version', '1', '--change-note', '  ', '--draft-hash', w2.json.draftHash, ...common], cwd)
  assert.equal(badNote.code, 2)
  const up = await run(['update', 'local', 'template', 'argue', '--expected-version', '1', '--change-note', '内容更新到 v2', '--draft-hash', w2.json.draftHash, ...common], cwd)
  assert.equal(up.code, 0, up.err)
  assert.equal(up.json.version, 2)
  const listed = await run(['list', 'local', ...common], cwd)
  assert.equal(listed.json.libraries[0].assets.length, 2)
  const argued = listed.json.libraries[0].assets.find((a) => a.id === 'argue')
  assert.equal(argued.latestVersion, 2)
  assert.deepEqual(argued.versions.map((v) => v.version), [1, 2])
  assert.equal(argued.integrity, 'ok')
  const humanList = await run(['list', 'local'], cwd)
  assert.ok(humanList.out.includes('完整性正常') && humanList.out.includes('v2'))

  // pack / verify / import into global.
  const pack = await run(['pack', 'local', '--ids', 'template:argue,case:sample', '--name', 'cli-kit', '--version', '1.2.3', ...common], cwd)
  assert.equal(pack.code, 0, pack.err)
  assert.equal(pack.json.path, '.progressive-writing/packages/cli-kit.pwpack.tgz')
  assert.equal(pack.json.manifest.assets.length, 2)
  assert.ok((await stat(path.join(cwd, pack.json.path))).isFile())
  const verify = await run(['verify', pack.json.path, ...common], cwd)
  assert.equal(verify.code, 0, verify.err)
  assert.equal(verify.json.assetCount, 2)
  assert.equal(verify.json.versionCount, 3)
  const humanVerify = await run(['verify', pack.json.path], cwd)
  assert.ok(humanVerify.out.includes('资产包校验通过'))
  const imported = await run(['import', 'global', pack.json.path, ...common], cwd)
  assert.equal(imported.code, 0, imported.err)
  assert.equal(imported.json.imported.length, 2)
  const again = await run(['import', 'global', pack.json.path, ...common], cwd)
  assert.equal(again.code, 0, again.err)
  assert.equal(again.json.imported.length, 0)
  assert.equal(again.json.skipped.length, 2)
  const globalList = await run(['list', 'global', ...common], cwd)
  assert.equal(globalList.json.libraries.length, 1)
  assert.equal(globalList.json.libraries[0].assets.length, 2)
  // local untouched by global import; verify rejects tampered file with exit 1.
  const localList = await run(['list', 'local', ...common], cwd)
  assert.equal(localList.json.libraries[0].assets.find((a) => a.id === 'argue').latestVersion, 2)
  const buffer = await readFile(path.join(cwd, pack.json.path))
  const raw = gunzipSync(buffer)
  const at = raw.indexOf(Buffer.from('CLI 测试模板'))
  assert.ok(at > 0)
  raw[at] ^= 0x01
  await writeFile(path.join(cwd, 'tampered.pwpack.tgz'), gzipSync(raw))
  const badVerify = await run(['verify', 'tampered.pwpack.tgz', ...common], cwd)
  assert.equal(badVerify.code, 1)
  assert.ok(['PACK_INTEGRITY_FAILED', 'PACK_INVALID'].includes(JSON.parse(badVerify.err).code))
  const badImport = await run(['import', 'local', 'tampered.pwpack.tgz', ...common], cwd)
  assert.equal(badImport.code, 1)
})

test('CLI custom --state-dir and environment global-dir are honored; write supports --option=value', async () => {
  const cwd = await makeWorkspace()
  await writeFile(path.join(cwd, 'template.json'), JSON.stringify(TEMPLATE), 'utf8')
  const env = { PW_GLOBAL_LIBRARY_DIR: path.join(cwd, 'env-global') }
  const w = await run(['write', 'local', 'template', 'argue', `--file=template.json`, `--state-dir=.custom-state`, '--json'], cwd, env)
  assert.equal(w.code, 0, w.err)
  assert.ok((await stat(path.join(cwd, '.custom-state', 'library', 'drafts', 'templates', 'argue.json'))).isFile())
  const wg = await run(['write', 'global', 'template', 'global-one', '--file', 'template.json', '--json'], cwd, env)
  assert.equal(wg.code, 0, wg.err)
  assert.ok((await stat(path.join(cwd, 'env-global', 'drafts', 'templates', 'global-one.json'))).isFile())
  const badEnv = await run(['list', '--global-dir', 'not-absolute', '--json'], cwd, env)
  assert.equal(badEnv.code, 2)
})
