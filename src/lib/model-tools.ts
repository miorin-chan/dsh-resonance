import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { WorkbenchImage } from './resonance.js'
import { MATERIAL_SOURCE, type ActiveRun } from './turn.js'
import type { WorkbenchHost } from './workbench-host.js'

const TOOL_OUTPUT: ToolDefinition['output'] = {
  schema: { type: 'object' },
  render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

async function supportsImages(ctx: Pick<Context, 'llm'>, run: ActiveRun, signal: AbortSignal): Promise<boolean> {
  const selection = run.agent.model.current()
  if (!selection) return false
  const info = await ctx.llm.resolveModelInfo(selection.provider, selection.model, signal)
  return info.inputModalities?.includes('image') === true
}

async function attachImage(
  ctx: Pick<Context, 'attachments'>, { data, mediaType, name, caption }: WorkbenchImage, exec: ToolRunContext,
): Promise<void> {
  exec.signal.throwIfAborted()
  const [attachment] = await ctx.attachments.saveImages([{ data, mediaType, name }])
  exec.signal.throwIfAborted()
  exec.deferContext({
    id: randomUUID() as MessageId,
    role: 'user',
    source: { kind: MATERIAL_SOURCE },
    content: [{ type: 'text', text: caption }, { type: 'image', attachment }],
  })
}

/** The tools of the canvas, as tools of DSH that work only during a response of Resonance. */
export function modelTools(host: WorkbenchHost): ToolDefinition[] {
  return host.workbench.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parametersJsonSchema,
    output: TOOL_OUTPUT,
    async execute(input, exec) {
      const run = host.active(exec)
      return tool.execute(input, {
        cwd: host.workspaceOf(run.agent.session),
        signal: exec.signal,
        callId: exec.callId,
        sessionId: run.agent.id,
        turn: run.turn,
        supportsImages: () => supportsImages(host.ctx, run, exec.signal),
        attachImage: (image) => attachImage(host.ctx, image, exec),
        concludeTurn: () => {
          exec.concludeTurn()
          run.finished = true
        },
      })
    },
  }))
}
