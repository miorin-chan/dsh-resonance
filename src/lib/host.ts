import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-client-file-upload'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { FileUploadReceiptId } from '@deepseek-ai/dsh-client-file-upload/types'
import { addAnnotation, checkAnnotation, deleteAnnotation, editAnnotation, findAnnotation, findMaterial, presentMaterial } from './annotations.js'
import { PRESET, type AnnotationInput, type RunState } from './contract.js'
import { describeFile, readOriginal } from './materials.js'
import type { mutation, SessionRecord } from './schema.js'
import type { WorkbenchStore } from './store.js'
import { MATERIAL_SOURCE, resultOfRun, SUMMON_SOURCE, summonMessage, toolOnly, type ActiveRun } from './turn.js'

type Operation = ReturnType<typeof mutation.parse>

export class WorkbenchHost {
  private readonly running = new Map<string, ActiveRun & { signal?: AbortSignal }>()
  private readonly settled = new Map<string, RunState>()

  constructor(readonly ctx: Context, readonly store: WorkbenchStore) {}

  private assertPreset(session: Session): void {
    if (this.ctx.agentPresets.presetForSession(session) !== PRESET) throw new Error('Open a session with the Resonance preset.')
  }

  private async assertSession(id: SessionId, signal: AbortSignal): Promise<void> {
    await this.ctx.sessionQuery.inspectSession(id, session => this.assertPreset(session), signal)
    signal.throwIfAborted()
  }

  private async resolveAgent(id: SessionId, signal: AbortSignal): Promise<Agent> {
    const result = await this.ctx.sessionController.resolveAgent(id)
    signal.throwIfAborted()
    if ('error' in result) throw result.error
    this.assertPreset(result.agent.session)
    return result.agent
  }

  async *watch(id: SessionId, signal: AbortSignal) {
    await this.assertSession(id, signal)
    yield* this.store.watch(id, () => {
      const run = this.running.get(id)
      return run ? { kind: 'running', id: run.messageId } : this.settled.get(id) ?? { kind: 'idle' }
    }, signal)
  }

  async readMaterial(id: SessionId, materialId: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    await this.assertSession(id, signal)
    return readOriginal(this.ctx.attachments, findMaterial(this.store.read(id), materialId), signal)
  }

  async validateAnchor(record: SessionRecord, input: AnnotationInput, signal: AbortSignal): Promise<void> {
    checkAnnotation(record, input)
    const anchor = input.anchor
    if (anchor?.kind !== 'text') return
    const material = findMaterial(record, anchor.materialId)
    const bytes = await readOriginal(this.ctx.attachments, material, signal)
    if (new TextDecoder().decode(bytes).slice(anchor.start, anchor.end) !== anchor.quote) {
      throw new Error('The quoted text does not match the original.')
    }
  }

  async mutate(id: SessionId, operation: Operation, signal: AbortSignal): Promise<void> {
    await this.store.update(id, signal, async record => {
      await this.assertSession(id, signal)
      switch (operation.kind) {
        case 'save': {
          if (record.submissions.includes(operation.submissionId)) return
          if (operation.receiptIds.length) await this.addFiles(id, operation.receiptIds, record, signal)
          if (operation.text.trim()) addAnnotation(record, { text: operation.text, anchor: null, replyTo: [] }, 'user')
          record.submissions.push(operation.submissionId)
          break
        }
        case 'add':
          await this.validateAnchor(record, operation.annotation, signal)
          addAnnotation(record, operation.annotation, 'user')
          break
        case 'edit':
          await this.validateAnchor(record, operation.annotation, signal)
          editAnnotation(record, operation.id, operation.revision, operation.annotation)
          break
        case 'delete':
          deleteAnnotation(record, operation.id, operation.revision)
          break
        case 'markDeletion':
        case 'keep': {
          const annotation = findAnnotation(record, operation.id, operation.revision)
          annotation.pendingDeletion = operation.kind === 'markDeletion'
          annotation.revision++
          break
        }
        case 'present':
          presentMaterial(record, operation.materialId, operation.presentation, operation.excerpt)
          break
      }
    })
  }

  private async addFiles(id: SessionId, receipts: readonly string[], record: SessionRecord, signal: AbortSignal): Promise<void> {
    const agent = await this.resolveAgent(id, signal)
    const materials = receipts.map(receipt => {
      const stored = this.ctx.fileUploads.resolve(agent, receipt as FileUploadReceiptId)
      if (stored?.type !== 'file') throw new Error('The attachment upload expired or belongs to another session.')
      return describeFile(stored.attachment)
    })
    record.materials.push(...materials)
  }

