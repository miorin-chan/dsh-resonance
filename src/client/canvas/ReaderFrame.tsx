import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, PointerEvent, ReactNode, RefObject } from 'react'
import type { PageViewport, PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, PDFWorker, RenderTask, TextLayer } from 'pdfjs-dist'
import { MAX_QUOTE, type Anchor, type Annotation, type MaterialSummary, type Rect, type WorkbenchApi } from '../../lib/core/contract.js'
import { classifyWorkbenchError } from '../../lib/core/errors.js'
import { findPageSearchMatches, findTextAnchorMatch, type PdfSearchMatch } from '../../lib/core/geometry.js'
import type { Box } from '../../lib/core/layout.js'
import {
  Button, FileTypeIcon, fileSizeText, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular,
  IconCloseOutlineRegular, IconDownloadOutlineRegular, IconFlatListOutlineRegular,
  IconFullscreenOutlineRegular, IconSearchOutlineRegular, ImageLightbox, MarkdownText, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { formatWorkbenchError, markdownLabels, type Translate } from '../format.js'
import { createPdfDataFactory, loadPdfRuntime, type PdfJsModule } from './pdf-runtime.js'

export interface ReaderFocusRequest {
  readonly key: number
  readonly materialId: string
  readonly annotation?: Annotation
  readonly page?: number
}

export interface ReaderFrameProps {
  readonly material: MaterialSummary
  readonly box: Box
  readonly annotations: readonly Annotation[]
  readonly focusedAnnotationId: string | null
  readonly selectedIds: ReadonlySet<string>
  readonly lineageActiveIds: ReadonlySet<string> | null
  readonly focusRequest: ReaderFocusRequest | null
  readonly dim: boolean
  readonly front?: boolean
  readonly canvasZoom?: number
  readonly readMaterial: WorkbenchApi['readMaterial']
  readonly readPdfAsset: WorkbenchApi['readPdfAsset']
  onReplaceMaterial(materialId: string, file: File): Promise<void>
  onInteract?(clearFocus: boolean): void
  onStartMove(event: PointerEvent<HTMLElement>): void
  onStartResize(event: PointerEvent<HTMLElement>): void
  onCreateAnchor(anchor: Anchor, screenAnchor: { readonly x: number; readonly y: number }): void
  onFocusAnnotation(annotationId: string): void
  onCollapse(materialId: string, excerpt?: string): Promise<void>
  t: Translate
}

type Point = { x: number; y: number }
type Content =
  | { kind: 'text'; url: string; text: string }
  | { kind: 'pdf'; url: string; bytes: Uint8Array<ArrayBuffer> }
  | { kind: 'image' | 'unsupported'; url: string }
  | { kind: 'missing'; url?: undefined }
  | { kind: 'error'; url?: string }

const PDF_RECT_LIMIT = 200
const MAX_CANVAS_AXIS = 8192
const MAX_CANVAS_PIXELS = 16 * 1024 * 1024

function rasterMime(bytes: Uint8Array): string | null {
  const has = (signature: number[], offset = 0) => signature.every((value, index) => bytes[offset + index] === value)
  const ascii = (offset: number, length: number) => String.fromCharCode(...bytes.subarray(offset, offset + length))
  if (has([137, 80, 78, 71, 13, 10, 26, 10])) return 'image/png'
  if (has([255, 216, 255])) return 'image/jpeg'
  if (['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return 'image/gif'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'image/webp'
  if (ascii(0, 2) === 'BM') return 'image/bmp'
  if (has([0, 0, 1, 0]) && bytes.length >= 6) return 'image/x-icon'
  if (ascii(4, 4) === 'ftyp' && ['avif', 'avis'].includes(ascii(8, 4))) return 'image/avif'
  return null
}

function selectedRange(root: HTMLElement | null): Range | null {
  const selection = root?.ownerDocument.getSelection()
  if (!root || !selection || selection.rangeCount !== 1 || selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  return root.contains(range.startContainer) && root.contains(range.endContainer) ? range : null
}

function scrollIntoReaderContainer(target: HTMLElement | null, block: 'start' | 'center' | 'nearest' = 'center'): void {
  if (!target) return
  const host = target.closest('[data-reader-scroll]') as HTMLElement | null
  if (!host) return
  const hostRect = host.getBoundingClientRect()
  const targetRect = target.getBoundingClientRect()
  if (hostRect.height <= 0) return
  const scale = hostRect.height / Math.max(1, host.clientHeight)
  const relTop = (targetRect.top - hostRect.top) / scale
  const relHeight = targetRect.height / scale
  if (block === 'nearest' && relTop >= 8 && relTop + relHeight <= host.clientHeight - 8) return
  const desiredTop = block === 'start'
    ? host.scrollTop + relTop - 12
    : host.scrollTop + relTop - (host.clientHeight - relHeight) / 2
  host.scrollTop = Math.max(0, Math.min(host.scrollHeight - host.clientHeight, desiredTop))
}

function selectionFabCoords(range: Range | null, root: HTMLElement | null): { readonly left: number; readonly top: number } | null {
  if (!range || !root) return null
  const host = root.closest('[data-reader-scroll]') as HTMLElement | null
  if (!host) return null
  const hostRect = host.getBoundingClientRect()
  const rangeRect = range.getBoundingClientRect()
  if (hostRect.width <= 0 || hostRect.height <= 0 || (rangeRect.width === 0 && rangeRect.height === 0)) return null
  const scaleX = hostRect.width / Math.max(1, host.clientWidth)
  const scaleY = hostRect.height / Math.max(1, host.clientHeight)
  const relLeft = (rangeRect.left - hostRect.left) / scaleX
  const relTop = (rangeRect.top - hostRect.top) / scaleY
  const relBottom = (rangeRect.bottom - hostRect.top) / scaleY
  const localTop = relTop >= 38 ? host.scrollTop + relTop - 32 : host.scrollTop + relBottom + 6
  const localLeft = host.scrollLeft + Math.max(8, Math.min(host.clientWidth - 116, relLeft))
  return { left: Math.round(localLeft), top: Math.round(localTop) }
}

function useSelection(root: RefObject<HTMLElement | null>, enabled: boolean): { readonly left: number; readonly top: number } | null {
  const [fab, setFab] = useState<{ readonly left: number; readonly top: number } | null>(null)
  useEffect(() => {
    const doc = root.current?.ownerDocument
    const update = () => {
      if (!enabled) {
        setFab(null)
        return
      }
      const range = selectedRange(root.current)
      setFab(range ? (selectionFabCoords(range, root.current) ?? { left: 12, top: 12 }) : null)
    }
    update()
    if (!enabled || !doc) return
    doc.addEventListener('selectionchange', update)
    return () => doc.removeEventListener('selectionchange', update)
  }, [root, enabled])
  return enabled ? fab : null
}

function boundedEnd(text: string, start: number, end: number, limit: number): number {
  const boundary = Math.min(end, start + limit)
  const next = text.charCodeAt(boundary)
  const previous = text.charCodeAt(boundary - 1)
  return boundary > start && next >= 0xdc00 && next <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff
    ? boundary - 1 : boundary
}

function clamp(value: number) {
  return Math.min(1, Math.max(0, value))
}

function normalizedPoint(clientX: number, clientY: number, bounds: DOMRectReadOnly): Point {
  return { x: clamp((clientX - bounds.left) / bounds.width), y: clamp((clientY - bounds.top) / bounds.height) }
}

function rectBetween(first: Point, second: Point): Rect {
  return {
    x: Math.min(first.x, second.x),
    y: Math.min(first.y, second.y),
    width: Math.abs(first.x - second.x),
    height: Math.abs(first.y - second.y),
  }
}

function rectangleStyle({ x, y, width, height }: Rect): CSSProperties {
  return { left: `${x * 100}%`, top: `${y * 100}%`, width: `${width * 100}%`, height: `${height * 100}%` }
}

export function ReaderFrame(props: ReaderFrameProps) {
  const {
    material, box, annotations, focusedAnnotationId, selectedIds, lineageActiveIds,
    focusRequest, dim, front, canvasZoom = 1, readMaterial, readPdfAsset, onReplaceMaterial, onInteract, onStartMove, onStartResize,
    onCreateAnchor, onFocusAnnotation, onCollapse, t,
  } = props
  const [content, setContent] = useState<Content | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)
  const [reuploadBusy, setReuploadBusy] = useState(false)
  const [reuploadError, setReuploadError] = useState<unknown>(null)
  const [dragOver, setDragOver] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [collapsing, setCollapsing] = useState(false)
  const [excerpt, setExcerpt] = useState('')
  const [collapseBusy, setCollapseBusy] = useState(false)
  const [toolbarControls, setToolbarControls] = useState<ReactNode>(null)

  const ownAnnotations = useMemo(
    () => annotations.filter((item) => item.anchor?.materialId === material.id),
    [annotations, material.id],
  )
  const existingExcerpt = useMemo(
    () => (material.articleAnnotationId ? annotations.find((a) => a.id === material.articleAnnotationId)?.text ?? '' : ''),
    [annotations, material.articleAnnotationId],
  )

  useEffect(() => {
    const lifetime = new AbortController()
    let url: string | undefined
    setContent(null)
    void (async () => {
      try {
        const bytes = await readMaterial(material.id, lifetime.signal)
        if (lifetime.signal.aborted) return
        const mime = material.format === 'image' ? rasterMime(bytes) : null
        url = URL.createObjectURL(new Blob([bytes], { type: mime ?? 'application/octet-stream' }))
        if (material.format === 'text' || material.format === 'markdown') {
          setContent({ kind: 'text', url, text: new TextDecoder().decode(bytes) })
        } else if (material.format === 'pdf') {
          setContent({ kind: 'pdf', url, bytes })
        } else {
          setContent({ kind: mime ? 'image' : 'unsupported', url })
        }
      } catch (error) {
        if (!lifetime.signal.aborted) {
          if (classifyWorkbenchError(error)?.code === 'material-source-missing') {
            setContent({ kind: 'missing' })
          } else {
            setContent({ kind: 'error', url })
          }
        }
      }
    })()
    return () => {
      lifetime.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [material.id, material.format, material.name, material.bytes, material.mediaType, reloadSeq, readMaterial])

  useEffect(() => {
    if (!content || content.kind === 'unsupported' || content.kind === 'error' || content.kind === 'missing') {
      setToolbarControls(null)
    }
  }, [content])

  useEffect(() => {
    if (material.backupState === 'missing' && content !== null && content.kind !== 'missing') {
      setReloadSeq((n) => n + 1)
    } else if (content?.kind === 'missing' && material.backupState !== undefined && material.backupState !== 'missing') {
      setReloadSeq((n) => n + 1)
    }
  }, [material.backupState, content?.kind])

  async function handleReuploadFile(file: File | null | undefined) {
    if (!file || reuploadBusy) return
    setReuploadBusy(true)
    setReuploadError(null)
    setDragOver(false)
    try {
      await onReplaceMaterial(material.id, file)
      setReloadSeq((n) => n + 1)
    } catch (error) {
      setReuploadError(error)
    } finally {
      setReuploadBusy(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  async function submitCollapse() {
    if (collapseBusy) return
    setCollapseBusy(true)
    try {
      await onCollapse(material.id, excerpt.trim() || undefined)
      setCollapsing(false)
    } finally {
      setCollapseBusy(false)
    }
  }

  const readerHighlighted = lineageActiveIds !== null && ownAnnotations.some((item) => lineageActiveIds.has(item.id))

  return (
    <section
      className="rc-reader-frame"
      data-material-id={material.id}
      data-material-code={material.code}
      data-dim={dim && !readerHighlighted ? 'true' : undefined}
      data-front={front || undefined}
      data-missing={content?.kind === 'missing' || undefined}
      data-lineage-active={readerHighlighted ? 'true' : undefined}
      style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
      aria-label={material.name}
      onPointerDown={(event) => {
        const clickingHighlight = Boolean((event.target as HTMLElement).closest('.rc-highlight-rect, .rc-anchor-chip, .rc-text-mark'))
        onInteract?.(!clickingHighlight)
      }}
    >
      <header
        className="rc-reader-header"
        onPointerDown={(event) => {
          if (event.button !== 0) return
          if ((event.target as HTMLElement).closest('button, a, input, textarea')) return
          onStartMove(event)
        }}
      >
        <div className="rc-reader-identity">
          <span className="rc-code-pill">{material.code}</span>
          <FileTypeIcon path={material.name} size={15} />
          <span className="rc-reader-title" title={material.name}>{material.name}</span>
          <span className="rc-muted rc-reader-size">{fileSizeText(material.bytes)}</span>
          {content?.kind === 'missing' && (
            <span className="rc-missing-badge">{t('materialMissingBadge')}</span>
          )}
        </div>
        <div className="rc-reader-actions" onPointerDown={(e) => e.stopPropagation()}>
          {toolbarControls}
          {content?.url && (
            <Tooltip label={t('downloadOriginal')} portal>
              <a className="rc-icon-btn" href={content.url} download={material.name} aria-label={t('downloadOriginal')}>
                <IconDownloadOutlineRegular size={14} />
              </a>
            </Tooltip>
          )}
          <Tooltip label={t('collapseMaterial')} portal>
            <button
              type="button"
              className="rc-icon-btn"
              aria-label={t('collapseMaterial')}
              aria-expanded={collapsing}
              onClick={() => {
                setExcerpt(existingExcerpt)
                setCollapsing((open) => !open)
              }}
            >
              <IconChevronUpOutlineRegular size={14} />
            </button>
          </Tooltip>
        </div>
      </header>

      {collapsing && (
        <div className="rc-collapse-popover" onPointerDown={(e) => e.stopPropagation()}>
          <textarea
            className="rc-textarea"
            rows={2}
            value={excerpt}
            placeholder={t('excerptPlaceholder')}
            onChange={(e) => setExcerpt(e.currentTarget.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault()
                void submitCollapse()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setCollapsing(false)
              }
            }}
          />
          <div className="rc-popover-actions">
            <Button variant="ghost" size="sm" onClick={() => setCollapsing(false)} disabled={collapseBusy}>
              {t('cancel')}
            </Button>
            <Button variant="primary" size="sm" onClick={() => void submitCollapse()} disabled={collapseBusy}>
              {t('collapseMaterial')}
            </Button>
          </div>
        </div>
      )}

      <div className="rc-reader-body" data-reader-scroll="true">
        {content === null && <p className="rc-reader-status" role="status">{t('readerLoading')}</p>}
        {content?.kind === 'error' && (
          <div className="rc-reader-unsupported">
            <p className="rc-reader-status rc-error-text" role="alert">{t('readerError')}</p>
            <Button variant="outline" size="sm" onClick={() => setReloadSeq((n) => n + 1)}>{t('retry')}</Button>
          </div>
        )}
        {content?.kind === 'missing' && (
          <div
            className="rc-reader-missing"
            data-drag-over={dragOver || undefined}
            onPointerDown={(e) => e.stopPropagation()}
            onDragEnter={(e) => {
              e.preventDefault()
              e.stopPropagation()
              setDragOver(true)
            }}
            onDragOver={(e) => {
              e.preventDefault()
              e.stopPropagation()
              setDragOver(true)
            }}
            onDragLeave={(e) => {
              if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
              setDragOver(false)
            }}
            onDrop={(e) => {
              e.preventDefault()
              e.stopPropagation()
              setDragOver(false)
              void handleReuploadFile(e.dataTransfer.files?.[0])
            }}
          >
            <FileTypeIcon path={material.name} size={28} />
            <strong className="rc-reader-missing-title">{t('materialMissingTitle')}</strong>
            <p className="rc-reader-missing-hint">{t('materialMissingHint')}</p>
            <div className="rc-reader-missing-meta">
              <span>{material.name} · {fileSizeText(material.bytes)}</span>
              {ownAnnotations.length > 0 && (
                <span>{t('preservedAnnotationsCount', { count: ownAnnotations.length })}</span>
              )}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              hidden
              onChange={(e) => void handleReuploadFile(e.currentTarget.files?.[0])}
            />
            <div className="rc-reader-missing-actions">
              <Button variant="primary" size="sm" disabled={reuploadBusy} onClick={() => fileInputRef.current?.click()}>
                {t(reuploadBusy ? 'reuploadingMaterial' : 'reuploadMaterial')}
              </Button>
              <span className="rc-muted">{t('reuploadDropHint')}</span>
            </div>
            {reuploadError !== null && (
              <p className="rc-error-text" role="alert">{formatWorkbenchError(reuploadError, 'reuploadError', t)}</p>
            )}
          </div>
        )}
        {content?.kind === 'unsupported' && (
          <div className="rc-reader-unsupported">
            <p className="rc-reader-status">{t('readerUnsupported')}</p>
            <a className="rc-btn" href={content.url} download={material.name}>{t('downloadOriginal')}</a>
          </div>
        )}
        {content?.kind === 'text' && (
          <TextAndMarkdownViewer
            material={material}
            text={content.text}
            annotations={ownAnnotations}
            focusedAnnotationId={focusedAnnotationId}
            selectedIds={selectedIds}
            lineageActiveIds={lineageActiveIds}
            focusRequest={focusRequest}
            setToolbar={setToolbarControls}
            onCreateAnchor={onCreateAnchor}
            onFocusAnnotation={onFocusAnnotation}
            t={t}
          />
        )}
        {content?.kind === 'pdf' && (
          <PdfViewer
            material={material}
            bytes={content.bytes}
            annotations={ownAnnotations}
            focusedAnnotationId={focusedAnnotationId}
            selectedIds={selectedIds}
            lineageActiveIds={lineageActiveIds}
            focusRequest={focusRequest}
            canvasZoom={canvasZoom}
            readPdfAsset={readPdfAsset}
            setToolbar={setToolbarControls}
            onCreateAnchor={onCreateAnchor}
            onFocusAnnotation={onFocusAnnotation}
            t={t}
          />
        )}
        {content?.kind === 'image' && (
          <ImageViewer
            material={material}
            url={content.url}
            annotations={ownAnnotations}
            focusedAnnotationId={focusedAnnotationId}
            selectedIds={selectedIds}
            lineageActiveIds={lineageActiveIds}
            focusRequest={focusRequest}
            setToolbar={setToolbarControls}
            onCreateAnchor={onCreateAnchor}
            onFocusAnnotation={onFocusAnnotation}
            t={t}
          />
        )}
      </div>

      <div
        className="rc-reader-resize"
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('resizeReader')}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.stopPropagation()
          onStartResize(event)
        }}
      />
    </section>
  )
}

function TextAndMarkdownViewer({
  material, text, annotations, focusedAnnotationId, selectedIds, lineageActiveIds,
  focusRequest, setToolbar, onCreateAnchor, onFocusAnnotation, t,
}: {
  material: MaterialSummary
  text: string
  annotations: readonly Annotation[]
  focusedAnnotationId: string | null
  selectedIds: ReadonlySet<string>
  lineageActiveIds: ReadonlySet<string> | null
  focusRequest: ReaderFocusRequest | null
  setToolbar(node: ReactNode): void
  onCreateAnchor(anchor: Anchor, screenAnchor: { readonly x: number; readonly y: number }): void
  onFocusAnnotation(id: string): void
  t: Translate
}) {
  const isMarkdown = material.format === 'markdown'
  const [mode, setMode] = useState<'rendered' | 'source'>(isMarkdown ? 'rendered' : 'source')
  const [showSourceNotice, setShowSourceNotice] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const sourceRef = useRef<HTMLPreElement>(null)
  const targetRef = useRef<HTMLElement>(null)
  const activeContainer = mode === 'source' ? sourceRef : containerRef
  const selectionFab = useSelection(activeContainer, true)
  const hasSelection = selectionFab !== null
  const mdLabels = useMemo(() => markdownLabels(t), [t])

  const textHighlights = useMemo(
    () => annotations.filter(
      (item): item is Annotation & { anchor: Extract<Anchor, { kind: 'text' }> } =>
        item.anchor?.kind === 'text'
        && item.anchor.start >= 0
        && item.anchor.end > item.anchor.start
        && item.anchor.end <= text.length
        && text.slice(item.anchor.start, item.anchor.end) === item.anchor.quote,
    ),
    [annotations, text],
  )

  const sections = useMemo(() => {
    const edges = new Map<number, number>([[0, 0], [text.length, 0]])
    for (const { anchor: { start, end } } of textHighlights) {
      edges.set(start, (edges.get(start) ?? 0) + 1)
      edges.set(end, (edges.get(end) ?? 0) - 1)
    }
    const positions = Array.from(edges.keys()).sort((a, b) => a - b)
    let active = 0
    return positions.slice(0, -1).map((start, index) => {
      active += edges.get(start) ?? 0
      const end = positions[index + 1]
      const covering = active > 0
        ? textHighlights.filter((h) => h.anchor.start <= start && h.anchor.end >= end)
        : []
      return { start, end, covering }
    })
  }, [textHighlights, text.length])

  const handledFocusKeyRef = useRef<number | null>(null)

  useEffect(() => {
    if (!focusRequest || focusRequest.annotation?.anchor?.kind !== 'text') return
    if (handledFocusKeyRef.current === focusRequest.key) return
    if (!textHighlights.some((h) => h.id === focusRequest.annotation?.id)) return
    handledFocusKeyRef.current = focusRequest.key
    setMode('source')
  }, [focusRequest, textHighlights])

  useLayoutEffect(() => {
    if (mode === 'source' && focusRequest?.annotation?.anchor?.kind === 'text') {
      scrollIntoReaderContainer(targetRef.current, 'center')
    }
  }, [mode, focusRequest?.key])

  function captureHighlight() {
    setShowSourceNotice(false)
    if (mode === 'source') {
      const root = sourceRef.current
      const range = selectedRange(root)
      if (!root || !range) return
      const rect = range.getBoundingClientRect()
      const prefix = root.ownerDocument.createRange()
      prefix.selectNodeContents(root)
      prefix.setEnd(range.startContainer, range.startOffset)
      const start = prefix.toString().length
      const end = boundedEnd(text, start, start + range.toString().length, MAX_QUOTE)
      const quote = text.slice(start, end)
      if (!quote.trim()) return
      root.ownerDocument.getSelection()?.removeAllRanges()
      onCreateAnchor({ kind: 'text', materialId: material.id, start, end, quote }, { x: rect.right, y: rect.bottom })
      return
    }

    const root = containerRef.current
    const range = selectedRange(root)
    if (!root || !range) return
    const rect = range.getBoundingClientRect()
    const raw = range.toString()
    const trimmed = raw.trim()
    if (!trimmed) return
    const prefix = root.ownerDocument.createRange()
    prefix.selectNodeContents(root)
    prefix.setEnd(range.startContainer, range.startOffset)
    const prefixText = prefix.toString()
    const suffix = root.ownerDocument.createRange()
    suffix.selectNodeContents(root)
    suffix.setStart(range.endContainer, range.endOffset)
    const suffixText = suffix.toString()
    let occurrenceIndex = 0
    let searchFrom = 0
    while ((searchFrom = prefixText.indexOf(trimmed, searchFrom)) >= 0) {
      occurrenceIndex++
      searchFrom += trimmed.length
    }
    const totalRenderedLen = Math.max(1, prefixText.length + raw.length + suffixText.length)
    const first = findTextAnchorMatch(text, trimmed, {
      occurrenceIndex,
      approxRatio: prefixText.length / totalRenderedLen,
      contextBefore: prefixText.slice(-64),
      contextAfter: suffixText.slice(0, 64),
    })
    if (first !== null && first >= 0) {
      const end = boundedEnd(text, first, first + trimmed.length, MAX_QUOTE)
      const quote = text.slice(first, end)
      root.ownerDocument.getSelection()?.removeAllRanges()
      onCreateAnchor({ kind: 'text', materialId: material.id, start: first, end, quote }, { x: rect.right, y: rect.bottom })
      return
    }
    root.ownerDocument.getSelection()?.removeAllRanges()
    setMode('source')
    setShowSourceNotice(true)
  }

  const captureHighlightRef = useRef(captureHighlight)
  captureHighlightRef.current = captureHighlight

  useEffect(() => {
    setToolbar(
      <>
        {isMarkdown && (
          <div className="rc-segmented">
            <button type="button" data-active={mode === 'rendered' || undefined} onClick={() => setMode('rendered')}>
              {t('markdownRendered')}
            </button>
            <button type="button" data-active={mode === 'source' || undefined} onClick={() => setMode('source')}>
              {t('markdownSource')}
            </button>
          </div>
        )}
        <button
          type="button"
          className="rc-toolbar-btn"
          disabled={!hasSelection}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => captureHighlightRef.current()}
        >
          {t('highlightText')}
        </button>
      </>,
    )
  }, [isMarkdown, mode, hasSelection, t, setToolbar])

  return (
    <div className="rc-text-reader">
      {showSourceNotice && <p className="rc-inline-notice" role="status">{t('highlightNotFoundInSource')}</p>}
      {selectionFab && (
        <button
          type="button"
          className="rc-selection-fab"
          style={selectionFab}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => captureHighlightRef.current()}
        >
          {t('highlightText')}
        </button>
      )}
      {mode === 'rendered' ? (
        <div className="rc-markdown-surface" ref={containerRef}>
          {textHighlights.length > 0 && (
            <div className="rc-inline-anchor-strip">
              {textHighlights.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="rc-anchor-chip"
                  data-active={item.id === focusedAnnotationId || selectedIds.has(item.id) || lineageActiveIds?.has(item.id) || undefined}
                  onClick={() => onFocusAnnotation(item.id)}
                >
                  {item.code}
                </button>
              ))}
            </div>
          )}
          <MarkdownText
            text={text}
            labels={mdLabels}
            variant="body"
            omitHtml
          />
        </div>
      ) : (
        <pre className="rc-source-text" tabIndex={0} ref={sourceRef}>
          {sections.map(({ start, end, covering }) => {
            const segment = text.slice(start, end)
            if (covering.length === 0) return segment
            const primary = covering.find((c) => c.id === focusedAnnotationId) ?? covering[0]
            const isFocused = covering.some((c) => c.id === focusedAnnotationId || selectedIds.has(c.id))
            const isLineage = lineageActiveIds !== null && covering.some((c) => lineageActiveIds.has(c.id))
            return (
              <mark
                key={start}
                className="rc-text-mark"
                data-focused={isFocused || undefined}
                data-lineage={isLineage || undefined}
                ref={primary.id === focusedAnnotationId && start === primary.anchor.start ? targetRef : undefined}
                title={covering.map((c) => `${c.code}${c.text ? `: ${c.text}` : ''}`).join(' · ')}
                onClick={(event) => {
                  event.stopPropagation()
                  onFocusAnnotation(primary.id)
                }}
              >
                {segment}
              </mark>
            )
          })}
        </pre>
      )}
    </div>
  )
}

