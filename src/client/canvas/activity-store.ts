import { useSyncExternalStore } from 'react'
import {
  MAX_REASONING_CHARS, sameActivityFocus, sameInputFailure,
  type ActivityFocus, type ActivityStep, type ActivityStepDetail, type InputFailure, type LiveActivity, type RunState,
} from '../../lib/core/contract.js'

export interface ActivityMetaSnapshot {
  readonly run: RunState
  readonly turnCreatedIds: readonly string[]
  readonly turnUpdatedIds: readonly string[]
}

export interface ActivityFocusSnapshot {
  readonly run: RunState
  readonly focus: ActivityFocus | null
}

export interface ActivitySummarySnapshot {
  readonly run: RunState
  readonly focus: ActivityFocus | null
  readonly steps: readonly ActivityStep[]
  readonly hasReasoning: boolean
}

export interface ActivityStore {
  update(activity: LiveActivity, inputError?: InputFailure): void
  applyReasoningDelta(runId: string, delta: string, focus?: ActivityFocus | null): void
  getMeta(): ActivityMetaSnapshot
  getFocus(): ActivityFocusSnapshot
  getSummary(): ActivitySummarySnapshot
  getReasoning(): string
  getInputError(): InputFailure | undefined
  subscribeMeta(listener: () => void): () => void
  subscribeFocus(listener: () => void): () => void
  subscribeSummary(listener: () => void): () => void
  subscribeReasoning(listener: () => void): () => void
  subscribeInputError(listener: () => void): () => void
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameOptionalRecord(
  a: Readonly<Record<string, string | number>> | undefined,
  b: Readonly<Record<string, string | number>> | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (a[key] !== b[key]) return false
  }
  return true
}

function sameRunState(a: RunState, b: RunState): boolean {
  if (a === b) return true
  if (a.kind !== b.kind) return false
  if (a.kind === 'idle') return true
  const other = b as Exclude<RunState, { kind: 'idle' }>
  if (a.id !== other.id) return false
  if (a.kind === 'failed') {
    const failedB = b as Extract<RunState, { kind: 'failed' }>
    return a.code === failedB.code && a.message === failedB.message
  }
  return true
}

function sameStepDetail(a: ActivityStepDetail, b: ActivityStepDetail): boolean {
  if (a === b) return true
  if (a.kind !== b.kind) return false
  switch (a.kind) {
    case 'list-annotations': {
      const other = b as Extract<ActivityStepDetail, { kind: 'list-annotations' }>
      return a.count === other.count && a.query === other.query && (
        a.codes === other.codes || (Boolean(a.codes && other.codes && sameStringList(a.codes, other.codes)))
      )
    }
    case 'list-materials':
      return a.count === (b as Extract<ActivityStepDetail, { kind: 'list-materials' }>).count
    case 'read-material': {
      const other = b as Extract<ActivityStepDetail, { kind: 'read-material' }>
      return a.materialCode === other.materialCode && a.page === other.page
    }
    case 'search-materials': {
      const other = b as Extract<ActivityStepDetail, { kind: 'search-materials' }>
      return a.query === other.query && a.materialCode === other.materialCode && a.matchCount === other.matchCount
    }
    case 'add-annotation':
      return a.createdCode === (b as Extract<ActivityStepDetail, { kind: 'add-annotation' }>).createdCode
    case 'edit-annotation':
      return a.targetCode === (b as Extract<ActivityStepDetail, { kind: 'edit-annotation' }>).targetCode
    case 'mark-deletion': {
      const other = b as Extract<ActivityStepDetail, { kind: 'mark-deletion' }>
      return a.targetCode === other.targetCode && a.pending === other.pending
    }
    case 'finish-response':
      return true
  }
}

function sameStep(a: ActivityStep, b: ActivityStep): boolean {
  if (a === b) return true
  if (
    a.callId !== b.callId
    || a.tool !== b.tool
    || a.status !== b.status
    || a.errorCode !== b.errorCode
    || a.errorMessage !== b.errorMessage
    || a.materialId !== b.materialId
    || a.page !== b.page
    || !sameStepDetail(a.detail, b.detail)
    || !sameOptionalRecord(a.errorParams, b.errorParams)
  ) {
    return false
  }
  if (a.annotationIds === b.annotationIds) return true
  if (!a.annotationIds || !b.annotationIds) return false
  return sameStringList(a.annotationIds, b.annotationIds)
}

function sameSteps(a: readonly ActivityStep[], b: readonly ActivityStep[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (!sameStep(a[i]!, b[i]!)) return false
  }
  return true
}

function subscribeTo(set: Set<() => void>, listener: () => void): () => void {
  set.add(listener)
  return () => {
    set.delete(listener)
  }
}

function notifyAll(set: ReadonlySet<() => void>): void {
  for (const listener of set) listener()
}

