import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent } from 'react'
import {
  Button, FileTypeIcon, IconBranchOutlineRegular, IconCheckOutlineRegular,
  IconCloseOutlineRegular, IconEditOutlineRegular, IconLinkOutlineRegular,
  IconThinkOutlineRegular, IconTrashOutlineRegular, MarkdownText, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { Anchor, Annotation, AnnotationInput, MaterialSummary } from '../../lib/core/contract.js'
import { descendantIdsOf } from '../../lib/core/geometry.js'
import { formatWorkbenchError, markdownLabels, type Translate } from '../format.js'
import type { WorkbenchKey } from '../labels.js'

type EditErrorState =
  | { readonly kind: 'key'; readonly key: WorkbenchKey }
  | { readonly kind: 'error'; readonly error: unknown }
  | null

export interface AnnotationNodeProps {
  readonly annotation: Annotation
  readonly position: { readonly x: number; readonly y: number }
  readonly allAnnotations: readonly Annotation[]
  readonly annotationsById: ReadonlyMap<string, Annotation>
  readonly materialsById: ReadonlyMap<string, MaterialSummary>
  readonly selected: boolean
  readonly focused: boolean
  readonly front?: boolean
  readonly selecting: boolean
  readonly lineageState: 'active' | 'dimmed' | 'normal'
  readonly turnBadge: 'new' | 'updated' | null
  readonly inPlaceCount?: number
  readonly busy: boolean
  readonly running?: boolean
  onSelectToggle(id: string): void
  onFocus(id: string): void
  onJumpToAnnotation(id: string): void
  onHover(id: string | null): void
  onStartMove(id: string, event: PointerEvent<HTMLElement>): void
  onStartReply(annotation: Annotation): void
  onSummonOne?(id: string): void
  onJumpToAnchor(annotation: Annotation): void
  onExpandMaterial(materialId: string): Promise<void>
  onEdit(id: string, revision: number, input: AnnotationInput): Promise<void>
  onKeep(id: string, revision: number): Promise<void>
  onDelete(id: string, revision: number): Promise<void>
  onMeasureHeight(id: string, height: number): void
  t: Translate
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

function annotationPreview(annotation: Annotation, materials: ReadonlyMap<string, MaterialSummary>, t: Translate): string {
  const { anchor } = annotation
  const documentName = anchor && materials.get(anchor.materialId)?.name
  const subject = (anchor?.kind === 'article' && documentName) || annotation.text.trim() || annotationQuote(anchor)
    || documentName || annotationKind(anchor, t)
  const summary = subject.replace(/\s+/g, ' ').trim()
  return summary.length > 72 ? `${summary.slice(0, 71)}…` : summary
}

export function AnnotationNode(props: AnnotationNodeProps) {
  const {
    annotation, position, allAnnotations, annotationsById, materialsById,
    selected, focused, front, selecting, lineageState, turnBadge, inPlaceCount = 0, busy, running = false,
    onSelectToggle, onFocus, onJumpToAnnotation, onHover, onStartMove, onStartReply, onSummonOne,
    onJumpToAnchor, onExpandMaterial, onEdit, onKeep, onDelete, onMeasureHeight, t,
  } = props

  const { id, code, author, anchor, text, replyTo, revision, pendingDeletion } = annotation
  const material = anchor && materialsById.get(anchor.materialId)
  const isArticle = anchor?.kind === 'article'
  const quote = annotationQuote(anchor)

  const [editing, setEditing] = useState(false)
  const [draftText, setDraftText] = useState(text)
  const [draftReplyTo, setDraftReplyTo] = useState<readonly string[]>(replyTo)
  const [editRevision, setEditRevision] = useState(revision)
  const [saving, setSaving] = useState(false)
  const [editError, setEditError] = useState<EditErrorState>(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)
  const cardRef = useRef<HTMLElement>(null)
  const mdLabels = useMemo(() => markdownLabels(t), [t])

  useLayoutEffect(() => {
    const el = cardRef.current
    if (!el) return
    const observer = new ResizeObserver(() => {
      onMeasureHeight(id, Math.round(el.offsetHeight))
    })
    observer.observe(el)
    onMeasureHeight(id, Math.round(el.offsetHeight))
    return () => observer.disconnect()
  }, [id, onMeasureHeight])

  useEffect(() => {
    if (!editing) {
      setDraftText(text)
      setDraftReplyTo(replyTo)
      setEditRevision(revision)
      setEditError(null)
    }
  }, [editing, text, replyTo, revision])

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

  const excludedReplyIds = useMemo(() => descendantIdsOf(id, allAnnotations), [id, allAnnotations])
  const replyOptions = allAnnotations.filter((item) => item.id !== id && !excludedReplyIds.has(item.id))
  const editErrorText = editError
    ? (editError.kind === 'key' ? t(editError.key) : formatWorkbenchError(editError.error, 'annotationError', t))
    : null

  return (
    <article
      ref={cardRef}
      className="rc-annotation-node"
      style={{ left: position.x, top: position.y }}
      tabIndex={0}
      aria-label={`${code} ${annotationPreview(annotation, materialsById, t)}`}
      data-annotation-id={id}
      data-annotation-code={code}
      data-author={author}
      data-selected={selected || undefined}
      data-focused={focused || undefined}
      data-front={front || undefined}
      data-editing={editing || undefined}
      data-lineage={lineageState}
      data-turn-badge={turnBadge ?? undefined}
      data-pending-deletion={pendingDeletion || undefined}
      data-article={isArticle || undefined}
      onMouseEnter={() => onHover(id)}
      onMouseLeave={() => onHover(null)}
      onPointerDown={(event) => {
        if (event.button !== 0 || editing || selecting || event.shiftKey) return
        if ((event.target as HTMLElement).closest('button, a, input, textarea, label, summary, [data-no-drag]')) return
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
          {isArticle && material && <span className="rc-code-pill rc-code-pill-material">{material.code}</span>}
          <span className="rc-author-badge" data-author={author}>{t(author === 'user' ? 'you' : 'model')}</span>
          <span className="rc-kind-label">{annotationKind(anchor, t)}</span>
          {anchor && 'page' in anchor && <span className="rc-kind-label">{t('pageShort', { page: anchor.page })}</span>}
          {turnBadge && (
            <span className="rc-turn-badge" data-kind={turnBadge}>
              {t(turnBadge === 'new' ? 'newInTurn' : 'updatedInTurn')}
            </span>
          )}
        </div>
        {!editing && (
          <div className="rc-node-actions" onPointerDown={(e) => e.stopPropagation()}>
            {onSummonOne && (
              <Tooltip label={t('summon')} portal>
                <button
                  type="button"
                  className="rc-icon-btn"
                  aria-label={t('summon')}
                  disabled={busy || running}
                  onClick={() => onSummonOne(id)}
                >
                  <IconThinkOutlineRegular size={14} />
                </button>
              </Tooltip>
            )}
            <Tooltip label={t('reply')} portal>
              <button type="button" className="rc-icon-btn" aria-label={t('reply')} onClick={() => onStartReply(annotation)}>
                <IconBranchOutlineRegular size={14} />
              </button>
            </Tooltip>
            <Tooltip label={t('edit')} portal>
              <button type="button" className="rc-icon-btn" aria-label={t('edit')} onClick={beginEdit}>
                <IconEditOutlineRegular size={14} />
              </button>
            </Tooltip>
            <Tooltip label={t('delete')} portal>
              <button type="button" className="rc-icon-btn rc-icon-danger" aria-label={t('delete')} onClick={() => setConfirmDelete((v) => !v)}>
                <IconTrashOutlineRegular size={14} />
              </button>
            </Tooltip>
          </div>
        )}
      </header>

      {isArticle && material && (
        <div className="rc-article-head">
          <FileTypeIcon path={material.name} size={15} />
          <span className="rc-article-name" title={material.name}>{material.name}</span>
          {material.presentation === 'collapsed' && inPlaceCount > 0 && (
            <span className="rc-kind-label">{t('inPlaceMarksCount', { count: inPlaceCount })}</span>
          )}
          {material.presentation === 'collapsed' ? (
            <Button
              variant="outline"
              size="sm"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation()
                void onExpandMaterial(material.id)
              }}
            >
              {t('expandReader')}
            </Button>
          ) : (
            <Tooltip label={t('showInReader')} portal>
              <button
                type="button"
                className="rc-icon-btn rc-article-jump-btn"
                aria-label={t('showInReader')}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation()
                  onJumpToAnchor(annotation)
                }}
              >
                <IconLinkOutlineRegular size={13} />
              </button>
            </Tooltip>
          )}
        </div>
      )}

      {quote && <blockquote className="rc-node-quote" data-no-drag="">{quote}</blockquote>}

      {editing ? (
        <div className="rc-node-editor" onPointerDown={(e) => e.stopPropagation()} data-no-drag>
          <textarea
            className="rc-textarea"
            rows={3}
            autoFocus
            value={draftText}
            disabled={saving}
            placeholder={t(anchor ? 'commentPlaceholder' : 'replyPlaceholder')}
            onChange={(e) => setDraftText(e.currentTarget.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault()
                void saveEdit()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setEditing(false)
              }
            }}
          />
          {replyOptions.length > 0 && (
            <details className="rc-reply-picker">
              <summary>{t('replyTargets', { count: draftReplyTo.length })}</summary>
              <ul>
                {replyOptions.map((item) => {
                  const checked = draftReplyTo.includes(item.id)
                  return (
                    <li key={item.id}>
                      <label>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={saving}
                          onChange={(e) => {
                            const on = e.currentTarget.checked
                            setDraftReplyTo((prev) => (on ? [...prev, item.id] : prev.filter((x) => x !== item.id)))
                          }}
                        />
                        <span>{item.code} · {annotationPreview(item, materialsById, t)}</span>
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
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setDraftText(text)
                  setDraftReplyTo(replyTo)
                  setEditRevision(revision)
                  setEditError(null)
                }}
              >
                {t('loadCurrent')}
              </Button>
            </div>
          )}
          {editErrorText && <p className="rc-error-text" role="alert">{editErrorText}</p>}
          <div className="rc-popover-actions">
            <Button variant="ghost" size="sm" onClick={() => setEditing(false)} disabled={saving}>
              {t('cancel')}
            </Button>
            <Button variant="primary" size="sm" onClick={() => void saveEdit()} disabled={saving || conflict}>
              {t('save')}
            </Button>
          </div>
        </div>
      ) : (
        text && (!isArticle || text !== material?.name) && (
          <div className="rc-node-body rc-markdown-selectable" data-no-drag="">
            <MarkdownText
              text={text}
              labels={mdLabels}
              variant="compact"
              omitHtml
            />
          </div>
        )
      )}

      {(anchor && !isArticle && material) || replyTo.length > 0 ? (
        <footer className="rc-node-links" onPointerDown={(e) => e.stopPropagation()}>
          {anchor && !isArticle && material && (
            <button
              type="button"
              className="rc-link-chip"
              title={t('showInReader')}
              aria-label={`${t('showInReader')} (${material.code}${'page' in anchor ? ` · ${t('pageShort', { page: anchor.page })}` : ''})`}
              onClick={() => onJumpToAnchor(annotation)}
            >
              <IconLinkOutlineRegular size={13} />
              <span>{material.code}{'page' in anchor ? ` · ${t('pageShort', { page: anchor.page })}` : ''}</span>
            </button>
          )}
          {replyTo.map((targetId) => {
            const target = annotationsById.get(targetId)
            return target ? (
              <button
                key={targetId}
                type="button"
                className="rc-link-chip"
                aria-label={`${t('inReplyTo')} ${target.code}`}
                onClick={() => onJumpToAnnotation(targetId)}
              >
                <span>↩ {target.code}</span>
              </button>
            ) : (
              <span key={targetId} className="rc-muted">{t('deletedAnnotation')}</span>
            )
          })}
        </footer>
      ) : null}

      {pendingDeletion && (
        <div className="rc-pending-deletion" onPointerDown={(e) => e.stopPropagation()}>
          <span>{t('pendingDeletion')}</span>
          <div className="rc-popover-actions">
            <Button variant="outline" size="sm" disabled={actionBusy || busy} onClick={() => void handleKeep()}>
              <IconCheckOutlineRegular size={14} />
              <span>{t('keep')}</span>
            </Button>
            <Button variant="outline" size="sm" className="rc-btn-danger" disabled={actionBusy || busy} onClick={() => void handleDelete()}>
              <IconCloseOutlineRegular size={14} />
              <span>{t('delete')}</span>
            </Button>
          </div>
        </div>
      )}

      {confirmDelete && !pendingDeletion && (
        <div className="rc-delete-confirm" role="group" aria-label={t(isArticle ? 'confirmDeleteArticle' : 'confirmDelete')} onPointerDown={(e) => e.stopPropagation()}>
          <span>{t(isArticle ? 'confirmDeleteArticle' : 'confirmDelete')}</span>
          <div className="rc-popover-actions">
            <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)} disabled={actionBusy}>
              {t('cancel')}
            </Button>
            <Button variant="outline" size="sm" className="rc-btn-danger" onClick={() => void handleDelete()} disabled={actionBusy}>
              {t('delete')}
            </Button>
          </div>
        </div>
      )}
    </article>
  )
}