type PdfDocState = {
  readonly document: PDFDocumentProxy
  readonly pdfjs: PdfJsModule
  readonly pageSizes: readonly { width: number; height: number }[]
}

interface FlatOutlineItem {
  readonly title: string
  readonly dest: string | unknown[] | null
  readonly depth: number
}

function flattenOutline(
  nodes: readonly { title?: string; dest?: string | unknown[] | null; items?: readonly unknown[] }[] | null | undefined,
  depth = 0,
  out: FlatOutlineItem[] = [],
): FlatOutlineItem[] {
  if (!Array.isArray(nodes)) return out
  for (const node of nodes) {
    const title = typeof node.title === 'string' ? node.title.trim() : ''
    if (title) {
      out.push({ title, dest: node.dest ?? null, depth: Math.min(depth, 4) })
    }
    if (Array.isArray(node.items) && node.items.length > 0) {
      flattenOutline(node.items as typeof nodes, depth + 1, out)
    }
  }
  return out
}

function findTextLayerMatchRects(
  layer: HTMLElement,
  bounds: DOMRectReadOnly,
  query: string,
): Rect[][] {
  const trimmed = query.trim()
  if (!trimmed || !(bounds.width > 0 && bounds.height > 0)) return []

  const walker = layer.ownerDocument.createTreeWalker(layer, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode: (node) => (node.nodeType === Node.TEXT_NODE || node.nodeName === 'BR'
      ? NodeFilter.FILTER_ACCEPT
      : NodeFilter.FILTER_SKIP),
  })
  const segments: { readonly node: Text; readonly start: number; readonly end: number }[] = []
  let full = ''
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeName === 'BR') {
      if (full && !/\s$/.test(full)) full += ' '
      continue
    }
    const textNode = node as Text
    const data = textNode.data
    if (!data) continue
    if (full && !/\s$/.test(full) && !/^\s/.test(data)) {
      const prevEl = segments.at(-1)?.node.parentElement
      if (prevEl && prevEl !== textNode.parentElement) full += ' '
    }
    const start = full.length
    full += data
    segments.push({ node: textNode, start, end: full.length })
  }
  if (!full) return []

  const lower = full.toLowerCase()
  const needle = trimmed.toLowerCase()
  const occurrences: Rect[][] = []
  const range = layer.ownerDocument.createRange()

  const locate = (offset: number): { node: Text; offset: number } | null => {
    for (const seg of segments) {
      if (offset >= seg.start && offset <= seg.end) {
        return { node: seg.node, offset: offset - seg.start }
      }
    }
    return null
  }

  let cursor = 0
  while (cursor <= lower.length - needle.length && occurrences.length < 100) {
    const idx = lower.indexOf(needle, cursor)
    if (idx < 0) break
    const endIdx = idx + trimmed.length
    const startPos = locate(idx)
    const endPos = locate(endIdx)
    if (startPos && endPos) {
      try {
        range.setStart(startPos.node, startPos.offset)
        range.setEnd(endPos.node, endPos.offset)
        const rects = Array.from(range.getClientRects(), (rect) => rectBetween(
          normalizedPoint(rect.left, rect.top, bounds),
          normalizedPoint(rect.right, rect.bottom, bounds),
        )).filter((rect) => rect.width > 0 && rect.height > 0)
        if (rects.length > 0) occurrences.push(rects)
      } catch {
        // Ignore cross-boundary range errors
      }
    }
    cursor = idx + Math.max(1, needle.length)
  }
  return occurrences
}

