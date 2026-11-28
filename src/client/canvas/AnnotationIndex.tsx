import { memo, useMemo, useState } from 'react'
import { IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Annotation, MaterialSummary } from '../../lib/core/contract.js'
import { filterAnnotations, type AnnotationFilter } from '../../lib/core/geometry.js'
import type { Translate } from '../format.js'

export interface AnnotationIndexProps {
  readonly annotations: readonly Annotation[]
  readonly materialsById: ReadonlyMap<string, MaterialSummary>
  readonly selectedIds: ReadonlySet<string>
  readonly focusedId: string | null
  readonly turnIds: ReadonlySet<string>
  readonly inlinedIds?: ReadonlySet<string>
  readonly inlinedHostCounts?: ReadonlyMap<string, number>
  onToggleSelect(id: string): void
  onSelectMany(ids: readonly string[]): void
  onDeselectMany(ids: readonly string[]): void
  onJump(id: string): void
  onPopOutInline?(id: string): void
  onClose(): void
  t: Translate
}

function PopOutIndexIcon() {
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

function previewText(annotation: Annotation, materialsById: ReadonlyMap<string, MaterialSummary>, t: Translate): string {
  const quote = annotation.anchor?.kind === 'text' || annotation.anchor?.kind === 'pdf-text' ? annotation.anchor.quote : ''
  const docName = annotation.anchor ? materialsById.get(annotation.anchor.materialId)?.name ?? '' : ''
  const raw = annotation.text.trim() || quote.trim() || docName || t('insight')
  const normalized = raw.replace(/\s+/g, ' ').trim()
  return normalized.length > 68 ? `${normalized.slice(0, 67)}…` : normalized
}

export const AnnotationIndex = memo(function AnnotationIndex({
  annotations, materialsById, selectedIds, focusedId, turnIds, inlinedIds, inlinedHostCounts,
  onToggleSelect, onSelectMany, onDeselectMany, onJump, onPopOutInline, onClose, t,
}: AnnotationIndexProps) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<AnnotationFilter>('all')

  const hasPendingDeletion = useMemo(() => annotations.some((item) => item.pendingDeletion), [annotations])
  const hasInlined = Boolean(inlinedIds && inlinedIds.size > 0)
  const effectiveFilter = filter === 'inlined' && !hasInlined ? 'all' : filter
  const filtered = useMemo(
    () => filterAnnotations(annotations, { query, filter: effectiveFilter, turnIds, inlinedIds, materialsById }),
    [annotations, query, effectiveFilter, turnIds, inlinedIds, materialsById],
  )
  const filteredIds = useMemo(() => filtered.map((item) => item.id), [filtered])
  const allFilteredSelected = filteredIds.length > 0 && filteredIds.every((id) => selectedIds.has(id))

  const filterChips: { readonly kind: AnnotationFilter; readonly label: string }[] = [
    { kind: 'all', label: t('filterAll') },
    { kind: 'user', label: t('you') },
    { kind: 'model', label: t('model') },
    ...(hasInlined ? [{ kind: 'inlined' as const, label: t('filterInlined') }] : []),
    ...(hasPendingDeletion ? [{ kind: 'pending-deletion' as const, label: t('filterPendingDeletion') }] : []),
    ...(turnIds.size > 0 ? [{ kind: 'turn' as const, label: t('filterCurrentTurn') }] : []),
  ]

  return (
    <section
      className="rc-index-panel"
      aria-label={t('annotationsIndex', { count: annotations.length })}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <header className="rc-index-head">
        <span className="rc-panel-title">
          <strong>{t('annotationsNav')}</strong>
          <span className="rc-panel-count">{annotations.length}</span>
        </span>
        <button type="button" className="rc-icon-btn" aria-label={t('cancel')} onClick={onClose}>
          <IconCloseOutlineRegular size={14} />
        </button>
      </header>

      <input
        type="search"
        className="rc-index-search"
        autoFocus
        placeholder={t('annotationSearchPlaceholder')}
        value={query}
        onChange={(e) => setQuery(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            onClose()
          }
        }}
      />

      <div className="rc-index-filters">
        {filterChips.map((chip) => (
          <button
            key={chip.kind}
            type="button"
            className="rc-index-chip"
            data-active={effectiveFilter === chip.kind || undefined}
            onClick={() => setFilter(chip.kind)}
          >
            {chip.label}
          </button>
        ))}
      </div>

      {filtered.length > 0 && (
        <div className="rc-index-batch">
          <span className="rc-muted">{filtered.length}</span>
          <button
            type="button"
            className="rc-index-batch-btn"
            onClick={() => (allFilteredSelected ? onDeselectMany(filteredIds) : onSelectMany(filteredIds))}
          >
            {t(allFilteredSelected ? 'deselectFiltered' : 'selectFiltered')}
          </button>
        </div>
      )}

      {filtered.length === 0 ? (
        <p className="rc-muted rc-index-empty">{t('annotationSearchEmpty')}</p>
      ) : (
        <ul className="rc-index-list">
          {filtered.map((item) => {
            const mat = item.anchor ? materialsById.get(item.anchor.materialId) : undefined
            const loc = mat
              ? `${mat.code}${'page' in item.anchor! ? ` · ${t('pageShort', { page: item.anchor!.page })}` : ''}`
              : t('insight')
            const preview = previewText(item, materialsById, t)
            const jumpTooltip = t('jumpTo', { target: preview ? `${item.code} · ${preview}` : `${item.code} · ${loc}` })
            const isInlined = Boolean(inlinedIds?.has(item.id))
            const inlinedCount = isInlined ? (inlinedHostCounts?.get(item.id) ?? 0) : 0
            return (
              <li
                key={item.id}
                className="rc-index-row"
                data-focused={focusedId === item.id || undefined}
                data-selected={selectedIds.has(item.id) || undefined}
              >
                <input
                  type="checkbox"
                  checked={selectedIds.has(item.id)}
                  aria-label={item.code}
                  onChange={() => onToggleSelect(item.id)}
                />
                <button type="button" className="rc-index-jump" title={jumpTooltip} onClick={() => onJump(item.id)}>
                  <span className="rc-index-meta">
                    <span className="rc-code-pill">{item.code}</span>
                    <span className="rc-author-badge" data-author={item.author}>{t(item.author === 'user' ? 'you' : 'model')}</span>
                    <span className="rc-muted">{loc}</span>
                    {isInlined && (
                      <span className="rc-inline-badge">{t('inlinedCountBadge', { count: inlinedCount })}</span>
                    )}
                    {item.pendingDeletion && <span className="rc-turn-badge">{t('filterPendingDeletion')}</span>}
                  </span>
                  <span className="rc-index-preview">{preview}</span>
                </button>
                {isInlined && onPopOutInline && (
                  <button
                    type="button"
                    className="rc-icon-btn rc-index-popout-btn"
                    title={t('popOutAnnotation')}
                    aria-label={t('popOutAnnotation')}
                    onClick={(e) => {
                      e.stopPropagation()
                      onPopOutInline(item.id)
                    }}
                  >
                    <PopOutIndexIcon />
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
})
