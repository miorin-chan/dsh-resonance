import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  Button, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular,
  IconCloseOutlineRegular, IconStopFillRegular, IconThinkOutlineRegular,
  MarkdownText, StateDot, TextShimmer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { LiveActivity, MaterialSummary } from '../../lib/core/contract.js'
import { cubicEdgePath, type MaterialAnchorGeometry } from '../../lib/core/geometry.js'
import type { Box } from '../../lib/core/layout.js'
import { formatFocus, formatRunFailure, formatStep, markdownLabels, type Translate } from '../format.js'
import type { WorkbenchKey } from '../labels.js'
import { useActivityFocus, useActivityReasoning, useActivitySummary, type ActivityStore } from './activity-store.js'
import { useCounterScaleRef } from './zoom-registry.js'

export const ModelFocusNode = memo(function ModelFocusNode({
  activityStore, materialsById, materialBoxes, materialGeometries, annotationBoxes, fallbackAnnotationIds = [], t,
}: {
  readonly activityStore: ActivityStore
  readonly materialsById: ReadonlyMap<string, MaterialSummary>
  readonly materialBoxes: ReadonlyMap<string, Box>
  readonly materialGeometries: ReadonlyMap<string, MaterialAnchorGeometry>
  readonly annotationBoxes: ReadonlyMap<string, Box>
  readonly fallbackAnnotationIds?: readonly string[]
  t: Translate
}) {
  const lastAnchorRef = useRef<{ readonly runId: string; readonly box: Box } | null>(null)
  const pillRef = useCounterScaleRef<HTMLDivElement>()
  const { run, focus } = useActivityFocus(activityStore)
  if (run.kind !== 'running' || !focus) return null

  const targets: Box[] = []
  if ('materialId' in focus && focus.materialId !== undefined) {
    const material = materialsById.get(focus.materialId)
    let box = material?.presentation === 'expanded'
      ? materialBoxes.get(focus.materialId)
      : material?.articleAnnotationId
        ? annotationBoxes.get(material.articleAnnotationId)
        : undefined
    if (box && material?.presentation === 'expanded' && 'page' in focus && focus.page !== undefined) {
      const geom = materialGeometries.get(material.id)
      if (geom?.kind === 'pdf') {
        const pageSlot = geom.pages.get(focus.page)
        if (pageSlot) {
          box = {
            x: box.x + pageSlot.x,
            y: box.y + geom.headerHeight + pageSlot.y,
            width: pageSlot.width,
            height: pageSlot.height,
          }
        }
      }
    }
    if (box) targets.push(box)
  }
  for (const id of focus.annotationIds) {
    const box = annotationBoxes.get(id)
    if (box) targets.push(box)
  }

  let anchorBox = targets[0]
  if (anchorBox) {
    lastAnchorRef.current = { runId: run.id, box: anchorBox }
  } else {
    if (lastAnchorRef.current?.runId === run.id) {
      anchorBox = lastAnchorRef.current.box
    }
    if (!anchorBox) {
      for (const id of fallbackAnnotationIds) {
        const box = annotationBoxes.get(id)
        if (box) {
          anchorBox = box
          break
        }
      }
    }
    if (!anchorBox) {
      const firstAnn = annotationBoxes.values().next().value
      const firstMat = materialBoxes.values().next().value
      anchorBox = firstAnn ?? firstMat ?? { x: 60, y: 60, width: 320, height: 148 }
    }
  }

  const pillBox: Box = {
    x: Math.round(anchorBox.x),
    y: Math.round(anchorBox.y - 54),
    width: 240,
    height: 36,
  }

  return (
    <>
      <svg className="rc-focus-links" aria-hidden="true">
        {targets.map((target, index) => {
          const { d } = cubicEdgePath(pillBox, target)
          return <path key={index} d={d} className="rc-focus-ray" />
        })}
      </svg>
      <div
        ref={pillRef}
        className="rc-model-focus-pill"
        style={{ left: pillBox.x, top: pillBox.y }}
        role="status"
        aria-label={t('modelFocus')}
      >
        <StateDot state="ongoing" size={12} />
        <TextShimmer active className="rc-focus-label">
          {formatFocus(focus, t)}
        </TextShimmer>
      </div>
    </>
  )
})

const RUN_STATUS_KEY: Record<Exclude<LiveActivity['run']['kind'], 'idle'>, WorkbenchKey> = {
  running: 'runRunning',
  completed: 'runCompleted',
  stopped: 'runStopped',
  failed: 'runFailed',
}

