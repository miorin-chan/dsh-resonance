import { memo, useEffect, useState } from 'react'
import {
  IconChevronDownOutlineRegular, IconChevronUpOutlineRegular, IconCloseOutlineRegular,
  IconFlatListOutlineRegular, IconFullscreenOutlineRegular, IconSearchOutlineRegular, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MaterialCode } from '../../lib/core/contract.js'
import type { Translate } from '../format.js'

export interface FlatOutlineItem {
  readonly title: string
  readonly dest: string | unknown[] | null
  readonly depth: number
}

export type ReaderToolbarState =
  | {
      readonly kind: 'pdf'
      readonly materialId: string
      readonly code: MaterialCode
      readonly name: string
      readonly ready: boolean
      readonly currentPage: number
      readonly totalPages: number
      readonly outline: readonly FlatOutlineItem[]
      readonly outlineOpen: boolean
      readonly searchOpen: boolean
      readonly searchQuery: string
      readonly searchMatchesCount: number
      readonly activeMatchIdx: number
      readonly searchIndexing: boolean
      readonly regionMode: boolean
      jumpToPage(page: number): void
      openOutlineItem(item: FlatOutlineItem): void
      setOutlineOpen(open: boolean): void
      setSearchOpen(open: boolean): void
      setSearchQuery(query: string): void
      jumpToMatch(delta: number): void
      setRegionMode(on: boolean): void
      requestCollapse(): void
    }
  | {
      readonly kind: 'markdown'
      readonly materialId: string
      readonly code: MaterialCode
      readonly name: string
      readonly mode: 'rendered' | 'source'
      setMode(mode: 'rendered' | 'source'): void
      requestCollapse(): void
    }
  | {
      readonly kind: 'image'
      readonly materialId: string
      readonly code: MaterialCode
      readonly name: string
      readonly loaded: boolean
      readonly regionMode: boolean
      setRegionMode(on: boolean): void
      openLightbox(): void
      requestCollapse(): void
    }
  | {
      readonly kind: 'basic'
      readonly materialId: string
      readonly code: MaterialCode
      readonly name: string
      requestCollapse(): void
    }

export interface ReaderToolbarProps {
  readonly state: ReaderToolbarState | null
  readonly showMaterialName?: boolean
  readonly paperTooltip?: string
  onFocusPaper(materialId: string): void
  t: Translate
}

function RegionBoxIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect
        x="2.25"
        y="3.25"
        width="11.5"
        height="9.5"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeDasharray="2.5 2"
      />
    </svg>
  )
}

