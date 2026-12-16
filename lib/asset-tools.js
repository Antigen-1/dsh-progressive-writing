// Model-facing asset tools. They are registered next to the four workflow
// tools but share the same deterministic store/CLI implementation.
import {
  ASSET_KINDS, ASSET_SCOPES, libraryRoot, normalizeCase, normalizeTemplate,
  writeAssetDraft, registerAssetDraft, updateAssetFromDraft, listAllLibraries,
  writePackFile, verifyPackFile, readPackFile, importPackBuffer, resolveWorkspaceFilePath,
} from './assets.js'
import { caseAnalysisSchema, validateAgainst } from './schema.js'
import { assetCaseAnalystPrompt, MICRO_STAGE_LABELS } from './prompts.js'
import { WorkflowError } from './util.js'

const str = (description, required = false) => ({ type: 'string', ...(required ? { required: true } : {}), description })
const KINDS = { type: 'string', required: true, enum: ASSET_KINDS, description: '资产类别：template（大纲模板）、case（范文案例）或 micro（微调示例）' }
const SCOPE = { type: 'string', required: true, enum: ASSET_SCOPES, description: '资产库作用域：local（当前工作区）或 global（用户级）' }

const RETRYABLE = new Set(['SUBAGENT_FAILED', 'OUTPUT_INVALID', 'MAX_TOKENS', 'REFUSAL', 'ASSET_INVALID_INPUT'])

async function analyzeCase({ id, base, adapter, cwd, config, parent, signal }) {
  let lastError
  for (let attempt = 0; attempt <= (config.maxSubagentRetries ?? 1); attempt++) {
    try {
      if (signal?.aborted) throw new WorkflowError('ABORTED', '操作已被中止。')
      const prompt = assetCaseAnalystPrompt({ ...base, id }, attempt ? '上一次输出未通过结构校验，请严格按 schema 重新输出完整 analysis。' : '')
      const result = await adapter.run({
        role: 'caseAnalyst', label: `asset-case-${id}`, prompt, schema: caseAnalysisSchema,
        parent, cwd, signal, config, network: false,
      })
      const raw = result?.structured
      const errors = validateAgainst(caseAnalysisSchema, raw)
      if (errors.length) throw new WorkflowError('OUTPUT_INVALID', `案例自动分析输出不符合结构：${errors.slice(0, 3).join('；')}`)
      // normalizeCase performs the strict semantic validation (accessible, lengths, required evidence).
      // base is the normalized draft-shaped case (schemaVersion/kind/id/textHash);
      // strip persisted metadata so the result is again a raw content object that
      // pw_asset_write / writeAssetDraft accept as input.
      const { schemaVersion: _sv, kind: _kind, id: _id, analysis: _oldAnalysis, textHash: _hash, ...rawCase } = base
      const full = normalizeCase({ ...rawCase, analysis: raw }, id, { maxCaseChars: config.maxCaseChars })
      // Return a raw content object (no persisted metadata); writeAssetDraft
      // normalizes and validates it again before saving the draft.
      const { schemaVersion: _sv2, kind: _kind2, id: _id2, textHash: _hash2, ...rawContent } = full
      return { content: rawContent, attempts: attempt + 1 }
    } catch (error) {
      lastError = error
      if (!(error instanceof WorkflowError) || !RETRYABLE.has(error.code)) break
    }
  }
  if (lastError instanceof WorkflowError && ['ABORTED'].includes(lastError.code)) throw lastError
  throw new WorkflowError('ASSET_ANALYSIS_FAILED', `案例 ${id} 的离线自动分析失败，未写入任何草稿：${lastError?.message ?? lastError}`)
}

