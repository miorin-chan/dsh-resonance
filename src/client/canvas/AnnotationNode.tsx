import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent } from 'react'
import {
  Button, FileTypeIcon, IconBranchOutlineRegular, IconCheckOutlineRegular,
  IconChevronDownOutlineRegular, IconCloseOutlineRegular, IconEditOutlineRegular,
  IconThinkOutlineRegular, IconTrashOutlineRegular, MarkdownText,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  activeAnnotationVersionOf, ANNOTATION_BODY_SOFT_FOLD_HYSTERESIS, ANNOTATION_BODY_SOFT_MAX_HEIGHT,
  ANNOTATION_EDIT_MIN_WIDTH, ANNOTATION_INLINE_BODY_SOFT_FOLD_HYSTERESIS,
  ANNOTATION_INLINE_BODY_SOFT_MAX_HEIGHT, annotationVersionsOf,
  type Anchor, type Annotation, type AnnotationCode, type AnnotationInput, type AnnotationPresentation,
  type MaterialSummary,
} from '../../lib/core/contract.js'
import { defaultAnnotationWidth } from '../../lib/core/layout.js'
import { formatWorkbenchError, markdownLabels, type Translate } from '../format.js'
import type { WorkbenchKey } from '../labels.js'

export type AnnotationResizeAxis = 'width' | 'height' | 'both'

const bodyInnerCallbacks = new WeakMap<Element, (height: number) => void>()
let bodyInnerObserver: ResizeObserver | null = null

function getBodyInnerObserver(): ResizeObserver | null {
  if (bodyInnerObserver || typeof ResizeObserver === 'undefined') return bodyInnerObserver
  bodyInnerObserver = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const cb = bodyInnerCallbacks.get(entry.target)
      if (!cb) continue
      const borderBlock = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
      const height = Math.round(borderBlock > 0 ? borderBlock : (entry.target as HTMLElement).offsetHeight)
      cb(height)
    }
  })
  return bodyInnerObserver
}

type EditErrorState =
  | { readonly kind: 'key'; readonly key: WorkbenchKey }
  | { readonly kind: 'error'; readonly error: unknown }
  | null

export interface ResolvedSourceTarget {
  readonly annotationId: string
  readonly code: AnnotationCode
  readonly page?: number
  readonly preview?: string
}

export interface ReplyTargetSummary {
  readonly id: string
  readonly code: AnnotationCode | null
  readonly author?: Annotation['author']
  readonly sourceTarget?: { readonly materialId: string; readonly annotationId: string }
  readonly tooltip?: string
}

export interface ReplyOptionSummary {
  readonly id: string
  readonly code: AnnotationCode
  readonly preview: string
}

export interface InlinedContextView {
  readonly annotation: Annotation
  readonly material: MaterialSummary | undefined
  readonly replyTargets: readonly ReplyTargetSummary[]
  readonly hostCount: number
  readonly direct: boolean
  readonly selected: boolean
  readonly focused: boolean
  readonly lineageActive: boolean
  readonly turnBadge: 'new' | 'updated' | null
  readonly pulsed: boolean
  readonly resolvedSourceTarget?: ResolvedSourceTarget | null
}

export interface AnnotationNodeProps {
  readonly annotation: Annotation
  readonly x: number
  readonly y: number
  readonly width?: number
  readonly height?: number
  readonly measuredHeight?: number
  readonly lodCompact?: boolean
  readonly resizing?: boolean
  readonly material: MaterialSummary | undefined
  readonly replyTargets: readonly ReplyTargetSummary[]
  readonly citingCount?: number
  readonly inlinedContexts?: readonly InlinedContextView[]
  readonly selected: boolean
  readonly focused: boolean
  readonly front?: boolean
  readonly selecting: boolean
  readonly lineageState: 'active' | 'dimmed' | 'normal'
  readonly turnBadge: 'new' | 'updated' | null
  readonly inPlaceCount?: number
  readonly showMaterialCode?: boolean
  readonly sourceTargetActive?: boolean
  readonly resolvedSourceTarget?: ResolvedSourceTarget | null
  readonly busy: boolean
  readonly running?: boolean
  getReplyOptions(id: string): readonly ReplyOptionSummary[]
  onSelectToggle(id: string): void
  onFocus(id: string): void
  onJumpToAnnotation(id: string, sourceAnnotationId?: string): void
  onHover(id: string | null): void
  onHoverSource?(target: { readonly materialId: string; readonly annotationId: string } | null): void
  onStartMove(id: string, event: PointerEvent<HTMLElement>): void
  onStartResize(id: string, event: PointerEvent<HTMLElement>, axis?: AnnotationResizeAxis): void
  onResetSize(id: string, axis?: AnnotationResizeAxis): void
  onStartReply(annotation: Annotation, anchorHostId?: string): void
  onSummonOne?(id: string): void
  onPresentAnnotation?(id: string, presentation: AnnotationPresentation): Promise<void>
  onCycleInlineHost?(inlinedId: string, currentHostId: string): void
  onJumpToAnchor(annotation: Annotation): void
  onExpandMaterial(materialId: string): Promise<void>
  onEdit(id: string, revision: number, input: AnnotationInput): Promise<void>
  onSelectVersion?(id: string, revision: number, version: number): Promise<void>
  onKeep(id: string, revision: number): Promise<void>
  onDelete(id: string, revision: number): Promise<void>
  onMeasureHeight(id: string, height: number): void
  registerMeasureElement?: (id: string, el: HTMLElement | null) => void
  t: Translate
}

const EMPTY_REPLY_OPTIONS: readonly ReplyOptionSummary[] = []

