import { randomUUID } from 'node:crypto'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createWorkbenchTools, type WorkbenchImageAttachment } from './resonance.js'
import { MATERIAL_SOURCE, type ActiveRun } from './turn.js'
import type { WorkbenchHost } from './workbench-host.js'

const TOOL_OUTPUT: ToolDefinition['output'] = {
  schema: { type: 'object' },
  render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

async function supportsImages(host: WorkbenchHost, run: ActiveRun, signal: AbortSignal): Promise<boolean> {
  const selection = run.agent.model.current()
  if (!selection) return false
  const info = await host.ctx.llm.resolveModelInfo(selection.provider, selection.model, signal)
  return info.inputModalities?.includes('image') === true
}

async function attachImage(
  host: WorkbenchHost,
  image: WorkbenchImageAttachment,
  exec: ToolRunContext,
): Promise<void> {
  exec.signal.throwIfAborted()
  const [attachment] = await host.ctx.attachments.saveImages([{
    data: image.data,
    mediaType: image.mediaType as ImageMediaType,
    name: image.name,
  }])
  exec.signal.throwIfAborted()
  exec.deferContext({
    id: randomUUID() as MessageId,
    role: 'user',
    source: { kind: MATERIAL_SOURCE },
    content: [
      { type: 'text', text: `Original material ${image.material.code} (${image.material.id}): ${image.name}. ${image.coordNote}` },
      { type: 'image', attachment },
    ],
  })
}

export function modelTools(host: WorkbenchHost): ToolDefinition[] {
  const specs = createWorkbenchTools({
    store: host.store,
    blobs: host.blobs,
    pdfWorker: host.pdfWorker,
    activity: host.activity,
  })
  return specs.map((spec) => ({
    name: spec.name,
    description: spec.description,
    parameters: spec.parametersJsonSchema,
    output: TOOL_OUTPUT,
    async execute(input, exec) {
      const run = host.active(exec)
      return spec.execute(input, {
        cwd: host.workspaceOf(run.agent.session),
        signal: exec.signal,
        callId: exec.callId,
        sessionId: run.agent.id,
        turn: run.turn,
        supportsImages: () => supportsImages(host, run, exec.signal),
        attachImage: (image) => attachImage(host, image, exec),
        concludeTurn: () => {
          exec.concludeTurn()
          run.finished = true
        },
      })
    },
  }))
}
