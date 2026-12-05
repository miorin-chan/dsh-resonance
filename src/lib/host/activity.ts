import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import {
  MAX_REASONING_CHARS, sameActivityFocus,
  type ActivityFocus, type ActivityStep, type ActivityStepDetail, type LiveActivity, type RunState,
} from '../core/contract.js'
import type { WorkbenchErrorCode, WorkbenchErrorParams } from '../core/errors.js'

export { MAX_REASONING_CHARS }

const MAX_STEPS = 32
const STREAM_NOTIFY_MS = 80

export interface ActivityCursor {
  readonly runId: string | null
  readonly structureVersion: number
  readonly reasoningSeq: number
  readonly focus: ActivityFocus | null
}

export type ActivityWatchDelta =
  | { readonly kind: 'none'; readonly cursor: ActivityCursor }
  | { readonly kind: 'session'; readonly activity: LiveActivity; readonly cursor: ActivityCursor }
  | {
      readonly kind: 'reasoning-delta'
      readonly runId: string
      readonly delta: string
      readonly focus?: ActivityFocus | null
      readonly cursor: ActivityCursor
    }

interface MutableActivity {
  run: RunState
  reasoning: string
  focus: ActivityFocus | null
  steps: ActivityStep[]
  turnCreatedIds: string[]
  turnUpdatedIds: string[]
  structureVersion: number
  reasoningSeq: number
}

function idleMutable(): MutableActivity {
  return {
    run: { kind: 'idle' },
    reasoning: '',
    focus: null,
    steps: [],
    turnCreatedIds: [],
    turnUpdatedIds: [],
    structureVersion: 0,
    reasoningSeq: 0,
  }
}

function toSnapshot(state: MutableActivity): LiveActivity {
  return {
    run: state.run,
    reasoning: state.reasoning,
    focus: state.focus,
    steps: [...state.steps],
    turnCreatedIds: [...state.turnCreatedIds],
    turnUpdatedIds: [...state.turnUpdatedIds],
  }
}

function toCursor(state: MutableActivity): ActivityCursor {
  return {
    runId: state.run.kind === 'idle' ? null : state.run.id,
    structureVersion: state.structureVersion,
    reasoningSeq: state.reasoningSeq,
    focus: state.focus,
  }
}

export class ActivityTracker {
  private readonly sessions = new Map<string, MutableActivity>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private nextVersion = 1

  constructor(private readonly notify: (sessionId: string) => void) {}

  snapshot(sessionId: string): LiveActivity {
    const state = this.sessions.get(sessionId)
    return state ? toSnapshot(state) : toSnapshot(idleMutable())
  }

  snapshotWithCursor(sessionId: string): { readonly activity: LiveActivity; readonly cursor: ActivityCursor } {
    const state = this.sessions.get(sessionId) ?? idleMutable()
    return { activity: toSnapshot(state), cursor: toCursor(state) }
  }

  /** Compute either a structural session snapshot or a compact reasoning delta relative to a watcher cursor. */
  readForWatcher(sessionId: string, cursor: ActivityCursor | null): ActivityWatchDelta {
    const state = this.sessions.get(sessionId) ?? idleMutable()
    const currentCursor = toCursor(state)
    if (
      !cursor
      || cursor.structureVersion !== state.structureVersion
      || cursor.runId !== currentCursor.runId
      || cursor.reasoningSeq > state.reasoningSeq
    ) {
      return { kind: 'session', activity: toSnapshot(state), cursor: currentCursor }
    }
    const unseen = state.reasoningSeq - cursor.reasoningSeq
    const focusChanged = !sameActivityFocus(cursor.focus, state.focus)
    if (unseen === 0 && !focusChanged) {
      return { kind: 'none', cursor: currentCursor }
    }
    if (unseen > state.reasoning.length || state.run.kind !== 'running') {
      return { kind: 'session', activity: toSnapshot(state), cursor: currentCursor }
    }
    return {
      kind: 'reasoning-delta',
      runId: state.run.id,
      delta: unseen === 0 ? '' : state.reasoning.slice(-unseen),
      ...(focusChanged ? { focus: state.focus } : {}),
      cursor: currentCursor,
    }
  }

  startRun(sessionId: string, messageId: MessageId): void {
    this.clearTimer(sessionId)
    this.sessions.set(sessionId, {
      run: { kind: 'running', id: messageId },
      reasoning: '',
      focus: { kind: 'thinking', annotationIds: [] },
      steps: [],
      turnCreatedIds: [],
      turnUpdatedIds: [],
      structureVersion: this.nextVersion++,
      reasoningSeq: 0,
    })
    this.notify(sessionId)
  }