function SourceJumpIcon() {
  return (
    <svg className="rc-source-jump-icon" width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path
        d="M3.5 8.5L8.5 3.5M4.5 3.5H8.5V7.5"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function ResizeCornerIcon() {
  return (
    <svg className="rc-annotation-resize-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M 13 5.5 V 7 A 6 6 0 0 1 7 13 H 5.5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  )
}

function InlineEmbedIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="3" width="12" height="10" rx="2" stroke="currentColor" strokeWidth="1.25" />
      <path d="M5 7.5H11M5 10H9" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
      <path d="M5 5.25H7.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

function PopOutCardIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M6.75 3.5H4A1.5 1.5 0 0 0 2.5 5V12A1.5 1.5 0 0 0 4 13.5H11A1.5 1.5 0 0 0 12.5 12V9.25M9 2.5H13.5V7M13.25 2.75L7.75 8.25"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function resolveSourceMeta(
  annotation: Annotation,
  material: MaterialSummary | undefined,
  isMaterialProxy: boolean,
  resolvedSourceTarget: ResolvedSourceTarget | null,
  t: Translate,
): { readonly hasSourceAnchor: boolean; readonly sourceTooltip: string | undefined; readonly hoverSourceAnnotationId: string } {
  const { anchor, id } = annotation
  const hasSourceAnchor = anchor !== null && !isMaterialProxy && material !== undefined
  const sourceTooltip = hasSourceAnchor && anchor
    ? [
        material.presentation === 'collapsed' ? t('expandAndJumpToSource') : t('showInReader'),
        `${material.code} ${material.name}`,
        resolvedSourceTarget ? resolvedSourceTarget.code : null,
        resolvedSourceTarget?.page !== undefined
          ? t('pageShort', { page: resolvedSourceTarget.page })
          : ('page' in anchor ? t('pageShort', { page: anchor.page }) : null),
        resolvedSourceTarget?.preview ?? null,
      ].filter(Boolean).join(' · ')
    : undefined
  return {
    hasSourceAnchor,
    sourceTooltip,
    hoverSourceAnnotationId: resolvedSourceTarget?.annotationId ?? id,
  }
}

function annotationKind(anchor: Anchor | null, t: Translate): string {
  switch (anchor?.kind) {
    case 'article': return t('articleAnnotation')
    case 'text':
    case 'pdf-text': return t('textHighlight')
    case 'region': return t('regionHighlight')
    default: return t('insight')
  }
}

function annotationQuote(anchor: Anchor | null): string | null {
  return anchor?.kind === 'text' || anchor?.kind === 'pdf-text' ? anchor.quote : null
}

export function annotationPreview(annotation: Annotation, material: MaterialSummary | undefined, t: Translate): string {
  const { anchor } = annotation
  const documentName = material?.name
  const subject = (anchor?.kind === 'article' && documentName) || annotation.text.trim() || annotationQuote(anchor)
    || documentName || annotationKind(anchor, t)
  const summary = subject.replace(/\s+/g, ' ').trim()
  return summary.length > 72 ? `${summary.slice(0, 71)}…` : summary
}

const AnnotationMarkdownBody = memo(function AnnotationMarkdownBody({
  text,
  labels,
}: {
  readonly text: string
  readonly labels: ReturnType<typeof markdownLabels>
}) {
  return (
    <MarkdownText
      text={text}
      labels={labels}
      variant="compact"
      omitHtml
    />
  )
})

function renderVersionStepper({
  annotation,
  compact,
  disabled,
  onSelect,
  t,
}: {
  readonly annotation: Annotation
  readonly compact: boolean
  readonly disabled: boolean
  readonly onSelect?: (version: number) => Promise<void>
  readonly t: Translate
}) {
  const versions = annotationVersionsOf(annotation)
  if (versions.length <= 1) return null
  const activeVersion = activeAnnotationVersionOf(annotation)
  const foundIdx = versions.findIndex((entry) => entry.version === activeVersion)
  const idx = foundIdx >= 0 ? foundIdx : versions.length - 1
  const prevVersion = idx > 0 ? versions[idx - 1]!.version : null
  const nextVersion = idx < versions.length - 1 ? versions[idx + 1]!.version : null
  const label = `v${idx + 1}/${versions.length}`
  const badgeTitle = t('versionBadgeTitle', { current: idx + 1, total: versions.length })
  if (compact || !onSelect) {
    return <span className="rc-version-pill" title={badgeTitle}>{label}</span>
  }
  return (
    <span
      className="rc-version-stepper"
      role="group"
      aria-label={badgeTitle}
      title={badgeTitle}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className="rc-version-step-btn"
        title={t('prevVersion')}
        aria-label={t('prevVersion')}
        disabled={disabled || prevVersion === null}
        onClick={(e) => {
          e?.stopPropagation()
          if (prevVersion !== null) void onSelect(prevVersion)
        }}
      >
        ‹
      </button>
      <span className="rc-version-label">{label}</span>
      <button
        type="button"
        className="rc-version-step-btn"
        title={t('nextVersion')}
        aria-label={t('nextVersion')}
        disabled={disabled || nextVersion === null}
        onClick={(e) => {
          e?.stopPropagation()
          if (nextVersion !== null) void onSelect(nextVersion)
        }}
      >
        ›
      </button>
    </span>
  )
}

function renderSourceJumpButton({
  annotation,
  material,
  showMaterialCode,
  sourceTooltip,
  hoverSourceAnnotationId,
  onHoverSource,
  onJumpToAnchor,
}: {
  readonly annotation: Annotation
  readonly material: MaterialSummary
  readonly showMaterialCode: boolean
  readonly sourceTooltip: string
  readonly hoverSourceAnnotationId: string
  readonly onHoverSource?: (target: { readonly materialId: string; readonly annotationId: string } | null) => void
  readonly onJumpToAnchor: (annotation: Annotation) => void
}) {
  return (
    <button
      type="button"
      className="rc-source-jump-btn"
      data-with-code={showMaterialCode || undefined}
      title={sourceTooltip}
      aria-label={sourceTooltip}
      onPointerDown={(e) => e.stopPropagation()}
      onMouseEnter={() => onHoverSource?.({ materialId: material.id, annotationId: hoverSourceAnnotationId })}
      onMouseLeave={() => onHoverSource?.(null)}
      onFocus={() => onHoverSource?.({ materialId: material.id, annotationId: hoverSourceAnnotationId })}
      onBlur={() => onHoverSource?.(null)}
      onClick={(e) => {
        e?.stopPropagation()
        onHoverSource?.(null)
        onJumpToAnchor(annotation)
      }}
    >
      {showMaterialCode && <span className="rc-source-jump-code">{material.code}</span>}
      <SourceJumpIcon />
    </button>
  )
}

function renderReplyTargetLinks({
  sourceId,
  replyTargets,
  onHoverSource,
  onJumpToAnnotation,
  t,
}: {
  readonly sourceId: string
  readonly replyTargets: readonly ReplyTargetSummary[]
  readonly onHoverSource?: (target: { readonly materialId: string; readonly annotationId: string } | null) => void
  readonly onJumpToAnnotation: (id: string, sourceAnnotationId?: string) => void
  readonly t: Translate
}) {
  if (replyTargets.length === 0) return null
  return (
    <footer className="rc-node-links" onPointerDown={(e) => e.stopPropagation()}>
      {replyTargets.map((target) => {
        if (!target.code) return <span key={target.id} className="rc-muted">{t('deletedAnnotation')}</span>
        const linkTooltip = target.tooltip ?? t('jumpTo', { target: target.code })
        return (
          <button
            key={target.id}
            type="button"
            className="rc-link-chip"
            data-target-author={target.author}
            title={linkTooltip}
            aria-label={linkTooltip}
            onMouseEnter={target.sourceTarget ? () => onHoverSource?.(target.sourceTarget!) : undefined}
            onMouseLeave={target.sourceTarget ? () => onHoverSource?.(null) : undefined}
            onFocus={target.sourceTarget ? () => onHoverSource?.(target.sourceTarget!) : undefined}
            onBlur={target.sourceTarget ? () => onHoverSource?.(null) : undefined}
            onClick={(e) => {
              e?.stopPropagation()
              if (target.sourceTarget) onHoverSource?.(null)
              onJumpToAnnotation(target.id, sourceId)
            }}
          >
            <span>↩ {target.code}</span>
          </button>
        )
      })}
    </footer>
  )
}

function renderAnnotationEditor({
  textareaRef,
  draftText,
  draftReplyTo,
  replyOptions,
  saving,
  conflict,
  editErrorText,
  hasAnchor,
  onChangeText,
  onToggleReplyTarget,
  onSave,
  onCancel,
  onLoadCurrent,
  t,
}: {
  readonly textareaRef: { current: HTMLTextAreaElement | null }
  readonly draftText: string
  readonly draftReplyTo: readonly string[]
  readonly replyOptions: readonly ReplyOptionSummary[]
  readonly saving: boolean
  readonly conflict: boolean
  readonly editErrorText: string | null
  readonly hasAnchor: boolean
  readonly onChangeText: (text: string) => void
  readonly onToggleReplyTarget: (targetId: string, checked: boolean) => void
  readonly onSave: () => Promise<void>
  readonly onCancel: () => void
  readonly onLoadCurrent: () => void
  readonly t: Translate
}) {
  return (
    <div className="rc-node-editor" onPointerDown={(e) => e.stopPropagation()} data-no-drag>
      <textarea
        ref={textareaRef}
        className="rc-textarea"
        rows={3}
        autoFocus
        value={draftText}
        disabled={saving}
        placeholder={t(hasAnchor ? 'commentPlaceholder' : 'replyPlaceholder')}
        onChange={(e) => onChangeText(e.currentTarget.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault()
            void onSave()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            onCancel()
          }
        }}
      />
      {replyOptions.length > 0 && (
        <details className="rc-reply-picker">
          <summary>{t('replyTargets', { count: draftReplyTo.length })}</summary>
          <ul>
            {replyOptions.map((opt) => {
              const checked = draftReplyTo.includes(opt.id)
              return (
                <li key={opt.id}>
                  <label>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={saving}
                      onChange={(e) => onToggleReplyTarget(opt.id, e.currentTarget.checked)}
                    />
                    <span>{opt.code} · {opt.preview}</span>
                  </label>
                </li>
              )
            })}
          </ul>
        </details>
      )}
      {conflict && (
        <div className="rc-conflict-box">
          <span>{t('editConflict')}</span>
          <Button variant="outline" size="sm" onClick={onLoadCurrent}>
            {t('loadCurrent')}
          </Button>
        </div>
      )}
      {editErrorText && <p className="rc-error-text" role="alert">{editErrorText}</p>}
      <div className="rc-popover-actions">
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={saving}>
          {t('cancel')}
        </Button>
        <Button variant="primary" size="sm" onClick={() => void onSave()} disabled={saving || conflict}>
          {t('save')}
        </Button>
      </div>
    </div>
  )
}

function renderPendingDeletionBar({
  disabled,
  onKeep,
  onDelete,
  t,
}: {
  readonly disabled: boolean
  readonly onKeep: () => Promise<void>
  readonly onDelete: () => Promise<void>
  readonly t: Translate
}) {
  return (
    <div className="rc-pending-deletion" onPointerDown={(e) => e.stopPropagation()}>
      <span>{t('pendingDeletion')}</span>
      <div className="rc-popover-actions">
        <Button variant="outline" size="sm" disabled={disabled} onClick={() => void onKeep()}>
          <IconCheckOutlineRegular size={14} />
          <span>{t('keep')}</span>
        </Button>
        <Button variant="outline" size="sm" className="rc-btn-danger" disabled={disabled} onClick={() => void onDelete()}>
          <IconCloseOutlineRegular size={14} />
          <span>{t('delete')}</span>
        </Button>
      </div>
    </div>
  )
}

function renderDeleteConfirmBar({
  label,
  disabled,
  onCancel,
  onDelete,
  t,
}: {
  readonly label: string
  readonly disabled: boolean
  readonly onCancel: () => void
  readonly onDelete: () => Promise<void>
  readonly t: Translate
}) {
  return (
    <div className="rc-delete-confirm" role="group" aria-label={label} onPointerDown={(e) => e.stopPropagation()}>
      <span>{label}</span>
      <div className="rc-popover-actions">
        <Button variant="ghost" size="sm" onClick={onCancel} disabled={disabled}>
          {t('cancel')}
        </Button>
        <Button variant="outline" size="sm" className="rc-btn-danger" onClick={() => void onDelete()} disabled={disabled}>
          {t('delete')}
        </Button>
      </div>
    </div>
  )
}

const InlineContextItem = memo(function InlineContextItem({
  hostId, hostWidth, view, selecting, busy, running, showMaterialCode, mdLabels,
  getReplyOptions, onSelectToggle, onFocus, onHover, onHoverSource,
  onJumpToAnnotation, onJumpToAnchor, onStartReply, onSummonOne, onPresentAnnotation,
  onCycleInlineHost, onEdit, onSelectVersion, onKeep, onDelete, t,
}: {
  readonly hostId: string
  readonly hostWidth: number
  readonly view: InlinedContextView
  readonly selecting: boolean
  readonly busy: boolean
  readonly running: boolean
  readonly showMaterialCode: boolean
  readonly mdLabels: ReturnType<typeof markdownLabels>
  getReplyOptions(id: string): readonly ReplyOptionSummary[]
  onSelectToggle(id: string): void
  onFocus(id: string): void
  onHover(id: string | null): void
  onHoverSource?(target: { readonly materialId: string; readonly annotationId: string } | null): void
  onJumpToAnnotation(id: string, sourceAnnotationId?: string): void
  onJumpToAnchor(annotation: Annotation): void
  onStartReply(annotation: Annotation, anchorHostId?: string): void
  onSummonOne?(id: string): void
  onPresentAnnotation?(id: string, presentation: AnnotationPresentation): Promise<void>
  onCycleInlineHost?(inlinedId: string, currentHostId: string): void
  onEdit(id: string, revision: number, input: AnnotationInput): Promise<void>
  onSelectVersion?(id: string, revision: number, version: number): Promise<void>
  onKeep(id: string, revision: number): Promise<void>
  onDelete(id: string, revision: number): Promise<void>
  t: Translate
}) {
  const {
    annotation, material, replyTargets, hostCount, direct,
    selected, focused, lineageActive, turnBadge, pulsed, resolvedSourceTarget = null,
  } = view
  const { id, code, author, anchor, text, replyTo, revision, pendingDeletion } = annotation
  const { hasSourceAnchor, sourceTooltip, hoverSourceAnnotationId } = resolveSourceMeta(
    annotation,
    material,
    false,
    resolvedSourceTarget,
    t,
  )
  const quote = annotationQuote(anchor)

  const [collapsed, setCollapsed] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draftText, setDraftText] = useState(text)
  const [draftReplyTo, setDraftReplyTo] = useState<readonly string[]>(replyTo)
  const [editRevision, setEditRevision] = useState(revision)
  const [saving, setSaving] = useState(false)
  const [editError, setEditError] = useState<EditErrorState>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)
  const [bodyExpanded, setBodyExpanded] = useState(false)
  const [bodyOverflows, setBodyOverflows] = useState(false)
  const itemRef = useRef<HTMLDivElement>(null)
  const bodyInnerRef = useRef<HTMLDivElement>(null)
  const editTextareaRef = useRef<HTMLTextAreaElement>(null)

  const showBodyText = Boolean(text.trim())
  const canSoftFold = showBodyText && !editing && !collapsed

  useLayoutEffect(() => {
    const inner = bodyInnerRef.current
    if (!canSoftFold || !inner) {
      setBodyOverflows(false)
      return
    }
    const syncOverflow = (measured: number) => {
      const next = measured > ANNOTATION_INLINE_BODY_SOFT_MAX_HEIGHT + ANNOTATION_INLINE_BODY_SOFT_FOLD_HYSTERESIS
      setBodyOverflows((prev) => (prev === next ? prev : next))
    }
    syncOverflow(Math.round(inner.offsetHeight))
    const observer = getBodyInnerObserver()
    if (!observer) return
    bodyInnerCallbacks.set(inner, syncOverflow)
    observer.observe(inner)
    return () => {
      observer.unobserve(inner)
      bodyInnerCallbacks.delete(inner)
    }
  }, [canSoftFold, text, hostWidth])

  useLayoutEffect(() => {
    if (!editing) return
    const textarea = editTextareaRef.current
    if (!textarea) return
    textarea.style.height = 'auto'
    const nextHeight = Math.min(260, Math.max(68, textarea.scrollHeight + 2))
    textarea.style.height = `${nextHeight}px`
  }, [editing, draftText, hostWidth])

  useEffect(() => {
    if (!editing) {
      setDraftText(text)
      setDraftReplyTo(replyTo)
      setEditRevision(revision)
      setEditError(null)
    }
  }, [editing, text, replyTo, revision])

  useEffect(() => {
    if (focused) return
    const el = itemRef.current
    const sel = el?.ownerDocument.getSelection()
    if (!el || !sel || sel.rangeCount === 0 || sel.isCollapsed) return
    if ((sel.anchorNode && el.contains(sel.anchorNode)) || (sel.focusNode && el.contains(sel.focusNode))) {
      sel.removeAllRanges()
    }
  }, [focused])

  const conflict = editing && revision !== editRevision
  const replyOptions = useMemo(
    () => (editing ? getReplyOptions(id) : EMPTY_REPLY_OPTIONS),
    [editing, id, getReplyOptions],
  )
  const editErrorText = editError
    ? (editError.kind === 'key' ? t(editError.key) : formatWorkbenchError(editError.error, 'annotationError', t))
    : null
  const showFoldControl = bodyOverflows && canSoftFold
  const softFolded = showFoldControl && !bodyExpanded

  function beginEdit() {
    setCollapsed(false)
    setDraftText(text)
    setDraftReplyTo(replyTo)
    setEditRevision(revision)
    setEditError(null)
    setConfirmDelete(false)
    setEditing(true)
  }

  async function saveEdit() {
    if (saving || busy) return
    if (anchor === null && !draftText.trim()) {
      setEditError({ kind: 'key', key: 'noTextOrAnchor' })
      return
    }
    setSaving(true)
    setEditError(null)
    try {
      await onEdit(id, editRevision, { text: draftText, replyTo: draftReplyTo, anchor })
      setEditing(false)
    } catch (error) {
      setEditError({ kind: 'error', error })
    } finally {
      setSaving(false)
    }
  }

  async function handleSelectVersion(version: number) {
    if (!onSelectVersion || actionBusy || busy || editing) return
    setActionBusy(true)
    try {
      await onSelectVersion(id, revision, version)
    } finally {
      setActionBusy(false)
    }
  }

  async function handleKeep() {
    if (actionBusy || busy) return
    setActionBusy(true)
    try {
      await onKeep(id, revision)
    } finally {
      setActionBusy(false)
    }
  }

  async function handleDelete() {
    if (actionBusy || busy) return
    setActionBusy(true)
    try {
      await onDelete(id, revision)
      setConfirmDelete(false)
    } finally {
      setActionBusy(false)
    }
  }

  const collapsedSummary = collapsed ? annotationPreview(annotation, material, t) : ''

  return (
    <div
      ref={itemRef}
      className="rc-inline-item"
      data-inline-annotation-id={id}
      data-inline-annotation-code={code}
      data-author={author}
      data-direct={direct || undefined}
      data-focused={focused || undefined}
      data-selected={selected || undefined}
      data-lineage-active={lineageActive || undefined}
      data-pulsed={pulsed || undefined}
      data-collapsed={collapsed || undefined}
      data-soft-folded={softFolded || undefined}
      data-body-expanded={(showFoldControl && bodyExpanded) || undefined}
      data-editing={editing || undefined}
      data-pending-deletion={pendingDeletion || undefined}
      onMouseEnter={() => onHover(id)}
      onMouseLeave={() => onHover(hostId)}
      onPointerDown={(event) => {
        if (event.button !== 0 || selecting || event.shiftKey) return
        const target = event.target as HTMLElement
        if (target.closest('button, a, input, textarea, label, summary, [data-no-drag]')) return
        if (focused && target.closest('.rc-inline-item-body, .rc-inline-item-quote')) {
          event.stopPropagation()
        }
      }}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest('button, a, input, textarea, label, summary')) return
        event.stopPropagation()
        if (selecting || event.shiftKey) {
          onSelectToggle(id)
        } else {
          onFocus(id)
        }
      }}
    >
      <header className="rc-inline-item-header">
        <div className="rc-inline-item-badges">
          {!editing && (
            <button
              type="button"
              className="rc-icon-btn rc-inline-fold-btn"
              title={t(collapsed ? 'unfoldInlineContext' : 'foldInlineContext')}
              aria-label={t(collapsed ? 'unfoldInlineContext' : 'foldInlineContext')}
              aria-expanded={!collapsed}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                setCollapsed((v) => !v)
              }}
            >
              <IconChevronDownOutlineRegular size={12} className="rc-inline-fold-icon" />
            </button>
          )}
          <span className="rc-code-pill rc-inline-code-pill">↩ {code}</span>
          <span className="rc-author-badge" data-author={author}>{t(author === 'user' ? 'you' : 'model')}</span>
          {renderVersionStepper({
            annotation,
            compact: false,
            disabled: actionBusy || busy || editing,
            onSelect: onSelectVersion ? handleSelectVersion : undefined,
            t,
          })}
          {hasSourceAnchor && sourceTooltip && material && renderSourceJumpButton({
            annotation,
            material,
            showMaterialCode,
            sourceTooltip,
            hoverSourceAnnotationId,
            onHoverSource,
            onJumpToAnchor,
          })}
          {hostCount >= 2 && onCycleInlineHost && (
            <button
              type="button"
              className="rc-inline-count-btn"
              title={t('inlineUsagesHint', { count: hostCount })}
              aria-label={t('inlineUsagesHint', { count: hostCount })}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                onCycleInlineHost(id, hostId)
              }}
            >
              ×{hostCount}
            </button>
          )}
          {turnBadge && (
            <span className="rc-turn-badge" data-kind={turnBadge}>
              {t(turnBadge === 'new' ? 'newInTurn' : 'updatedInTurn')}
            </span>
          )}
        </div>
        {!editing && (
          <div className="rc-inline-actions" onPointerDown={(e) => e.stopPropagation()}>
            {onSummonOne && (
              <button
                type="button"
                className="rc-icon-btn"
                title={t('summon')}
                aria-label={t('summon')}
                disabled={busy || running}
                onClick={(e) => {
                  e.stopPropagation()
                  onSummonOne(id)
                }}
              >
                <IconThinkOutlineRegular size={13} />
              </button>
            )}
            <button
              type="button"
              className="rc-icon-btn"
              title={t('reply')}
              aria-label={t('reply')}
              onClick={(e) => {
                e.stopPropagation()
                onStartReply(annotation, hostId)
              }}
            >
              <IconBranchOutlineRegular size={13} />
            </button>
            <button
              type="button"
              className="rc-icon-btn"
              title={t('edit')}
              aria-label={t('edit')}
              onClick={(e) => {
                e.stopPropagation()
                beginEdit()
              }}
            >
              <IconEditOutlineRegular size={13} />
            </button>
            {onPresentAnnotation && (
              <button
                type="button"
                className="rc-icon-btn rc-inline-popout-btn"
                title={t('popOutAnnotation')}
                aria-label={t('popOutAnnotation')}
                disabled={busy}
                onClick={(e) => {
                  e.stopPropagation()
                  void onPresentAnnotation(id, 'card')
                }}
              >
                <PopOutCardIcon />
              </button>
            )}
            <button
              type="button"
              className="rc-icon-btn rc-icon-danger"
              title={t('delete')}
              aria-label={t('delete')}
              onClick={(e) => {
                e.stopPropagation()
                setConfirmDelete((v) => !v)
              }}
            >
              <IconTrashOutlineRegular size={13} />
            </button>
          </div>
        )}
      </header>

      {collapsed && !editing ? (
        collapsedSummary && <div className="rc-inline-collapsed-preview">{collapsedSummary}</div>
      ) : (
        <>
          {quote && <blockquote className="rc-inline-item-quote">{quote}</blockquote>}
          {editing ? (
            renderAnnotationEditor({
              textareaRef: editTextareaRef,
              draftText,
              draftReplyTo,
              replyOptions,
              saving,
              conflict,
              editErrorText,
              hasAnchor: Boolean(anchor),
              onChangeText: setDraftText,
              onToggleReplyTarget: (targetId, checked) => {
                setDraftReplyTo((prev) => (checked ? [...prev, targetId] : prev.filter((x) => x !== targetId)))
              },
              onSave: saveEdit,
              onCancel: () => setEditing(false),
              onLoadCurrent: () => {
                setDraftText(text)
                setDraftReplyTo(replyTo)
                setEditRevision(revision)
                setEditError(null)
              },
              t,
            })
          ) : (
            showBodyText && (
              <div className="rc-inline-item-body-wrap">
                <div className="rc-inline-item-body rc-markdown-selectable">
                  <div ref={bodyInnerRef} className="rc-node-body-inner">
                    <AnnotationMarkdownBody text={text} labels={mdLabels} />
                  </div>
                </div>
                {showFoldControl && (
                  <button
                    type="button"
                    className="rc-body-fold-btn"
                    aria-expanded={bodyExpanded}
                    onPointerDown={(e) => {
                      if (!selecting && !e.shiftKey) e.stopPropagation()
                    }}
                    onClick={(e) => {
                      if (selecting || e.shiftKey) return
                      e.stopPropagation()
                      setBodyExpanded((v) => !v)
                    }}
                  >
                    <IconChevronDownOutlineRegular size={12} className="rc-body-fold-icon" />
                    <span>{t(bodyExpanded ? 'collapseAnnotation' : 'expandAnnotation')}</span>
                  </button>
                )}
              </div>
            )
          )}
          {renderReplyTargetLinks({
            sourceId: id,
            replyTargets,
            onHoverSource,
            onJumpToAnnotation,
            t,
          })}
        </>
      )}

      {pendingDeletion && renderPendingDeletionBar({
        disabled: actionBusy || busy,
        onKeep: handleKeep,
        onDelete: handleDelete,
        t,
      })}

      {confirmDelete && !pendingDeletion && renderDeleteConfirmBar({
        label: t(hostCount >= 2 ? 'confirmDeleteInlined' : 'confirmDelete', { count: hostCount }),
        disabled: actionBusy,
        onCancel: () => setConfirmDelete(false),
        onDelete: handleDelete,
        t,
      })}
    </div>
  )
})