function PdfViewer({
  material, bytes, annotations, focusedAnnotationId, selectedIds, lineageActiveIds,
  focusRequest, canvasZoom = 1, readPdfAsset, setToolbar, onCreateAnchor, onFocusAnnotation, t,
}: {
  material: MaterialSummary
  bytes: Uint8Array<ArrayBuffer>
  annotations: readonly Annotation[]
  focusedAnnotationId: string | null
  selectedIds: ReadonlySet<string>
  lineageActiveIds: ReadonlySet<string> | null
  focusRequest: ReaderFocusRequest | null
  canvasZoom?: number
  readPdfAsset: WorkbenchApi['readPdfAsset']
  setToolbar(node: ReactNode): void
  onCreateAnchor(anchor: Anchor, screenAnchor: { readonly x: number; readonly y: number }): void
  onFocusAnnotation(id: string): void
  t: Translate
}) {
  const [pdf, setPdf] = useState<PdfDocState | 'error' | null>(null)
  const [readerZoom, setReaderZoom] = useState(1)
  const [containerWidth, setContainerWidth] = useState(540)
  const [regionMode, setRegionMode] = useState(false)
  const [currentPage, setCurrentPage] = useState(1)
  const [pageInput, setPageInput] = useState('1')
  const pageInputRef = useRef<HTMLInputElement>(null)
  const [outline, setOutline] = useState<readonly FlatOutlineItem[]>([])
  const [outlineOpen, setOutlineOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchMatches, setSearchMatches] = useState<readonly PdfSearchMatch[]>([])
  const [activeMatchIdx, setActiveMatchIdx] = useState(0)
  const [searchIndexing, setSearchIndexing] = useState(false)
  const pageTextsRef = useRef<Map<number, string>>(new Map())
  const [selectedPageInfo, setSelectedPageInfo] = useState<{
    page: number
    layer: HTMLElement
    surface: HTMLElement
    fab: { readonly left: number; readonly top: number } | null
  } | null>(null)
  const wellRef = useRef<HTMLDivElement>(null)
  const pageRefs = useRef(new Map<number, HTMLDivElement>())
  const layerRefs = useRef(new Map<number, { layer: HTMLElement; surface: HTMLElement }>())
  const BinaryDataFactory = useMemo(() => createPdfDataFactory(readPdfAsset), [readPdfAsset])

  const pdfReady = pdf !== null && pdf !== 'error'

  useLayoutEffect(() => {
    if (!pdfReady) return
    const scrollHost = wellRef.current?.closest('[data-reader-scroll]') as HTMLElement | null
    if (!scrollHost) return
    const observer = new ResizeObserver(([entry]) => {
      setContainerWidth(Math.max(240, Math.floor(entry.contentRect.width)))
    })
    observer.observe(scrollHost)
    setContainerWidth(Math.max(240, scrollHost.clientWidth))
    return () => observer.disconnect()
  }, [pdfReady])

  useEffect(() => {
    const lifetime = new AbortController()
    let workerUrl: string | undefined
    let port: Worker | undefined
    let worker: PDFWorker | undefined
    let task: PDFDocumentLoadingTask | undefined
    let textLayerClass: PdfJsModule['TextLayer'] | undefined
    pageTextsRef.current.clear()
    setOutline([])
    setOutlineOpen(false)
    setSearchMatches([])
    setActiveMatchIdx(0)
    setCurrentPage(1)
    setPageInput('1')

    function release() {
      worker?.destroy()
      port?.terminate()
      textLayerClass?.cleanup()
      if (workerUrl) URL.revokeObjectURL(workerUrl)
      worker = undefined
      port = undefined
      workerUrl = undefined
    }

    function dispose() {
      if (lifetime.signal.aborted) return
      lifetime.abort()
      if (!task || !port) {
        release()
        return
      }
      const closing = task
      task = undefined
      const force = window.setTimeout(release, 1000)
      void closing.destroy().catch(() => {}).finally(() => {
        window.clearTimeout(force)
        release()
      })
    }

    void (async () => {
      try {
        const runtime = await loadPdfRuntime(readPdfAsset, lifetime.signal)
        if (lifetime.signal.aborted) return
        const { pdfjs, workerBytes } = runtime
        textLayerClass = pdfjs.TextLayer
        workerUrl = URL.createObjectURL(new Blob([workerBytes], { type: 'text/javascript' }))
        port = new Worker(workerUrl, { type: 'module', name: 'resonance-pdf' })
        port.addEventListener('error', (e) => {
          e.preventDefault()
          setPdf('error')
          dispose()
        }, { signal: lifetime.signal })
        worker = pdfjs.PDFWorker.create({ port })
        task = pdfjs.getDocument({
          data: bytes.slice(),
          worker,
          useWorkerFetch: false,
          useWasm: false,
          enableXfa: false,
          cMapUrl: 'cmaps/',
          standardFontDataUrl: 'standard_fonts/',
          BinaryDataFactory,
          maxImageSize: MAX_CANVAS_PIXELS,
          disableFontFace: true,
          useSystemFonts: true,
        })
        const document = await task.promise
        if (lifetime.signal.aborted) return
        URL.revokeObjectURL(workerUrl)
        workerUrl = undefined

        const firstPage = await document.getPage(1)
        if (lifetime.signal.aborted) return
        const firstVp = firstPage.getViewport({ scale: 1 })
        const firstSize = { width: firstVp.width, height: firstVp.height }
        const pageSizes = Array.from({ length: document.numPages }, () => ({ ...firstSize }))
        if (!lifetime.signal.aborted) setPdf({ document, pdfjs, pageSizes })

        void document.getOutline().then((rawOutline) => {
          if (!lifetime.signal.aborted) setOutline(flattenOutline(rawOutline))
        }).catch(() => {})
      } catch {
        if (!lifetime.signal.aborted) setPdf('error')
        dispose()
      }
    })()

    return dispose
  }, [bytes, readPdfAsset, BinaryDataFactory])

  const jumpToPage = useCallback((page: number) => {
    if (!pdf || pdf === 'error') return
    const clamped = Math.max(1, Math.min(pdf.document.numPages, Math.round(page)))
    setCurrentPage(clamped)
    setPageInput(String(clamped))
    const pageEl = pageRefs.current.get(clamped)
    scrollIntoReaderContainer(pageEl ?? null, 'start')
  }, [pdf])

  const jumpToMatch = useCallback((matches: readonly PdfSearchMatch[], index: number) => {
    if (matches.length === 0) return
    const wrapped = ((index % matches.length) + matches.length) % matches.length
    setActiveMatchIdx(wrapped)
    const match = matches[wrapped]!
    setCurrentPage(match.page)
    if (pageInputRef.current?.ownerDocument.activeElement !== pageInputRef.current) {
      setPageInput(String(match.page))
    }
    scrollIntoReaderContainer(pageRefs.current.get(match.page) ?? null, 'center')
  }, [])

  useEffect(() => {
    if (!pdf || pdf === 'error') return
    const scrollHost = wellRef.current?.closest('[data-reader-scroll]') as HTMLElement | null
    if (!scrollHost) return
    let raf = 0
    const syncCurrentPage = () => {
      raf = 0
      const hostRect = scrollHost.getBoundingClientRect()
      const refY = hostRect.top + hostRect.height * 0.28
      let bestPage = 1
      let bestDist = Infinity
      for (const [page, el] of pageRefs.current.entries()) {
        const rect = el.getBoundingClientRect()
        const dist = rect.top <= refY && rect.bottom >= refY
          ? 0
          : Math.min(Math.abs(rect.top - refY), Math.abs(rect.bottom - refY))
        if (dist < bestDist) {
          bestDist = dist
          bestPage = page
        }
      }
      setCurrentPage(bestPage)
      if (pageInputRef.current?.ownerDocument.activeElement !== pageInputRef.current) {
        setPageInput(String(bestPage))
      }
    }
    const onScroll = () => {
      if (!raf) raf = window.requestAnimationFrame(syncCurrentPage)
    }
    scrollHost.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      if (raf) window.cancelAnimationFrame(raf)
      scrollHost.removeEventListener('scroll', onScroll)
    }
  }, [pdf])

  useEffect(() => {
    if (!searchOpen || !pdf || pdf === 'error') {
      setSearchIndexing(false)
      return
    }
    const query = searchQuery.trim()
    if (!query) {
      setSearchMatches([])
      setActiveMatchIdx(0)
      setSearchIndexing(false)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      void (async () => {
        setSearchIndexing(true)
        try {
          const total = pdf.document.numPages
          const pages: { page: number; text: string }[] = []
          for (let i = 1; i <= total; i++) {
            if (cancelled) return
            let text = pageTextsRef.current.get(i)
            if (text === undefined) {
              const p = await pdf.document.getPage(i)
              if (cancelled) return
              const content = await p.getTextContent()
              text = content.items.flatMap((item) => ('str' in item ? [item.str + (item.hasEOL ? '\n' : ' ')] : [])).join('')
              pageTextsRef.current.set(i, text)
            }
            pages.push({ page: i, text })
          }
          if (cancelled) return
          const found = findPageSearchMatches(pages, query)
          setSearchMatches(found)
          if (found.length > 0) {
            const near = found.findIndex((m) => m.page >= currentPage)
            jumpToMatch(found, near >= 0 ? near : 0)
          } else {
            setActiveMatchIdx(0)
          }
        } finally {
          if (!cancelled) setSearchIndexing(false)
        }
      })()
    }, 160)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [searchOpen, searchQuery, pdf, jumpToMatch])

  useEffect(() => {
    const doc = wellRef.current?.ownerDocument
    if (!doc) return
    const update = () => {
      if (regionMode) {
        setSelectedPageInfo(null)
        return
      }
      for (const [page, refs] of layerRefs.current.entries()) {
        const range = selectedRange(refs.layer)
        if (range) {
          setSelectedPageInfo({ page, ...refs, fab: selectionFabCoords(range, refs.layer) })
          return
        }
      }
      setSelectedPageInfo(null)
    }
    doc.addEventListener('selectionchange', update)
    return () => doc.removeEventListener('selectionchange', update)
  }, [regionMode, pdf])

  useLayoutEffect(() => {
    if (!focusRequest || !pdf || pdf === 'error') return
    const anchor = focusRequest.annotation?.anchor
    const page = anchor && (anchor.kind === 'pdf-text' || anchor.kind === 'region') ? anchor.page : focusRequest.page
    if (page === undefined || page < 1 || page > pdf.document.numPages) return
    setCurrentPage(page)
    if (pageInputRef.current?.ownerDocument.activeElement !== pageInputRef.current) {
      setPageInput(String(page))
    }
    const pageEl = pageRefs.current.get(page)
    scrollIntoReaderContainer(pageEl ?? null, 'center')
  }, [focusRequest?.key, pdf])

  function highlightCurrentSelection() {
    if (!selectedPageInfo) return
    const range = selectedRange(selectedPageInfo.layer)
    if (!range) return
    const sel = pdfSelection(selectedPageInfo.layer, range, selectedPageInfo.surface.getBoundingClientRect())
    if (!sel) return
    const box = range.getBoundingClientRect()
    selectedPageInfo.layer.ownerDocument.getSelection()?.removeAllRanges()
    setSelectedPageInfo(null)
    onCreateAnchor({ kind: 'pdf-text', materialId: material.id, page: selectedPageInfo.page, ...sel }, { x: box.right, y: box.bottom })
  }

  const highlightSelectionRef = useRef(highlightCurrentSelection)
  highlightSelectionRef.current = highlightCurrentSelection

  const commitPageInput = useCallback(() => {
    if (!pdf || pdf === 'error') return
    const parsed = Number.parseInt(pageInput, 10)
    if (Number.isFinite(parsed) && parsed >= 1) {
      jumpToPage(parsed)
    } else {
      setPageInput(String(currentPage))
    }
  }, [pdf, pageInput, currentPage, jumpToPage])

  const openOutlineItem = useCallback(async (item: FlatOutlineItem) => {
    if (!pdf || pdf === 'error' || !item.dest) return
    try {
      const resolved = typeof item.dest === 'string'
        ? await pdf.document.getDestination(item.dest)
        : item.dest
      const ref = Array.isArray(resolved) ? resolved[0] : null
      if (typeof ref === 'number') {
        jumpToPage(ref + 1)
        setOutlineOpen(false)
      } else if (ref && typeof ref === 'object') {
        const idx = await pdf.document.getPageIndex(ref as never)
        jumpToPage(idx + 1)
        setOutlineOpen(false)
      }
    } catch {
      // Ignore unresolvable PDF destinations
    }
  }, [pdf, jumpToPage])

  useEffect(() => {
    const ready = pdf !== null && pdf !== 'error'
    const totalPages = ready ? pdf.document.numPages : 0
    setToolbar(
      <>
        {ready && totalPages > 1 && (
          <div className="rc-page-jump">
            <input
              ref={pageInputRef}
              type="text"
              inputMode="numeric"
              className="rc-page-input"
              aria-label={t('pdfPageJump')}
              value={pageInput}
              onChange={(e) => setPageInput(e.currentTarget.value)}
              onBlur={commitPageInput}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  commitPageInput()
                  e.currentTarget.blur()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setPageInput(String(currentPage))
                  e.currentTarget.blur()
                }
              }}
            />
            <span className="rc-muted">/ {totalPages}</span>
          </div>
        )}
        {ready && outline.length > 0 && (
          <button
            type="button"
            className="rc-toolbar-btn"
            data-active={outlineOpen || undefined}
            aria-expanded={outlineOpen}
            onClick={() => setOutlineOpen((v) => !v)}
          >
            <IconFlatListOutlineRegular size={13} />
            <span>{t('pdfOutline')}</span>
          </button>
        )}
        <button
          type="button"
          className="rc-toolbar-btn"
          data-active={searchOpen || undefined}
          aria-expanded={searchOpen}
          disabled={!ready}
          onClick={() => setSearchOpen((v) => !v)}
        >
          <IconSearchOutlineRegular size={13} />
          <span>{t('pdfSearch')}</span>
        </button>
        <div className="rc-segmented">
          <button type="button" disabled={!ready} onClick={() => setReaderZoom((z) => Math.max(0.6, +(z - 0.15).toFixed(2)))} aria-label={t('zoomOut')}>−</button>
          <span className="rc-zoom-readout">{Math.round(readerZoom * 100)}%</span>
          <button type="button" disabled={!ready} onClick={() => setReaderZoom((z) => Math.min(2, +(z + 0.15).toFixed(2)))} aria-label={t('zoomIn')}>+</button>
        </div>
        <button
          type="button"
          className="rc-toolbar-btn"
          disabled={!ready || !selectedPageInfo}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => highlightSelectionRef.current()}
        >
          {t('highlightText')}
        </button>
        <button
          type="button"
          className="rc-toolbar-btn"
          data-active={regionMode || undefined}
          disabled={!ready}
          onClick={() => {
            wellRef.current?.ownerDocument.getSelection()?.removeAllRanges()
            setRegionMode((v) => !v)
          }}
        >
          {t(regionMode ? 'cancelRegion' : 'highlightRegion')}
        </button>
      </>,
    )
  }, [pdf, readerZoom, selectedPageInfo, regionMode, pageInput, currentPage, outline.length, outlineOpen, searchOpen, commitPageInput, t, setToolbar])

  if (!pdf) return <p className="rc-reader-status" role="status">{t('readerLoading')}</p>
  if (pdf === 'error') return <p className="rc-reader-status rc-error-text" role="alert">{t('readerError')}</p>

  const activeMatch = searchOpen && searchMatches.length > 0 ? searchMatches[activeMatchIdx] : undefined
  const activeQuery = searchOpen ? searchQuery.trim() : ''

  return (
    <div className="rc-pdf-continuous" ref={wellRef}>
      {(searchOpen || outlineOpen || regionMode) && (
        <div className="rc-pdf-sticky-bar" onPointerDown={(e) => e.stopPropagation()}>
          {regionMode && <p className="rc-inline-notice" role="status">{t('regionInstructions')}</p>}
          {searchOpen && (
            <div className="rc-pdf-search-bar">
              <input
                type="search"
                className="rc-pdf-search-input"
                autoFocus
                placeholder={t('pdfSearchPlaceholder')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    if (searchMatches.length > 0) jumpToMatch(searchMatches, activeMatchIdx + (e.shiftKey ? -1 : 1))
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    setSearchOpen(false)
                  }
                }}
              />
              <span className="rc-muted rc-search-status">
                {searchIndexing
                  ? '…'
                  : searchMatches.length > 0
                    ? `${activeMatchIdx + 1}/${searchMatches.length}`
                    : activeQuery
                      ? t('pdfSearchEmpty')
                      : ''}
              </span>
              <button
                type="button"
                className="rc-icon-btn"
                aria-label={t('pdfPrevMatch')}
                disabled={searchMatches.length === 0}
                onClick={() => jumpToMatch(searchMatches, activeMatchIdx - 1)}
              >
                <IconChevronUpOutlineRegular size={14} />
              </button>
              <button
                type="button"
                className="rc-icon-btn"
                aria-label={t('pdfNextMatch')}
                disabled={searchMatches.length === 0}
                onClick={() => jumpToMatch(searchMatches, activeMatchIdx + 1)}
              >
                <IconChevronDownOutlineRegular size={14} />
              </button>
              <button
                type="button"
                className="rc-icon-btn"
                aria-label={t('cancel')}
                onClick={() => setSearchOpen(false)}
              >
                <IconCloseOutlineRegular size={14} />
              </button>
            </div>
          )}
          {outlineOpen && outline.length > 0 && (
            <ul className="rc-pdf-outline-panel" aria-label={t('pdfOutline')}>
              {outline.map((item, idx) => (
                <li key={`${idx}:${item.title}`} style={{ paddingInlineStart: `${item.depth * 14}px` }}>
                  <button
                    type="button"
                    className="rc-pdf-outline-item"
                    disabled={!item.dest}
                    onClick={() => void openOutlineItem(item)}
                  >
                    {item.title}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {selectedPageInfo?.fab && (
        <button
          type="button"
          className="rc-selection-fab"
          style={selectedPageInfo.fab}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => highlightSelectionRef.current()}
        >
          {t('highlightText')}
        </button>
      )}
      {pdf.pageSizes.map((base, index) => {
        const pageNumber = index + 1
        const fitScale = Math.max(0.3, (containerWidth - 28) / Math.max(1, base.width))
        const scale = Math.min(2.5, fitScale * readerZoom, MAX_CANVAS_AXIS / Math.max(1, base.height))
        const pageAnnotations = annotations.filter(
          (a) => (a.anchor?.kind === 'pdf-text' || a.anchor?.kind === 'region') && a.anchor.page === pageNumber,
        )
        const activeOccOnPage = activeMatch?.page === pageNumber
          ? searchMatches.filter((m) => m.page === pageNumber).indexOf(activeMatch)
          : -1
        return (
          <PdfPageItem
            key={pageNumber}
            pdf={pdf}
            pageNumber={pageNumber}
            baseSize={base}
            scale={scale}
            canvasZoom={canvasZoom}
            totalPages={pdf.document.numPages}
            annotations={pageAnnotations}
            focusedAnnotationId={focusedAnnotationId}
            selectedIds={selectedIds}
            lineageActiveIds={lineageActiveIds}
            focusRequestKey={focusRequest?.key}
            searchQuery={activeQuery}
            activeMatchOccurrence={activeOccOnPage}
            regionMode={regionMode}
            onPageSize={(page, size) => {
              setPdf((prev) => {
                if (!prev || prev === 'error') return prev
                const current = prev.pageSizes[page - 1]
                if (current && current.width === size.width && current.height === size.height) return prev
                const nextSizes = [...prev.pageSizes]
                nextSizes[page - 1] = size
                return { ...prev, pageSizes: nextSizes }
              })
            }}
            registerPage={(el) => {
              if (el) pageRefs.current.set(pageNumber, el)
              else pageRefs.current.delete(pageNumber)
            }}
            registerLayer={(refs) => {
              if (refs) layerRefs.current.set(pageNumber, refs)
              else layerRefs.current.delete(pageNumber)
            }}
            onAddRegion={(rect, screenAnchor) => {
              setRegionMode(false)
              onCreateAnchor({ kind: 'region', materialId: material.id, page: pageNumber, rect }, screenAnchor)
            }}
            onCancelRegion={() => setRegionMode(false)}
            onFocusAnnotation={onFocusAnnotation}
            t={t}
          />
        )
      })}
    </div>
  )
}

function PdfPageItem({
  pdf, pageNumber, baseSize, scale, canvasZoom = 1, totalPages, annotations,
  focusedAnnotationId, selectedIds, lineageActiveIds, focusRequestKey,
  searchQuery, activeMatchOccurrence, regionMode,
  onPageSize, registerPage, registerLayer, onAddRegion, onCancelRegion, onFocusAnnotation, t,
}: {
  pdf: PdfDocState
  pageNumber: number
  baseSize: { width: number; height: number }
  scale: number
  canvasZoom?: number
  totalPages: number
  annotations: readonly Annotation[]
  focusedAnnotationId: string | null
  selectedIds: ReadonlySet<string>
  lineageActiveIds: ReadonlySet<string> | null
  focusRequestKey?: number
  searchQuery: string
  activeMatchOccurrence: number
  regionMode: boolean
  onPageSize(page: number, size: { width: number; height: number }): void
  registerPage(el: HTMLDivElement | null): void
  registerLayer(refs: { layer: HTMLElement; surface: HTMLElement } | null): void
  onAddRegion(rect: Rect, screenAnchor: { readonly x: number; readonly y: number }): void
  onCancelRegion(): void
  onFocusAnnotation(id: string): void
  t: Translate
}) {
  const [visible, setVisible] = useState(pageNumber <= 2)
  const [proxy, setProxy] = useState<PDFPageProxy | null>(null)
  const [viewport, setViewport] = useState<PageViewport | null>(null)
  const [rendered, setRendered] = useState(false)
  const [searchHits, setSearchHits] = useState<readonly (readonly Rect[])[]>([])
  const hostRef = useRef<HTMLDivElement | null>(null)
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const textLayerRef = useRef<HTMLDivElement | null>(null)
  const activeHitRef = useRef<HTMLSpanElement | null>(null)
  const registerLayerRef = useRef(registerLayer)
  registerLayerRef.current = registerLayer
  const instructionsId = useId()

  const width = Math.max(1, Math.round(baseSize.width * scale))
  const height = Math.max(1, Math.round(baseSize.height * scale))

  useEffect(() => {
    const el = hostRef.current
    if (!el) return
    const scrollRoot = el.closest('[data-reader-scroll]') as HTMLElement | null
    const observer = new IntersectionObserver(
      ([entry]) => setVisible(entry.isIntersecting),
      { root: scrollRoot, rootMargin: '420px 0px' },
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!visible) return
    let cancelled = false
    void pdf.document.getPage(pageNumber).then((p) => {
      if (cancelled) return
      const vp = p.getViewport({ scale: 1 })
      onPageSize(pageNumber, { width: vp.width, height: vp.height })
      setProxy(p)
    })
    return () => { cancelled = true }
  }, [visible, pdf, pageNumber, onPageSize])

  useEffect(() => {
    if (!proxy) {
      setViewport(null)
      return
    }
    setViewport(proxy.getViewport({ scale }))
  }, [proxy, scale])

  useEffect(() => {
    const bitmap = canvasRef.current
    const layer = textLayerRef.current
    const surface = surfaceRef.current
    if (!visible || !proxy || !viewport || !bitmap || !layer || !surface) {
      registerLayerRef.current(null)
      return
    }
    registerLayerRef.current({ layer, surface })
    let disposed = false
    let task: RenderTask | undefined
    let textLayer: TextLayer | undefined
    setRendered(false)

    void (async () => {
      try {
        const zoomFactor = Math.max(1, Math.min(2.5, Math.round(canvasZoom * 4) / 4))
        const dpr = Math.min(
          (window.devicePixelRatio || 1) * zoomFactor,
          MAX_CANVAS_AXIS / viewport.width,
          MAX_CANVAS_AXIS / viewport.height,
          Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)),
        )
        bitmap.width = Math.max(1, Math.floor(viewport.width * dpr))
        bitmap.height = Math.max(1, Math.floor(viewport.height * dpr))
        task = proxy.render({
          canvas: bitmap,
          viewport,
          annotationMode: pdf.pdfjs.AnnotationMode.DISABLE,
          transform: [bitmap.width / viewport.width, 0, 0, bitmap.height / viewport.height, 0, 0],
        })
        await task.promise
        task = undefined
      } catch {
        return
      }
      if (disposed) return

      try {
        textLayer = new pdf.pdfjs.TextLayer({
          textContentSource: proxy.streamTextContent(),
          container: layer,
          viewport,
        })
        const sideways = viewport.rotation % 180 !== 0
        layer.style.width = `${sideways ? viewport.height : viewport.width}px`
        layer.style.height = `${sideways ? viewport.width : viewport.height}px`
        await textLayer.render()
      } catch {
        if (!disposed) layer.replaceChildren()
      }
      if (!disposed) setRendered(true)
    })()

    return () => {
      disposed = true
      task?.cancel()
      textLayer?.cancel()
      layer.replaceChildren()
      bitmap.width = bitmap.height = 0
      registerLayerRef.current(null)
    }
  }, [visible, proxy, viewport, pdf, canvasZoom])

  useLayoutEffect(() => {
    const layer = textLayerRef.current
    const surface = surfaceRef.current
    if (!visible || !rendered || !searchQuery || !layer || !surface) {
      setSearchHits([])
      return
    }
    setSearchHits(findTextLayerMatchRects(layer, surface.getBoundingClientRect(), searchQuery))
  }, [visible, rendered, searchQuery, scale, canvasZoom])

  useLayoutEffect(() => {
    if (activeMatchOccurrence >= 0 && activeHitRef.current) {
      scrollIntoReaderContainer(activeHitRef.current, 'center')
    }
  }, [activeMatchOccurrence, searchHits])

  useEffect(() => () => { proxy?.cleanup() }, [proxy])

  return (
    <div
      className="rc-pdf-page-wrap"
      ref={(el) => {
        hostRef.current = el
        registerPage(el)
      }}
    >
      <div className="rc-pdf-page-label">{t('pageOf', { page: pageNumber, total: totalPages })}</div>
      <div className="rc-pdf-surface" ref={surfaceRef} style={{ width, height }}>
        {visible && (
          <>
            <canvas className="rc-pdf-bitmap" ref={canvasRef} aria-hidden="true" />
            <div
              className="rc-pdf-text-layer"
              ref={textLayerRef}
              style={{ '--total-scale-factor': (viewport?.scale ?? scale) * (viewport?.userUnit ?? 1) } as CSSProperties}
            />
            {rendered && (
              <PageHighlights
                annotations={annotations}
                focusedAnnotationId={focusedAnnotationId}
                selectedIds={selectedIds}
                lineageActiveIds={lineageActiveIds}
                focusRequestKey={focusRequestKey}
                onFocusAnnotation={onFocusAnnotation}
              />
            )}
            {rendered && searchHits.length > 0 && (
              <div className="rc-search-overlay" aria-hidden="true">
                {searchHits.map((rects, occIndex) => {
                  const isActive = occIndex === activeMatchOccurrence
                  return rects.map((rect, rectIndex) => (
                    <span
                      key={`${occIndex}:${rectIndex}`}
                      className="rc-search-hit"
                      data-active={isActive || undefined}
                      ref={isActive && rectIndex === 0 ? activeHitRef : undefined}
                      style={rectangleStyle(rect)}
                    />
                  ))
                })}
              </div>
            )}
            {regionMode && rendered && (
              <RegionCapture
                t={t}
                instructions={instructionsId}
                cancel={onCancelRegion}
                onAdd={(rect) => {
                  const bounds = surfaceRef.current?.getBoundingClientRect()
                  const screenAnchor = bounds
                    ? { x: bounds.left + (rect.x + rect.width) * bounds.width, y: bounds.top + (rect.y + rect.height) * bounds.height }
                    : { x: 240, y: 240 }
                  onAddRegion(rect, screenAnchor)
                }}
              />
            )}
          </>
        )}
      </div>
    </div>
  )
}

function ImageViewer({
  material, url, annotations, focusedAnnotationId, selectedIds, lineageActiveIds,
  focusRequest, setToolbar, onCreateAnchor, onFocusAnnotation, t,
}: {
  material: MaterialSummary
  url: string
  annotations: readonly Annotation[]
  focusedAnnotationId: string | null
  selectedIds: ReadonlySet<string>
  lineageActiveIds: ReadonlySet<string> | null
  focusRequest: ReaderFocusRequest | null
  setToolbar(node: ReactNode): void
  onCreateAnchor(anchor: Anchor, screenAnchor: { readonly x: number; readonly y: number }): void
  onFocusAnnotation(id: string): void
  t: Translate
}) {
  const [loaded, setLoaded] = useState(false)
  const [regionMode, setRegionMode] = useState(false)
  const [lightbox, setLightbox] = useState(false)
  const surfaceRef = useRef<HTMLDivElement>(null)
  const instructionsId = useId()
  const lightboxLabels = useMemo(() => ({ dialog: material.name, close: t('closeLightbox') }), [material.name, t])

  useEffect(() => {
    setToolbar(
      <>
        <button
          type="button"
          className="rc-toolbar-btn"
          data-active={regionMode || undefined}
          disabled={!loaded}
          onClick={() => setRegionMode((v) => !v)}
        >
          {t(regionMode ? 'cancelRegion' : 'highlightRegion')}
        </button>
        <button
          type="button"
          className="rc-toolbar-btn"
          disabled={!loaded}
          onClick={() => setLightbox(true)}
        >
          <IconFullscreenOutlineRegular size={14} />
          <span>{t('viewFullImage')}</span>
        </button>
      </>,
    )
  }, [regionMode, loaded, t, setToolbar])

  return (
    <div className="rc-image-reader">
      {regionMode && loaded && <p className="rc-inline-notice" role="status">{t('regionInstructions')}</p>}
      <div className="rc-image-surface" ref={surfaceRef}>
        <img
          src={url}
          alt={material.name}
          draggable={false}
          onLoad={() => setLoaded(true)}
        />
        {loaded && (
          <PageHighlights
            annotations={annotations.filter((a) => a.anchor?.kind === 'region' && a.anchor.page === 1)}
            focusedAnnotationId={focusedAnnotationId}
            selectedIds={selectedIds}
            lineageActiveIds={lineageActiveIds}
            focusRequestKey={focusRequest?.key}
            onFocusAnnotation={onFocusAnnotation}
          />
        )}
        {regionMode && loaded && (
          <RegionCapture
            t={t}
            instructions={instructionsId}
            cancel={() => setRegionMode(false)}
            onAdd={(rect) => {
              setRegionMode(false)
              const bounds = surfaceRef.current?.getBoundingClientRect()
              const screenAnchor = bounds
                ? { x: bounds.left + (rect.x + rect.width) * bounds.width, y: bounds.top + (rect.y + rect.height) * bounds.height }
                : { x: 240, y: 240 }
              onCreateAnchor({ kind: 'region', materialId: material.id, page: 1, rect }, screenAnchor)
            }}
          />
        )}
      </div>
      {lightbox && (
        <ImageLightbox
          src={url}
          alt={material.name}
          labels={lightboxLabels}
          onClose={() => setLightbox(false)}
        />
      )}
    </div>
  )
}

function pdfSelection(layer: HTMLElement, selection: Range, bounds: DOMRectReadOnly) {
  if (!(bounds.width > 0 && bounds.height > 0)) return null
  const walker = layer.ownerDocument.createTreeWalker(layer, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode: (node) => (node.nodeType === Node.TEXT_NODE || node.nodeName === 'BR'
      ? NodeFilter.FILTER_ACCEPT
      : NodeFilter.FILTER_SKIP),
  })
  const run = layer.ownerDocument.createRange()
  const rects: Rect[] = []
  let quote = ''
  for (let node = walker.nextNode(); node && quote.length < MAX_QUOTE; node = walker.nextNode()) {
    if (!selection.intersectsNode(node)) continue
    if (node.nodeName === 'BR') {
      if (quote) quote += '\n'
      continue
    }
    const text = (node as Text).data
    const start = selection.startContainer === node ? selection.startOffset : 0
    const stop = selection.endContainer === node ? selection.endOffset : text.length
    const end = boundedEnd(text, start, stop, MAX_QUOTE - quote.length)
    if (end <= start) continue
    run.setStart(node, start)
    run.setEnd(node, end)
    const fragments = Array.from(run.getClientRects(), (rect) => rectBetween(
      normalizedPoint(rect.left, rect.top, bounds),
      normalizedPoint(rect.right, rect.bottom, bounds),
    )).filter((rect) => rect.width > 0 && rect.height > 0)
    if (rects.length + fragments.length > PDF_RECT_LIMIT) break
    rects.push(...fragments)
    quote += text.slice(start, end)
    if (end < stop) break
  }
  return quote.trim() && rects.length ? { quote, rects } : null
}

