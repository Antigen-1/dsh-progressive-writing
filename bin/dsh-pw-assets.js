#!/usr/bin/env node
// Offline CLI for the progressive-writing asset library. It calls exactly the
// same deterministic store/pack functions as the pw_asset_* model tools; it
// never calls a model and never publishes a draft automatically.
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import {
  ASSET_KINDS, defaultGlobalLibraryDir, resolveGlobalLibraryDir, libraryRoot, writeAssetDraft,
  registerAssetDraft, updateAssetFromDraft, listAllLibraries, writePackFile,
  verifyPackFile, importPackFile,
} from '../lib/assets.js'
import { normalizeStateDir } from '../lib/engine.js'
import { renderAssetResult } from '../lib/asset-tools.js'

const USAGE = `dsh-pw-assets — progressive-writing 资产库离线 CLI（不调用模型，不自动发布草稿）

用法：
  dsh-pw-assets write <local|global> <template|case|micro> <id> --file <json>
      [--expected-draft-hash <hash>]       只写草稿；案例 JSON 必须自带 analysis；micro 为微调示例 JSON
  dsh-pw-assets register <local|global> <template|case|micro> <id> --draft-hash <hash>
  dsh-pw-assets update <local|global> <template|case|micro> <id> --expected-version <N>
      --change-note <text> --draft-hash <hash>
  dsh-pw-assets list [local|global|all] [--json]    只读；默认 all
  dsh-pw-assets pack <local|global> [--ids kind:id,case:id,micro:id] [--name assets]
      [--version 1.0.0] [--out <file.pwpack.tgz>]
  dsh-pw-assets verify <file.pwpack.tgz> [--json]   只读完整校验
  dsh-pw-assets import <local|global> <file.pwpack.tgz>

通用选项：--cwd <dir>  --state-dir <relative-dir>  --global-dir <dir>  --json
默认：stateDir=.progressive-writing；globalDir=$PW_GLOBAL_LIBRARY_DIR 或 ~/.dsh/progressive-writing/library
`

function fail(message, code = 1) {
  const error = new Error(message)
  error.exitCode = code
  return error
}

function parse(argv) {
  const positional = []
  const options = {}
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!token.startsWith('--')) { positional.push(token); continue }
    let key = token.slice(2)
    let value
    const eq = key.indexOf('=')
    if (eq >= 0) { value = key.slice(eq + 1); key = key.slice(0, eq) }
    if (key === 'json' || key === 'help') { options[key] = true; continue }
    if (!key) throw fail('无效选项：--', 2)
    if (value === undefined) {
      value = argv[++i]
      if (value === undefined || value.startsWith('--')) throw fail(`选项 --${key} 缺少值`, 2)
    }
    options[key] = value
  }
  return { positional, options }
}

const ALLOWED = {
  write: ['cwd', 'state-dir', 'global-dir', 'json', 'file', 'expected-draft-hash'],
  register: ['cwd', 'state-dir', 'global-dir', 'json', 'draft-hash'],
  update: ['cwd', 'state-dir', 'global-dir', 'json', 'expected-version', 'change-note', 'draft-hash'],
  list: ['cwd', 'state-dir', 'global-dir', 'json'],
  pack: ['cwd', 'state-dir', 'global-dir', 'json', 'ids', 'name', 'version', 'out'],
  verify: ['cwd', 'state-dir', 'global-dir', 'json'],
  import: ['cwd', 'state-dir', 'global-dir', 'json'],
}

function makeEnv(options, env) {
  for (const key of Object.keys(options)) if (!['cwd', 'state-dir', 'global-dir', 'json', 'help'].includes(key)) { /* checked by caller */ }
  const cwd = path.resolve(options.cwd || process.cwd())
  const stateDir = normalizeStateDir(options['state-dir'])
  const rawGlobal = options['global-dir'] || env.PW_GLOBAL_LIBRARY_DIR || defaultGlobalLibraryDir()
  const config = { stateDir, globalLibraryDir: resolveGlobalLibraryDir(rawGlobal) }
  return { cwd, stateDir, config }
}

function print(stream, value, options) {
  if (options.json) stream.write(`${JSON.stringify(value, null, 2)}\n`)
  else stream.write(`${renderAssetResult(value)}\n`)
}