export const AnnotationNode = memo(function AnnotationNode(props: AnnotationNodeProps) {
  const {
    annotation, x, y, width, height, measuredHeight, lodCompact = false, resizing = false,
    material, replyTargets, citingCount = 0, inlinedContexts,
    selected, focused, front, selecting, lineageState, turnBadge, inPlaceCount = 0,
    showMaterialCode = false, sourceTargetActive = false, resolvedSourceTarget = null, busy, running = false,
    getReplyOptions, onSelectToggle, onFocus, onJumpToAnnotation, onHover, onHoverSource,
    onStartMove, onStartResize, onResetSize, onStartReply, onSummonOne,
    onPresentAnnotation, onCycleInlineHost,
    onJumpToAnchor, onExpandMaterial, onEdit, onSelectVersion, onKeep, onDelete, onMeasureHeight,
    registerMeasureElement, t,
  } = props

  const { id, code, author, anchor, text, replyTo, revision, pendingDeletion } = annotation
  const isMaterialProxy = anchor?.kind === 'article' && material?.articleAnnotationId === id
  const { hasSourceAnchor, sourceTooltip, hoverSourceAnnotationId } = resolveSourceMeta(
    annotation,
    material,
    isMaterialProxy,
    resolvedSourceTarget,
    t,
  )
  const quote = annotationQuote(anchor)

  const [editing, setEditing] = useState(false)
  const [draftText, setDraftText] = useState(text)
  const [draftReplyTo, setDraftReplyTo] = useState<readonly string[]>(replyTo)
  const [editRevision, setEditRevision] = useState(revision)
  const [saving, setSaving] = useState(false)
  const [editError, setEditError] = useState<EditErrorState>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)
  const [bodyExpanded, setBodyExpanded] = useState(false)
  const [bodyOverflows, setBodyOverflows] = useState(false)
  const cardRef = useRef<HTMLElement>(null)
  const bodyInnerRef = useRef<HTMLDivElement>(null)
  const editTextareaRef = useRef<HTMLTextAreaElement>(null)
  const lastMeasuredRef = useRef(-1)
  const mdLabels = useMemo(() => markdownLabels(t), [t])
  const compactView = lodCompact && !editing && !focused
  const preview = useMemo(
    () => (compactView ? annotationPreview(annotation, material, t) : ''),
    [compactView, annotation, material, t],
  )

  const resolvedWidth = useMemo(
    () => width ?? defaultAnnotationWidth(annotation, { isMaterialProxy }),
    [width, annotation, isMaterialProxy],
  )
  const renderWidth = editing ? Math.max(resolvedWidth, ANNOTATION_EDIT_MIN_WIDTH) : resolvedWidth
  const useFixedHeight = height !== undefined && !editing && !confirmDelete && !pendingDeletion
  const showBodyText = Boolean(text && (!isMaterialProxy || text !== material?.name))
  const canSoftFold = showBodyText && !editing && !compactView && !useFixedHeight

  useLayoutEffect(() => {
    const inner = bodyInnerRef.current
    if (!canSoftFold || !inner) {
      setBodyOverflows(false)
      return
    }
    const syncOverflow = (measured: number) => {
      const next = measured > ANNOTATION_BODY_SOFT_MAX_HEIGHT + ANNOTATION_BODY_SOFT_FOLD_HYSTERESIS
      setBodyOverflows((prev) => (prev === next ? prev : next))
    }
    syncOverflow(Math.round(inner.offsetHeight))
    const observer = getBodyInnerObserver()
    if (!observer) return
    bodyInnerCallbacks.set(inner, syncOverflow)
    observer.observe(inner)
    return () => {
      observer.unobserve(inner)
      bodyInnerCallbacks.delete(inner)
    }
  }, [canSoftFold, text, resolvedWidth])

  useLayoutEffect(() => {
    if (!editing) return
    const textarea = editTextareaRef.current
    if (!textarea) return
    textarea.style.height = 'auto'
    const nextHeight = Math.min(320, Math.max(76, textarea.scrollHeight + 2))
    textarea.style.height = `${nextHeight}px`
  }, [editing, draftText, renderWidth])

  useLayoutEffect(() => {
    const el = cardRef.current
    if (!el) return
    if (registerMeasureElement) {
      registerMeasureElement(id, el)
      return () => registerMeasureElement(id, null)
    }
    const syncHeight = () => {
      if (el.dataset.lodCompact === 'true') return
      const next = Math.round(el.offsetHeight)
      if (lastMeasuredRef.current !== next) {
        lastMeasuredRef.current = next
        onMeasureHeight(id, next)
      }
    }
    const observer = new ResizeObserver(syncHeight)
    observer.observe(el)
    syncHeight()
    return () => observer.disconnect()
  }, [id, onMeasureHeight, registerMeasureElement])

  useEffect(() => {
    if (!editing) {
      setDraftText(text)
      setDraftReplyTo(replyTo)
      setEditRevision(revision)
      setEditError(null)
    }
  }, [editing, text, replyTo, revision])

  useEffect(() => {
    if (focused) return
    const el = cardRef.current
    const sel = el?.ownerDocument.getSelection()
    if (!el || !sel || sel.rangeCount === 0 || sel.isCollapsed) return
    if ((sel.anchorNode && el.contains(sel.anchorNode)) || (sel.focusNode && el.contains(sel.focusNode))) {
      sel.removeAllRanges()
    }
  }, [focused])

  const conflict = editing && revision !== editRevision

  function beginEdit() {
    setDraftText(text)
    setDraftReplyTo(replyTo)
    setEditRevision(revision)
    setEditError(null)
    setConfirmDelete(false)
    setEditing(true)
  }

  async function saveEdit() {
    if (saving || busy) return
    if (anchor === null && !draftText.trim()) {
      setEditError({ kind: 'key', key: 'noTextOrAnchor' })
      return
    }
    setSaving(true)
    setEditError(null)
    try {
      await onEdit(id, editRevision, { text: draftText, replyTo: draftReplyTo, anchor })
      setEditing(false)
    } catch (error) {
      setEditError({ kind: 'error', error })
    } finally {
      setSaving(false)
    }
  }

  async function handleSelectVersion(version: number) {
    if (!onSelectVersion || actionBusy || busy || editing) return
    setActionBusy(true)
    try {
      await onSelectVersion(id, revision, version)
    } finally {
      setActionBusy(false)
    }
  }

  async function handleKeep() {
    if (actionBusy || busy) return
    setActionBusy(true)
    try {
      await onKeep(id, revision)
    } finally {
      setActionBusy(false)
    }
  }

  async function handleDelete() {
    if (actionBusy || busy) return
    setActionBusy(true)
    try {
      await onDelete(id, revision)
      setConfirmDelete(false)
    } finally {
      setActionBusy(false)
    }
  }

  const replyOptions = useMemo(
    () => (editing ? getReplyOptions(id) : EMPTY_REPLY_OPTIONS),
    [editing, id, getReplyOptions],
  )
  const editErrorText = editError
    ? (editError.kind === 'key' ? t(editError.key) : formatWorkbenchError(editError.error, 'annotationError', t))
    : null

  const lodMinHeight = compactView && height === undefined ? measuredHeight : undefined
  const showFoldControl = bodyOverflows && canSoftFold
  const softFolded = showFoldControl && !bodyExpanded

  return (
    <article
      ref={cardRef}
      className="rc-annotation-node"
      style={{
        left: x,
        top: y,
        width: renderWidth,
        ...(height !== undefined
          ? (useFixedHeight ? { height } : { minHeight: height })
          : lodMinHeight !== undefined
            ? { minHeight: lodMinHeight }
            : {}),
      }}
      tabIndex={0}
      aria-label={`${code} ${preview}`}
      data-annotation-id={id}
      data-annotation-code={code}
      data-author={author}
      data-selected={selected || undefined}
      data-focused={focused || undefined}
      data-front={front || undefined}
      data-editing={editing || undefined}
      data-lod-compact={compactView || undefined}
      data-custom-height={useFixedHeight || undefined}
      data-soft-folded={softFolded || undefined}
      data-body-expanded={(showFoldControl && bodyExpanded) || undefined}
      data-resizing={resizing || undefined}
      data-lineage={lineageState}
      data-turn-badge={turnBadge ?? undefined}
      data-pending-deletion={pendingDeletion || undefined}
      data-article={isMaterialProxy || undefined}
      data-source-highlight={sourceTargetActive || undefined}
      onMouseEnter={() => onHover(id)}
      onMouseLeave={() => onHover(null)}
      onPointerDown={(event) => {
        if (event.button !== 0 || editing || selecting || event.shiftKey) return
        const target = event.target as HTMLElement
        if (target.closest('button, a, input, textarea, label, summary, [data-no-drag]')) return
        if (focused && target.closest('.rc-node-body, .rc-node-quote')) return
        onStartMove(id, event)
      }}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest('button, a, input, textarea, label, summary')) return
        event.stopPropagation()
        if (selecting || event.shiftKey) {
          onSelectToggle(id)
        } else {
          onFocus(id)
        }
      }}
    >
      <header className="rc-node-header">
        <div className="rc-node-badges">
          <span className="rc-code-pill">{code}</span>
          {isMaterialProxy ? (
            material && <span className="rc-code-pill rc-code-pill-material">{material.code}</span>
          ) : (
            <>
              <span className="rc-author-badge" data-author={author}>{t(author === 'user' ? 'you' : 'model')}</span>
              {hasSourceAnchor && sourceTooltip && material && renderSourceJumpButton({
                annotation,
                material,
                showMaterialCode,
                sourceTooltip,
                hoverSourceAnnotationId,
                onHoverSource,
                onJumpToAnchor,
              })}
            </>
          )}
          {renderVersionStepper({
            annotation,
            compact: compactView,
            disabled: actionBusy || busy || editing,
            onSelect: onSelectVersion ? handleSelectVersion : undefined,
            t,
          })}
          {turnBadge && (
            <span className="rc-turn-badge" data-kind={turnBadge}>
              {t(turnBadge === 'new' ? 'newInTurn' : 'updatedInTurn')}
            </span>
          )}
        </div>
        {!editing && (
          <div className="rc-node-actions" onPointerDown={(e) => e.stopPropagation()}>
            {onSummonOne && (
              <button
                type="button"
                className="rc-icon-btn"
                title={t('summon')}
                aria-label={t('summon')}
                disabled={busy || running}
                onClick={() => onSummonOne(id)}
              >
                <IconThinkOutlineRegular size={14} />
              </button>
            )}
            <button
              type="button"
              className="rc-icon-btn"
              title={t('reply')}
              aria-label={t('reply')}
              onClick={() => onStartReply(annotation)}
            >
              <IconBranchOutlineRegular size={14} />
            </button>
            {!isMaterialProxy && citingCount > 0 && onPresentAnnotation && (
              <button
                type="button"
                className="rc-icon-btn rc-inline-toggle-btn"
                title={t('inlineAnnotation', { count: citingCount })}
                aria-label={t('inlineAnnotation', { count: citingCount })}
                disabled={busy}
                onClick={() => void onPresentAnnotation(id, 'inline')}
              >
                <InlineEmbedIcon />
              </button>
            )}
            <button
              type="button"
              className="rc-icon-btn"
              title={t('edit')}
              aria-label={t('edit')}
              onClick={beginEdit}
            >
              <IconEditOutlineRegular size={14} />
            </button>
            <button
              type="button"
              className="rc-icon-btn rc-icon-danger"
              title={t('delete')}
              aria-label={t('delete')}
              onClick={() => setConfirmDelete((v) => !v)}
            >
              <IconTrashOutlineRegular size={14} />
            </button>
          </div>
        )}
      </header>

      {isMaterialProxy && material && (
        <div className="rc-article-head">
          <FileTypeIcon path={material.name} size={15} />
          <span className="rc-article-name" title={material.name}>{material.name}</span>
          {material.presentation === 'collapsed' && inPlaceCount > 0 && (
            <span className="rc-kind-label">{t('inPlaceMarksCount', { count: inPlaceCount })}</span>
          )}
          <button
            type="button"
            className="rc-icon-btn rc-article-jump-btn"
            title={t('expandReader')}
            aria-label={t('expandReader')}
            disabled={busy}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation()
              void onExpandMaterial(material.id)
            }}
          >
            <IconChevronDownOutlineRegular size={14} />
          </button>
        </div>
      )}

      {quote && <blockquote className="rc-node-quote">{quote}</blockquote>}

      {inlinedContexts && inlinedContexts.length > 0 && (
        compactView ? (
          <div className="rc-inline-lod-row">
            {inlinedContexts.map((entry) => (
              <span
                key={entry.annotation.id}
                className="rc-code-pill rc-inline-lod-chip"
                data-author={entry.annotation.author}
              >
                ↩ {entry.annotation.code}
              </span>
            ))}
          </div>
        ) : (
          <section className="rc-inline-contexts" aria-label={t('inReplyTo')}>
            {inlinedContexts.map((entry) => (
              <InlineContextItem
                key={entry.annotation.id}
                hostId={id}
                hostWidth={renderWidth}
                view={entry}
                selecting={selecting}
                busy={busy}
                running={running}
                showMaterialCode={showMaterialCode}
                mdLabels={mdLabels}
                getReplyOptions={getReplyOptions}
                onSelectToggle={onSelectToggle}
                onFocus={onFocus}
                onHover={onHover}
                onHoverSource={onHoverSource}
                onJumpToAnnotation={onJumpToAnnotation}
                onJumpToAnchor={onJumpToAnchor}
                onStartReply={onStartReply}
                onSummonOne={onSummonOne}
                onPresentAnnotation={onPresentAnnotation}
                onCycleInlineHost={onCycleInlineHost}
                onEdit={onEdit}
                onSelectVersion={onSelectVersion}
                onKeep={onKeep}
                onDelete={onDelete}
                t={t}
              />
            ))}
          </section>
        )
      )}

      {editing ? (
        renderAnnotationEditor({
          textareaRef: editTextareaRef,
          draftText,
          draftReplyTo,
          replyOptions,
          saving,
          conflict,
          editErrorText,
          hasAnchor: Boolean(anchor),
          onChangeText: setDraftText,
          onToggleReplyTarget: (targetId, checked) => {
            setDraftReplyTo((prev) => (checked ? [...prev, targetId] : prev.filter((x) => x !== targetId)))
          },
          onSave: saveEdit,
          onCancel: () => setEditing(false),
          onLoadCurrent: () => {
            setDraftText(text)
            setDraftReplyTo(replyTo)
            setEditRevision(revision)
            setEditError(null)
          },
          t,
        })
      ) : (
        showBodyText && (
          compactView ? (
            <div className="rc-node-body rc-node-body-lod">{preview}</div>
          ) : (
            <div className="rc-node-body-wrap">
              <div className="rc-node-body rc-markdown-selectable">
                <div ref={bodyInnerRef} className="rc-node-body-inner">
                  <AnnotationMarkdownBody text={text} labels={mdLabels} />
                </div>
              </div>
              {showFoldControl && (
                <button
                  type="button"
                  className="rc-body-fold-btn"
                  aria-expanded={bodyExpanded}
                  onPointerDown={(e) => {
                    if (!selecting && !e.shiftKey) e.stopPropagation()
                  }}
                  onClick={(e) => {
                    if (selecting || e.shiftKey) return
                    e.stopPropagation()
                    setBodyExpanded((v) => !v)
                  }}
                >
                  <IconChevronDownOutlineRegular size={12} className="rc-body-fold-icon" />
                  <span>{t(bodyExpanded ? 'collapseAnnotation' : 'expandAnnotation')}</span>
                </button>
              )}
            </div>
          )
        )
      )}

      {renderReplyTargetLinks({
        sourceId: id,
        replyTargets,
        onHoverSource,
        onJumpToAnnotation,
        t,
      })}

      {pendingDeletion && renderPendingDeletionBar({
        disabled: actionBusy || busy,
        onKeep: handleKeep,
        onDelete: handleDelete,
        t,
      })}

      {confirmDelete && !pendingDeletion && renderDeleteConfirmBar({
        label: t(isMaterialProxy ? 'confirmDeleteArticle' : 'confirmDelete'),
        disabled: actionBusy,
        onCancel: () => setConfirmDelete(false),
        onDelete: handleDelete,
        t,
      })}

      {!editing && (
        <>
          <div
            className="rc-annotation-resize-width"
            role="separator"
            aria-orientation="vertical"
            aria-label={t('resizeAnnotationWidth')}
            title={t('resizeAnnotationWidth')}
            data-no-drag=""
            onPointerDown={(event) => {
              if (event.button !== 0 || selecting || event.shiftKey) return
              event.stopPropagation()
              event.preventDefault()
              onStartResize(id, event, 'width')
            }}
            onClick={(event) => {
              if (selecting || event.shiftKey) return
              event.stopPropagation()
            }}
            onDoubleClick={(event) => {
              if (selecting || event.shiftKey) return
              event.stopPropagation()
              onResetSize(id, 'width')
            }}
          />
          <div
            className="rc-annotation-resize-height"
            role="separator"
            aria-orientation="horizontal"
            aria-label={t('resizeAnnotationHeight')}
            title={t('resizeAnnotationHeight')}
            data-no-drag=""
            onPointerDown={(event) => {
              if (event.button !== 0 || selecting || event.shiftKey) return
              event.stopPropagation()
              event.preventDefault()
              onStartResize(id, event, 'height')
            }}
            onClick={(event) => {
              if (selecting || event.shiftKey) return
              event.stopPropagation()
            }}
            onDoubleClick={(event) => {
              if (selecting || event.shiftKey) return
              event.stopPropagation()
              onResetSize(id, 'height')
            }}
          />
          <div
            className="rc-annotation-resize"
            role="separator"
            aria-label={t('resizeAnnotation')}
            title={t('resizeAnnotation')}
            data-no-drag=""
            onPointerDown={(event) => {
              if (event.button !== 0 || selecting || event.shiftKey) return
              event.stopPropagation()
              event.preventDefault()
              onStartResize(id, event, 'both')
            }}
            onClick={(event) => {
              if (selecting || event.shiftKey) return
              event.stopPropagation()
            }}
            onDoubleClick={(event) => {
              if (selecting || event.shiftKey) return
              event.stopPropagation()
              onResetSize(id, 'both')
            }}
          >
            <ResizeCornerIcon />
          </div>
        </>
      )}
    </article>
  )
})
