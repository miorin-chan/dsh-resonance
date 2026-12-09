import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { FileUploadReceiptId } from '@deepseek-ai/dsh-client-file-upload'
import type { GenerateOptions, MessageId, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-query'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { MAX_FILES, MAX_TEXT, PRESET, sameInputFailure, type Annotation, type AnnotationInput, type InputFailure, type MaterialCode, type PdfAssetKind, type RunState, type WatchEvent } from '../core/contract.js'
import { classifyWorkbenchError, WorkbenchError } from '../core/errors.js'
import {
  addAnnotation, addMaterial, applyLayout, checkAnnotation, deleteAnnotation, editAnnotation,
  markAnnotationDeletion, moveAnnotation, moveMaterial, presentAnnotation, presentMaterial, replaceMaterial,
  resizeAnnotation, resizeMaterial, resolveAnnotation, resolveMaterial, sameAnchor, selectAnnotationVersion,
} from '../core/graph.js'
import { applyResolvedMentions, scanFileMentions } from '../core/mentions.js'
import { mutation, type WorkbenchRecord } from '../core/schema.js'
import { MATERIAL_SOURCE, resultOfRun, SUMMON_SOURCE, summonMessage, toolOnly, type ActiveRun } from '../core/turn.js'
import { ActivityTracker, type ActivityCursor } from './activity.js'
import {
  backupMaterialToWorkspace, describeFile, describeImage, ingestHostFile,
  inspectMaterialBackupState, readOriginal, removeMaterialWorkspaceBackup, resolveCandidateFile,
} from './materials.js'
import { readPdfAsset } from './pdf-assets.js'
import { PdfWorkerClient } from './pdf-worker-client.js'
import type { WorkbenchStore } from './store.js'

type Operation = ReturnType<typeof mutation.parse>

function nativeRequestId(message: UserMessage): string | undefined {
  const { source } = message
  if (source.kind !== 'user' || 'principal' in source || !('rpcId' in source) || typeof source.rpcId !== 'string') return undefined
  return source.rpcId || undefined
}

export class WorkbenchHost {
  private readonly running = new Map<string, ActiveRun & { signal?: AbortSignal }>()
  private readonly claimedInputs = new WeakMap<Agent, Map<MessageId, UserMessage>>()
  private readonly inheritedInputs = new WeakMap<Agent, ReadonlySet<MessageId>>()
  private readonly inputFailures = new Map<SessionId, Map<MessageId, InputFailure>>()
  private readonly inputLifetime = new AbortController()
  readonly activity: ActivityTracker
  readonly pdfWorker = new PdfWorkerClient()

  constructor(readonly ctx: Context, readonly store: WorkbenchStore) {
    this.activity = new ActivityTracker((id) => this.store.notifySession(id))
  }

  workspaceOf(session: Session): string {
    return this.workspaceOfHeader(session.header)
  }

  private workspaceOfHeader(header: Session['header']): string {
    const cwd = header.cwd
    if (typeof cwd !== 'string' || cwd.length === 0 || !isAbsolute(cwd)) {
      throw new WorkbenchError('workspace-required', 'Open a Resonance session inside a workspace directory.')
    }
    return cwd
  }

  private assertPresetId(preset: string | null | undefined): void {
    if (preset !== PRESET) {
      throw new WorkbenchError('wrong-preset', 'Open a session with the Resonance preset.')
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
    yield* this.store.watch(id, cwd, () => {
      let cursor: ActivityCursor | null = null
      let lastError: InputFailure | undefined
      return (full) => {
        const inputError = this.inputFailures.get(id)?.values().next().value
        const errorChanged = !sameInputFailure(lastError, inputError)
        if (full || errorChanged) {
          const snap = this.activity.snapshotWithCursor(id)
          cursor = snap.cursor
          lastError = inputError
          return inputError === undefined
            ? { kind: 'session', activity: snap.activity }
            : { kind: 'session', activity: snap.activity, inputError }
        }
        const delta = this.activity.readForWatcher(id, cursor)
        cursor = delta.cursor
        if (delta.kind === 'none') return null
        if (delta.kind === 'session') {
          return inputError === undefined
            ? { kind: 'session', activity: delta.activity }
            : { kind: 'session', activity: delta.activity, inputError }
        }
        return delta.focus !== undefined
          ? { kind: 'reasoning-delta', runId: delta.runId, delta: delta.delta, focus: delta.focus }
          : { kind: 'reasoning-delta', runId: delta.runId, delta: delta.delta }
      }
    }, signal, (material) => inspectMaterialBackupState(this.ctx.attachments, material, cwd))
  }

  async readMaterial(id: SessionId, materialId: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    const cwd = await this.assertSession(id, signal)
    const record = await this.store.read(cwd, signal)
    return readOriginal(this.ctx.attachments, resolveMaterial(record, materialId), signal, cwd)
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

  async validateAnchor(
    record: WorkbenchRecord,
    input: AnnotationInput,
    signal: AbortSignal,
    cwd?: string,
    options?: { readonly existing?: Annotation },
  ): Promise<void> {
    const anchorUnchanged = options?.existing !== undefined && sameAnchor(options.existing.anchor, input.anchor)
    checkAnnotation(record, input, options?.existing?.id, anchorUnchanged)
    if (anchorUnchanged) return
    const anchor = input.anchor
    if (anchor?.kind !== 'text') return
    const material = resolveMaterial(record, anchor.materialId)
    const bytes = await readOriginal(this.ctx.attachments, material, signal, cwd)
    if (new TextDecoder().decode(bytes).slice(anchor.start, anchor.end) !== anchor.quote) {
      throw new WorkbenchError('quote-mismatch', 'The quoted text does not match the original.')
    }
  }

  async mutate(id: SessionId, operation: Operation, signal: AbortSignal): Promise<void> {
    if (operation.kind === 'retryInput') {
      const agent = await this.resolveAgent(id, signal)
      if (agent.status !== 'idle') {
        throw new WorkbenchError('retry-while-busy', 'Wait for the current turn to finish before retrying the save.')
      }
      return this.drainWhileIdle(agent, true)
    }
    const cwd = await this.assertSession(id, signal)
    if (operation.kind === 'replaceMaterial') {
      const agent = await this.resolveAgent(id, signal)
      const receiptId = operation.receiptId as FileUploadReceiptId
      const staged = this.ctx.fileUploads.resolve(agent, receiptId)
      if (!staged) {
        throw new WorkbenchError('staged-upload-missing', 'The uploaded file is no longer available. Please upload it again.')
      }
      const draft = staged.type === 'file' ? describeFile(staged.attachment) : describeImage(staged.attachment)
      await this.store.update(cwd, signal, async (record) => {
        replaceMaterial(record, operation.materialId, draft)
      })
      if (typeof this.ctx.fileUploads.bindPrompt === 'function' && typeof this.ctx.fileUploads.retirePrompt === 'function') {
        const token = `resonance-replace:${randomUUID()}`
        using binding = this.ctx.fileUploads.bindPrompt(agent, [receiptId], token)
        binding.commit()
        this.ctx.fileUploads.retirePrompt(agent, token)
      }
      return
    }
    if (operation.kind === 'backupToWorkspace') {
      await this.store.serial(cwd, signal, async () => {
        const record = await this.store.read(cwd, signal)
        const targets = operation.materialId !== undefined
          ? [resolveMaterial(record, operation.materialId)]
          : record.materials
        let succeeded = 0
        let firstMissingError: unknown = null
        try {
          for (const material of targets) {
            try {
              await backupMaterialToWorkspace(this.ctx.attachments, material, cwd, signal)
              succeeded++
            } catch (error) {
              if (operation.materialId !== undefined || classifyWorkbenchError(error)?.code !== 'material-source-missing') {
                throw error
              }
              firstMissingError ??= error
            }
          }
          if (succeeded === 0 && firstMissingError !== null) {
            throw firstMissingError
          }
        } finally {
          this.store.notifyWorkspace(cwd)
        }
      })
      return
    }
    if (operation.kind === 'removeWorkspaceBackup') {
      await this.store.serial(cwd, signal, async () => {
        const record = await this.store.read(cwd, signal)
        const targets = operation.materialId !== undefined
          ? [resolveMaterial(record, operation.materialId)]
          : record.materials
        try {
          for (const material of targets) {
            await removeMaterialWorkspaceBackup(material, cwd)
          }
        } finally {
          this.store.notifyWorkspace(cwd)
        }
      })
      return
    }
    await this.store.update(cwd, signal, async (record) => {
      switch (operation.kind) {
        case 'add':
          await this.validateAnchor(record, operation.annotation, signal, cwd)
          addAnnotation(record, operation.annotation, 'user', {
            preferredPosition: operation.position,
            size: operation.size,
          })
          break
        case 'edit': {
          const before = resolveAnnotation(record, operation.id, operation.revision)
          await this.validateAnchor(record, operation.annotation, signal, cwd, { existing: before })
          editAnnotation(record, operation.id, operation.revision, operation.annotation, { author: 'user' })
          break
        }
        case 'selectVersion':
          selectAnnotationVersion(record, operation.id, operation.revision, operation.version)
          break
        case 'delete':
          deleteAnnotation(record, operation.id, operation.revision)
          break
        case 'markDeletion':
        case 'keep':
          markAnnotationDeletion(record, operation.id, operation.revision, operation.kind === 'markDeletion')
          break
        case 'presentAnnotation':
          presentAnnotation(record, operation.id, operation.presentation)
          break
        case 'present':
          presentMaterial(record, operation.materialId, operation.presentation, operation.excerpt)
          break
        case 'moveMaterial':
          moveMaterial(record, operation.materialId, operation.x, operation.y)
          break
        case 'resizeMaterial':
          resizeMaterial(record, operation.materialId, operation.width, operation.height)
          break
        case 'moveAnnotation':
          moveAnnotation(record, operation.id, operation.x, operation.y)
          break
        case 'resizeAnnotation':
          resizeAnnotation(record, operation.id, operation.width, operation.height)
          break
        case 'applyLayout':
          applyLayout(record, operation.materials, operation.annotations)
          break
      }
    })
  }

  private acceptsNativeInputs(agent: Agent): boolean {
    return !this.inputLifetime.signal.aborted && agent.session.header.origin !== 'subagent'
      && this.ctx.agentPresets.presetForSession(agent.session) === PRESET
  }

  private clearInputFailure(id: SessionId, messageId: MessageId): void {
    const failures = this.inputFailures.get(id)
    if (!failures?.delete(messageId)) return
    if (failures.size === 0) this.inputFailures.delete(id)
    this.store.notifySession(id)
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
    const id = agent.id
    try {
      this.assertPreset(agent.session)
      const cwd = this.workspaceOf(agent.session)
      const existing = await this.store.read(cwd, this.inputLifetime.signal)
      if (!existing.submissions.includes(message.id)) {
        await this.store.update(cwd, this.inputLifetime.signal, async (record) => {
          this.assertPreset(agent.session)
          if (record.submissions.includes(message.id)) return
          const explicitParts = message.content.filter((part) => part.type === 'file' || part.type === 'image')
          const rawText = message.content
            .filter((part): part is Extract<typeof part, { type: 'text' }> => part.type === 'text')
            .map((part) => part.text)
            .join('\n\n')

          const candidates = scanFileMentions(rawText)
          const resolvedMentions: { readonly start: number; readonly end: number; readonly path: string }[] = []
          const uniquePaths: string[] = []
          const uniqueIndexByPath = new Map<string, number>()
          for (const candidate of candidates) {
            const resolved = await resolveCandidateFile(candidate, agent.session.header.cwd)
            this.inputLifetime.signal.throwIfAborted()
            if (!resolved) continue
            resolvedMentions.push({ start: candidate.start, end: resolved.end, path: resolved.path })
            if (!uniqueIndexByPath.has(resolved.path)) {
              uniqueIndexByPath.set(resolved.path, uniquePaths.length)
              uniquePaths.push(resolved.path)
            }
          }

          if (explicitParts.length + uniquePaths.length > MAX_FILES) {
            throw new WorkbenchError('too-many-files', `A submission can include at most ${MAX_FILES} attachments.`, { max: MAX_FILES })
          }

          const previewInsight = applyResolvedMentions(
            rawText,
            resolvedMentions.map((mention) => ({
              start: mention.start,
              end: mention.end,
              code: `M${record.nextMaterialSeq + explicitParts.length + uniqueIndexByPath.get(mention.path)!}` as MaterialCode,
            })),
          )
          if (previewInsight.length > MAX_TEXT) {
            throw new WorkbenchError('text-too-long', `An insight must be at most ${MAX_TEXT} characters.`, { max: MAX_TEXT })
          }

          for (const part of explicitParts) {
            if (part.type === 'file') addMaterial(record, describeFile(part.attachment))
            if (part.type === 'image') addMaterial(record, describeImage(part.attachment))
          }
          const codeByPath = new Map<string, MaterialCode>()
          for (const filePath of uniquePaths) {
            const ref = await ingestHostFile(this.ctx.attachments, filePath, this.inputLifetime.signal)
            const material = addMaterial(record, describeFile(ref))
            codeByPath.set(filePath, material.code)
          }

          const insight = applyResolvedMentions(
            rawText,
            resolvedMentions.map((mention) => ({
              start: mention.start,
              end: mention.end,
              code: codeByPath.get(mention.path)!,
            })),
          )
          if (insight.length > MAX_TEXT) {
            throw new WorkbenchError('text-too-long', `An insight must be at most ${MAX_TEXT} characters.`, { max: MAX_TEXT })
          }
          if (insight.trim()) addAnnotation(record, { text: insight, replyTo: [], anchor: null }, 'user')
          record.submissions.push(message.id)
        })
      }
    } catch (error) {
      const classified = classifyWorkbenchError(error)
      let recordedInHistory = false
      if (this.ctx.agents.get(id) === agent && !this.pendingInputs(agent).some((input) => input.id === message.id)) {
        try {
          agent.inbox.append('next-turn', message)
        } catch {
          recordedInHistory = true
        }
      }
      const failure: InputFailure = {
        ...(classified
          ? { code: classified.code, ...(classified.params ? { params: classified.params } : {}) }
          : { message: error instanceof Error ? error.message : String(error) }),
        ...(recordedInHistory ? { recordedInHistory: true } : {}),
      }
      let failures = this.inputFailures.get(id)
      if (!failures) this.inputFailures.set(id, failures = new Map())
      failures.set(message.id, failure)
      this.store.notifySession(id)
      return false
    } finally {
      this.claimedInputs.get(agent)?.delete(message.id)
    }
    this.ctx.fileUploads.retirePrompt(agent, requestId)
    this.clearInputFailure(id, message.id)
    return true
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

  async summon(id: SessionId, refs: readonly string[], signal: AbortSignal): Promise<void> {
    const cwd = await this.assertSession(id, signal)
    await this.store.serial(cwd, signal, async () => {
      if (!refs.length) throw new WorkbenchError('empty-selection', 'Select at least one annotation.')
      const record = await this.store.read(cwd, signal)
      const canonicalIds = refs.map((ref) => resolveAnnotation(record, ref).id)
      if (new Set(canonicalIds).size !== canonicalIds.length) throw new WorkbenchError('duplicate-ids', 'IDs must be distinct.')
      const agent = await this.resolveAgent(id, signal)
      if (!this.ctx.tools.get('finish_response', agent)) {
        throw new WorkbenchError('tools-unavailable', 'The Resonance preset tools are unavailable.')
      }
      if (this.running.has(id) || agent.status !== 'idle') {
        throw new WorkbenchError('response-busy', 'Wait for the current response or stop it first.')
      }
      for (const message of this.pendingInputs(agent)) {
        if (message.source.kind === SUMMON_SOURCE || message.source.kind === MATERIAL_SOURCE) agent.inbox.remove(message.id)
      }
      if (agent.inbox.nextTurn.length || agent.inbox.nextStep.length) {
        throw new WorkbenchError('pending-messages', 'Clear pending chat messages before summoning the model.')
      }
      const message = summonMessage(record, canonicalIds)
      const run = {
        agent,
        messageId: message.id,
        turn: this.ctx.agents.turnBoundaryOf(agent.session).lastTurn + 1,
        entered: false,
        finished: false,
        stopping: false,
      }
      this.running.set(id, run)
      try {
        agent.followup(message)
      } catch (error) {
        this.running.delete(id)
        throw error
      }
      this.activity.startRun(id, message.id)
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
      throw new WorkbenchError('no-active-response', 'The workbench has no active response.')
    }
    exec.signal.throwIfAborted()
    return run
  }

  installGuards(ctx: Context): void {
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
      let hasNativeInput = false
      if (this.acceptsNativeInputs(agent)) {
        for (const message of messages) {
          const requestId = this.requestIdFor(agent, message)
          if (requestId === undefined) continue
          hasNativeInput = true
          await this.saveNativeInput(agent, message, requestId)
        }
      }
      const run = this.running.get(agent.id)
      const ownsTurn = run?.agent === agent && run.turn === turn && !run.stopping
      const isSummon = (message: UserMessage) => message.id === run?.messageId && message.source.kind === SUMMON_SOURCE
      if (!ownsTurn || (step === 1 ? !messages.some(isSummon) : !run.entered)) {
        return step === 1 && hasNativeInput ? { kind: 'enter', messages: [] } : { kind: 'reject' }
      }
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
      this.activity.onStreamFrame(agent.id, frame)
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
      throw new WorkbenchError('no-active-response', 'A Resonance session only calls a model for its requested response.')
    }
    return toolOnly(next())
  }

  private settle(id: string, state: RunState): void {
    this.running.delete(id)
    this.activity.settleRun(id, state)
  }

  async close(): Promise<void> {
    this.inputLifetime.abort()
    this.activity.dispose()
    for (const run of this.running.values()) {
      run.agent.cancel({ kind: 'hook', reason: 'Resonance mode unloaded' }, { keepInbox: true })
    }
    await Promise.all([this.store.close(), this.pdfWorker.close()])
  }
}