const ActivityDrawerReasoning = memo(function ActivityDrawerReasoning({
  activityStore,
  running,
  labels,
  heading,
}: {
  readonly activityStore: ActivityStore
  readonly running: boolean
  readonly labels: ReturnType<typeof markdownLabels>
  readonly heading: string
}) {
  const reasoning = useActivityReasoning(activityStore)
  const reasoningRef = useRef<HTMLDivElement>(null)
  const autoScrollRef = useRef(true)

  useEffect(() => {
    const el = reasoningRef.current
    if (!el || !running || !autoScrollRef.current) return
    el.scrollTop = el.scrollHeight
  }, [reasoning, running])

  if (reasoning.trim().length === 0) return null

  return (
    <div className="rc-activity-section">
      <h4>{heading}</h4>
      <div
        className="rc-activity-reasoning"
        ref={reasoningRef}
        onScroll={(e) => {
          const el = e.currentTarget
          autoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
      >
        <MarkdownText
          text={reasoning}
          streaming={running}
          labels={labels}
          variant="compact"
          omitHtml
        />
      </div>
    </div>
  )
})

export const ActivityDrawer = memo(function ActivityDrawer({
  activityStore, dismissedRunId, onDismiss, onStop, onRetry, onJumpToTarget, t,
}: {
  readonly activityStore: ActivityStore
  readonly dismissedRunId: string | null
  onDismiss(runId: string): void
  onStop(): Promise<void>
  onRetry?: () => Promise<void>
  onJumpToTarget(target: { readonly materialId?: string; readonly page?: number; readonly annotationId?: string }): void
  t: Translate
}) {
  const [expanded, setExpanded] = useState(false)
  const [stopBusy, setStopBusy] = useState(false)
  const [retryBusy, setRetryBusy] = useState(false)
  const mdLabels = useMemo(() => markdownLabels(t), [t])
  const { run, focus, steps, hasReasoning } = useActivitySummary(activityStore)

  const running = run.kind === 'running'

  if (run.kind === 'idle') return null
  if (run.kind !== 'running' && dismissedRunId === run.id) return null

  const dotState = running
    ? 'ongoing'
    : run.kind === 'completed'
      ? 'done'
      : run.kind === 'stopped'
        ? 'warning'
        : 'error'
  const latestStep = steps.at(-1)
  const settledSummary = !latestStep || latestStep.detail.kind === 'finish-response'
    ? ''
    : formatStep(latestStep, t)
  const summaryText = run.kind === 'failed'
    ? formatRunFailure(run, t)
    : running && focus
      ? formatFocus(focus, t)
      : settledSummary
  const hasDetails = hasReasoning || steps.length > 0

  async function handleStop() {
    if (stopBusy) return
    setStopBusy(true)
    try {
      await onStop()
    } finally {
      setStopBusy(false)
    }
  }

  async function handleRetry() {
    if (!onRetry || retryBusy) return
    setRetryBusy(true)
    try {
      await onRetry()
    } finally {
      setRetryBusy(false)
    }
  }

  return (
    <section
      className="rc-activity-drawer"
      data-expanded={expanded && hasDetails ? 'true' : undefined}
      data-compact={!expanded || !hasDetails ? 'true' : undefined}
      aria-label={t('activityDrawer')}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="rc-activity-bar">
        <div className="rc-activity-status">
          <StateDot state={dotState} size={12} />
          <strong>{t(RUN_STATUS_KEY[run.kind])}</strong>
          {summaryText && <span className="rc-activity-summary">{summaryText}</span>}
        </div>
        <div className="rc-activity-controls">
          {hasDetails && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
            >
              <IconThinkOutlineRegular size={14} />
              <span>{t('activityDrawer')}</span>
              {expanded ? <IconChevronDownOutlineRegular size={14} /> : <IconChevronUpOutlineRegular size={14} />}
            </Button>
          )}
          {running ? (
            <Button variant="outline" size="sm" disabled={stopBusy} onClick={() => void handleStop()}>
              <IconStopFillRegular size={14} />
              <span>{t('stop')}</span>
            </Button>
          ) : (
            <>
              {run.kind === 'failed' && onRetry && (
                <Button variant="outline" size="sm" disabled={retryBusy} onClick={() => void handleRetry()}>
                  {t('retry')}
                </Button>
              )}
              <button type="button" className="rc-icon-btn" aria-label={t('dismiss')} onClick={() => onDismiss(run.id)}>
                <IconCloseOutlineRegular size={14} />
              </button>
            </>
          )}
        </div>
      </div>

      {expanded && hasDetails && (
        <div className="rc-activity-body">
          {steps.length > 0 && (
            <div className="rc-activity-section">
              <h4>{t('stepsHeading')}</h4>
              <ul className="rc-activity-steps">
                {steps.map((step) => {
                  const canJump = Boolean(step.materialId || step.annotationIds?.length)
                  const stepState = step.status === 'running' ? 'ongoing' : step.status === 'done' ? 'done' : 'error'
                  const text = formatStep(step, t)
                  return (
                    <li key={step.callId}>
                      <StateDot state={stepState} size={10} />
                      {canJump ? (
                        <button
                          type="button"
                          className="rc-step-jump"
                          title={t('jumpTo', { target: text })}
                          onClick={() => onJumpToTarget({
                            materialId: step.materialId,
                            page: step.page,
                            annotationId: step.annotationIds?.[0],
                          })}
                        >
                          {text}
                        </button>
                      ) : (
                        <span>{text}</span>
                      )}
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
          {hasReasoning && (
            <ActivityDrawerReasoning
              activityStore={activityStore}
              running={running}
              labels={mdLabels}
              heading={t('reasoningHeading')}
            />
          )}
        </div>
      )}
    </section>
  )
})
