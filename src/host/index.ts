import type { Context } from '@deepseek-ai/cordis'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolRegistry } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-typert-registry'
import { PRESET } from '../lib/constants.js'
import { modelTools } from '../lib/model-tools.js'
import { classifyWorkbenchError, CO_READER_SYSTEM_PROMPT, WorkbenchError, type PdfAssetKind } from '../lib/resonance.js'
import { manifest, NAMESPACE, type HostMutation } from '../lib/rpc.js'
import { WorkbenchHost } from '../lib/workbench-host.js'

export const inject = ['agents', 'agentPresets', 'attachments', 'fileUploads', 'llm', 'sessionController', 'sessionQuery', 'tools', 'typert'] satisfies (keyof Context)[]
export type PluginContext = Pick<Context, (typeof inject)[number] | 'effect' | 'invocation' | 'logger' | 'on' | 'provide'>

export const RESONANCE_PRESET_DEFINITION: PresetDefinition = {
  id: PRESET,
  name: '共鸣模式 · Resonance',
  description: '共读原件，以批注回应 · Read originals and respond in annotations.',
  order: 15,
  plugins: [
    {
      id: 'persona',
      name: '@deepseek-ai/dsh-persona',
      config: {
        complete: true,
        includeRuntimeContext: false,
        prefix: CO_READER_SYSTEM_PROMPT,
      },
    },
    {
      id: 'native',
      name: '@deepseek-ai/dsh-tool-registry-native',
    },
    {
      id: 'resonance-tools',
      name: '@miorin/dsh-resonance/preset',
    },
  ],
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    resonanceWorkbench: OwnerRemote
  }
}

/**
 * Marks an error that the canvas has a sentence for. DSH takes the `code` and the `details` of marked errors along to
 * the client, and only the message of any other: see `RemoteError` in `@deepseek-ai/dsh-typert-protocol`.
 */
function forClient(error: unknown): unknown {
  const known = classifyWorkbenchError(error)
  return known === null ? error : Object.assign(error as Error, { isDSHRemoteError: true, details: known.params ?? {} })
}

async function* marked<T>(source: AsyncIterable<T>): AsyncIterable<T> {
  try {
    yield* source
  } catch (error) {
    throw forClient(error)
  }
}

// Cordis 4.1.0 exposes this globally keyed symbol as Service.tracker. It binds
// the public ctx property to the actual invocation Context without bundling Cordis.
const tracker = Symbol.for('cordis.tracker')

class OwnerRemote {
  readonly [tracker] = { associate: NAMESPACE, property: 'ctx' }
  readonly typertRemote = { service: this, serviceKey: NAMESPACE, namespace: NAMESPACE }

  constructor(readonly ctx: Pick<Context, 'invocation'>, readonly toolNames: readonly string[], private readonly host: WorkbenchHost) {}

  private assertOwner(): void {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw forClient(new WorkbenchError('owner-only'))
  }

  private async answer<T>(run: () => Promise<T>): Promise<T> {
    this.assertOwner()
    try {
      return await run()
    } catch (error) {
      throw forClient(error)
    }
  }

  watch(sessionId: SessionId, signal: AbortSignal) {
    this.assertOwner()
    return marked(this.host.watch(sessionId, signal))
  }

  mutate(sessionId: SessionId, operation: HostMutation, signal: AbortSignal) {
    return this.answer(() => this.host.mutate(sessionId, operation, signal))
  }

  readMaterial(sessionId: SessionId, materialId: string, signal: AbortSignal) {
    return this.answer(async () => ({ bytes: await this.host.readMaterial(sessionId, materialId, signal) }))
  }

  readPdfAsset(sessionId: SessionId, kind: PdfAssetKind, name: string, signal: AbortSignal) {
    return this.answer(async () => ({ bytes: await this.host.readPdfAsset(sessionId, kind, name, signal) }))
  }

  summon(sessionId: SessionId, selection: readonly string[], signal: AbortSignal) {
    return this.answer(() => this.host.summon(sessionId, selection, signal))
  }

  stop(sessionId: SessionId, signal: AbortSignal) {
    this.assertOwner()
    this.host.stop(sessionId, signal)
  }
}

export function apply(ctx: PluginContext): void {
  ctx.effect(() => {
    const host = new WorkbenchHost(ctx)
    host.installGuards(ctx)
    const definitions = modelTools(host)
    const byName = new Map(definitions.map((tool) => [tool.name, tool]))
    const isResonanceAgent = (scope: unknown): boolean =>
      typeof scope === 'object'
      && scope !== null
      && 'session' in scope
      && scope.session !== null
      && typeof scope.session === 'object'
      && ctx.agentPresets.presetForSession(scope.session as Parameters<typeof ctx.agentPresets.presetForSession>[0]) === PRESET
    const registry: Pick<ToolRegistry, 'get' | 'getAll'> = {
      get: (name, scope) => (scope === undefined || isResonanceAgent(scope) ? byName.get(name) : undefined),
      getAll: (scope) => (scope === undefined || isResonanceAgent(scope) ? definitions : []),
    }
    ctx.effect(() => ctx.tools.include(registry), 'resonance: model tools')
    ctx.provide(NAMESPACE, new OwnerRemote(ctx, definitions.map((tool) => tool.name), host))
    ctx.effect(() => ctx.typert.register(manifest), 'resonance: remote methods')
    ctx.effect(() => {
      let disposed = false
      let unregister: (() => Promise<void>) | undefined
      const pending = ctx.agentPresets.register(RESONANCE_PRESET_DEFINITION).then((dispose) => {
        if (disposed) return dispose()
        unregister = dispose
      }, (error) => {
        console.warn(`[dsh-resonance] failed to register agent preset: ${String(error)}`)
      })
      return async () => {
        disposed = true
        if (unregister) {
          await unregister()
        } else {
          await pending
        }
      }
    }, 'resonance: agent preset')
    return () => host.close()
  }, 'resonance: workbench storage')
}
