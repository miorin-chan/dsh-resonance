import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { ActivityFocus, ActivityStep, ActivityStepDetail, LiveActivity, RunState } from '../core/contract.js'
import type { WorkbenchErrorCode, WorkbenchErrorParams } from '../core/errors.js'

const MAX_REASONING_CHARS = 24_000
const MAX_STEPS = 32
const STREAM_NOTIFY_MS = 80

interface MutableActivity {
  run: RunState
  reasoning: string
  focus: ActivityFocus | null
  steps: ActivityStep[]
  turnCreatedIds: string[]
  turnUpdatedIds: string[]
}

function idleActivity(): MutableActivity {
  return {
    run: { kind: 'idle' },
    reasoning: '',
    focus: null,
    steps: [],
    turnCreatedIds: [],
    turnUpdatedIds: [],
  }
}

export class ActivityTracker {
  private readonly sessions = new Map<string, MutableActivity>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(private readonly notify: (sessionId: string) => void) {}

  snapshot(sessionId: string): LiveActivity {
    const state = this.sessions.get(sessionId)
    if (!state) return idleActivity()
    return {
      run: state.run,
      reasoning: state.reasoning,
      focus: state.focus,
      steps: [...state.steps],
      turnCreatedIds: [...state.turnCreatedIds],
      turnUpdatedIds: [...state.turnUpdatedIds],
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
    })
    this.notify(sessionId)
  }

  onStreamFrame(sessionId: string, frame: AssistantStreamFrame): void {
    const state = this.sessions.get(sessionId)
    if (!state || state.run.kind !== 'running' || frame.type !== 'chunk') return
    if (frame.chunk.type === 'reasoning-delta') {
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
    this.notify(sessionId)
  }

  toolEnd(
    sessionId: string,
    callId: string,
    status: 'done' | 'error',
    update?: {
      readonly detail?: ActivityStepDetail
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
            ...(update?.error?.code !== undefined ? { errorCode: update.error.code } : {}),
            ...(update?.error?.params !== undefined ? { errorParams: update.error.params } : {}),
            ...(update?.error?.message !== undefined ? { errorMessage: update.error.message } : {}),
            ...(linkedId && !step.annotationIds?.length ? { annotationIds: [linkedId] } : {}),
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
    this.notify(sessionId)
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  private ensureSession(sessionId: string): MutableActivity {
    let state = this.sessions.get(sessionId)
    if (!state) {
      state = idleActivity()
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
