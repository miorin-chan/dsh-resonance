import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-typert-registry'
import { PRESET, type PdfAssetKind } from '../lib/core/contract.js'
import { WorkbenchError } from '../lib/core/errors.js'
import type { mutation } from '../lib/core/schema.js'
import { modelTools } from '../lib/host/model-tools.js'
import { spec, WorkbenchStore } from '../lib/host/store.js'
import { WorkbenchHost } from '../lib/host/workbench-host.js'
import { manifest, NAMESPACE } from '../lib/rpc.js'

export const inject = ['agents', 'agentPresets', 'attachments', 'fileUploads', 'llm', 'sessionController', 'sessionQuery', 'storageDomain', 'tools', 'typert']

declare module '@deepseek-ai/cordis' {
  interface Context {
    resonanceWorkbench: OwnerRemote
  }
}

// Cordis 4.1.0 exposes this globally keyed symbol as Service.tracker. It binds
// the public ctx property to the actual invocation Context without bundling Cordis.
const tracker = Symbol.for('cordis.tracker')

class OwnerRemote {
  readonly [tracker] = { associate: NAMESPACE, property: 'ctx' }
  readonly typertRemote = { service: this, serviceKey: NAMESPACE, namespace: NAMESPACE }

  constructor(readonly ctx: Context, readonly toolNames: readonly string[], private readonly host: WorkbenchHost) {}

  private assertOwner(): void {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new WorkbenchError('owner-only', 'This workbench belongs to the Host owner.')
    }
  }

  watch(sessionId: SessionId, signal: AbortSignal) {
    this.assertOwner()
    return this.host.watch(sessionId, signal)
  }

  mutate(sessionId: SessionId, operation: ReturnType<typeof mutation.parse>, signal: AbortSignal) {
    this.assertOwner()
    return this.host.mutate(sessionId, operation, signal)
  }

  async readMaterial(sessionId: SessionId, materialId: string, signal: AbortSignal) {
    this.assertOwner()
    return { bytes: await this.host.readMaterial(sessionId, materialId, signal) }
  }

  async readPdfAsset(sessionId: SessionId, kind: PdfAssetKind, name: string, signal: AbortSignal) {
    this.assertOwner()
    return { bytes: await this.host.readPdfAsset(sessionId, kind, name, signal) }
  }

  summon(sessionId: SessionId, selection: readonly string[], signal: AbortSignal) {
    this.assertOwner()
    return this.host.summon(sessionId, selection, signal)
  }

  stop(sessionId: SessionId, signal: AbortSignal) {
    this.assertOwner()
    this.host.stop(sessionId, signal)
  }
}

export function apply(ctx: Context): void {
  ctx.effect(async () => {
    const domain = await ctx.storageDomain.open(spec)
    const host = new WorkbenchHost(ctx, new WorkbenchStore(domain.table('sessions')))
    try {
      host.installGuards(ctx)
      const definitions = modelTools(host)
      for (const definition of definitions) {
        ctx.tools.register(definition, { when: ({ agent }) => ctx.agentPresets.presetForSession(agent.session) === PRESET })
      }
      ctx.provide(NAMESPACE, new OwnerRemote(ctx, definitions.map((tool) => tool.name), host))
      ctx.effect(() => ctx.typert.register(manifest), 'resonance: remote methods')
    } catch (error) {
      await domain.close()
      throw error
    }
    return async () => {
      try {
        await host.close()
      } finally {
        await domain.close()
      }
    }
  }, 'resonance: workbench storage')
}