  onStreamFrame(sessionId: string, frame: AssistantStreamFrame): void {
    const state = this.sessions.get(sessionId)
    if (!state || state.run.kind !== 'running' || frame.type !== 'chunk') return
    if (frame.chunk.type === 'reasoning-delta') {
      state.reasoningSeq += frame.chunk.text.length
      const combined = state.reasoning + frame.chunk.text
      state.reasoning = combined.length > MAX_REASONING_CHARS ? combined.slice(-MAX_REASONING_CHARS) : combined
      if (!state.steps.some((step) => step.status === 'running')) {
        state.focus = { kind: 'thinking', annotationIds: [] }
      }
      this.scheduleNotify(sessionId)
      return
    }
    if (frame.chunk.type === 'block-start' && frame.chunk.blockType === 'tool-call') {
      this.flushNotify(sessionId)
    }
  }

  toolStart(sessionId: string, step: Omit<ActivityStep, 'status'>, focus: ActivityFocus): void {
    this.clearTimer(sessionId)
    const state = this.ensureSession(sessionId)
    state.steps = [...state.steps.slice(-(MAX_STEPS - 1)), { ...step, status: 'running' }]
    state.focus = focus
    state.structureVersion = this.nextVersion++
    this.notify(sessionId)
  }

  toolEnd(
    sessionId: string,
    callId: string,
    status: 'done' | 'error',
    update?: {
      readonly detail?: ActivityStepDetail
      readonly materialId?: string
      readonly page?: number
      readonly annotationIds?: readonly string[]
      readonly error?: { readonly code?: WorkbenchErrorCode; readonly params?: WorkbenchErrorParams; readonly message?: string }
    },
    mutated?: { readonly createdId?: string; readonly updatedId?: string },
  ): void {
    this.clearTimer(sessionId)
    const state = this.sessions.get(sessionId)
    if (!state) return
    const linkedId = mutated?.createdId ?? mutated?.updatedId
    state.steps = state.steps.map((step) => (
      step.callId === callId
        ? {
            ...step,
            status,
            ...(update?.detail !== undefined ? { detail: update.detail } : {}),
            ...(update?.materialId !== undefined ? { materialId: update.materialId } : {}),
            ...(update?.page !== undefined ? { page: update.page } : {}),
            ...(update?.error?.code !== undefined ? { errorCode: update.error.code } : {}),
            ...(update?.error?.params !== undefined ? { errorParams: update.error.params } : {}),
            ...(update?.error?.message !== undefined ? { errorMessage: update.error.message } : {}),
            ...(update?.annotationIds !== undefined
              ? { annotationIds: [...update.annotationIds] }
              : linkedId && !step.annotationIds?.length
                ? { annotationIds: [linkedId] }
                : {}),
          }
        : step
    ))
    if (mutated?.createdId && !state.turnCreatedIds.includes(mutated.createdId)) {
      state.turnCreatedIds.push(mutated.createdId)
    }
    if (mutated?.updatedId && !state.turnUpdatedIds.includes(mutated.updatedId)) {
      state.turnUpdatedIds.push(mutated.updatedId)
    }
    if (!state.steps.some((step) => step.status === 'running') && state.run.kind === 'running') {
      state.focus = { kind: 'thinking', annotationIds: [] }
    }
    state.structureVersion = this.nextVersion++
    this.notify(sessionId)
  }

  settleRun(sessionId: string, run: RunState): void {
    this.clearTimer(sessionId)
    const state = this.ensureSession(sessionId)
    state.run = run
    state.focus = null
    state.steps = state.steps.map((step) => (
      step.status === 'running' ? { ...step, status: run.kind === 'completed' ? 'done' : 'error' } : step
    ))
    state.structureVersion = this.nextVersion++
    this.notify(sessionId)
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  private ensureSession(sessionId: string): MutableActivity {
    let state = this.sessions.get(sessionId)
    if (!state) {
      state = idleMutable()
      this.sessions.set(sessionId, state)
    }
    return state
  }

  private clearTimer(sessionId: string): void {
    const timer = this.timers.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.timers.delete(sessionId)
  }

  private scheduleNotify(sessionId: string): void {
    if (this.timers.has(sessionId)) return
    const timer = setTimeout(() => {
      this.timers.delete(sessionId)
      this.notify(sessionId)
    }, STREAM_NOTIFY_MS)
    this.timers.set(sessionId, timer)
  }

  private flushNotify(sessionId: string): void {
    if (!this.timers.has(sessionId)) return
    this.clearTimer(sessionId)
    this.notify(sessionId)
  }
}