export const ReaderToolbar = memo(function ReaderToolbar({ state, showMaterialName = false, paperTooltip, onFocusPaper, t }: ReaderToolbarProps) {
  const currentPdfPage = state?.kind === 'pdf' ? state.currentPage : 1
  const [pageDraft, setPageDraft] = useState(String(currentPdfPage))
  const [editingPage, setEditingPage] = useState(false)

  useEffect(() => {
    if (!editingPage) setPageDraft(String(currentPdfPage))
  }, [currentPdfPage, editingPage])

  if (!state || state.kind === 'basic') return null

  const paperJumpLabel = paperTooltip ?? t('jumpTo', { target: `${state.code} ${state.name}` })

  const commitPage = () => {
    setEditingPage(false)
    if (state.kind !== 'pdf' || !state.ready) return
    const parsed = Number.parseInt(pageDraft, 10)
    if (Number.isFinite(parsed) && parsed >= 1) {
      state.jumpToPage(parsed)
    } else {
      setPageDraft(String(state.currentPage))
    }
  }

  return (
    <div
      className="rc-reader-toolbar-dock"
      role="toolbar"
      aria-label={t('readerToolbar')}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div className="rc-reader-toolbar rc-hud-island">
        <Tooltip label={paperJumpLabel} portal>
          <button
            type="button"
            className="rc-toolbar-paper"
            aria-label={paperJumpLabel}
            onClick={() => onFocusPaper(state.materialId)}
          >
            <span className="rc-code-pill rc-code-pill-material">{state.code}</span>
            {showMaterialName && <span className="rc-toolbar-paper-name">{state.name}</span>}
          </button>
        </Tooltip>

        <span className="rc-hud-sep" aria-hidden="true" />

        {state.kind === 'pdf' && (
          <>
            {state.ready && state.totalPages > 1 && (
              <>
                <div className="rc-page-jump">
                  <input
                    type="text"
                    inputMode="numeric"
                    className="rc-page-input"
                    aria-label={t('pdfPageJump')}
                    value={editingPage ? pageDraft : String(state.currentPage)}
                    onFocus={() => {
                      setEditingPage(true)
                      setPageDraft(String(state.currentPage))
                    }}
                    onChange={(e) => setPageDraft(e.currentTarget.value)}
                    onBlur={commitPage}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        commitPage()
                        e.currentTarget.blur()
                      } else if (e.key === 'Escape') {
                        e.preventDefault()
                        setEditingPage(false)
                        setPageDraft(String(state.currentPage))
                        e.currentTarget.blur()
                      }
                    }}
                  />
                  <span className="rc-muted">/ {state.totalPages}</span>
                </div>
                <span className="rc-hud-sep" aria-hidden="true" />
              </>
            )}
            {state.ready && state.outline.length > 0 && (
              <Tooltip label={t('pdfOutline')} portal>
                <button
                  type="button"
                  className="rc-toolbar-btn"
                  data-active={state.outlineOpen || undefined}
                  aria-expanded={state.outlineOpen}
                  aria-label={t('pdfOutline')}
                  onClick={() => state.setOutlineOpen(!state.outlineOpen)}
                >
                  <IconFlatListOutlineRegular size={14} />
                  <span className="rc-toolbar-label">{t('pdfOutline')}</span>
                </button>
              </Tooltip>
            )}
            <Tooltip label={t('pdfSearch')} portal>
              <button
                type="button"
                className="rc-toolbar-btn"
                data-active={state.searchOpen || undefined}
                aria-expanded={state.searchOpen}
                aria-label={t('pdfSearch')}
                disabled={!state.ready}
                onClick={() => state.setSearchOpen(!state.searchOpen)}
              >
                <IconSearchOutlineRegular size={14} />
                <span className="rc-toolbar-label">{t('pdfSearch')}</span>
              </button>
            </Tooltip>
            <Tooltip label={t('regionAltHint')} portal>
              <button
                type="button"
                className="rc-toolbar-btn"
                data-active={state.regionMode || undefined}
                aria-label={t(state.regionMode ? 'cancelRegion' : 'highlightRegion')}
                disabled={!state.ready}
                onClick={() => state.setRegionMode(!state.regionMode)}
              >
                <RegionBoxIcon />
                <span className="rc-toolbar-label">{t(state.regionMode ? 'cancelRegion' : 'highlightRegion')}</span>
              </button>
            </Tooltip>
          </>
        )}

        {state.kind === 'markdown' && (
          <div className="rc-toolbar-segmented">
            <button type="button" data-active={state.mode === 'rendered' || undefined} onClick={() => state.setMode('rendered')}>
              {t('markdownRendered')}
            </button>
            <button type="button" data-active={state.mode === 'source' || undefined} onClick={() => state.setMode('source')}>
              {t('markdownSource')}
            </button>
          </div>
        )}

        {state.kind === 'image' && (
          <>
            <Tooltip label={t('regionAltHint')} portal>
              <button
                type="button"
                className="rc-toolbar-btn"
                data-active={state.regionMode || undefined}
                aria-label={t(state.regionMode ? 'cancelRegion' : 'highlightRegion')}
                disabled={!state.loaded}
                onClick={() => state.setRegionMode(!state.regionMode)}
              >
                <RegionBoxIcon />
                <span className="rc-toolbar-label">{t(state.regionMode ? 'cancelRegion' : 'highlightRegion')}</span>
              </button>
            </Tooltip>
            <Tooltip label={t('viewFullImage')} portal>
              <button
                type="button"
                className="rc-toolbar-btn"
                aria-label={t('viewFullImage')}
                disabled={!state.loaded}
                onClick={() => state.openLightbox()}
              >
                <IconFullscreenOutlineRegular size={14} />
                <span className="rc-toolbar-label">{t('viewFullImage')}</span>
              </button>
            </Tooltip>
          </>
        )}

        <span className="rc-hud-sep" aria-hidden="true" />

        <Tooltip label={t('collapseMaterial')} portal>
          <button
            type="button"
            className="rc-icon-btn"
            aria-label={t('collapseMaterial')}
            onClick={() => state.requestCollapse()}
          >
            <IconChevronUpOutlineRegular size={14} />
          </button>
        </Tooltip>
      </div>

      {state.kind === 'pdf' && (state.regionMode || state.searchOpen || (state.outlineOpen && state.outline.length > 0)) && (
        <div className="rc-toolbar-popover">
          {state.regionMode && <p className="rc-inline-notice" role="status">{t('regionInstructions')}</p>}
          {state.searchOpen && (
            <div className="rc-pdf-search-bar">
              <input
                type="search"
                className="rc-pdf-search-input"
                autoFocus
                placeholder={t('pdfSearchPlaceholder')}
                value={state.searchQuery}
                onChange={(e) => state.setSearchQuery(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    if (state.searchMatchesCount > 0) state.jumpToMatch(e.shiftKey ? -1 : 1)
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    state.setSearchOpen(false)
                  }
                }}
              />
              <span className="rc-muted rc-search-status">
                {state.searchIndexing
                  ? '…'
                  : state.searchMatchesCount > 0
                    ? `${state.activeMatchIdx + 1}/${state.searchMatchesCount}`
                    : state.searchQuery.trim()
                      ? t('pdfSearchEmpty')
                      : ''}
              </span>
              <button
                type="button"
                className="rc-icon-btn"
                aria-label={t('pdfPrevMatch')}
                disabled={state.searchMatchesCount === 0}
                onClick={() => state.jumpToMatch(-1)}
              >
                <IconChevronUpOutlineRegular size={14} />
              </button>
              <button
                type="button"
                className="rc-icon-btn"
                aria-label={t('pdfNextMatch')}
                disabled={state.searchMatchesCount === 0}
                onClick={() => state.jumpToMatch(1)}
              >
                <IconChevronDownOutlineRegular size={14} />
              </button>
              <button
                type="button"
                className="rc-icon-btn"
                aria-label={t('cancel')}
                onClick={() => state.setSearchOpen(false)}
              >
                <IconCloseOutlineRegular size={14} />
              </button>
            </div>
          )}
          {state.outlineOpen && state.outline.length > 0 && (
            <ul className="rc-pdf-outline-panel" aria-label={t('pdfOutline')}>
              {state.outline.map((item, idx) => (
                <li key={`${idx}:${item.title}`} style={{ paddingInlineStart: `${item.depth * 14}px` }}>
                  <button
                    type="button"
                    className="rc-pdf-outline-item"
                    disabled={!item.dest}
                    onClick={() => state.openOutlineItem(item)}
                  >
                    {item.title}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {state.kind === 'image' && state.regionMode && (
        <div className="rc-toolbar-popover">
          <p className="rc-inline-notice" role="status">{t('regionInstructions')}</p>
        </div>
      )}
    </div>
  )
})
