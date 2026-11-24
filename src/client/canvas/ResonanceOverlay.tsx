import { useState } from 'react'
import type { LiveActivity } from '../../lib/core/contract.js'
import { cubicEdgePath } from '../../lib/core/geometry.js'
import type { Box } from '../../lib/core/layout.js'
import { formatFocus, formatRunFailure, formatStep, type Translate } from '../format.js'
import type { WorkbenchKey } from '../labels.js'
import { IconChevron, IconClose, IconStop, IconThink, UiButton, UiMarkdown, UiStateDot, UiTextShimmer } from '../primitives.js'

export function ModelFocusNode({
  activity, materialBoxes, annotationBoxes, t,
}: {
  readonly activity: LiveActivity
  readonly materialBoxes: ReadonlyMap<string, Box>
  readonly annotationBoxes: ReadonlyMap<string, Box>
  t: Translate
}) {
  const { run, focus } = activity
  if (run.kind !== 'running' || !focus) return null

  const targets: Box[] = []
  if ('materialId' in focus) {
    const box = materialBoxes.get(focus.materialId)
    if (box) targets.push(box)
  }
  for (const id of focus.annotationIds) {
    const box = annotationBoxes.get(id)
    if (box) targets.push(box)
  }

  let anchorBox = targets[0]
  if (!anchorBox) {
    const firstAnn = annotationBoxes.values().next().value
    const firstMat = materialBoxes.values().next().value
    anchorBox = firstAnn ?? firstMat ?? { x: 60, y: 60, width: 320, height: 148 }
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
        className="rc-model-focus-pill"
        style={{ left: pillBox.x, top: pillBox.y }}
        role="status"
        aria-label={t('modelFocus')}
      >
        <UiStateDot state="ongoing" size={12} />
        <UiTextShimmer active className="rc-focus-label">
          {formatFocus(focus, t)}
        </UiTextShimmer>
      </div>
    </>
  )
}

const RUN_STATUS_KEY: Record<Exclude<LiveActivity['run']['kind'], 'idle'>, WorkbenchKey> = {
  running: 'runRunning',
  completed: 'runCompleted',
  stopped: 'runStopped',
  failed: 'runFailed',
}

export function ActivityDrawer({
  activity, dismissedRunId, onDismiss, onStop, onJumpToTarget, t,
}: {
  readonly activity: LiveActivity
  readonly dismissedRunId: string | null
  onDismiss(runId: string): void
  onStop(): Promise<void>
  onJumpToTarget(target: { readonly materialId?: string; readonly annotationId?: string }): void
  t: Translate
}) {
  const [expanded, setExpanded] = useState(false)
  const [stopBusy, setStopBusy] = useState(false)
  const { run, reasoning, focus, steps } = activity

  if (run.kind === 'idle') return null
  if (run.kind !== 'running' && dismissedRunId === run.id) return null

  const running = run.kind === 'running'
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
  const hasDetails = reasoning.trim().length > 0 || steps.length > 0

  async function handleStop() {
    if (stopBusy) return
    setStopBusy(true)
    try {
      await onStop()
    } finally {
      setStopBusy(false)
    }
  }

  return (
    <section className="rc-activity-drawer" aria-label={t('activityDrawer')} onPointerDown={(e) => e.stopPropagation()}>
      <div className="rc-activity-bar">
        <div className="rc-activity-status">
          <UiStateDot state={dotState} size={12} />
          <strong>{t(RUN_STATUS_KEY[run.kind])}</strong>
          {summaryText && <span className="rc-activity-summary">{summaryText}</span>}
        </div>
        <div className="rc-activity-controls">
          {hasDetails && (
            <UiButton
              variant="ghost"
              size="sm"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
            >
              <IconThink />
              <span>{t('activityDrawer')}</span>
              <IconChevron up={!expanded} />
            </UiButton>
          )}
          {running ? (
            <UiButton variant="outline" size="sm" disabled={stopBusy} onClick={() => void handleStop()}>
              <IconStop />
              <span>{t('stop')}</span>
            </UiButton>
          ) : (
            <button type="button" className="rc-icon-btn" aria-label={t('dismiss')} onClick={() => onDismiss(run.id)}>
              <IconClose />
            </button>
          )}
        </div>
      </div>

      {expanded && hasDetails && (
        <div className="rc-activity-body">
          {reasoning.trim().length > 0 && (
            <div className="rc-activity-section">
              <h4>{t('reasoningHeading')}</h4>
              <div className="rc-activity-reasoning">
                <UiMarkdown
                  text={reasoning}
                  streaming={running}
                  variant="compact"
                  copyLabel={t('copy')}
                  copiedLabel={t('copied')}
                  footnotesLabel={t('footnotes')}
                />
              </div>
            </div>
          )}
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
                      <UiStateDot state={stepState} size={10} />
                      {canJump ? (
                        <button
                          type="button"
                          className="rc-step-jump"
                          onClick={() => onJumpToTarget({
                            materialId: step.materialId,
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
        </div>
      )}
    </section>
  )
}