function PageHighlights({
  annotations, focusedAnnotationId, selectedIds, lineageActiveIds, focusRequestKey, onFocusAnnotation,
}: {
  annotations: readonly Annotation[]
  focusedAnnotationId: string | null
  selectedIds: ReadonlySet<string>
  lineageActiveIds: ReadonlySet<string> | null
  focusRequestKey?: number
  onFocusAnnotation(id: string): void
}) {
  const targetRef = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    scrollIntoReaderContainer(targetRef.current, 'center')
  }, [focusedAnnotationId, focusRequestKey])

  return (
    <div className="rc-highlights-overlay">
      {annotations.map((annotation) => {
        const { anchor, id, code, text } = annotation
        if (anchor?.kind !== 'pdf-text' && anchor?.kind !== 'region') return null
        const rects = anchor.kind === 'region' ? [anchor.rect] : anchor.rects
        const isFocused = id === focusedAnnotationId || selectedIds.has(id)
        const isLineage = lineageActiveIds !== null && lineageActiveIds.has(id)
        return rects.map((rect, index) => (
          <button
            key={`${id}:${index}`}
            type="button"
            className="rc-highlight-rect"
            style={rectangleStyle(rect)}
            data-region={anchor.kind === 'region' || undefined}
            data-focused={isFocused || undefined}
            data-lineage={isLineage || undefined}
            ref={id === focusedAnnotationId && index === 0 ? targetRef : undefined}
            title={`${code}${text ? `: ${text}` : ''}`}
            aria-label={`${code}${text ? `: ${text}` : ''}`}
            onClick={(e) => {
              e.stopPropagation()
              onFocusAnnotation(id)
            }}
          />
        ))
      })}
    </div>
  )
}

