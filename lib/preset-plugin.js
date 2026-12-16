// Mounted by the host as the only plugin (besides the optional web tool) of a
// role-scoped agent preset. It contributes only the role's system section; it
// registers no business tools, filesystem, shell or orchestration access.
import { roleGuide } from './roles.js'

export const name = 'dsh-progressive-writing-role'
export const inject = ['systemPrompt']

export function apply(ctx, config = {}) {
  const role = config?.role
  const text = roleGuide(role)
  ctx.systemPrompt.section({
    name: 'progressive-writing-role',
    order: 10,
    text: () => text,
  })
}

export default { name, inject, apply }