export function renderAssetResult(v) {
  if (!v || typeof v !== 'object') return String(v ?? '')
  if (!v.ok) {
    const lines = [`✗ 资产操作失败${v.code ? ` [${v.code}]` : ''}`]
    if (v.error) lines.push(v.error)
    for (const e of v.errors ?? []) lines.push(`- ${e}`)
    if (v.hint) lines.push(v.hint)
    return lines.join('\n')
  }
  switch (v.action) {
    case 'draft_written': {
      const lines = [`✓ 草稿已保存：${v.scope}:${v.kind}:${v.id}`, `draftHash：${v.draftHash}`]
      if (v.analysis === 'generated') lines.push('案例 analysis 已由独立离线子代理生成并校验。')
      lines.push('下一步：需要发布时调用 pw_asset_register（首次）或更新已发布资产时直接用 pw_asset_update。')
      return lines.join('\n')
    }
    case 'registered': return [`✓ 已注册：${v.scope}:${v.kind}:${v.id} v${v.version}`, `内容哈希：${v.hash}`, `说明：${v.changeNote}`].join('\n')
    case 'updated': return [`✓ 已发布新版本：${v.scope}:${v.kind}:${v.id} v${v.version}`, `内容哈希：${v.hash}`, `修订说明：${v.changeNote}`].join('\n')
    case 'listed': {
      const lines = ['资产库清单（local 与 global 独立列出，不合并同名资产）：']
      for (const lib of v.libraries) {
        lines.push('', `【${lib.scope}】${lib.root}`)
        if (lib.integrity === 'failed') { lines.push(`  ! 注册表损坏：${lib.error}`); continue }
        if (!lib.assets.length && !lib.drafts.length) { lines.push('  （空）'); continue }
        for (const a of lib.assets) {
          const label = a.kind === 'template' ? (a.name ?? a.title ?? '') : (a.title ?? '')
          const meta = a.kind === 'template'
            ? `${a.unitCount ?? '?'} 段`
            : a.kind === 'micro'
              ? `${a.beforeChars ?? '?'}→${a.afterChars ?? '?'} 字符；阶段：${(a.stages ?? []).map((s) => MICRO_STAGE_LABELS[s] ?? s).join('/') || '?'}；体裁：${a.genre ?? '?'}；语言：${a.language ?? '?'}`
              : `${a.chars ?? '?'} 字符；出处：${a.source ?? '?'}；许可证：${a.license || '未声明'}`
          lines.push(`  [${a.kind}] ${a.id}｜v${a.latestVersion}｜${a.integrity === 'ok' ? '完整性正常' : `完整性失败：${a.integrityError}`}｜${label}｜${meta}`)
          lines.push(`    版本：${a.versions.map((x) => `v${x.version}=${x.hash.slice(0, 12)}…`).join('，')}`)
        }
        for (const d of lib.drafts) {
          if (d.error) lines.push(`  [草稿 ${d.kind}] ${d.id}｜! ${d.error}`)
          else lines.push(`  [草稿 ${d.kind}] ${d.id}｜draftHash=${d.draftHash}｜${d.registered ? '已注册，可作为下一版本草稿' : '未注册'}｜更新于 ${d.updatedAt || '未知'}`)
        }
      }
      return lines.join('\n')
    }
    case 'packed': return [`✓ 已生成资产包：${v.path}`, `名称/版本：${v.name ?? v.manifest?.name}@${v.version ?? v.manifest?.version}`, `资产 ${v.manifest?.assets?.length ?? 0} 项，版本文件 ${v.entries ?? 0} 个，${v.bytes} 字节`, `来源作用域：${v.scope}`].join('\n')
    case 'pack_verified': return [`✓ 资产包校验通过：${v.name}@${v.version}（${v.format}）`, `资产 ${v.assetCount} 项，版本文件 ${v.versionCount} 个`].join('\n')
    case 'pack_imported': return [`✓ 资产包已处理：${v.name}@${v.version} → ${v.scope} 作用域`, v.text, v.imported?.length ? `导入/补全：${v.imported.map((x) => `${x.kind}:${x.id} v${x.from}–v${x.to}`).join('；')}` : '', v.skipped?.length ? `已一致跳过：${v.skipped.join('；')}` : ''].filter(Boolean).join('\n')
    default: return Object.entries(v).map(([k, val]) => `${k}: ${typeof val === 'object' ? JSON.stringify(val) : val}`).join('\n')
  }
}