function RegionCapture({
  t, instructions, onAdd, cancel,
}: {
  t: Translate
  instructions: string
  onAdd(rect: Rect): void
  cancel(): void
}) {
  const boardRef = useRef<HTMLDivElement>(null)
  const pointer = useRef<{ id: number; start: Point } | null>(null)
  const [firstCorner, setFirstCorner] = useState<Point | null>(null)
  const [cursor, setCursor] = useState<Point>({ x: 0.5, y: 0.5 })
  const [dragPreview, setDragPreview] = useState<Rect | null>(null)

  function choose(point: Point) {
    if (!firstCorner) {
      setFirstCorner(point)
      return
    }
    const rect = rectBetween(firstCorner, point)
    if (rect.width > 0 && rect.height > 0) onAdd(rect)
  }

  function pointAt(event: PointerEvent<HTMLDivElement>) {
    return normalizedPoint(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect())
  }

  function start(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0 || pointer.current) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.focus({ preventScroll: true })
    event.currentTarget.setPointerCapture(event.pointerId)
    const point = pointAt(event)
    pointer.current = { id: event.pointerId, start: point }
    setCursor(point)
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary) return
    const point = pointAt(event)
    setCursor(point)
    const current = pointer.current
    if (current?.id === event.pointerId) setDragPreview(rectBetween(current.start, point))
  }

  function resetPointer(event: PointerEvent<HTMLDivElement>) {
    if (pointer.current?.id !== event.pointerId) return
    pointer.current = null
    setDragPreview(null)
  }

  function finish(event: PointerEvent<HTMLDivElement>) {
    const current = pointer.current
    if (current?.id !== event.pointerId) return
    const point = pointAt(event)
    resetPointer(event)
    const rect = rectBetween(current.start, point)
    const bounds = event.currentTarget.getBoundingClientRect()
    if (rect.width * bounds.width >= 3 && rect.height * bounds.height >= 3) onAdd(rect)
    else choose(point)
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    const step = event.shiftKey ? 0.1 : 0.02
    switch (event.key) {
      case 'Escape': cancel(); break
      case 'Enter': choose(cursor); break
      case 'ArrowLeft': setCursor({ ...cursor, x: clamp(cursor.x - step) }); break
      case 'ArrowRight': setCursor({ ...cursor, x: clamp(cursor.x + step) }); break
      case 'ArrowUp': setCursor({ ...cursor, y: clamp(cursor.y - step) }); break
      case 'ArrowDown': setCursor({ ...cursor, y: clamp(cursor.y + step) }); break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
  }

  const preview = dragPreview ?? (firstCorner && rectBetween(firstCorner, cursor))

  return (
    <div
      className="rc-region-capture"
      role="group"
      tabIndex={0}
      ref={boardRef}
      aria-label={t('highlightRegion')}
      aria-describedby={instructions}
      onKeyDown={keyDown}
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={finish}
      onPointerCancel={resetPointer}
      onLostPointerCapture={resetPointer}
    >
      <span id={instructions} className="rc-sr-only">{t('regionInstructions')}</span>
      {preview && <span aria-hidden="true" className="rc-region-preview" style={rectangleStyle(preview)} />}
      <span
        aria-hidden="true"
        className="rc-region-cursor"
        style={{ left: `${cursor.x * 100}%`, top: `${cursor.y * 100}%` }}
      />
    </div>
  )
}