  async summon(id: SessionId, ids: readonly string[], signal: AbortSignal): Promise<void> {
    await this.store.serial(id, signal, async () => {
      await this.assertSession(id, signal)
      if (!ids.length) throw new Error('Select at least one annotation.')
      const record = this.store.read(id)
      for (const annotationId of ids) findAnnotation(record, annotationId)
      const agent = await this.resolveAgent(id, signal)
      if (!this.ctx.tools.get('finish_response', agent)) throw new Error('The Resonance preset tools are unavailable.')
      if (this.running.has(id) || agent.status !== 'idle') throw new Error('Wait for the current response or stop it first.')
      // A Host restart can leave its previous wake message in the durable inbox.
      // Its in-memory permit is gone, so remove it before issuing a new one.
      for (const message of agent.inbox.nextTurn) {
        if (message.source.kind === SUMMON_SOURCE) agent.inbox.remove(message.id)
      }
      if (agent.inbox.nextTurn.length || agent.inbox.nextStep.length) {
        throw new Error('Clear pending chat messages before summoning the model.')
      }
      const message = summonMessage(ids)
      const run = {
        agent, messageId: message.id, turn: this.ctx.agents.turnBoundaryOf(agent.session).lastTurn + 1,
        entered: false, finished: false, stopping: false,
      }
      this.running.set(id, run)
      try {
        agent.followup(message)
      } catch (error) {
        this.running.delete(id)
        throw error
      }
      this.settled.delete(id)
      this.store.notify(id)
    })
  }

  stop(id: SessionId, signal: AbortSignal): void {
    signal.throwIfAborted()
    const run = this.running.get(id)
    if (!run) return
    run.stopping = true
    run.agent.cancel({ kind: 'user' })
  }

  active(exec: ToolRunContext): ActiveRun {
    const run = exec.agent && this.running.get(exec.agent.id)
    if (!run || run.agent !== exec.agent || !run.entered || run.finished || run.stopping) {
      throw new Error('The workbench has no active response.')
    }
    exec.signal.throwIfAborted()
    return run
  }

  installGuards(ctx: Context): void {
    ctx.on('agent/pre-step', async ({ agent, messages, turn, step, signal }, next) => {
      if (ctx.agentPresets.presetForSession(agent.session) !== PRESET) return next()
      const run = this.running.get(agent.id)
      const ownsTurn = run?.agent === agent && run.turn === turn && !run.stopping
      const isSummon = (message: (typeof messages)[number]) => message.id === run?.messageId && message.source.kind === SUMMON_SOURCE
      if (!ownsTurn || (step === 1 ? !messages.some(isSummon) : !run.entered)) return { kind: 'reject' }
      const decision = await next()
      if (decision.kind === 'reject') return decision
      if (run.finished) return { kind: 'enter', messages: [] }
      const admitted = decision.messages.filter(message => isSummon(message) || message.source.kind === MATERIAL_SOURCE)
      if (step === 1 && !admitted.some(isSummon)) return { kind: 'reject' }
      run.entered = true
      run.signal = signal
      return { ...decision, messages: admitted }
    })
    ctx.on('llm/stream', (options, next) => this.guardStream(options, next))
    ctx.on('session/event', (session, event) => {
      const run = this.running.get(session.id)
      if (event.type !== 'turn/end' || !run || run.agent.session !== session || event.data.turn !== run.turn) return
      this.settle(session.id, resultOfRun(run, event.data.reason))
    })
    ctx.on('agent/disposed', ({ agent }) => {
      const run = this.running.get(agent.id)
      if (run?.agent === agent) this.settle(agent.id, { kind: 'failed', id: run.messageId, message: 'The session closed during the response.' })
    })
  }

  private guardStream(options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
    if (!options.sessionId) return next()
    const agent = this.ctx.agents.get(options.sessionId)
    if (!agent || this.ctx.agentPresets.presetForSession(agent.session) !== PRESET) return next()
    const run = this.running.get(agent.id)
    if (!run?.entered || run.agent !== agent || run.finished || run.stopping
      || options.purpose !== undefined || options.signal !== run.signal) {
      throw new Error('A Resonance session only calls a model for its requested response.')
    }
    return toolOnly(next())
  }

  private settle(id: string, state: RunState): void {
    this.running.delete(id)
    this.settled.set(id, state)
    this.store.notify(id)
  }

  close(): Promise<void> {
    for (const run of this.running.values()) run.agent.cancel({ kind: 'hook', reason: 'Resonance mode unloaded' })
    return this.store.close()
  }
}
