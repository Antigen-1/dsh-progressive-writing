// Host-enforced role isolation. Each workflow role is registered as its own
// agent preset with an explicit, closed tool composition. Offline roles get
// only the role prompt plugin; the five research roles additionally get the
// host web tool preset variant, selected only when the project policy permits
// network access for that call.
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { NETWORK_ROLES, PRESET_PREFIX, ROLE_DEFINITIONS, ROLE_NAMES, presetIdFor } from './roles.js'
import { WorkflowError } from './util.js'

const HERE = dirname(fileURLToPath(import.meta.url))
export const ROLE_PLUGIN_PATH = join(HERE, 'preset-plugin.js')
export const WEB_TOOL_PLUGIN = '@deepseek-ai/dsh-tool-web'
// Host tool-web enables both search and fetch by default. Be explicit so the
// three URL-reading roles can only fetch the URL they were handed, while the
// two discovery roles (caseScout, factResearcher) may also search.
export const WEB_SEARCH_ROLES = Object.freeze(new Set(['caseScout', 'factResearcher']))
export function webToolConfigFor(role) {
  if (!NETWORK_ROLES.has(role)) throw new Error(`角色 ${role} 不挂载联网工具`)
  return Object.freeze({ search: WEB_SEARCH_ROLES.has(role), fetch: true, searchTimeoutMs: 60000 })
}

export function buildRolePresetDefinitions({ rolePluginPath = ROLE_PLUGIN_PATH } = {}) {
  const rowName = pathToFileURL(rolePluginPath).href
  const defs = []
  let order = 900
  for (const role of ROLE_NAMES) {
    const def = ROLE_DEFINITIONS[role]
    const base = {
      name: `${PRESET_PREFIX}${def.title}（内部角色）`,
      description: `dsh-progressive-writing 内部角色预设：${def.title}。仅供写作工作流 pw_advance 以独立结构化子代理启动；默认不授予编排、文件、Shell 或用户工具。`,
      order: order++,
    }
    defs.push({
      ...base,
      id: presetIdFor(role, { network: false }),
      plugins: [{ id: 'role', name: rowName, config: { role } }],
    })
    if (NETWORK_ROLES.has(role)) {
      defs.push({
        ...base,
        id: presetIdFor(role, { network: true }),
        name: `${PRESET_PREFIX}${def.title}（内部角色·联网）`,
        plugins: [
          { id: 'role', name: rowName, config: { role } },
          { id: 'web', name: WEB_TOOL_PLUGIN, config: { ...webToolConfigFor(role) } },
        ],
      })
    }
  }
  return defs
}

function presetService(ctx) {
  // Use only the inject-aware lookup. Reading a missing service as a raw
  // property throws Cordis's "cannot get property ... without inject" instead
  // of the actionable HOST_PRESET_UNAVAILABLE error below.
  const service = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : undefined
  if (!service || typeof service.register !== 'function') {
    throw new WorkflowError('HOST_PRESET_UNAVAILABLE', '宿主未提供 agentPresets.register 服务；无法建立角色隔离预设。请确认 DSH 版本或关闭 hostRolePresets（不推荐）。')
  }
  return service
}

/** Register every role preset eagerly and verify the host did not report a broken mount. */
export async function registerRolePresets(ctx, { service = null, definitions = null } = {}) {
  const presets = service ?? presetService(ctx)
  const defs = definitions ?? buildRolePresetDefinitions()
  const disposers = []
  const dispose = async () => {
    const errors = []
    while (disposers.length) {
      const fn = disposers.pop()
      try { await fn() } catch (error) { errors.push(error) }
    }
    if (errors.length) throw new AggregateError(errors, `卸载 ${errors.length} 个角色预设失败`)
  }
  try {
    for (const def of defs) {
      const unregister = await presets.register(def)
      if (typeof unregister === 'function') disposers.push(unregister)
      if (typeof presets.resolve === 'function') {
        const resolved = await presets.resolve(def.id)
        if (resolved?.broken) {
          throw new WorkflowError('HOST_PRESET_BROKEN', `角色预设 ${def.id} 未能在宿主中激活：${resolved.broken}`)
        }
      }
    }
  } catch (error) {
    try { await dispose() } catch { /* preserve the original registration failure */ }
    if (error instanceof WorkflowError) throw error
    throw new WorkflowError('HOST_PRESET_FAILED', `注册角色隔离预设失败：${error?.message ?? String(error)}`)
  }
  return { ids: defs.map((d) => d.id), definitions: defs, dispose }
}

/** Validate the catalog used by the host adapter before any child is started. */
export function assertKnownRole(role, { network = false } = {}) {
  if (typeof role !== 'string' || !Object.hasOwn(ROLE_DEFINITIONS, role)) {
    throw new WorkflowError('ROLE_NOT_ALLOWED', `未知的写作角色，宿主拒绝启动：${String(role)}`)
  }
  if (network && !NETWORK_ROLES.has(role)) {
    throw new WorkflowError('ROLE_NOT_ALLOWED', `角色 ${role} 不具备联网工具权限，宿主拒绝其联网调用。`)
  }
  return presetIdFor(role, { network })
}

/** Remove every registered progressive-writing preset from a service; diagnostics/tests helper. */
export async function unregisterRolePresets(service, prefix = PRESET_PREFIX) {
  if (!service || typeof service.resolve !== 'function') return 0
  let count = 0
  for (const role of ROLE_NAMES) {
    for (const network of NETWORK_ROLES.has(role) ? [false, true] : [false]) {
      const id = presetIdFor(role, { network })
      const resolved = await service.resolve(id).catch(() => null)
      if (resolved && !resolved.broken) count += 1
    }
  }
  return count
}