export function createAssetTools({ ctx, config, hostAdapter, resolveCwd, defineTool, failure, output }) {
  const objectSchema = { type: 'object', additionalProperties: true }
  const finish = async (action, fn) => {
    try { return { action, ok: true, ...(await fn()) } } catch (error) { return failure(error) }
  }
  const workspaceFile = async (cwd, file) => {
    if (typeof file !== 'string' || !file.trim()) throw new WorkflowError('ASSET_INVALID_INPUT', 'file 必填（工作区内相对路径）')
    return resolveWorkspaceFilePath(cwd, file)
  }
  return [
    defineTool({
      name: 'pw_asset_write',
      description: '撰写并保存一份资产草稿（不改动任何已发布版本）。kind=template：content 需含 name,genre,language,description,thesisGuide,units[{title,goal,keyPoints[],weight,transitionFromPrevious?}],avoid?,tags?；kind=case：content 需含 title,genre,language,source,license?,tags?,text,analysis?；kind=micro（微调示例）：content 需含 title,genre,language,stages?,before,after,reason,applicability?,source?,license?,tags?，stages 可含 writing（逐段写作）/polish（逐段保真润色）/smooth（全文收尾衔接），省略默认 ["polish"]；before 与 after 比较时忽略首尾/连续空白差异与 Unicode 组合形式，仅这些差异视为相同并拒绝（存储保留原文）。案例省略 analysis 时会调用独立离线子代理分析原文（不联网、不写主题事实）；已有 analysis 则直接校验。若该作用域已存在同 id 草稿，必须带 pw_asset_list 返回的 expectedDraftHash 才能覆盖。成功后得到 draftHash，用于 register/update。',
      parameters: {
        scope: SCOPE, kind: KINDS, id: str('资产标识，2–63 位小写字母/数字/连字符，如 analysis-template', true),
        content: { type: 'object', required: true, additionalProperties: true, description: '资产结构化内容对象（见工具说明）' },
        expectedDraftHash: str('可选：覆盖已有草稿时必须等于当前草稿 draftHash（用 pw_asset_list 查看）；首次撰写可省略'),
      },
      output: output((args, v) => renderAssetResult(v)),
      async execute(args, exec) {
        return finish('draft_written', async () => {
          const cwd = await resolveCwd(exec)
          const configWithRoot = { ...config }
          const root = libraryRoot(args.scope, { cwd, stateDir: config.stateDir, config: configWithRoot })
          let content = args.content
          let analysis = 'provided'
          if (args.kind === 'case' && content && typeof content === 'object' && !Array.isArray(content) && (content.analysis === undefined || content.analysis === null)) {
            // Validate every non-analysis field before spending a subagent call.
            const base = normalizeCase({ ...content, analysis: { accessible: true, genreFeatures: [], structureMoves: [], transitions: [], tone: [], formatFeatures: [], evidence: [], applicability: '待分析' } }, args.id, { maxCaseChars: config.maxCaseChars })
            base.analysis = null
            analysis = 'generated'
            const generated = await analyzeCase({ id: args.id, base, adapter: hostAdapter, cwd, config, parent: exec.agent, signal: exec.signal })
            content = generated.content
          }
          const saved = await writeAssetDraft({ root, kind: args.kind, id: args.id, content, expectedDraftHash: args.expectedDraftHash, maxCaseChars: config.maxCaseChars })
          return { scope: args.scope, kind: args.kind, id: args.id, draftHash: saved.draftHash, updatedAt: saved.updatedAt, analysis }
        })
      },
    }),
    defineTool({
      name: 'pw_asset_register',
      description: '把已保存的草稿首次注册为 v1 发布资产。需要草稿的 expectedDraftHash；若同作用域同 id 已注册则拒绝（修改已注册资产请用 pw_asset_write + pw_asset_update）。发布后旧版本永久保留、不可改删。',
      parameters: { scope: SCOPE, kind: KINDS, id: str('资产标识', true), expectedDraftHash: str('pw_asset_write 返回的草稿 draftHash', true) },
      output: output((args, v) => renderAssetResult(v)),
      async execute(args, exec) {
        return finish('registered', async () => {
          const cwd = await resolveCwd(exec)
          const root = libraryRoot(args.scope, { cwd, stateDir: config.stateDir, config })
          const r = await registerAssetDraft({ root, kind: args.kind, id: args.id, expectedDraftHash: args.expectedDraftHash })
          return { scope: args.scope, ...r }
        })
      },
    }),
    defineTool({
      name: 'pw_asset_update',
      description: '基于当前草稿为已注册资产发布新版本（vN+1），旧版本不变。必须先 pw_asset_write（带 expectedDraftHash）写出新内容草稿，再调用本工具；expectedVersion 必须等于当前最新版本号（并发修改会报 ASSET_VERSION_CONFLICT，需重新 list/处理），changeNote 必填。',
      parameters: {
        scope: SCOPE, kind: KINDS, id: str('资产标识', true),
        expectedVersion: { type: 'integer', required: true, description: '当前最新已发布版本号（正整数）' },
        changeNote: str('本次修订说明（必填）', true), expectedDraftHash: str('草稿 draftHash（必填）', true),
      },
      output: output((args, v) => renderAssetResult(v)),
      async execute(args, exec) {
        return finish('updated', async () => {
          const cwd = await resolveCwd(exec)
          const root = libraryRoot(args.scope, { cwd, stateDir: config.stateDir, config })
          const r = await updateAssetFromDraft({ root, kind: args.kind, id: args.id, expectedVersion: args.expectedVersion, changeNote: args.changeNote, expectedDraftHash: args.expectedDraftHash })
          return { scope: args.scope, ...r }
        })
      },
    }),
    defineTool({
      name: 'pw_asset_list',
      description: '只读列出资产库（local、global 或 all；默认 all）。两个作用域分别列出、不合并同名资产；显示每个资产的版本历史/哈希/完整性以及未发布草稿与 draftHash。不会创建目录或修改任何文件。',
      parameters: { scope: { type: 'string', enum: ['local', 'global', 'all'], description: '要列出的作用域；省略或 all 表示两者都列（只读）' } },
      output: output((args, v) => renderAssetResult(v)),
      async execute(args, exec) {
        return finish('listed', async () => {
          const cwd = await resolveCwd(exec)
          const all = args.scope === undefined || args.scope === 'all'
          if (!all) {
            const single = await listAllLibraries({ cwd, stateDir: config.stateDir, config })
            return { libraries: single.libraries.filter((l) => l.scope === args.scope) }
          }
          return listAllLibraries({ cwd, stateDir: config.stateDir, config })
        })
      },
    }),
    defineTool({
      name: 'pw_asset_pack',
      description: '资产包操作（.pwpack.tgz：确定性 gzip+ustar，不含草稿，包含所选资产的全部已发布版本）。action="pack"：从 scope 作用域打包已注册资产，ids 可选（如 ["template:analysis-template","case:op-ed","micro:tighten-transition"]，省略为全部），可指定 name/version/输出 out（工作区内相对路径，默认 <stateDir>/packages/<name>.pwpack.tgz）。action="verify"：只读校验包的 gzip/tar、路径、清单、数量/大小、哈希与规范化内容，需 file。action="import"：先全量校验与冲突预检，再把包导入目标 scope；只为已存在同 ID 且历史为包内前缀的资产补全缺失新版本；相同重复导入幂等；任何同版本哈希不同/目标更新/版本链冲突时整包拒绝且不改动。file 为工作区内相对路径。',
      parameters: {
        action: { type: 'string', required: true, enum: ['pack', 'verify', 'import'], description: 'pack 打包 / verify 校验 / import 导入' },
        scope: { type: 'string', enum: ASSET_SCOPES, description: 'pack：来源作用域；import：目标作用域（各自必填）' },
        name: str('pack 可选：包名（小写字母数字连字符，默认 assets）'), version: str('pack 可选：包版本（默认 1.0.0）'),
        ids: { type: 'array', items: { type: 'string' }, description: 'pack 可选：要打包的资产选择器列表，如 template:<id>、case:<id> 或在该库内唯一的 <id>' },
        out: str('pack 可选：输出包路径（工作区内相对路径）'), file: str('verify/import：资产包路径（工作区内相对路径）'),
      },
      output: output((args, v) => renderAssetResult(v)),
      async execute(args, exec) {
        if (args.action === 'pack') return finish('packed', async () => {
          if (!args.scope) throw new WorkflowError('ASSET_INVALID_INPUT', 'pack 必须指定 scope（local 或 global）')
          const cwd = await resolveCwd(exec)
          return writePackFile({ cwd, stateDir: config.stateDir, config, scope: args.scope, name: args.name ?? 'assets', version: args.version ?? '1.0.0', ids: args.ids, out: args.out })
        })
        if (args.action === 'verify') return finish('pack_verified', async () => {
          const cwd = await resolveCwd(exec)
          return verifyPackFile(await workspaceFile(cwd, args.file))
        })
        if (args.action === 'import') return finish('pack_imported', async () => {
          if (!args.scope) throw new WorkflowError('ASSET_INVALID_INPUT', 'import 必须指定目标 scope（local 或 global）')
          const cwd = await resolveCwd(exec)
          const buffer = await readPackFile(await workspaceFile(cwd, args.file))
          return importPackBuffer({ buffer, cwd, stateDir: config.stateDir, config, scope: args.scope })
        })
        return failure(new WorkflowError('ASSET_INVALID_INPUT', 'action 必须是 pack、verify 或 import'))
      },
    }),
  ]
}