export async function runCli(argv, { cwd = process.cwd(), env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  let parsed
  const jsonRequested = argv.includes('--json') || argv.some((arg) => arg.startsWith('--json='))
  try {
    parsed = parse(argv)
    const [command, ...rest] = parsed.positional
    const options = parsed.options
    if (options.help) { stdout.write(USAGE); return 0 }
    if (!command) { stdout.write(USAGE); return 2 }
    if (!Object.hasOwn(ALLOWED, command)) throw fail(`未知命令：${command}\n\n${USAGE}`, 2)
    const unknown = Object.keys(options).find((k) => !ALLOWED[command].includes(k))
    if (unknown) throw fail(`命令 ${command} 不支持选项 --${unknown}`, 2)
    const runtime = makeEnv({ ...options, cwd: options.cwd || cwd }, env)
    const { config } = runtime
    const base = { cwd: runtime.cwd, stateDir: config.stateDir, config }
    const positionals = (n, usage) => { if (rest.length !== n) throw fail(`参数数量不正确，应为：${usage}`, 2) }
    const scopeArg = (value) => { if (!['local', 'global'].includes(value)) throw fail('scope 必须是 local 或 global', 2); return value }
    const kindArg = (value) => { if (!ASSET_KINDS.includes(value)) throw fail(`kind 必须是 ${ASSET_KINDS.join('、')} 之一`, 2); return value }
    const fileArg = (value, label = '--file') => { if (typeof value !== 'string' || !value.trim()) throw fail(`${label} 必填`, 2); return path.resolve(runtime.cwd, value) }

    if (command === 'write') {
      positionals(3, 'write <scope> <kind> <id> --file <json>')
      const [scope, kind, id] = rest
      scopeArg(scope); kindArg(kind)
      let content
      try { content = JSON.parse((await readFile(fileArg(options.file), 'utf8')).replace(/^\uFEFF/, '')) } catch (error) {
        if (error && error.exitCode) throw error
        throw fail(`无法读取或解析资产 JSON：${error?.message ?? error}`)
      }
      if (!content || typeof content !== 'object' || Array.isArray(content)) throw fail('资产 JSON 顶层必须是对象')
      const saved = await writeAssetDraft({ root: libraryRoot(scope, base), kind, id, content, expectedDraftHash: options['expected-draft-hash'], maxCaseChars: 24000 })
      print(stdout, { ok: true, action: 'draft_written', scope, kind, id, draftHash: saved.draftHash, updatedAt: saved.updatedAt }, options)
      return 0
    }
    if (command === 'register') {
      positionals(3, 'register <scope> <kind> <id> --draft-hash <hash>')
      const [scope, kind, id] = rest
      scopeArg(scope); kindArg(kind)
      if (typeof options['draft-hash'] !== 'string') throw fail('--draft-hash 必填', 2)
      const r = await registerAssetDraft({ root: libraryRoot(scope, base), kind, id, expectedDraftHash: options['draft-hash'] })
      print(stdout, { ok: true, action: 'registered', scope, ...r }, options)
      return 0
    }
    if (command === 'update') {
      positionals(3, 'update <scope> <kind> <id> --expected-version <N> --change-note <text> --draft-hash <hash>')
      const [scope, kind, id] = rest
      scopeArg(scope); kindArg(kind)
      if (!/^[1-9][0-9]*$/.test(options['expected-version'] ?? '')) throw fail('--expected-version 必须是正整数', 2)
      if (typeof options['change-note'] !== 'string' || !options['change-note'].trim()) throw fail('--change-note 必填', 2)
      if (typeof options['draft-hash'] !== 'string') throw fail('--draft-hash 必填', 2)
      const r = await updateAssetFromDraft({ root: libraryRoot(scope, base), kind, id, expectedVersion: Number(options['expected-version']), changeNote: options['change-note'], expectedDraftHash: options['draft-hash'] })
      print(stdout, { ok: true, action: 'updated', scope, ...r }, options)
      return 0
    }
    if (command === 'list') {
      if (rest.length > 1) throw fail('list 参数过多', 2)
      const scope = rest[0] ?? 'all'
      if (!['local', 'global', 'all'].includes(scope)) throw fail('list scope 必须是 local、global 或 all', 2)
      const all = await listAllLibraries(base)
      const libraries = scope === 'all' ? all.libraries : all.libraries.filter((l) => l.scope === scope)
      print(stdout, { ok: true, action: 'listed', scope, libraries }, options)
      return 0
    }
    if (command === 'pack') {
      positionals(1, 'pack <local|global> [--ids ...] [--name ...] [--version ...] [--out ...]')
      const scope = scopeArg(rest[0])
      const ids = options.ids === undefined ? undefined : String(options.ids).split(',').map((x) => x.trim())
      if (ids && ids.some((x) => !x)) throw fail('--ids 不能包含空项', 2)
      const r = await writePackFile({ ...base, scope, ids, name: options.name ?? 'assets', version: options.version ?? '1.0.0', out: options.out })
      print(stdout, { ok: true, action: 'packed', ...r }, options)
      return 0
    }
    if (command === 'verify') {
      positionals(1, 'verify <file>')
      const r = await verifyPackFile(fileArg(rest[0]))
      print(stdout, { ok: true, action: 'pack_verified', ...r }, options)
      return 0
    }
    if (command === 'import') {
      positionals(2, 'import <local|global> <file>')
      const scope = scopeArg(rest[0])
      const r = await importPackFile({ file: fileArg(rest[1]), ...base, scope })
      print(stdout, { ok: true, action: 'pack_imported', ...r }, options)
      return 0
    }
    throw fail('不可达命令分支', 2)
  } catch (error) {
    const code = error?.exitCode ?? (error?.code === 'INVALID_CONFIG' ? 2 : 1)
    const payload = { ok: false, code: error?.code ?? 'CLI_ERROR', error: error?.message ?? String(error) }
    if (error?.details?.errors) payload.errors = error.details.errors
    if (parsed?.options?.json || jsonRequested) stderr.write(`${JSON.stringify(payload, null, 2)}\n`)
    else stderr.write(`✗ ${payload.code}: ${payload.error}${payload.errors?.length ? `\n${payload.errors.map((x) => `- ${x}`).join('\n')}` : ''}\n`)
    return code
  }
}

async function main() {
  const code = await runCli(process.argv.slice(2))
  process.exitCode = code
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) await main()