/** Isolate streaming activity slices so reasoning tokens do not re-render unrelated canvas subtrees. */
export function createActivityStore(maxReasoningChars = MAX_REASONING_CHARS): ActivityStore {
  const metaListeners = new Set<() => void>()
  const focusListeners = new Set<() => void>()
  const summaryListeners = new Set<() => void>()
  const reasoningListeners = new Set<() => void>()
  const inputErrorListeners = new Set<() => void>()

  let run: RunState = { kind: 'idle' }
  let focus: ActivityFocus | null = null
  let steps: readonly ActivityStep[] = []
  let turnCreatedIds: readonly string[] = []
  let turnUpdatedIds: readonly string[] = []
  let reasoning = ''
  let hasReasoning = false
  let inputError: InputFailure | undefined

  let metaSnap: ActivityMetaSnapshot = { run, turnCreatedIds, turnUpdatedIds }
  let focusSnap: ActivityFocusSnapshot = { run, focus }
  let summarySnap: ActivitySummarySnapshot = { run, focus, steps, hasReasoning }

  return {
    update(activity, nextInputError) {
      const runChanged = !sameRunState(run, activity.run)
      const createdChanged = !sameStringList(turnCreatedIds, activity.turnCreatedIds)
      const updatedChanged = !sameStringList(turnUpdatedIds, activity.turnUpdatedIds)
      const focusChanged = !sameActivityFocus(focus, activity.focus)
      const stepsChanged = !sameSteps(steps, activity.steps)
      const reasoningChanged = reasoning !== activity.reasoning
      const nextHasReasoning = activity.reasoning.trim().length > 0
      const hasReasoningChanged = hasReasoning !== nextHasReasoning
      const errorChanged = !sameInputFailure(inputError, nextInputError)

      if (runChanged) run = activity.run
      if (createdChanged) turnCreatedIds = activity.turnCreatedIds
      if (updatedChanged) turnUpdatedIds = activity.turnUpdatedIds
      if (focusChanged) focus = activity.focus
      if (stepsChanged) steps = activity.steps
      if (reasoningChanged) {
        reasoning = activity.reasoning
        hasReasoning = nextHasReasoning
      }
      if (errorChanged) inputError = nextInputError

      if (runChanged || createdChanged || updatedChanged) {
        metaSnap = { run, turnCreatedIds, turnUpdatedIds }
        notifyAll(metaListeners)
      }
      if (runChanged || focusChanged) {
        focusSnap = { run, focus }
        notifyAll(focusListeners)
      }
      if (runChanged || focusChanged || stepsChanged || hasReasoningChanged) {
        summarySnap = { run, focus, steps, hasReasoning }
        notifyAll(summaryListeners)
      }
      if (reasoningChanged) {
        notifyAll(reasoningListeners)
      }
      if (errorChanged) {
        notifyAll(inputErrorListeners)
      }
    },

    applyReasoningDelta(runId, delta, nextFocus) {
      if (run.kind !== 'running' || run.id !== runId) return
      const combined = reasoning + delta
      const nextReasoning = combined.length > maxReasoningChars ? combined.slice(-maxReasoningChars) : combined
      const reasoningChanged = nextReasoning !== reasoning
      const nextHasReasoning = reasoningChanged ? nextReasoning.trim().length > 0 : hasReasoning
      const hasReasoningChanged = nextHasReasoning !== hasReasoning
      const focusChanged = nextFocus !== undefined && !sameActivityFocus(focus, nextFocus)

      if (reasoningChanged) {
        reasoning = nextReasoning
        hasReasoning = nextHasReasoning
      }
      if (focusChanged && nextFocus !== undefined) {
        focus = nextFocus
      }
      if (focusChanged) {
        focusSnap = { run, focus }
        notifyAll(focusListeners)
      }
      if (focusChanged || hasReasoningChanged) {
        summarySnap = { run, focus, steps, hasReasoning }
        notifyAll(summaryListeners)
      }
      if (reasoningChanged) {
        notifyAll(reasoningListeners)
      }
    },

    getMeta: () => metaSnap,
    getFocus: () => focusSnap,
    getSummary: () => summarySnap,
    getReasoning: () => reasoning,
    getInputError: () => inputError,

    subscribeMeta: (listener) => subscribeTo(metaListeners, listener),
    subscribeFocus: (listener) => subscribeTo(focusListeners, listener),
    subscribeSummary: (listener) => subscribeTo(summaryListeners, listener),
    subscribeReasoning: (listener) => subscribeTo(reasoningListeners, listener),
    subscribeInputError: (listener) => subscribeTo(inputErrorListeners, listener),
  }
}

export function useCanvasActivityMeta(store: ActivityStore): ActivityMetaSnapshot {
  return useSyncExternalStore(store.subscribeMeta, store.getMeta, store.getMeta)
}

export function useActivityFocus(store: ActivityStore): ActivityFocusSnapshot {
  return useSyncExternalStore(store.subscribeFocus, store.getFocus, store.getFocus)
}

export function useActivitySummary(store: ActivityStore): ActivitySummarySnapshot {
  return useSyncExternalStore(store.subscribeSummary, store.getSummary, store.getSummary)
}

export function useActivityReasoning(store: ActivityStore): string {
  return useSyncExternalStore(store.subscribeReasoning, store.getReasoning, store.getReasoning)
}

export function useInputError(store: ActivityStore): InputFailure | undefined {
  return useSyncExternalStore(store.subscribeInputError, store.getInputError, store.getInputError)
}
