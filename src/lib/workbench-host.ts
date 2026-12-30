import { randomUUID } from 'node:crypto'
import type { PluginContext } from '../host/index.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { FileUploadReceiptId } from '@deepseek-ai/dsh-client-file-upload'
import type { GenerateOptions, MessageId, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { PRESET } from './constants.js'
import { originalOf, WorkspaceFiles } from './dsh-blobs.js'
import {
  classifyWorkbenchError, readPdfAsset, Workbench, WorkbenchError,
  type InputFailure, type PdfAssetKind, type RunResult, type WatchEvent,
} from './resonance.js'
import type { HostMutation } from './rpc.js'
import { toolOnly } from './stream.js'
import { MATERIAL_SOURCE, resultOfRun, SUMMON_SOURCE, summonMessage, type ActiveRun } from './turn.js'

function nativeRequestId(message: UserMessage): string | undefined {
  const { source } = message
  if (source.kind !== 'user' || 'principal' in source || !('rpcId' in source) || typeof source.rpcId !== 'string') return undefined
  return source.rpcId || undefined
}

/** What a person has sent with the input box of DSH, as a submission to the canvas. */
function submissionOf({ id, content }: UserMessage) {
  return {
    id,
    text: content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n\n'),
    files: content.flatMap((part) => part.type === 'file' || part.type === 'image' ? [originalOf(part)] : []),
  }
}

/** Connects the workbench of Resonance with the sessions, the input box, the uploads and the turns of DSH. */
export class WorkbenchHost {
  private readonly running = new Map<string, ActiveRun & { signal?: AbortSignal }>()
  private readonly claimedInputs = new WeakMap<Agent, Map<MessageId, UserMessage>>()
  private readonly inheritedInputs = new WeakMap<Agent, ReadonlySet<MessageId>>()
  private readonly inputFailures = new Map<SessionId, Map<MessageId, InputFailure>>()
  private readonly inputLifetime = new AbortController()
  private readonly files: WorkspaceFiles
  readonly workbench: Workbench

  constructor(readonly ctx: PluginContext) {
    this.files = new WorkspaceFiles(ctx.attachments, this.inputLifetime.signal)
    this.workbench = new Workbench({
      dirName: '.dsh/resonance',
      io: this.files,
      fileMentions: true,
    })
  }

  workspaceOf(session: Session): string {
    return this.workspaceOfHeader(session.header)
  }

  private workspaceOfHeader(header: Session['header']): string {
    if (!header.cwd) throw new WorkbenchError('workspace-required')
    return header.cwd
  }

  private assertPresetId(preset: string | null | undefined): void {
    if (preset !== PRESET) {
      throw new WorkbenchError('wrong-session')
    }
  }

  private assertPreset(session: Session): void {
    this.assertPresetId(this.ctx.agentPresets.presetForSession(session))
  }

  private async assertSession(id: SessionId, signal: AbortSignal): Promise<string> {
    using observation = await this.ctx.sessionQuery.observeSession(id, { signal, projectionMode: 'all' })
    signal.throwIfAborted()
    this.assertPresetId(observation.projections?.values.agentPreset)
    return this.workspaceOfHeader(observation.header)
  }

  private async resolveAgent(id: SessionId, signal: AbortSignal): Promise<Agent> {
    const result = await this.ctx.sessionController.resolveAgent(id)
    signal.throwIfAborted()
    if ('error' in result) throw result.error
    this.assertPreset(result.agent.session)
    return result.agent
  }

  async *watch(id: SessionId, signal: AbortSignal): AsyncIterable<WatchEvent> {
    const cwd = await this.assertSession(id, signal)
    yield* this.workbench.watch({ id, cwd }, signal)
  }

  async readMaterial(id: SessionId, materialId: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    return this.workbench.readMaterial(await this.assertSession(id, signal), materialId, signal)
  }

  async readPdfAsset(
    id: SessionId,
    kind: PdfAssetKind,
    name: string,
    signal: AbortSignal,
  ): Promise<Uint8Array<ArrayBuffer>> {
    await this.assertSession(id, signal)
    return readPdfAsset(kind, name, signal)
  }

  async mutate(id: SessionId, operation: HostMutation, signal: AbortSignal): Promise<void> {
    switch (operation.kind) {
      case 'retryInput': return this.retryInput(id, signal)
      case 'replaceMaterial': return this.replaceMaterial(id, operation.materialId, operation.receiptId, signal)
      default: return this.workbench.mutate(await this.assertSession(id, signal), operation, signal)
    }
  }

  private async retryInput(id: SessionId, signal: AbortSignal): Promise<void> {
    const agent = await this.resolveAgent(id, signal)
    if (agent.status !== 'idle') throw new WorkbenchError('retry-while-busy')
    await this.drainWhileIdle(agent, true)
  }

  private async replaceMaterial(id: SessionId, materialId: string, receipt: string, signal: AbortSignal): Promise<void> {
    const cwd = await this.assertSession(id, signal)
    const agent = await this.resolveAgent(id, signal)
    const { fileUploads } = this.ctx
    const receiptId = receipt as FileUploadReceiptId
    const staged = fileUploads.resolve(agent, receiptId)
    if (!staged) throw new WorkbenchError('staged-upload-missing')
    const original = originalOf(staged)
    await this.files.withUploads([original], signal, () => this.workbench.replaceMaterial(cwd, materialId, original, signal))
    // The upload has served its purpose. DSH retires it together with a prompt, so it gets one of its own.
    const prompt = `resonance-replace:${randomUUID()}`
    using binding = fileUploads.bindPrompt(agent, [receiptId], prompt)
    binding.commit()
    fileUploads.retirePrompt(agent, prompt)
  }

  private acceptsNativeInputs(agent: Agent): boolean {
    return !this.inputLifetime.signal.aborted && agent.session.header.origin !== 'subagent'
      && this.ctx.agentPresets.presetForSession(agent.session) === PRESET
  }

  /** The canvas shows one failure at a time, the oldest first. */
  private showInputFailure(id: SessionId): void {
    this.workbench.activity.setInputFailure(id, this.inputFailures.get(id)?.values().next().value ?? null)
  }

  private clearInputFailure(id: SessionId, messageId: MessageId): void {
    const failures = this.inputFailures.get(id)
    if (!failures?.delete(messageId)) return
    if (failures.size === 0) this.inputFailures.delete(id)
    this.showInputFailure(id)
  }

  private requestIdFor(agent: Agent, message: UserMessage): string | undefined {
    return this.inheritedInputs.get(agent)?.has(message.id) ? undefined : nativeRequestId(message)
  }

  private rememberClaim(agent: Agent, message: UserMessage): void {
    if (!this.acceptsNativeInputs(agent) || this.requestIdFor(agent, message) === undefined) return
    let claimed = this.claimedInputs.get(agent)
    if (!claimed) this.claimedInputs.set(agent, claimed = new Map())
    claimed.set(message.id, message)
  }

  private pendingInputs(agent: Agent): readonly UserMessage[] {
    return [...agent.inbox.nextStep, ...agent.inbox.nextTurn]
  }

  private async saveNativeInput(agent: Agent, message: UserMessage, requestId: string): Promise<boolean> {
    try {
      this.assertPreset(agent.session)
      const cwd = this.workspaceOf(agent.session)
      const submission = submissionOf(message)
      const { signal } = this.inputLifetime
      await this.files.withUploads(submission.files, signal, () => this.workbench.submit(cwd, submission, signal))
    } catch (error) {
      this.keepFailedInput(agent, message, error)
      return false
    } finally {
      this.claimedInputs.get(agent)?.delete(message.id)
    }
    this.ctx.fileUploads.retirePrompt(agent, requestId)
    this.clearInputFailure(agent.id, message.id)
    return true
  }

  /** Puts a message that could not be saved back into the queue of its session, and says so on the canvas. */
  private keepFailedInput(agent: Agent, message: UserMessage, error: unknown): void {
    const { id } = agent
    let recordedInHistory = false
    if (this.ctx.agents.get(id) === agent && !this.pendingInputs(agent).some((input) => input.id === message.id)) {
      try {
        agent.inbox.append('next-turn', message)
      } catch {
        recordedInHistory = true
      }
    }
    const failure: InputFailure = {
      ...(classifyWorkbenchError(error) ?? { message: error instanceof Error ? error.message : String(error) }),
      ...(recordedInHistory ? { recordedInHistory: true } : {}),
    }
    let failures = this.inputFailures.get(id)
    if (!failures) this.inputFailures.set(id, failures = new Map())
    failures.set(message.id, failure)
    this.showInputFailure(id)
  }

  private unprocessedInputs(agent: Agent, retryFailures = false): readonly UserMessage[] {
    const failed = this.inputFailures.get(agent.id)
    return this.pendingInputs(agent).filter((message) => this.requestIdFor(agent, message) !== undefined
      && (retryFailures || !failed?.has(message.id)))
  }

  private async drainNativeInputs(agent: Agent, retryFailures = false): Promise<void> {
    const pending = this.unprocessedInputs(agent, retryFailures)
    const claimed = this.claimedInputs.get(agent)
    if (claimed) {
      for (const message of claimed.values()) {
        const requestId = this.requestIdFor(agent, message)
        if (requestId !== undefined) await this.saveNativeInput(agent, message, requestId)
      }
    }
    for (const message of pending) {
      const requestId = this.requestIdFor(agent, message)
      if (requestId === undefined || !this.pendingInputs(agent).includes(message)) continue
      if (await this.saveNativeInput(agent, message, requestId) && this.pendingInputs(agent).includes(message)) {
        try {
          agent.inbox.remove(message.id)
        } catch (error) {
          this.ctx.logger.warn(`Could not remove a saved Resonance submission from the inbox: ${String(error)}`)
        }
      }
    }
  }

  private async drainWhileIdle(agent: Agent, retryFailures = false): Promise<void> {
    if (!this.acceptsNativeInputs(agent) || this.ctx.agents.get(agent.id) !== agent || agent.status !== 'idle'
      || (!this.claimedInputs.get(agent)?.size && this.unprocessedInputs(agent, retryFailures).length === 0)) return
    await agent.runMaintenance(() => this.drainNativeInputs(agent, retryFailures))
  }

  private async excludeInheritedInputs(agent: Agent): Promise<void> {
    if (agent.session.inheritedEventCount === 0) return
    const pending = new Set(this.unprocessedInputs(agent, true).map((message) => message.id))
    if (pending.size === 0) return
    const inherited = new Set<MessageId>()
    using observation = await this.ctx.sessionQuery.observeSession(agent.id, { projectionMode: 'none', signal: this.inputLifetime.signal })
    for (const event of observation.events) {
      if (event.seq >= observation.inheritedEventCount || pending.size === 0) break
      if (event.type !== 'agent/inbox/spliced') continue
      for (const message of event.data.inserted) {
        if (pending.delete(message.id)) inherited.add(message.id)
      }
    }
    this.inheritedInputs.set(agent, inherited)
  }

  async summon(id: SessionId, selection: readonly string[], signal: AbortSignal): Promise<void> {
    const cwd = await this.assertSession(id, signal)
    const { activity, store } = this.workbench
    await store.serial(cwd, signal, async () => {
      const message = summonMessage(await store.read(cwd, signal), selection)
      const agent = await this.resolveAgent(id, signal)
      if (!this.ctx.tools.get('finish_response', agent)) throw new WorkbenchError('tools-unavailable')
      if (this.running.has(id) || agent.status !== 'idle') throw new WorkbenchError('response-busy')
      for (const { id: old, source } of this.pendingInputs(agent)) {
        if (source.kind === SUMMON_SOURCE || source.kind === MATERIAL_SOURCE) agent.inbox.remove(old)
      }
      if (this.pendingInputs(agent).length > 0) throw new WorkbenchError('pending-messages')
      this.running.set(id, {
        agent,
        messageId: message.id,
        turn: this.ctx.agents.turnBoundaryOf(agent.session).lastTurn + 1,
        entered: false,
        finished: false,
        stopping: false,
      })
      try {
        agent.followup(message)
      } catch (error) {
        this.running.delete(id)
        throw error
      }
      activity.startRun(id, message.id)
    })
  }

  stop(id: SessionId, signal: AbortSignal): void {
    signal.throwIfAborted()
    const run = this.running.get(id)
    if (!run) return
    run.stopping = true
    run.agent.cancel({ kind: 'user' }, { keepInbox: true })
  }

  active(exec: ToolRunContext): ActiveRun {
    const run = exec.agent && this.running.get(exec.agent.id)
    if (!run || run.agent !== exec.agent || !run.entered || run.finished || run.stopping) {
      throw new WorkbenchError('no-active-response')
    }
    exec.signal.throwIfAborted()
    return run
  }

  installGuards(ctx: PluginContext): void {
    ctx.on('agent/inbox/claimed', ({ agent, message }) => { this.rememberClaim(agent, message) })
    ctx.on('agent/inbox/discarded', ({ agent, message }) => {
      if (!this.pendingInputs(agent).some((item) => item.id === message.id)) this.clearInputFailure(agent.id, message.id)
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') return this.drainWhileIdle(agent)
    })
    ctx.on('agent/created', async ({ agent, source }) => {
      if (!this.acceptsNativeInputs(agent)) return undefined
      await this.excludeInheritedInputs(agent)
      if (source === 'resume') {
        void agent.whenIdle().then(() => this.drainWhileIdle(agent, true)).catch((error) => {
          ctx.logger.warn(`Could not recover pending Resonance submissions: ${String(error)}`)
        })
      }
      return undefined
    })
    ctx.on('agent/pre-step', async ({ agent, messages, turn, step, signal }, next) => {
      if (ctx.agentPresets.presetForSession(agent.session) !== PRESET) return next()
      if (this.acceptsNativeInputs(agent)) {
        for (const message of messages) {
          const requestId = this.requestIdFor(agent, message)
          if (requestId === undefined) continue
          await this.saveNativeInput(agent, message, requestId)
        }
      }
      const run = this.running.get(agent.id)
      const ownsTurn = run?.agent === agent && run.turn === turn && !run.stopping
      const isSummon = (message: UserMessage) => message.id === run?.messageId && message.source.kind === SUMMON_SOURCE
      // Saved native input ends its turn without a model step. Reject rather than enter empty:
      // later pre-step listeners may append context to an `enter` decision and open a request.
      if (!ownsTurn || (step === 1 ? !messages.some(isSummon) : !run.entered)) return { kind: 'reject' }
      const decision = await next()
      if (decision.kind === 'reject') return decision
      if (run.finished) return { kind: 'enter', messages: [] }
      const admitted = decision.messages.filter((message) => isSummon(message) || message.source.kind === MATERIAL_SOURCE)
      if (step === 1 && !admitted.some(isSummon)) return { kind: 'reject' }
      run.entered = true
      run.signal = signal
      return { ...decision, messages: admitted }
    })
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      const run = this.running.get(agent.id)
      if (!run || run.agent !== agent || !run.entered || run.finished || run.stopping) return
      if (frame.type === 'chunk' && frame.chunk.type === 'reasoning-delta') this.workbench.activity.think(agent.id, frame.chunk.text)
    })
    ctx.on('llm/stream', (options, next) => this.guardStream(options, next))
    ctx.on('session/event', (session, event) => {
      const run = this.running.get(session.id)
      if (event.type !== 'turn/end' || !run || run.agent.session !== session || event.data.turn !== run.turn) return
      this.settle(session.id, resultOfRun(run, event.data.reason))
    })
    ctx.on('agent/disposed', ({ agent }) => {
      const run = this.running.get(agent.id)
      if (run?.agent === agent) this.settle(agent.id, { kind: 'failed', id: run.messageId, code: 'session-closed' })
    })
  }

  private guardStream(options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
    if (!options.sessionId) return next()
    const agent = this.ctx.agents.get(options.sessionId)
    if (!agent || this.ctx.agentPresets.presetForSession(agent.session) !== PRESET) return next()
    const run = this.running.get(agent.id)
    if (!run?.entered || run.agent !== agent || run.finished || run.stopping
      || options.purpose !== undefined || options.signal !== run.signal) {
      // DSH shows this in the chat, for example where it wanted to compact the session.
      const message = 'A Resonance session only calls a model for its requested response.'
      throw Object.assign(new WorkbenchError('no-active-response'), { message })
    }
    return toolOnly(next())
  }

  private settle(id: string, result: RunResult): void {
    this.running.delete(id)
    this.workbench.activity.settleRun(id, result)
  }

  async close(): Promise<void> {
    this.inputLifetime.abort()
    for (const run of this.running.values()) {
      run.agent.cancel({ kind: 'hook', reason: 'Resonance mode unloaded' }, { keepInbox: true })
    }
    await this.workbench.close()
  }
}
