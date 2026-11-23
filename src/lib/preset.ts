import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '../host/index.js'

export const inject = ['resonanceWorkbench', 'tools']

export function apply(ctx: Context): void {
  ctx.tools.restrict({ allow: ctx.resonanceWorkbench.toolNames })
}
