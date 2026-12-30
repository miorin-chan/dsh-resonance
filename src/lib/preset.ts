import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '../host/index.js'

export const inject = ['resonanceWorkbench', 'tools'] satisfies (keyof Context)[]
type PluginContext = Pick<Context, (typeof inject)[number]>

export function apply(ctx: PluginContext): void {
  ctx.tools.restrict({ allow: ctx.resonanceWorkbench.toolNames })
}
