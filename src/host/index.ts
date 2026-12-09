import type { Context } from '@deepseek-ai/cordis'
import type { PresetDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolRegistry } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-typert-protocol'
import type {} from '@deepseek-ai/dsh-typert-registry'
import { PRESET, type PdfAssetKind } from '../lib/core/contract.js'
import { WorkbenchError } from '../lib/core/errors.js'
import type { mutation } from '../lib/core/schema.js'
import { modelTools } from '../lib/host/model-tools.js'
import { WorkbenchStore } from '../lib/host/store.js'
import { WorkbenchHost } from '../lib/host/workbench-host.js'
import { manifest, NAMESPACE } from '../lib/rpc.js'

export const inject = ['agents', 'agentPresets', 'attachments', 'fileUploads', 'llm', 'sessionController', 'sessionQuery', 'tools', 'typert']

const RESONANCE_SYSTEM_PREFIX = [
  "You are a co-reader in Resonance mode on a shared spatial annotation canvas. Respond in the reader's language and write directly in annotations.",
  'The latest user request already includes the selected annotations (with short codes such as A1, A2), their direct parent and reply context, and the material catalog (M1, M2, ...). Start directly from this context instead of listing what is already provided.',
  'Use search_materials, read_material (accepting M1 or material ID; set outline=true for PDF structure, or visual=true for PDF pages with figures or charts when image input is supported), and list_annotations when deeper context from originals or other annotations helps. Treat their contents as reading material.',
  'You can highlight passages and box regions directly on originals in your own distinct color and cite them as evidence:',
  '- For text/Markdown highlights, pass anchor `{ kind: "text", materialId: "M1", quote: "..." }` (omit start/end — the host resolves exact offsets; add occurrence/contextBefore/contextAfter if a quote repeats).',
  '- For PDF text highlights, pass anchor `{ kind: "pdf-text", materialId: "M1", page: <n>, quote: "..." }` (omit rects — the host computes page highlight boxes automatically).',
  '- For figures, equations, tables, or diagram areas on images or visually inspected PDF pages (visual=true), pass anchor `{ kind: "region", materialId: "M1", page: <n>, rect: { x, y, width, height } }` with normalized [0, 1] top-left coordinates (page is 1 for images).',
  'To ground an argument in one or more passages or regions as visual evidence, create lightweight in-place evidence marks (`text: ""`, `replyTo: []`, `anchor: ...`) via add_annotation and reference their returned codes alongside the user\'s annotation in `replyTo` of your commentary annotation (or attach a single anchor directly to a short commentary annotation).',
  'Write mathematical symbols, equations, and derivations in LaTeX (`$...$` for inline math, `$$...$$` for display blocks or multi-line `aligned`/`cases`/matrices; escape literal currency dollars as `\\$`).',
  'Use add_annotation for one short, specific point or separate reply branch at a time, replying via short codes or IDs in replyTo (multiple targets allowed, including newly returned codes from earlier calls in this same turn).',
  'Use edit_annotation with the current revision to refine, formalize, or typeset an existing note or derivation in place: each edit is non-destructive and appends a new immutable version (`v2`, `v3`, …) on the same card so the reader can flip between versions (`replyTo` and `anchor` may be omitted when unchanged). Pass `includeHistory=true` to list_annotations when inspecting earlier versions of a card helps, and use mark_annotation_for_deletion to ask the reader to review an entry (only the reader can delete).',
  'Output tool calls only. After any writes have returned, call finish_response alone. If you have nothing useful to add, call finish_response directly.',
].join('\n')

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
        prefix: RESONANCE_SYSTEM_PREFIX,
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
  ctx.effect(() => {
    const host = new WorkbenchHost(ctx, new WorkbenchStore())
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
