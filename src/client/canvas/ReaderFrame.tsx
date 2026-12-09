import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, PointerEvent, RefObject } from 'react'
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, RenderTask, TextLayer } from 'pdfjs-dist'
import {
  isInPlaceAnchorAnnotation, MAX_QUOTE, READER_MAX_SIZE, READER_MIN_SIZE,
  type Anchor, type Annotation, type MaterialSummary, type Rect, type WorkbenchApi,
} from '../../lib/core/contract.js'
import { classifyWorkbenchError } from '../../lib/core/errors.js'
import {
  boxIntersectsRect, computePdfCanvasDimensions, computePdfPageLayout, computePdfPageVisibility,
  computePdfProgressivePreviewDimensions, effectivePdfRenderZoom, findPageSearchMatches, findTextAnchorMatch,
  PDF_MAX_CANVAS_AXIS, PDF_MAX_CANVAS_PIXELS, screenToWorld, shouldMountPdfTextLayer, shouldRenderPdfBitmap,
  visibleWorldRect, type Camera, type MaterialAnchorGeometry, type PdfSearchMatch,
} from '../../lib/core/geometry.js'
import type { Box } from '../../lib/core/layout.js'
import {
  Button, FileTypeIcon, fileSizeText, IconBranchOutlineRegular, IconCheckOutlineRegular,
  IconChevronUpOutlineRegular, IconCloseOutlineRegular, IconDownloadOutlineRegular,
  IconDragHandleOutlineRegular, IconThinkOutlineRegular, IconTrashOutlineRegular,
  ImageLightbox, MarkdownText, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { formatWorkbenchError, markdownLabels, type Translate } from '../format.js'
import {
  createPdfDataFactory, loadPdfRuntime, materialBytesCache, pdfBitmapCache, PriorityRenderQueue,
  sharedPdfWorkerPool, type PdfJsModule, type SharedPdfWorkerLease,
} from './pdf-runtime.js'
import type { FlatOutlineItem, ReaderToolbarState } from './ReaderToolbar.js'
import { useCounterScaleRef } from './zoom-registry.js'

export interface ReaderFocusRequest {
  readonly key: number
  readonly materialId: string
  readonly annotation?: Annotation
  readonly page?: number
}

export interface ReaderFrameProps {
  readonly material: MaterialSummary
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly annotations: readonly Annotation[]
  readonly focusedAnnotationId: string | null
  readonly selectedIds: ReadonlySet<string>
  readonly lineageActiveIds: ReadonlySet<string> | null
  readonly sourceHighlightAnnotationId?: string | null
  readonly pulsedAnnotationId?: string | null
  readonly focusRequest: ReaderFocusRequest | null
  readonly dim: boolean
  readonly front?: boolean
  readonly selecting?: boolean
  readonly busy?: boolean
  readonly running?: boolean
  readonly camera: Camera | null
  readonly viewportSize: { readonly width: number; readonly height: number } | null
  readonly isCameraMovingRef?: RefObject<boolean>
  readonly onCameraMoveStartSubscribe?: (listener: () => void) => () => void
  readonly onCameraSettleSubscribe?: (listener: () => void) => () => void
  readonly readMaterial: WorkbenchApi['readMaterial']
  readonly readPdfAsset: WorkbenchApi['readPdfAsset']
  onReplaceMaterial(materialId: string, file: File): Promise<void>
  onInteract?(materialId: string, clearFocus: boolean): void
  onStartMove(materialId: string, event: PointerEvent<HTMLElement>): void
  onStartResize(materialId: string, event: PointerEvent<HTMLElement>): void
  onStepWidth(materialId: string, delta: number): void
  onCreateAnchor(anchor: Anchor): void
  onFocusAnnotation(materialId: string, annotationId: string): void
  onSelectToggle(annotationId: string): void
  onHoverAnnotation(annotationId: string | null): void
  onStartReply(annotation: Annotation): void
  onSummonOne(annotationId: string): void
  onKeepAnnotation(id: string, revision: number): Promise<void>
  onDeleteAnnotation(id: string, revision: number): Promise<void>
  onCollapse(materialId: string): Promise<void>
  onGeometryChange(materialId: string, totalHeight: number, geometry: MaterialAnchorGeometry): void
  onPanToWorldRect(worldBox: Box, alignTop?: boolean): void
  onToolbarState(materialId: string, state: ReaderToolbarState | null): void
  t: Translate
}

type Point = { x: number; y: number }
type RectBox = { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
type ReaderBodyGeometry =
  | { readonly kind: 'pdf'; readonly pages: ReadonlyMap<number, RectBox> }
  | { readonly kind: 'image'; readonly surface: RectBox }
  | {
      readonly kind: 'text'
      readonly surface: RectBox
      readonly textLength: number
      readonly markBoxes?: ReadonlyMap<string, RectBox>
    }
type Content =
  | { kind: 'text'; text: string; bytes: Uint8Array<ArrayBuffer>; url?: undefined }
  | { kind: 'pdf'; bytes: Uint8Array<ArrayBuffer>; url?: undefined }
  | { kind: 'image' | 'unsupported'; url: string }
  | { kind: 'missing'; url?: undefined }
  | { kind: 'error'; url?: undefined }

const PDF_RECT_LIMIT = 200
const MAX_CANVAS_AXIS = PDF_MAX_CANVAS_AXIS
const MAX_CANVAS_PIXELS = PDF_MAX_CANVAS_PIXELS
const EMPTY_ANNOTATIONS: readonly Annotation[] = []
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
const DEFAULT_CAMERA: Camera = { x: 0, y: 0, zoom: 1 }
const EMPTY_VIEWPORT = { width: 0, height: 0 } as const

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

function selectionFabCoords(range: Range | null, container: HTMLElement | null): { readonly left: number; readonly top: number } | null {
  if (!range || !container) return null
  const hostRect = container.getBoundingClientRect()
  const rangeRect = range.getBoundingClientRect()
  if (hostRect.width <= 0 || hostRect.height <= 0 || (rangeRect.width === 0 && rangeRect.height === 0)) return null
  const width = Math.max(1, container.offsetWidth || hostRect.width)
  const height = Math.max(1, container.offsetHeight || hostRect.height)
  const scaleX = hostRect.width / width
  const scaleY = hostRect.height / height
  const relLeft = (rangeRect.left - hostRect.left) / scaleX
  const relTop = (rangeRect.top - hostRect.top) / scaleY
  const relBottom = (rangeRect.bottom - hostRect.top) / scaleY
  const localTop = relTop >= 36 ? relTop - 32 : relBottom + 6
  const localLeft = Math.max(8, Math.min(width - 96, relLeft))
  return { left: Math.round(localLeft), top: Math.round(localTop) }
}

function useSelection(
  targetRef: RefObject<HTMLElement | null>,
  hostRef: RefObject<HTMLElement | null>,
  enabled: boolean,
): { readonly left: number; readonly top: number } | null {
  const [fab, setFab] = useState<{ readonly left: number; readonly top: number } | null>(null)
  useEffect(() => {
    const doc = targetRef.current?.ownerDocument
    const update = () => {
      if (!enabled) {
        setFab(null)
        return
      }
      const range = selectedRange(targetRef.current)
      setFab(range ? (selectionFabCoords(range, hostRef.current ?? targetRef.current) ?? { left: 12, top: 12 }) : null)
    }
    update()
    if (!enabled || !doc) return
    doc.addEventListener('selectionchange', update)
    return () => doc.removeEventListener('selectionchange', update)
  }, [targetRef, hostRef, enabled])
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

function elementRelativeBox(el: HTMLElement, ancestor: HTMLElement): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null {
  const elRect = el.getBoundingClientRect()
  const baseRect = ancestor.getBoundingClientRect()
  if (baseRect.width <= 0 || baseRect.height <= 0) return null
  const scaleX = baseRect.width / Math.max(1, ancestor.offsetWidth)
  const scaleY = baseRect.height / Math.max(1, ancestor.offsetHeight)
  return {
    x: (elRect.left - baseRect.left) / scaleX,
    y: (elRect.top - baseRect.top) / scaleY,
    width: elRect.width / scaleX,
    height: elRect.height / scaleY,
  }
}

function NarrowWidthIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M2.25 8H6M4.25 6L6.25 8L4.25 10M13.75 8H10M11.75 6L9.75 8L11.75 10M8 3V13"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function WiderWidthIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M6.25 8H2.25M4.25 6L2.25 8L4.25 10M9.75 8H13.75M11.75 6L13.75 8L11.75 10M8 3V13"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function InPlaceMicroBar({
  annotation, style, busy, running, onSummonOne, onStartReply, onKeep, onDelete, t,
}: {
  readonly annotation: Annotation
  readonly style: CSSProperties
  readonly busy: boolean
  readonly running: boolean
  onSummonOne(id: string): void
  onStartReply(annotation: Annotation): void
  onKeep(id: string, revision: number): Promise<void>
  onDelete(id: string, revision: number): Promise<void>
  t: Translate
}) {
  const [actionBusy, setActionBusy] = useState(false)
  const barRef = useCounterScaleRef<HTMLDivElement>()
  const { id, code, revision, pendingDeletion } = annotation
  return (
    <div
      ref={barRef}
      className="rc-inplace-actions"
      data-author={annotation.author}
      style={style}
      role="toolbar"
      aria-label={code}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <span className="rc-code-pill">{code}</span>
      <span className="rc-author-badge" data-author={annotation.author}>
        {t(annotation.author === 'user' ? 'you' : 'model')}
      </span>
      <span className="rc-hud-sep" aria-hidden="true" />
      <Tooltip label={t('summon')} portal>
        <button
          type="button"
          className="rc-icon-btn"
          aria-label={t('summon')}
          disabled={busy || running || actionBusy}
          onClick={() => onSummonOne(id)}
        >
          <IconThinkOutlineRegular size={14} />
        </button>
      </Tooltip>
      <Tooltip label={t('reply')} portal>
        <button
          type="button"
          className="rc-icon-btn"
          aria-label={t('reply')}
          disabled={busy || actionBusy}
          onClick={() => onStartReply(annotation)}
        >
          <IconBranchOutlineRegular size={14} />
        </button>
      </Tooltip>
      {pendingDeletion ? (
        <>
          <Tooltip label={t('keep')} portal>
            <button
              type="button"
              className="rc-icon-btn"
              aria-label={t('keep')}
              disabled={busy || actionBusy}
              onClick={async () => {
                setActionBusy(true)
                try { await onKeep(id, revision) } finally { setActionBusy(false) }
              }}
            >
              <IconCheckOutlineRegular size={14} />
            </button>
          </Tooltip>
          <Tooltip label={t('delete')} portal>
            <button
              type="button"
              className="rc-icon-btn rc-icon-danger"
              aria-label={t('delete')}
              disabled={busy || actionBusy}
              onClick={async () => {
                setActionBusy(true)
                try { await onDelete(id, revision) } finally { setActionBusy(false) }
              }}
            >
              <IconCloseOutlineRegular size={14} />
            </button>
          </Tooltip>
        </>
      ) : (
        <Tooltip label={t('delete')} portal>
          <button
            type="button"
            className="rc-icon-btn rc-icon-danger"
            aria-label={t('delete')}
            disabled={busy || actionBusy}
            onClick={async () => {
              setActionBusy(true)
              try { await onDelete(id, revision) } finally { setActionBusy(false) }
            }}
          >
            <IconTrashOutlineRegular size={14} />
          </button>
        </Tooltip>
      )}
    </div>
  )
}

export const ReaderFrame = memo(function ReaderFrame(props: ReaderFrameProps) {
  const {
    material, x, y, width, height, annotations,
    focusedAnnotationId, selectedIds, lineageActiveIds,
    sourceHighlightAnnotationId = null, pulsedAnnotationId = null,
    focusRequest, dim, front, selecting = false, busy = false, running = false,
    camera, viewportSize, isCameraMovingRef, onCameraMoveStartSubscribe, onCameraSettleSubscribe, readMaterial, readPdfAsset,
    onReplaceMaterial, onInteract, onStartMove, onStartResize, onStepWidth,
    onCreateAnchor, onFocusAnnotation, onSelectToggle, onHoverAnnotation,
    onStartReply, onSummonOne, onKeepAnnotation, onDeleteAnnotation,
    onCollapse, onGeometryChange, onPanToWorldRect, onToolbarState, t,
  } = props

  const [content, setContent] = useState<Content | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)
  const [reuploadBusy, setReuploadBusy] = useState(false)
  const [reuploadError, setReuploadError] = useState<unknown>(null)
  const [dragOver, setDragOver] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [collapseBusy, setCollapseBusy] = useState(false)

  const frameRef = useRef<HTMLElement>(null)
  const headerRef = useRef<HTMLElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [headerHeight, setHeaderHeight] = useState(42)
  const frameHeightRef = useRef<number | null>(null)
  const headerHeightRef = useRef(42)
  const bodyGeomRef = useRef<ReaderBodyGeometry | null>(null)

  const ownAnnotations = annotations

  const reportGeometry = useCallback((bodyGeom?: ReaderBodyGeometry | null) => {
    if (bodyGeom !== undefined) bodyGeomRef.current = bodyGeom
    const frameH = Math.max(200, Math.round(frameHeightRef.current ?? height))
    const hH = Math.round(headerHeightRef.current || headerHeight)
    const activeBody = bodyGeomRef.current
    const geom: MaterialAnchorGeometry = activeBody
      ? ({ ...activeBody, headerHeight: hH } as MaterialAnchorGeometry)
      : {
          kind: 'text',
          headerHeight: hH,
          surface: { x: 0, y: 0, width, height: Math.max(120, frameH - hH) },
          textLength: 1,
        }
    onGeometryChange(material.id, frameH, geom)
  }, [material.id, height, width, headerHeight, onGeometryChange])

  const reportGeometryRef = useRef(reportGeometry)
  reportGeometryRef.current = reportGeometry

  useLayoutEffect(() => {
    const frameEl = frameRef.current
    const headerEl = headerRef.current
    if (!frameEl || !headerEl || typeof ResizeObserver === 'undefined') return
    frameHeightRef.current = null
    const observer = new ResizeObserver((entries) => {
      let changed = false
      for (const entry of entries) {
        const blockSize = entry.borderBoxSize?.[0]?.blockSize
          ?? ((entry.target as HTMLElement).offsetHeight || entry.contentRect.height)
        if (entry.target === frameEl) {
          const nextFrame = Math.round(blockSize)
          if (nextFrame > 0 && nextFrame !== frameHeightRef.current) {
            frameHeightRef.current = nextFrame
            changed = true
          }
        } else if (entry.target === headerEl) {
          const nextHeader = Math.round(blockSize) || 42
          if (nextHeader !== headerHeightRef.current) {
            headerHeightRef.current = nextHeader
            setHeaderHeight(nextHeader)
            changed = true
          }
        }
      }
      if (changed) reportGeometryRef.current()
    })
    observer.observe(frameEl)
    observer.observe(headerEl)
    return () => observer.disconnect()
  }, [material.id])

  useEffect(() => {
    const lifetime = new AbortController()
    let url: string | undefined
    const cacheKey = `${material.id}:${material.bytes}:${material.name}:${material.mediaType}`
    if (reloadSeq > 0) {
      materialBytesCache.deleteByMaterialId(material.id)
      pdfBitmapCache.clearDoc(material.id)
    }
    const cachedBytes = reloadSeq === 0 && material.backupState !== 'missing' ? materialBytesCache.get(cacheKey) : undefined
    if (!cachedBytes) {
      setContent(null)
      bodyGeomRef.current = null
    }
    void (async () => {
      try {
        const bytes = cachedBytes ?? await readMaterial(material.id, lifetime.signal)
        if (lifetime.signal.aborted) return
        if (!cachedBytes) materialBytesCache.set(cacheKey, material.id, bytes)
        if (material.format === 'text' || material.format === 'markdown') {
          setContent({ kind: 'text', text: new TextDecoder().decode(bytes), bytes })
        } else if (material.format === 'pdf') {
          setContent({ kind: 'pdf', bytes })
        } else {
          const mime = material.format === 'image' ? rasterMime(bytes) : null
          url = URL.createObjectURL(new Blob([bytes], { type: mime ?? 'application/octet-stream' }))
          setContent({ kind: mime ? 'image' : 'unsupported', url })
        }
      } catch (error) {
        if (!lifetime.signal.aborted) {
          if (classifyWorkbenchError(error)?.code === 'material-source-missing') {
            setContent({ kind: 'missing' })
          } else {
            setContent({ kind: 'error' })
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
    if (material.backupState === 'missing' && content !== null && content.kind !== 'missing') {
      setReloadSeq((n) => n + 1)
    } else if (content?.kind === 'missing' && material.backupState !== undefined && material.backupState !== 'missing') {
      setReloadSeq((n) => n + 1)
    }
  }, [material.backupState, content?.kind])

  const submitCollapse = useCallback(async () => {
    if (collapseBusy || busy) return
    setCollapseBusy(true)
    try {
      await onCollapse(material.id)
    } finally {
      setCollapseBusy(false)
    }
  }, [collapseBusy, busy, material.id, onCollapse])

  const requestCollapse = useCallback(() => {
    void submitCollapse()
  }, [submitCollapse])

  const requestCollapseRef = useRef(requestCollapse)
  requestCollapseRef.current = requestCollapse

  const handleRequestCollapse = useCallback(() => requestCollapseRef.current(), [])

  const handleFocusOwnAnnotation = useCallback(
    (id: string) => onFocusAnnotation(material.id, id),
    [material.id, onFocusAnnotation],
  )

  const onToolbarStateRef = useRef(onToolbarState)
  onToolbarStateRef.current = onToolbarState

  const handleChildToolbarState = useCallback(
    (state: ReaderToolbarState | null) => onToolbarStateRef.current(material.id, state),
    [material.id],
  )

  useEffect(() => {
    if (content === null || content.kind === 'unsupported' || content.kind === 'error' || content.kind === 'missing'
      || (content.kind === 'text' && material.format !== 'markdown')) {
      onToolbarStateRef.current(material.id, {
        kind: 'basic',
        materialId: material.id,
        code: material.code,
        name: material.name,
        requestCollapse: () => requestCollapseRef.current(),
      })
    }
  }, [content, material.id, material.code, material.name, material.format])

  useEffect(() => () => onToolbarStateRef.current(material.id, null), [material.id])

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

  const contentBytes = content && 'bytes' in content ? content.bytes : null
  const handleDownloadOriginal = useCallback(() => {
    if (!contentBytes) return
    const mime = material.mediaType || (material.format === 'pdf' ? 'application/pdf' : 'text/plain;charset=utf-8')
    const blobUrl = URL.createObjectURL(new Blob([contentBytes], { type: mime }))
    const doc = frameRef.current?.ownerDocument ?? document
    const link = doc.createElement('a')
    link.href = blobUrl
    link.download = material.name
    link.style.display = 'none'
    doc.body?.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1000)
  }, [contentBytes, material.mediaType, material.format, material.name])

  const effectiveLineageIds = useMemo(() => {
    if (!sourceHighlightAnnotationId) return lineageActiveIds
    const next = new Set(lineageActiveIds)
    next.add(sourceHighlightAnnotationId)
    return next
  }, [lineageActiveIds, sourceHighlightAnnotationId])

  const readerHighlighted = (effectiveLineageIds !== null && ownAnnotations.some((item) => effectiveLineageIds.has(item.id)))
    || sourceHighlightAnnotationId !== null
  const readerSourceHighlight = sourceHighlightAnnotationId !== null
  const pulsedAnn = pulsedAnnotationId ? ownAnnotations.find((item) => item.id === pulsedAnnotationId) : undefined
  const hasRichViewer = content?.kind === 'text' || content?.kind === 'pdf' || content?.kind === 'image'
  const readerSourcePulse = pulsedAnnotationId !== null && (
    !hasRichViewer || pulsedAnn?.anchor?.kind === 'article' || !pulsedAnn
  )

  return (
    <section
      ref={frameRef}
      className="rc-reader-frame"
      data-material-id={material.id}
      data-material-code={material.code}
      data-dim={dim && !readerHighlighted ? 'true' : undefined}
      data-front={front || undefined}
      data-missing={content?.kind === 'missing' || undefined}
      data-lineage-active={readerHighlighted ? 'true' : undefined}
      data-source-highlight={readerSourceHighlight || undefined}
      data-source-pulse={readerSourcePulse || undefined}
      style={{ left: x, top: y, width }}
      aria-label={material.name}
      onPointerDown={(event) => {
        const clickingHighlight = Boolean((event.target as HTMLElement).closest('.rc-highlight-rect, .rc-anchor-chip, .rc-text-mark, .rc-inplace-actions'))
        onInteract?.(material.id, !clickingHighlight)
      }}
    >
      <header
        ref={headerRef}
        className="rc-reader-header"
        onPointerDown={(event) => {
          if (event.button !== 0 || selecting || event.shiftKey) return
          if ((event.target as HTMLElement).closest('button, a, input, textarea')) return
          onStartMove(material.id, event)
        }}
      >
        <div className="rc-reader-identity">
          <IconDragHandleOutlineRegular size={13} className="rc-reader-grip" />
          <span className="rc-code-pill rc-code-pill-material">{material.code}</span>
          <FileTypeIcon path={material.name} size={15} />
          <span className="rc-reader-title" title={material.name}>{material.name}</span>
          <span className="rc-muted rc-reader-size">{fileSizeText(material.bytes)}</span>
          {content?.kind === 'missing' && (
            <span className="rc-missing-badge">{t('materialMissingBadge')}</span>
          )}
        </div>
        <div className="rc-reader-actions" onPointerDown={(e) => e.stopPropagation()}>
          <Tooltip label={t('narrowerReader')} portal>
            <button
              type="button"
              className="rc-icon-btn"
              aria-label={t('narrowerReader')}
              disabled={width <= READER_MIN_SIZE.width}
              onClick={() => onStepWidth(material.id, -100)}
            >
              <NarrowWidthIcon />
            </button>
          </Tooltip>
          <Tooltip label={t('widerReader')} portal>
            <button
              type="button"
              className="rc-icon-btn"
              aria-label={t('widerReader')}
              disabled={width >= READER_MAX_SIZE.width}
              onClick={() => onStepWidth(material.id, 100)}
            >
              <WiderWidthIcon />
            </button>
          </Tooltip>
          {(content?.url || content?.kind === 'pdf' || content?.kind === 'text') && (
            <Tooltip label={t('downloadOriginal')} portal>
              {content.url ? (
                <a className="rc-icon-btn" href={content.url} download={material.name} aria-label={t('downloadOriginal')}>
                  <IconDownloadOutlineRegular size={14} />
                </a>
              ) : (
                <button
                  type="button"
                  className="rc-icon-btn"
                  aria-label={t('downloadOriginal')}
                  onClick={handleDownloadOriginal}
                >
                  <IconDownloadOutlineRegular size={14} />
                </button>
              )}
            </Tooltip>
          )}
          <Tooltip label={t('collapseMaterial')} portal>
            <button
              type="button"
              className="rc-icon-btn"
              aria-label={t('collapseMaterial')}
              disabled={collapseBusy || busy}
              onClick={() => void submitCollapse()}
            >
              <IconChevronUpOutlineRegular size={14} />
            </button>
          </Tooltip>
        </div>
      </header>

      <div className="rc-reader-body" ref={bodyRef}>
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
            readerX={x}
            readerY={y}
            headerHeight={headerHeight}
            bodyRef={bodyRef}
            annotations={ownAnnotations}
            focusedAnnotationId={focusedAnnotationId}
            selectedIds={selectedIds}
            lineageActiveIds={effectiveLineageIds}
            pulsedAnnotationId={pulsedAnnotationId}
            focusRequest={focusRequest}
            selecting={selecting}
            busy={busy}
            running={running}
            onCreateAnchor={onCreateAnchor}
            onFocusAnnotation={handleFocusOwnAnnotation}
            onSelectToggle={onSelectToggle}
            onHoverAnnotation={onHoverAnnotation}
            onStartReply={onStartReply}
            onSummonOne={onSummonOne}
            onKeepAnnotation={onKeepAnnotation}
            onDeleteAnnotation={onDeleteAnnotation}
            onReportBodyGeometry={reportGeometry}
            onPanToWorldRect={onPanToWorldRect}
            onToolbarState={handleChildToolbarState}
            requestCollapse={handleRequestCollapse}
            t={t}
          />
        )}
        {content?.kind === 'pdf' && (
          <PdfViewer
            material={material}
            bytes={content.bytes}
            readerX={x}
            readerY={y}
            readerWidth={width}
            headerHeight={headerHeight}
            camera={camera}
            viewportSize={viewportSize}
            isCameraMovingRef={isCameraMovingRef}
            onCameraMoveStartSubscribe={onCameraMoveStartSubscribe}
            onCameraSettleSubscribe={onCameraSettleSubscribe}
            annotations={ownAnnotations}
            focusedAnnotationId={focusedAnnotationId}
            selectedIds={selectedIds}
            lineageActiveIds={effectiveLineageIds}
            pulsedAnnotationId={pulsedAnnotationId}
            focusRequest={focusRequest}
            selecting={selecting}
            busy={busy}
            running={running}
            readPdfAsset={readPdfAsset}
            onCreateAnchor={onCreateAnchor}
            onFocusAnnotation={handleFocusOwnAnnotation}
            onSelectToggle={onSelectToggle}
            onHoverAnnotation={onHoverAnnotation}
            onStartReply={onStartReply}
            onSummonOne={onSummonOne}
            onKeepAnnotation={onKeepAnnotation}
            onDeleteAnnotation={onDeleteAnnotation}
            onReportBodyGeometry={reportGeometry}
            onPanToWorldRect={onPanToWorldRect}
            onToolbarState={handleChildToolbarState}
            requestCollapse={handleRequestCollapse}
            t={t}
          />
        )}
        {content?.kind === 'image' && (
          <ImageViewer
            material={material}
            url={content.url}
            readerX={x}
            readerY={y}
            headerHeight={headerHeight}
            bodyRef={bodyRef}
            annotations={ownAnnotations}
            focusedAnnotationId={focusedAnnotationId}
            selectedIds={selectedIds}
            lineageActiveIds={effectiveLineageIds}
            pulsedAnnotationId={pulsedAnnotationId}
            focusRequest={focusRequest}
            selecting={selecting}
            busy={busy}
            running={running}
            onCreateAnchor={onCreateAnchor}
            onFocusAnnotation={handleFocusOwnAnnotation}
            onSelectToggle={onSelectToggle}
            onHoverAnnotation={onHoverAnnotation}
            onStartReply={onStartReply}
            onSummonOne={onSummonOne}
            onKeepAnnotation={onKeepAnnotation}
            onDeleteAnnotation={onDeleteAnnotation}
            onReportBodyGeometry={reportGeometry}
            onPanToWorldRect={onPanToWorldRect}
            onToolbarState={handleChildToolbarState}
            requestCollapse={handleRequestCollapse}
            t={t}
          />
        )}
      </div>

      <div
        className="rc-reader-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label={t('resizeReader')}
        onPointerDown={(event) => {
          if (event.button !== 0) return
          event.stopPropagation()
          onStartResize(material.id, event)
        }}
      />
    </section>
  )
})

interface RenderedMarkOverlay {
  readonly annotation: Annotation
  readonly rects: readonly { readonly x: number; readonly y: number; readonly width: number; readonly height: number }[]
}

export interface RenderedMarkdownNodeLike {
  readonly nodeType: number
  readonly nodeName?: string
  readonly data?: string
  readonly textContent?: string | null
  readonly childNodes?: ArrayLike<RenderedMarkdownNodeLike>
  readonly classList?: { contains(token: string): boolean }
  readonly getAttribute?: (name: string) => string | null
  readonly querySelector?: (selector: string) => { readonly textContent?: string | null } | null
  readonly getClientRects?: () => ArrayLike<{ readonly left: number; readonly top: number; readonly width: number; readonly height: number }>
}

export type RenderedMarkdownSegment =
  | { readonly kind: 'text'; readonly node: RenderedMarkdownNodeLike; readonly start: number; readonly end: number }
  | { readonly kind: 'element'; readonly element: RenderedMarkdownNodeLike; readonly start: number; readonly end: number }

function findTexAnnotation(node: RenderedMarkdownNodeLike): string | null {
  if (typeof node.querySelector === 'function') {
    const found = node.querySelector('annotation[encoding="application/x-tex"]')
    if (found && typeof found.textContent === 'string') return found.textContent
  }
  const children = node.childNodes
  if (!children) return null
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    if (!child || child.nodeType !== 1) continue
    if (
      child.nodeName?.toLowerCase() === 'annotation'
      && child.getAttribute?.('encoding') === 'application/x-tex'
    ) {
      return child.textContent ?? ''
    }
    const nested = findTexAnnotation(child)
    if (nested !== null) return nested
  }
  return null
}

/** Project rendered Markdown DOM (including KaTeX math) into TeX-delimited text and range-mappable segments. */
export function collectRenderedMarkdownSegments(
  root: RenderedMarkdownNodeLike,
): { readonly full: string; readonly segments: readonly RenderedMarkdownSegment[] } {
  const segments: RenderedMarkdownSegment[] = []
  let full = ''

  const visit = (node: RenderedMarkdownNodeLike) => {
    if (node.nodeType === 3) {
      const data = node.data ?? ''
      if (!data) return
      const start = full.length
      full += data
      segments.push({ kind: 'text', node, start, end: full.length })
      return
    }
    if (node.nodeType === 1) {
      if (node.nodeName?.toUpperCase() === 'BR') {
        if (full && !/\s$/.test(full)) full += '\n'
        return
      }
      const isDisplayKatex = node.classList?.contains('katex-display') === true
      const isInlineKatex = !isDisplayKatex && node.classList?.contains('katex') === true
      if (isDisplayKatex || isInlineKatex) {
        const tex = findTexAnnotation(node)
        if (tex !== null) {
          const wrapped = isDisplayKatex ? `$$${tex}$$` : `$${tex}$`
          const start = full.length
          full += wrapped
          segments.push({ kind: 'element', element: node, start, end: full.length })
          return
        }
      }
      if (node.classList?.contains('katex-html') === true) return
    }
    const children = node.childNodes
    if (!children) return
    for (let i = 0; i < children.length; i++) {
      const child = children[i]
      if (child) visit(child)
    }
  }

  visit(root)
  return { full, segments }
}

function normalizeMathDelimitersForSearch(quote: string): string | null {
  const normalized = quote
    .replace(/\\\[([\s\S]+?)\\\]/g, (_, body: string) => `$$${body}$$`)
    .replace(/\\\(([\s\S]+?)\\\)/g, (_, body: string) => `$${body}$`)
  return normalized !== quote ? normalized : null
}

function enclosingKatexRoot(node: Node, root: HTMLElement): HTMLElement | null {
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement
  if (!el || !root.contains(el)) return null
  const display = el.closest('.katex-display') as HTMLElement | null
  if (display && root.contains(display)) return display
  const inline = el.closest('.katex') as HTMLElement | null
  if (inline && root.contains(inline)) return inline
  return null
}

function findRenderedTextRects(
  root: HTMLElement,
  surface: HTMLElement,
  sourceText: string,
  highlights: readonly (Annotation & { anchor: Extract<Anchor, { kind: 'text' }> })[],
): { readonly matched: RenderedMarkOverlay[]; readonly unmatchedIds: ReadonlySet<string> } {
  const unmatchedIds = new Set<string>()
  const matched: RenderedMarkOverlay[] = []
  if (highlights.length === 0) return { matched, unmatchedIds }

  const surfaceRect = surface.getBoundingClientRect()
  if (surfaceRect.width <= 0 || surfaceRect.height <= 0) {
    for (const h of highlights) unmatchedIds.add(h.id)
    return { matched, unmatchedIds }
  }
  const scaleX = surfaceRect.width / Math.max(1, surface.offsetWidth)
  const scaleY = surfaceRect.height / Math.max(1, surface.offsetHeight)

  const { full, segments } = collectRenderedMarkdownSegments(root)

  const range = root.ownerDocument.createRange()
  const totalLen = Math.max(1, sourceText.length)
  for (const annotation of highlights) {
    const { start, end, quote } = annotation.anchor
    const trimmed = quote.trim()
    if (!trimmed) {
      unmatchedIds.add(annotation.id)
      continue
    }
    const matchOptions = {
      approxRatio: start / totalLen,
      contextBefore: sourceText.slice(Math.max(0, start - 64), start),
      contextAfter: sourceText.slice(end, end + 64),
    }
    let needle = trimmed
    let idx = findTextAnchorMatch(full, needle, matchOptions)
    if (idx === null || idx < 0) {
      const normalized = normalizeMathDelimitersForSearch(trimmed)
      if (normalized) {
        needle = normalized
        idx = findTextAnchorMatch(full, needle, matchOptions)
      }
    }
    if (idx === null || idx < 0) {
      unmatchedIds.add(annotation.id)
      continue
    }
    const matchStart = idx
    const matchEnd = idx + needle.length
    const rawRects: { readonly left: number; readonly top: number; readonly width: number; readonly height: number }[] = []
    let textRunStart: Extract<RenderedMarkdownSegment, { kind: 'text' }> | null = null
    let textRunEnd: Extract<RenderedMarkdownSegment, { kind: 'text' }> | null = null

    const flushTextRun = () => {
      if (!textRunStart || !textRunEnd) return
      const startOffset = Math.max(0, matchStart - textRunStart.start)
      const endOffset = Math.min(textRunEnd.end - textRunEnd.start, matchEnd - textRunEnd.start)
      if (endOffset > 0) {
        range.setStart(textRunStart.node as unknown as Text, startOffset)
        range.setEnd(textRunEnd.node as unknown as Text, endOffset)
        for (const r of Array.from(range.getClientRects())) rawRects.push(r)
      }
      textRunStart = null
      textRunEnd = null
    }

    try {
      for (const seg of segments) {
        if (seg.end <= matchStart) continue
        if (seg.start >= matchEnd) break
        if (seg.kind === 'text') {
          if (!textRunStart) textRunStart = seg
          textRunEnd = seg
        } else {
          flushTextRun()
          const clientRects = seg.element.getClientRects?.()
          if (clientRects) {
            for (let i = 0; i < clientRects.length; i++) {
              const r = clientRects[i]
              if (r) rawRects.push(r)
            }
          }
        }
      }
      flushTextRun()
      const rects = rawRects.map((r) => ({
        x: (r.left - surfaceRect.left) / scaleX,
        y: (r.top - surfaceRect.top) / scaleY,
        width: r.width / scaleX,
        height: r.height / scaleY,
      })).filter((r) => r.width > 0.5 && r.height > 0.5)
      if (rects.length > 0) {
        matched.push({ annotation, rects })
      } else {
        unmatchedIds.add(annotation.id)
      }
    } catch {
      unmatchedIds.add(annotation.id)
    }
  }
  return { matched, unmatchedIds }
}

const RenderedMarkdownContent = memo(function RenderedMarkdownContent({
  text,
  labels,
  contentRef,
}: {
  readonly text: string
  readonly labels: ReturnType<typeof markdownLabels>
  readonly contentRef: RefObject<HTMLDivElement | null>
}) {
  return (
    <div className="rc-markdown-surface-content" ref={contentRef}>
      <MarkdownText
        text={text}
        labels={labels}
        variant="body"
        omitHtml
      />
    </div>
  )
})

const TextAndMarkdownViewer = memo(function TextAndMarkdownViewer({
  material, text, readerX, readerY, headerHeight, bodyRef, annotations,
  focusedAnnotationId, selectedIds, lineageActiveIds, pulsedAnnotationId, focusRequest,
  selecting, busy, running,
  onCreateAnchor, onFocusAnnotation, onSelectToggle, onHoverAnnotation,
  onStartReply, onSummonOne, onKeepAnnotation, onDeleteAnnotation,
  onReportBodyGeometry, onPanToWorldRect, onToolbarState, requestCollapse, t,
}: {
  material: MaterialSummary
  text: string
  readerX: number
  readerY: number
  headerHeight: number
  bodyRef: RefObject<HTMLDivElement | null>
  annotations: readonly Annotation[]
  focusedAnnotationId: string | null
  selectedIds: ReadonlySet<string>
  lineageActiveIds: ReadonlySet<string> | null
  pulsedAnnotationId: string | null
  focusRequest: ReaderFocusRequest | null
  selecting: boolean
  busy: boolean
  running: boolean
  onCreateAnchor(anchor: Anchor): void
  onFocusAnnotation(id: string): void
  onSelectToggle(id: string): void
  onHoverAnnotation(id: string | null): void
  onStartReply(annotation: Annotation): void
  onSummonOne(id: string): void
  onKeepAnnotation(id: string, revision: number): Promise<void>
  onDeleteAnnotation(id: string, revision: number): Promise<void>
  onReportBodyGeometry(geom: ReaderBodyGeometry): void
  onPanToWorldRect(worldBox: Box, alignTop?: boolean): void
  onToolbarState(state: ReaderToolbarState | null): void
  requestCollapse(): void
  t: Translate
}) {
  const isMarkdown = material.format === 'markdown'
  const [mode, setMode] = useState<'rendered' | 'source'>(isMarkdown ? 'rendered' : 'source')
  const [showSourceNotice, setShowSourceNotice] = useState(false)
  const [renderedRectsById, setRenderedRectsById] = useState<ReadonlyMap<string, readonly RectBox[]>>(() => new Map())
  const [unmatchedIds, setUnmatchedIds] = useState<ReadonlySet<string>>(() => new Set())
  const hostRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const renderedContentRef = useRef<HTMLDivElement>(null)
  const sourceRef = useRef<HTMLPreElement>(null)
  const markRefs = useRef(new Map<string, HTMLElement>())
  const activeContainer = mode === 'source' ? sourceRef : containerRef
  const selectionFab = useSelection(activeContainer, hostRef, true)
  const selectionFabRef = useCounterScaleRef<HTMLButtonElement>()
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
  const textHighlightsRef = useRef(textHighlights)
  textHighlightsRef.current = textHighlights
  const textHighlightKey = useMemo(
    () => textHighlights.map((h) => `${h.id}:${h.anchor.start}:${h.anchor.end}:${h.anchor.quote}`).join('\0'),
    [textHighlights],
  )

  const sections = useMemo(() => {
    if (mode !== 'source') return []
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
  }, [mode, textHighlights, text.length])

  useLayoutEffect(() => {
    if (mode !== 'rendered') {
      setRenderedRectsById((prev) => (prev.size === 0 ? prev : new Map()))
      setUnmatchedIds((prev) => (prev.size === 0 ? prev : new Set()))
      return
    }
    const mdRoot = renderedContentRef.current
    const surface = containerRef.current
    if (!mdRoot || !surface) return
    const result = findRenderedTextRects(mdRoot, surface, text, textHighlightsRef.current)
    const nextMap = new Map<string, readonly RectBox[]>()
    for (const item of result.matched) nextMap.set(item.annotation.id, item.rects)
    setRenderedRectsById(nextMap)
    setUnmatchedIds(result.unmatchedIds)
  }, [mode, text, textHighlightKey])

  const renderedOverlays = useMemo(() => {
    const out: RenderedMarkOverlay[] = []
    for (const annotation of textHighlights) {
      const rects = renderedRectsById.get(annotation.id)
      if (rects && rects.length > 0) out.push({ annotation, rects })
    }
    return out
  }, [textHighlights, renderedRectsById])
  const renderedOverlaysRef = useRef(renderedOverlays)
  renderedOverlaysRef.current = renderedOverlays

  const reportGeometryRef = useRef(onReportBodyGeometry)
  reportGeometryRef.current = onReportBodyGeometry

  useLayoutEffect(() => {
    const bodyEl = bodyRef.current
    const surfaceEl = mode === 'source' ? sourceRef.current : containerRef.current
    if (!bodyEl || !surfaceEl) return
    const surfaceBox = elementRelativeBox(surfaceEl, bodyEl) ?? { x: 0, y: 0, width: surfaceEl.offsetWidth, height: surfaceEl.offsetHeight }
    const markBoxes = new Map<string, RectBox>()
    if (mode === 'source') {
      for (const [id, el] of markRefs.current.entries()) {
        const box = elementRelativeBox(el, bodyEl)
        if (box) markBoxes.set(id, box)
      }
    } else {
      for (const item of renderedOverlaysRef.current) {
        const r = item.rects[0]
        if (r) {
          markBoxes.set(item.annotation.id, {
            x: surfaceBox.x + r.x,
            y: surfaceBox.y + r.y,
            width: r.width,
            height: r.height,
          })
        }
      }
    }
    reportGeometryRef.current({
      kind: 'text',
      surface: surfaceBox,
      textLength: Math.max(1, text.length),
      markBoxes,
    })
  }, [mode, text, textHighlightKey, renderedRectsById, bodyRef])

  const handledFocusKeyRef = useRef<number | null>(null)
  const panRef = useRef(onPanToWorldRect)
  panRef.current = onPanToWorldRect

  useEffect(() => {
    if (!focusRequest || focusRequest.annotation?.anchor?.kind !== 'text') return
    if (handledFocusKeyRef.current === focusRequest.key) return
    const targetId = focusRequest.annotation.id
    if (!textHighlights.some((h) => h.id === targetId)) return
    handledFocusKeyRef.current = focusRequest.key
    if (mode === 'rendered' && unmatchedIds.has(targetId)) {
      setMode('source')
      return
    }
    const bodyEl = bodyRef.current
    if (!bodyEl) return
    if (mode === 'source') {
      const el = markRefs.current.get(targetId)
      const rel = el ? elementRelativeBox(el, bodyEl) : null
      if (rel) {
        panRef.current({ x: readerX + rel.x, y: readerY + headerHeight + rel.y, width: rel.width, height: rel.height })
      }
    } else {
      const overlay = renderedOverlays.find((o) => o.annotation.id === targetId)
      const surface = containerRef.current
      const surfaceRel = surface ? elementRelativeBox(surface, bodyEl) : null
      const r = overlay?.rects[0]
      if (r && surfaceRel) {
        panRef.current({
          x: readerX + surfaceRel.x + r.x,
          y: readerY + headerHeight + surfaceRel.y + r.y,
          width: r.width,
          height: r.height,
        })
      }
    }
  }, [focusRequest, textHighlights, mode, unmatchedIds, renderedOverlays, bodyRef, readerX, readerY, headerHeight])

  useLayoutEffect(() => {
    if (mode !== 'source' || !focusRequest?.annotation || focusRequest.annotation.anchor?.kind !== 'text') return
    const bodyEl = bodyRef.current
    const el = markRefs.current.get(focusRequest.annotation.id)
    if (!bodyEl || !el) return
    const rel = elementRelativeBox(el, bodyEl)
    if (rel) {
      panRef.current({ x: readerX + rel.x, y: readerY + headerHeight + rel.y, width: rel.width, height: rel.height })
    }
  }, [mode, focusRequest?.key])

  function captureHighlight() {
    setShowSourceNotice(false)
    if (mode === 'source') {
      const root = sourceRef.current
      const range = selectedRange(root)
      if (!root || !range) return
      const prefix = root.ownerDocument.createRange()
      prefix.selectNodeContents(root)
      prefix.setEnd(range.startContainer, range.startOffset)
      const start = prefix.toString().length
      const end = boundedEnd(text, start, start + range.toString().length, MAX_QUOTE)
      const quote = text.slice(start, end)
      if (!quote.trim()) return
      root.ownerDocument.getSelection()?.removeAllRanges()
      onCreateAnchor({ kind: 'text', materialId: material.id, start, end, quote })
      return
    }

    const root = renderedContentRef.current ?? containerRef.current
    const range = selectedRange(root)
    if (!root || !range) return
    const snapped = range.cloneRange()
    const startKatex = enclosingKatexRoot(snapped.startContainer, root)
    if (startKatex) snapped.setStartBefore(startKatex)
    const endKatex = enclosingKatexRoot(snapped.endContainer, root)
    if (endKatex) snapped.setEndAfter(endKatex)
    const raw = collectRenderedMarkdownSegments(snapped.cloneContents()).full
    const trimmed = raw.trim()
    if (!trimmed) return
    const prefix = root.ownerDocument.createRange()
    prefix.selectNodeContents(root)
    prefix.setEnd(snapped.startContainer, snapped.startOffset)
    const prefixText = collectRenderedMarkdownSegments(prefix.cloneContents()).full
    const suffix = root.ownerDocument.createRange()
    suffix.selectNodeContents(root)
    suffix.setStart(snapped.endContainer, snapped.endOffset)
    const suffixText = collectRenderedMarkdownSegments(suffix.cloneContents()).full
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
      onCreateAnchor({ kind: 'text', materialId: material.id, start: first, end, quote })
      return
    }
    root.ownerDocument.getSelection()?.removeAllRanges()
    setMode('source')
    setShowSourceNotice(true)
  }

  const captureHighlightRef = useRef(captureHighlight)
  captureHighlightRef.current = captureHighlight

  const requestCollapseRef = useRef(requestCollapse)
  requestCollapseRef.current = requestCollapse

  const onToolbarStateRef = useRef(onToolbarState)
  onToolbarStateRef.current = onToolbarState

  useEffect(() => {
    if (!isMarkdown) return
    onToolbarStateRef.current({
      kind: 'markdown',
      materialId: material.id,
      code: material.code,
      name: material.name,
      mode,
      setMode,
      requestCollapse: () => requestCollapseRef.current(),
    })
  }, [isMarkdown, material.id, material.code, material.name, mode])

  const fallbackChips = useMemo(
    () => textHighlights.filter((item) => unmatchedIds.has(item.id)),
    [textHighlights, unmatchedIds],
  )

  const focusedTextAnn = useMemo(
    () => textHighlights.find((h) => h.id === focusedAnnotationId && isInPlaceAnchorAnnotation(h)) ?? null,
    [textHighlights, focusedAnnotationId],
  )

  const [sourceMicroPos, setSourceMicroPos] = useState<{ readonly left: number; readonly top: number } | null>(null)
  useLayoutEffect(() => {
    if (mode !== 'source' || !focusedTextAnn || !hostRef.current) {
      setSourceMicroPos(null)
      return
    }
    const el = markRefs.current.get(focusedTextAnn.id)
    const rel = el ? elementRelativeBox(el, hostRef.current) : null
    setSourceMicroPos(rel ? { left: Math.max(4, rel.x), top: Math.max(4, rel.y - 34) } : null)
  }, [mode, focusedTextAnn, sections])

  const handleMarkClick = (event: React.MouseEvent, id: string) => {
    event.stopPropagation()
    if (selecting || event.shiftKey) onSelectToggle(id)
    else onFocusAnnotation(id)
  }

  return (
    <div className="rc-text-reader" ref={hostRef}>
      {showSourceNotice && <p className="rc-inline-notice" role="status">{t('highlightNotFoundInSource')}</p>}
      {selectionFab && (
        <button
          ref={selectionFabRef}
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
          {fallbackChips.length > 0 && (
            <div className="rc-inline-anchor-strip">
              {fallbackChips.map((item) => {
                const snippet = item.anchor.quote.trim().slice(0, 48)
                const jumpTarget = snippet ? `${item.code} · "${snippet}"` : item.code
                return (
                  <button
                    key={item.id}
                    type="button"
                    className="rc-anchor-chip"
                    data-author={item.author}
                    title={t('jumpTo', { target: jumpTarget })}
                    data-active={item.id === focusedAnnotationId || selectedIds.has(item.id) || lineageActiveIds?.has(item.id) || undefined}
                    data-pulse={item.id === pulsedAnnotationId || undefined}
                    onMouseEnter={() => onHoverAnnotation(item.id)}
                    onMouseLeave={() => onHoverAnnotation(null)}
                    onClick={(e) => handleMarkClick(e, item.id)}
                  >
                    {item.code}
                  </button>
                )
              })}
            </div>
          )}
          <div className="rc-highlights-overlay">
            {renderedOverlays.map(({ annotation, rects }) => {
              const { id, code, author, pendingDeletion } = annotation
              const isFocused = id === focusedAnnotationId
              const isSelected = selectedIds.has(id)
              const isLineage = lineageActiveIds !== null && lineageActiveIds.has(id)
              const isPulsed = id === pulsedAnnotationId
              const inPlace = isInPlaceAnchorAnnotation(annotation)
              const first = rects[0]
              return (
                <div key={id} className="rc-rendered-mark-group">
                  {rects.map((r, idx) => (
                    <button
                      key={idx}
                      type="button"
                      className="rc-highlight-rect"
                      style={{ left: r.x, top: r.y, width: r.width, height: r.height }}
                      data-author={author}
                      data-focused={isFocused || undefined}
                      data-selected={isSelected || undefined}
                      data-lineage={isLineage || undefined}
                      data-pulse={isPulsed || undefined}
                      data-pending-deletion={pendingDeletion || undefined}
                      aria-label={`${code}${annotation.text ? `: ${annotation.text}` : ''}`}
                      onMouseEnter={() => onHoverAnnotation(id)}
                      onMouseLeave={() => onHoverAnnotation(null)}
                      onClick={(e) => handleMarkClick(e, id)}
                    />
                  ))}
                  {inPlace && first && (
                    <span
                      className="rc-inplace-badge"
                      style={{ left: first.x, top: first.y }}
                      data-author={author}
                      data-focused={isFocused || undefined}
                      data-selected={isSelected || undefined}
                      data-pending-deletion={pendingDeletion || undefined}
                    >
                      {code}
                    </span>
                  )}
                  {inPlace && isFocused && first && (
                    <InPlaceMicroBar
                      annotation={annotation}
                      style={{ left: Math.max(4, first.x), top: Math.max(4, first.y - 34) }}
                      busy={busy}
                      running={running}
                      onSummonOne={onSummonOne}
                      onStartReply={onStartReply}
                      onKeep={onKeepAnnotation}
                      onDelete={onDeleteAnnotation}
                      t={t}
                    />
                  )}
                </div>
              )
            })}
          </div>
          <RenderedMarkdownContent text={text} labels={mdLabels} contentRef={renderedContentRef} />
        </div>
      ) : (
        <pre className="rc-source-text" tabIndex={0} ref={sourceRef}>
          {sections.map(({ start, end, covering }) => {
            const segment = text.slice(start, end)
            if (covering.length === 0) return segment
            const primary = covering.find((c) => c.id === focusedAnnotationId) ?? covering[0]
            const isStart = start === primary.anchor.start
            const isFocused = covering.some((c) => c.id === focusedAnnotationId)
            const isSelected = covering.some((c) => selectedIds.has(c.id))
            const isLineage = lineageActiveIds !== null && covering.some((c) => lineageActiveIds.has(c.id))
            const isPulsed = pulsedAnnotationId !== null && covering.some((c) => c.id === pulsedAnnotationId)
            const pendingDel = covering.some((c) => c.pendingDeletion)
            const hasUser = covering.some((c) => c.author === 'user')
            const hasModel = covering.some((c) => c.author === 'model')
            const inPlace = isStart && isInPlaceAnchorAnnotation(primary)
            return (
              <mark
                key={start}
                className="rc-text-mark"
                data-author={primary.author}
                data-author-mixed={(hasUser && hasModel) || undefined}
                data-focused={isFocused || undefined}
                data-selected={isSelected || undefined}
                data-lineage={isLineage || undefined}
                data-pulse={isPulsed || undefined}
                data-pending-deletion={pendingDel || undefined}
                ref={(el) => {
                  if (el && isStart) markRefs.current.set(primary.id, el)
                  else if (isStart) markRefs.current.delete(primary.id)
                }}
                title={covering.map((c) => `${c.code}${c.text ? `: ${c.text}` : ''}`).join(' · ')}
                onMouseEnter={() => onHoverAnnotation(primary.id)}
                onMouseLeave={() => onHoverAnnotation(null)}
                onClick={(event) => handleMarkClick(event, primary.id)}
              >
                {inPlace && (
                  <span
                    className="rc-inplace-inline-badge"
                    data-author={primary.author}
                    data-focused={isFocused || undefined}
                    data-selected={isSelected || undefined}
                  >
                    {primary.code}
                  </span>
                )}
                {segment}
              </mark>
            )
          })}
        </pre>
      )}
      {mode === 'source' && focusedTextAnn && sourceMicroPos && (
        <InPlaceMicroBar
          annotation={focusedTextAnn}
          style={sourceMicroPos}
          busy={busy}
          running={running}
          onSummonOne={onSummonOne}
          onStartReply={onStartReply}
          onKeep={onKeepAnnotation}
          onDelete={onDeleteAnnotation}
          t={t}
        />
      )}
    </div>
  )
})

type PdfDocState = {
  readonly document: PDFDocumentProxy
  readonly pdfjs: PdfJsModule
  readonly pageSizes: readonly { width: number; height: number }[]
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

const PdfViewer = memo(function PdfViewer({
  material, bytes, readerX, readerY, readerWidth, headerHeight, camera, viewportSize,
  isCameraMovingRef, onCameraMoveStartSubscribe, onCameraSettleSubscribe,
  annotations, focusedAnnotationId, selectedIds, lineageActiveIds, pulsedAnnotationId, focusRequest,
  selecting, busy, running, readPdfAsset,
  onCreateAnchor, onFocusAnnotation, onSelectToggle, onHoverAnnotation,
  onStartReply, onSummonOne, onKeepAnnotation, onDeleteAnnotation,
  onReportBodyGeometry, onPanToWorldRect, onToolbarState, requestCollapse, t,
}: {
  material: MaterialSummary
  bytes: Uint8Array<ArrayBuffer>
  readerX: number
  readerY: number
  readerWidth: number
  headerHeight: number
  camera: Camera | null
  viewportSize: { readonly width: number; readonly height: number } | null
  isCameraMovingRef?: RefObject<boolean>
  onCameraMoveStartSubscribe?: (listener: () => void) => () => void
  onCameraSettleSubscribe?: (listener: () => void) => () => void
  annotations: readonly Annotation[]
  focusedAnnotationId: string | null
  selectedIds: ReadonlySet<string>
  lineageActiveIds: ReadonlySet<string> | null
  pulsedAnnotationId: string | null
  focusRequest: ReaderFocusRequest | null
  selecting: boolean
  busy: boolean
  running: boolean
  readPdfAsset: WorkbenchApi['readPdfAsset']
  onCreateAnchor(anchor: Anchor): void
  onFocusAnnotation(id: string): void
  onSelectToggle(id: string): void
  onHoverAnnotation(id: string | null): void
  onStartReply(annotation: Annotation): void
  onSummonOne(id: string): void
  onKeepAnnotation(id: string, revision: number): Promise<void>
  onDeleteAnnotation(id: string, revision: number): Promise<void>
  onReportBodyGeometry(geom: ReaderBodyGeometry): void
  onPanToWorldRect(worldBox: Box, alignTop?: boolean): void
  onToolbarState(state: ReaderToolbarState | null): void
  requestCollapse(): void
  t: Translate
}) {
  const activeCamera = camera ?? DEFAULT_CAMERA
  const activeViewport = viewportSize ?? EMPTY_VIEWPORT
  const readerPosRef = useRef({ x: readerX, y: readerY, headerHeight })
  readerPosRef.current = { x: readerX, y: readerY, headerHeight }

  const [pdf, setPdf] = useState<PdfDocState | 'error' | null>(null)
  const pdfRef = useRef<PdfDocState | 'error' | null>(null)
  pdfRef.current = pdf
  const renderZoom = effectivePdfRenderZoom(activeCamera.zoom)
  const [regionMode, setRegionMode] = useState(false)
  const [currentPage, setCurrentPage] = useState(1)
  const [outline, setOutline] = useState<readonly FlatOutlineItem[]>([])
  const [outlineOpen, setOutlineOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchMatches, setSearchMatches] = useState<readonly PdfSearchMatch[]>([])
  const [activeMatchIdx, setActiveMatchIdx] = useState(0)
  const [searchIndexing, setSearchIndexing] = useState(false)
  const pageTextsRef = useRef<Map<number, string>>(new Map())
  const pageProxyCacheRef = useRef<Map<number, Promise<PDFPageProxy>>>(new Map())
  const [selectedPageInfo, setSelectedPageInfo] = useState<{
    page: number
    layer: HTMLElement
    surface: HTMLElement
    fab: { readonly left: number; readonly top: number } | null
  } | null>(null)
  const [activeTextPage, setActiveTextPage] = useState<number | null>(null)
  const selectedPageInfoRef = useRef(selectedPageInfo)
  selectedPageInfoRef.current = selectedPageInfo
  const textHoverTimerRef = useRef<number | undefined>(undefined)
  const wellRef = useRef<HTMLDivElement>(null)
  const selectionFabRef = useCounterScaleRef<HTMLButtonElement>()
  const layerRefs = useRef(new Map<number, { layer: HTMLElement; surface: HTMLElement }>())
  const BinaryDataFactory = useMemo(() => createPdfDataFactory(readPdfAsset), [readPdfAsset])

  useEffect(() => {
    const lifetime = new AbortController()
    let lease: SharedPdfWorkerLease | undefined
    let offLeaseError: (() => void) | undefined
    let task: PDFDocumentLoadingTask | undefined
    let textLayerClass: PdfJsModule['TextLayer'] | undefined
    pageTextsRef.current.clear()
    pageProxyCacheRef.current.clear()
    setOutline([])
    setOutlineOpen(false)
    setSearchMatches([])
    setActiveMatchIdx(0)
    setCurrentPage(1)

    function release() {
      offLeaseError?.()
      offLeaseError = undefined
      lease?.release()
      lease = undefined
      textLayerClass?.cleanup()
    }

    function dispose() {
      if (lifetime.signal.aborted) return
      lifetime.abort()
      if (!task) {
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
        const { pdfjs } = runtime
        textLayerClass = pdfjs.TextLayer
        lease = sharedPdfWorkerPool.acquire(runtime)
        offLeaseError = lease.onError(() => {
          if (!lifetime.signal.aborted) setPdf('error')
          dispose()
        })
        task = pdfjs.getDocument({
          data: bytes.slice(),
          worker: lease.worker,
          useWorkerFetch: false,
          useWasm: false,
          enableXfa: false,
          cMapUrl: 'cmaps/',
          standardFontDataUrl: 'standard_fonts/',
          BinaryDataFactory,
          maxImageSize: MAX_CANVAS_PIXELS,
          disableFontFace: false,
          useSystemFonts: true,
        })
        const document = await task.promise
        if (lifetime.signal.aborted) return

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

  const contentWidth = Math.max(240, readerWidth - 2)
  const layout = useMemo(() => {
    if (!pdf || pdf === 'error') return null
    return computePdfPageLayout(pdf.pageSizes, contentWidth)
  }, [pdf, contentWidth])

  const reportGeometryRef = useRef(onReportBodyGeometry)
  reportGeometryRef.current = onReportBodyGeometry

  useLayoutEffect(() => {
    if (!layout) return
    const pages = new Map<number, { readonly x: number; readonly y: number; readonly width: number; readonly height: number }>()
    for (const slot of layout.pages) {
      pages.set(slot.page, { x: slot.x, y: slot.surfaceY, width: slot.width, height: slot.height })
    }
    reportGeometryRef.current({ kind: 'pdf', pages })
  }, [layout])

  const panRef = useRef(onPanToWorldRect)
  panRef.current = onPanToWorldRect

  useEffect(() => {
    if (!layout || layout.pages.length === 0 || isCameraMovingRef?.current) return
    if (activeViewport.width > 0 && activeViewport.height > 0) {
      const docBox: Box = { x: readerX, y: readerY + headerHeight, width: contentWidth, height: layout.totalHeight }
      const docVisible = visibleWorldRect(activeViewport.width, activeViewport.height, activeCamera, 700)
      if (!boxIntersectsRect(docBox, docVisible)) return
    }
    const refWorldY = activeViewport.height > 0
      ? screenToWorld(0, activeViewport.height * 0.28, { left: 0, top: 0 }, activeCamera).y
      : readerY + headerHeight + 40
    const relY = refWorldY - (readerY + headerHeight)
    let bestPage = 1
    let bestDist = Infinity
    for (const slot of layout.pages) {
      const top = slot.surfaceY
      const bottom = slot.surfaceY + slot.height
      const dist = relY >= top && relY <= bottom ? 0 : Math.min(Math.abs(relY - top), Math.abs(relY - bottom))
      if (dist < bestDist) {
        bestDist = dist
        bestPage = slot.page
      }
    }
    setCurrentPage(bestPage)
  }, [layout, activeCamera, activeViewport.width, activeViewport.height, readerX, readerY, headerHeight, contentWidth, isCameraMovingRef])

  const jumpToPage = useCallback((page: number) => {
    if (!pdf || pdf === 'error' || !layout) return
    const clamped = Math.max(1, Math.min(pdf.document.numPages, Math.round(page)))
    setCurrentPage(clamped)
    const slot = layout.pages[clamped - 1]
    if (slot) {
      const { x: originX, y: originY, headerHeight: hH } = readerPosRef.current
      panRef.current({
        x: originX + slot.x,
        y: originY + hH + slot.y,
        width: slot.width,
        height: slot.height,
      }, true)
    }
  }, [pdf, layout])

  const jumpToMatch = useCallback((matches: readonly PdfSearchMatch[], index: number) => {
    if (matches.length === 0 || !layout) return
    const wrapped = ((index % matches.length) + matches.length) % matches.length
    setActiveMatchIdx(wrapped)
    const match = matches[wrapped]!
    setCurrentPage(match.page)
    const slot = layout.pages[match.page - 1]
    if (slot) {
      const { x: originX, y: originY, headerHeight: hH } = readerPosRef.current
      panRef.current({
        x: originX + slot.x,
        y: originY + hH + slot.surfaceY,
        width: slot.width,
        height: slot.height,
      }, true)
    }
  }, [layout])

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
          setSelectedPageInfo({ page, ...refs, fab: selectionFabCoords(range, wellRef.current ?? refs.layer) })
          return
        }
      }
      setSelectedPageInfo(null)
    }
    doc.addEventListener('selectionchange', update)
    return () => doc.removeEventListener('selectionchange', update)
  }, [regionMode, pdf])

  const handledFocusKeyRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (!focusRequest || !pdf || pdf === 'error' || !layout) return
    if (handledFocusKeyRef.current === focusRequest.key) return
    const anchor = focusRequest.annotation?.anchor
    const page = anchor && (anchor.kind === 'pdf-text' || anchor.kind === 'region') ? anchor.page : focusRequest.page
    if (page === undefined || page < 1 || page > pdf.document.numPages) return
    handledFocusKeyRef.current = focusRequest.key
    setCurrentPage(page)
    const slot = layout.pages[page - 1]
    if (!slot) return
    if (anchor && (anchor.kind === 'pdf-text' || anchor.kind === 'region')) {
      const rects = anchor.kind === 'region' ? [anchor.rect] : anchor.rects
      let minX = 1, minY = 1, maxX = 0, maxY = 0
      for (const r of rects) {
        minX = Math.min(minX, r.x)
        minY = Math.min(minY, r.y)
        maxX = Math.max(maxX, r.x + r.width)
        maxY = Math.max(maxY, r.y + r.height)
      }
      panRef.current({
        x: readerX + slot.x + minX * slot.width,
        y: readerY + headerHeight + slot.surfaceY + minY * slot.height,
        width: Math.max(24, (maxX - minX) * slot.width),
        height: Math.max(24, (maxY - minY) * slot.height),
      }, false)
    } else {
      panRef.current({
        x: readerX + slot.x,
        y: readerY + headerHeight + slot.y,
        width: slot.width,
        height: slot.height,
      }, true)
    }
  }, [focusRequest?.key, pdf, layout, readerX, readerY, headerHeight])

  function highlightCurrentSelection() {
    if (!selectedPageInfo) return
    const range = selectedRange(selectedPageInfo.layer)
    if (!range) return
    const sel = pdfSelection(selectedPageInfo.layer, range, selectedPageInfo.surface.getBoundingClientRect())
    if (!sel) return
    selectedPageInfo.layer.ownerDocument.getSelection()?.removeAllRanges()
    setSelectedPageInfo(null)
    onCreateAnchor({ kind: 'pdf-text', materialId: material.id, page: selectedPageInfo.page, ...sel })
  }

  const highlightSelectionRef = useRef(highlightCurrentSelection)
  highlightSelectionRef.current = highlightCurrentSelection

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

  const jumpToPageRef = useRef(jumpToPage)
  jumpToPageRef.current = jumpToPage
  const openOutlineItemRef = useRef(openOutlineItem)
  openOutlineItemRef.current = openOutlineItem
  const jumpToMatchRef = useRef(jumpToMatch)
  jumpToMatchRef.current = jumpToMatch
  const requestCollapseRef = useRef(requestCollapse)
  requestCollapseRef.current = requestCollapse
  const onToolbarStateRef = useRef(onToolbarState)
  onToolbarStateRef.current = onToolbarState

  useEffect(() => {
    const ready = pdf !== null && pdf !== 'error'
    const totalPages = ready ? pdf.document.numPages : 0
    onToolbarStateRef.current({
      kind: 'pdf',
      materialId: material.id,
      code: material.code,
      name: material.name,
      ready,
      currentPage,
      totalPages,
      outline,
      outlineOpen,
      searchOpen,
      searchQuery,
      searchMatchesCount: searchMatches.length,
      activeMatchIdx,
      searchIndexing,
      regionMode,
      jumpToPage: (p) => jumpToPageRef.current(p),
      openOutlineItem: (item) => { void openOutlineItemRef.current(item) },
      setOutlineOpen,
      setSearchOpen,
      setSearchQuery,
      jumpToMatch: (delta) => jumpToMatchRef.current(searchMatches, activeMatchIdx + delta),
      setRegionMode: (on) => {
        wellRef.current?.ownerDocument.getSelection()?.removeAllRanges()
        setRegionMode(on)
      },
      requestCollapse: () => requestCollapseRef.current(),
    })
  }, [
    pdf, material.id, material.code, material.name, currentPage, outline, outlineOpen,
    searchOpen, searchQuery, searchMatches, activeMatchIdx, searchIndexing, regionMode,
  ])

  const renderQueue = useMemo(
    () => new PriorityRenderQueue({ concurrency: 1, isPaused: () => isCameraMovingRef?.current === true }),
    [pdf, isCameraMovingRef],
  )
  const scratchCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const pagePrioritiesRef = useRef(new Map<number, number>())
  const getRenderPriority = useCallback((page: number) => pagePrioritiesRef.current.get(page) ?? page, [])
  const getPageProxy = useCallback((pageNumber: number): Promise<PDFPageProxy> | null => {
    const currentPdf = pdfRef.current
    if (!currentPdf || currentPdf === 'error') return null
    const cached = pageProxyCacheRef.current.get(pageNumber)
    if (cached) return cached
    const pending = currentPdf.document.getPage(pageNumber).catch((error) => {
      if (pageProxyCacheRef.current.get(pageNumber) === pending) {
        pageProxyCacheRef.current.delete(pageNumber)
      }
      throw error
    })
    pageProxyCacheRef.current.set(pageNumber, pending)
    return pending
  }, [])
  const handleEvictPageProxy = useCallback((pageNumber: number) => {
    const pending = pageProxyCacheRef.current.get(pageNumber)
    pageProxyCacheRef.current.delete(pageNumber)
    if (pending) {
      void pending.then((p) => p.cleanup()).catch(() => {})
    }
  }, [])

  useEffect(() => onCameraMoveStartSubscribe?.(() => {
    window.clearTimeout(textHoverTimerRef.current)
    renderQueue.pauseAndCancelActive()
  }), [onCameraMoveStartSubscribe, renderQueue])

  useEffect(() => onCameraSettleSubscribe?.(() => renderQueue.notifyResume()), [onCameraSettleSubscribe, renderQueue])

  useEffect(() => () => {
    window.clearTimeout(textHoverTimerRef.current)
    const scratch = scratchCanvasRef.current
    if (scratch) {
      scratch.width = 0
      scratch.height = 0
      scratchCanvasRef.current = null
    }
  }, [])

  const prevPageAnnsRef = useRef(new Map<number, readonly Annotation[]>())
  const annotationsByPage = useMemo(() => {
    const grouped = new Map<number, Annotation[]>()
    for (const a of annotations) {
      if (a.anchor?.kind !== 'pdf-text' && a.anchor?.kind !== 'region') continue
      let list = grouped.get(a.anchor.page)
      if (!list) grouped.set(a.anchor.page, list = [])
      list.push(a)
    }
    const map = new Map<number, readonly Annotation[]>()
    for (const [page, list] of grouped) {
      const prev = prevPageAnnsRef.current.get(page)
      if (prev && prev.length === list.length && prev.every((item, idx) => item === list[idx])) {
        map.set(page, prev)
      } else {
        map.set(page, list)
      }
    }
    prevPageAnnsRef.current = map
    return map
  }, [annotations])

  const onCreateAnchorRef = useRef(onCreateAnchor)
  onCreateAnchorRef.current = onCreateAnchor

  const handlePageSize = useCallback((page: number, size: { width: number; height: number }) => {
    setPdf((prev) => {
      if (!prev || prev === 'error') return prev
      const current = prev.pageSizes[page - 1]
      if (current && current.width === size.width && current.height === size.height) return prev
      const nextSizes = [...prev.pageSizes]
      nextSizes[page - 1] = size
      return { ...prev, pageSizes: nextSizes }
    })
  }, [])

  const handleRegisterLayer = useCallback((page: number, refs: { layer: HTMLElement; surface: HTMLElement } | null) => {
    if (refs) layerRefs.current.set(page, refs)
    else layerRefs.current.delete(page)
  }, [])

  const handleAddRegion = useCallback((page: number, rect: Rect) => {
    setRegionMode(false)
    onCreateAnchorRef.current({ kind: 'region', materialId: material.id, page, rect })
  }, [material.id])

  const handleCancelRegion = useCallback(() => setRegionMode(false), [])

  const handlePagePointerEnter = useCallback((page: number) => {
    if (isCameraMovingRef?.current) return
    window.clearTimeout(textHoverTimerRef.current)
    textHoverTimerRef.current = window.setTimeout(() => {
      setActiveTextPage((prev) => (prev === page ? prev : page))
    }, 120)
  }, [isCameraMovingRef])

  const handlePagePointerDown = useCallback((page: number) => {
    window.clearTimeout(textHoverTimerRef.current)
    setActiveTextPage((prev) => (prev === page ? prev : page))
  }, [])

  const handlePdfPointerLeave = useCallback(() => {
    window.clearTimeout(textHoverTimerRef.current)
    if (!selectedPageInfoRef.current) setActiveTextPage(null)
  }, [])

  const handlePanToMatchHit = useCallback((page: number, rect: Rect) => {
    const slot = layout?.pages[page - 1]
    if (!slot) return
    const { x: originX, y: originY, headerHeight: hH } = readerPosRef.current
    panRef.current({
      x: originX + slot.x + rect.x * slot.width,
      y: originY + hH + slot.surfaceY + rect.y * slot.height,
      width: Math.max(20, rect.width * slot.width),
      height: Math.max(18, rect.height * slot.height),
    }, false)
  }, [layout])

  if (!pdf || !layout) return <p className="rc-reader-status" role="status">{t('readerLoading')}</p>
  if (pdf === 'error') return <p className="rc-reader-status rc-error-text" role="alert">{t('readerError')}</p>

  const activeMatch = searchOpen && searchMatches.length > 0 ? searchMatches[activeMatchIdx] : undefined
  const activeQuery = searchOpen ? searchQuery.trim() : ''
  const hasSearchQuery = activeQuery.length > 0
  const enterPad = activeCamera.zoom < 0.75 ? 120 : 240
  const keepPad = activeCamera.zoom < 0.5 ? 360 : 700
  const enterWorld = activeViewport.width > 0 && activeViewport.height > 0
    ? visibleWorldRect(activeViewport.width, activeViewport.height, activeCamera, enterPad)
    : null
  const keepWorld = activeViewport.width > 0 && activeViewport.height > 0
    ? visibleWorldRect(activeViewport.width, activeViewport.height, activeCamera, keepPad)
    : null
  const docWorldBox: Box = {
    x: readerX,
    y: readerY + headerHeight,
    width: contentWidth,
    height: layout.totalHeight,
  }
  const docNearViewport = !keepWorld || boxIntersectsRect(docWorldBox, keepWorld)
  const renderPages = docNearViewport || selectedPageInfo !== null || activeMatch !== undefined
  const docCacheKey = `${material.id}:${material.bytes}`

  return (
    <div
      className="rc-pdf-continuous"
      ref={wellRef}
      style={{ height: layout.totalHeight }}
      onPointerLeave={handlePdfPointerLeave}
    >
      {selectedPageInfo?.fab && (
        <button
          ref={selectionFabRef}
          type="button"
          className="rc-selection-fab"
          style={selectedPageInfo.fab}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => highlightSelectionRef.current()}
        >
          {t('highlightText')}
        </button>
      )}
      {renderPages && layout.pages.map((slot) => {
        const pageNumber = slot.page
        const visibility = enterWorld && keepWorld
          ? computePdfPageVisibility(slot, readerX, readerY, headerHeight, enterWorld, keepWorld)
          : { inEnter: pageNumber <= 2, inKeep: pageNumber <= 2, centerDistSq: pageNumber }
        pagePrioritiesRef.current.set(pageNumber, visibility.centerDistSq)
        const keepSelectedOrMatched = selectedPageInfo?.page === pageNumber || activeMatch?.page === pageNumber
        if (!visibility.inKeep && !visibility.inEnter && !keepSelectedOrMatched) {
          return null
        }
        const inViewport = visibility.inEnter
        const pageScreenWidth = slot.width * activeCamera.zoom
        const renderBitmap = inViewport && shouldRenderPdfBitmap(pageScreenWidth, hasSearchQuery)
        const keepBitmap = visibility.inKeep && shouldRenderPdfBitmap(pageScreenWidth, hasSearchQuery)
        const pageActiveForText = activeTextPage === pageNumber || selectedPageInfo?.page === pageNumber
        const enableTextLayer = renderBitmap && shouldMountPdfTextLayer(pageScreenWidth, pageActiveForText, hasSearchQuery)
        const pageAnnotations = annotationsByPage.get(pageNumber) ?? EMPTY_ANNOTATIONS
        const pageFocusedId = pageAnnotations.length > 0 && focusedAnnotationId && pageAnnotations.some((a) => a.id === focusedAnnotationId)
          ? focusedAnnotationId
          : null
        const pageHasSelected = pageAnnotations.length > 0 && selectedIds.size > 0 && pageAnnotations.some((a) => selectedIds.has(a.id))
        const pageHasLineage = pageAnnotations.length > 0 && lineageActiveIds !== null && pageAnnotations.some((a) => lineageActiveIds.has(a.id))
        const pageHasPulse = pageAnnotations.length > 0 && pulsedAnnotationId !== null && pageAnnotations.some((a) => a.id === pulsedAnnotationId)
        const activeOccOnPage = activeMatch?.page === pageNumber
          ? searchMatches.filter((m) => m.page === pageNumber).indexOf(activeMatch)
          : -1
        return (
          <PdfPageItem
            key={pageNumber}
            pdf={pdf}
            docCacheKey={docCacheKey}
            renderQueue={renderQueue}
            scratchCanvasRef={scratchCanvasRef}
            isCameraMovingRef={isCameraMovingRef}
            pageNumber={pageNumber}
            slot={slot}
            inViewport={inViewport}
            renderBitmap={renderBitmap}
            keepBitmap={keepBitmap}
            getRenderPriority={getRenderPriority}
            getPageProxy={getPageProxy}
            renderZoom={renderZoom}
            enableTextLayer={enableTextLayer}
            totalPages={pdf.document.numPages}
            annotations={pageAnnotations}
            focusedAnnotationId={pageFocusedId}
            selectedIds={pageHasSelected ? selectedIds : EMPTY_STRING_SET}
            lineageActiveIds={pageHasLineage ? lineageActiveIds : null}
            pulsedAnnotationId={pageHasPulse ? pulsedAnnotationId : null}
            selecting={selecting}
            busy={busy}
            running={running}
            searchQuery={activeQuery}
            activeMatchOccurrence={activeOccOnPage}
            regionMode={regionMode}
            onPageSize={handlePageSize}
            onEvictPageProxy={handleEvictPageProxy}
            registerLayer={handleRegisterLayer}
            onPagePointerEnter={handlePagePointerEnter}
            onPagePointerDown={handlePagePointerDown}
            onAddRegion={handleAddRegion}
            onCancelRegion={handleCancelRegion}
            onFocusAnnotation={onFocusAnnotation}
            onSelectToggle={onSelectToggle}
            onHoverAnnotation={onHoverAnnotation}
            onStartReply={onStartReply}
            onSummonOne={onSummonOne}
            onKeepAnnotation={onKeepAnnotation}
            onDeleteAnnotation={onDeleteAnnotation}
            onPanToMatchHit={handlePanToMatchHit}
            t={t}
          />
        )
      })}
    </div>
  )
})

const PdfPageItem = memo(function PdfPageItem({
  pdf, docCacheKey, renderQueue, scratchCanvasRef, isCameraMovingRef, pageNumber, slot, inViewport, renderBitmap, keepBitmap,
  getRenderPriority, getPageProxy, renderZoom, enableTextLayer, totalPages, annotations,
  focusedAnnotationId, selectedIds, lineageActiveIds, pulsedAnnotationId, selecting, busy, running,
  searchQuery, activeMatchOccurrence, regionMode,
  onPageSize, onEvictPageProxy, registerLayer, onPagePointerEnter, onPagePointerDown, onAddRegion, onCancelRegion,
  onFocusAnnotation, onSelectToggle, onHoverAnnotation,
  onStartReply, onSummonOne, onKeepAnnotation, onDeleteAnnotation, onPanToMatchHit, t,
}: {
  pdf: PdfDocState
  docCacheKey: string
  renderQueue: PriorityRenderQueue
  scratchCanvasRef: RefObject<HTMLCanvasElement | null>
  isCameraMovingRef?: RefObject<boolean>
  pageNumber: number
  slot: { readonly page: number; readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly surfaceY: number; readonly scale: number }
  inViewport: boolean
  renderBitmap: boolean
  keepBitmap: boolean
  getRenderPriority(page: number): number
  getPageProxy(page: number): Promise<PDFPageProxy> | null
  renderZoom: number
  enableTextLayer: boolean
  totalPages: number
  annotations: readonly Annotation[]
  focusedAnnotationId: string | null
  selectedIds: ReadonlySet<string>
  lineageActiveIds: ReadonlySet<string> | null
  pulsedAnnotationId: string | null
  selecting: boolean
  busy: boolean
  running: boolean
  searchQuery: string
  activeMatchOccurrence: number
  regionMode: boolean
  onPageSize(page: number, size: { width: number; height: number }): void
  onEvictPageProxy(page: number): void
  registerLayer(page: number, refs: { layer: HTMLElement; surface: HTMLElement } | null): void
  onPagePointerEnter(page: number): void
  onPagePointerDown(page: number): void
  onAddRegion(page: number, rect: Rect): void
  onCancelRegion(): void
  onFocusAnnotation(id: string): void
  onSelectToggle(id: string): void
  onHoverAnnotation(id: string | null): void
  onStartReply(annotation: Annotation): void
  onSummonOne(id: string): void
  onKeepAnnotation(id: string, revision: number): Promise<void>
  onDeleteAnnotation(id: string, revision: number): Promise<void>
  onPanToMatchHit(page: number, rect: Rect): void
  t: Translate
}) {
  const [textLayerReady, setTextLayerReady] = useState(false)
  const [searchHits, setSearchHits] = useState<readonly (readonly Rect[])[]>([])
  const [altPreview, setAltPreview] = useState<Rect | null>(null)
  const altDragRef = useRef<{ readonly id: number; readonly start: Point; readonly bounds: DOMRectReadOnly } | null>(null)
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const textLayerRef = useRef<HTMLDivElement | null>(null)
  const hasPaintedRef = useRef(false)
  const onPageSizeRef = useRef(onPageSize)
  onPageSizeRef.current = onPageSize
  const onEvictPageProxyRef = useRef(onEvictPageProxy)
  onEvictPageProxyRef.current = onEvictPageProxy
  const registerLayerRef = useRef(registerLayer)
  registerLayerRef.current = registerLayer
  const instructionsId = useId()

  const { width, height, scale } = slot
  const fullKey = `${docCacheKey}:p${pageNumber}`
  const thumbKey = `${docCacheKey}:thumb:p${pageNumber}`

  useEffect(() => {
    if (keepBitmap) return
    hasPaintedRef.current = false
    const bitmap = canvasRef.current
    if (bitmap && (bitmap.width !== 0 || bitmap.height !== 0)) {
      bitmap.width = 0
      bitmap.height = 0
    }
  }, [keepBitmap])

  useLayoutEffect(() => {
    const bitmap = canvasRef.current
    if (!keepBitmap || !bitmap || hasPaintedRef.current) return
    const cached = pdfBitmapCache.get(fullKey, 'full') ?? pdfBitmapCache.get(thumbKey, 'thumb')
    if (!cached) return
    bitmap.width = cached.width
    bitmap.height = cached.height
    bitmap.getContext('2d', { alpha: false })?.drawImage(cached.bitmap, 0, 0)
    hasPaintedRef.current = true
  }, [keepBitmap, fullKey, thumbKey])

  useEffect(() => {
    const bitmap = canvasRef.current
    if (!renderBitmap || !bitmap) return

    const dpr = window.devicePixelRatio || 1
    const expectedTarget = computePdfCanvasDimensions(
      width,
      height,
      dpr,
      renderZoom,
      MAX_CANVAS_AXIS,
      MAX_CANVAS_PIXELS,
    )
    const cachedFast = pdfBitmapCache.get(fullKey, 'full')
    if (
      cachedFast
      && Math.abs(cachedFast.width - expectedTarget.width) <= 2
      && Math.abs(cachedFast.height - expectedTarget.height) <= 2
      && Math.abs(cachedFast.zoom - renderZoom) < 0.0005
    ) {
      if (!hasPaintedRef.current || bitmap.width !== cachedFast.width || bitmap.height !== cachedFast.height) {
        bitmap.width = cachedFast.width
        bitmap.height = cachedFast.height
        bitmap.getContext('2d', { alpha: false })?.drawImage(cachedFast.bitmap, 0, 0)
        hasPaintedRef.current = true
      }
      return
    }

    if (!hasPaintedRef.current) {
      const placeholder = cachedFast ?? pdfBitmapCache.get(thumbKey, 'thumb')
      if (placeholder) {
        bitmap.width = placeholder.width
        bitmap.height = placeholder.height
        bitmap.getContext('2d', { alpha: false })?.drawImage(placeholder.bitmap, 0, 0)
        hasPaintedRef.current = true
      }
    }

    const controller = new AbortController()
    let task: RenderTask | undefined
    let idleCacheTimer: number | undefined
    let idleCacheId: number | undefined
    const cancelIdleCache = () => {
      if (idleCacheTimer !== undefined) {
        window.clearTimeout(idleCacheTimer)
        idleCacheTimer = undefined
      }
      if (idleCacheId !== undefined && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleCacheId)
        idleCacheId = undefined
      }
    }

    void (async () => {
      let didPreviewPass = false
      while (!controller.signal.aborted) {
        let releaseSlot: (() => void) | undefined
        let unregisterCancel: (() => void) | undefined
        let cancelledForMotion = false
        try {
          const priority = getRenderPriority(pageNumber) + (didPreviewPass ? 1e9 : 0)
          releaseSlot = await renderQueue.enqueue(priority, controller.signal)
          if (controller.signal.aborted) break
          if (isCameraMovingRef?.current) continue

          const pageProxy = await getPageProxy(pageNumber)
          if (!pageProxy || controller.signal.aborted) break

          const baseVp = pageProxy.getViewport({ scale: 1 })
          onPageSizeRef.current(pageNumber, { width: baseVp.width, height: baseVp.height })
          const vp = pageProxy.getViewport({ scale })
          const alignedToSlot = Math.abs(vp.width - width) <= 2 && Math.abs(vp.height - height) <= 2
          const target = computePdfCanvasDimensions(
            alignedToSlot ? width : vp.width,
            alignedToSlot ? height : vp.height,
            dpr,
            renderZoom,
            MAX_CANVAS_AXIS,
            MAX_CANVAS_PIXELS,
          )
          const cachedFull = pdfBitmapCache.get(fullKey, 'full')
          if (
            cachedFull
            && cachedFull.width === target.width
            && cachedFull.height === target.height
            && Math.abs(cachedFull.zoom - renderZoom) < 0.0005
          ) {
            if (!hasPaintedRef.current || bitmap.width !== cachedFull.width || bitmap.height !== cachedFull.height) {
              bitmap.width = cachedFull.width
              bitmap.height = cachedFull.height
              bitmap.getContext('2d', { alpha: false })?.drawImage(cachedFull.bitmap, 0, 0)
              hasPaintedRef.current = true
            }
            break
          }

          const previewTarget = !hasPaintedRef.current && !didPreviewPass
            ? computePdfProgressivePreviewDimensions(target.width, target.height)
            : null
          const activeTarget = previewTarget ?? target

          const scratch = scratchCanvasRef.current ?? (scratchCanvasRef.current = bitmap.ownerDocument.createElement('canvas'))
          scratch.width = activeTarget.width
          scratch.height = activeTarget.height

          task = pageProxy.render({
            canvas: scratch,
            viewport: vp,
            annotationMode: pdf.pdfjs.AnnotationMode.DISABLE,
            transform: [activeTarget.width / vp.width, 0, 0, activeTarget.height / vp.height, 0, 0],
          })
          unregisterCancel = renderQueue.registerActiveCancel(() => {
            cancelledForMotion = true
            task?.cancel()
          })
          await task.promise
          task = undefined
          unregisterCancel()
          unregisterCancel = undefined

          if (controller.signal.aborted) break
          if (cancelledForMotion || isCameraMovingRef?.current) continue

          bitmap.width = activeTarget.width
          bitmap.height = activeTarget.height
          bitmap.getContext('2d', { alpha: false })?.drawImage(scratch, 0, 0)
          hasPaintedRef.current = true

          if (previewTarget !== null) {
            didPreviewPass = true
            continue
          }

          if (typeof createImageBitmap === 'function') {
            const snapshotW = target.width
            const snapshotH = target.height
            const snapshotZoom = renderZoom
            const cacheBitmaps = async () => {
              if (
                controller.signal.aborted
                || isCameraMovingRef?.current
                || bitmap.width !== snapshotW
                || bitmap.height !== snapshotH
              ) {
                return
              }
              try {
                const fullBmp = await createImageBitmap(bitmap)
                if (controller.signal.aborted) {
                  fullBmp.close?.()
                } else {
                  pdfBitmapCache.set(fullKey, {
                    bitmap: fullBmp,
                    width: snapshotW,
                    height: snapshotH,
                    zoom: snapshotZoom,
                    byteSize: snapshotW * snapshotH * 4,
                  }, 'full')
                }
                if (!controller.signal.aborted && !pdfBitmapCache.get(thumbKey, 'thumb') && bitmap.width === snapshotW && bitmap.height === snapshotH) {
                  const thumbW = Math.min(220, snapshotW)
                  const thumbH = Math.max(1, Math.round(snapshotH * (thumbW / snapshotW)))
                  const thumbBmp = await createImageBitmap(bitmap, {
                    resizeWidth: thumbW,
                    resizeHeight: thumbH,
                    resizeQuality: 'medium',
                  })
                  if (controller.signal.aborted) {
                    thumbBmp.close?.()
                  } else {
                    pdfBitmapCache.set(thumbKey, {
                      bitmap: thumbBmp,
                      width: thumbW,
                      height: thumbH,
                      zoom: 0.25,
                      byteSize: thumbW * thumbH * 4,
                    }, 'thumb')
                  }
                }
              } catch {
                // Ignore ImageBitmap creation failures in constrained runtimes
              }
            }
            if (typeof window.requestIdleCallback === 'function') {
              idleCacheId = window.requestIdleCallback(() => {
                idleCacheId = undefined
                void cacheBitmaps()
              }, { timeout: 300 })
            } else {
              idleCacheTimer = window.setTimeout(() => {
                idleCacheTimer = undefined
                void cacheBitmaps()
              }, 24)
            }
          }
          break
        } catch {
          if (cancelledForMotion && !controller.signal.aborted) {
            continue
          }
          break
        } finally {
          unregisterCancel?.()
          unregisterCancel = undefined
          task = undefined
          releaseSlot?.()
          releaseSlot = undefined
        }
      }
    })()

    return () => {
      controller.abort()
      cancelIdleCache()
      task?.cancel()
    }
  }, [renderBitmap, pdf, pageNumber, width, height, scale, renderQueue, renderZoom, fullKey, thumbKey, scratchCanvasRef, getRenderPriority, getPageProxy, isCameraMovingRef])

  useEffect(() => {
    const layer = textLayerRef.current
    const surface = surfaceRef.current
    if (!renderBitmap || !enableTextLayer || !layer || !surface) {
      if (layer) layer.replaceChildren()
      setTextLayerReady(false)
      registerLayerRef.current(pageNumber, null)
      return
    }
    registerLayerRef.current(pageNumber, { layer, surface })

    let disposed = false
    let textLayer: TextLayer | undefined
    setTextLayerReady(false)

    void (async () => {
      try {
        const pageProxy = await getPageProxy(pageNumber)
        if (!pageProxy || disposed) return
        const vp = pageProxy.getViewport({ scale })
        layer.style.setProperty('--total-scale-factor', String(vp.scale * (vp.userUnit ?? 1)))
        textLayer = new pdf.pdfjs.TextLayer({
          textContentSource: pageProxy.streamTextContent(),
          container: layer,
          viewport: vp,
        })
        const sideways = vp.rotation % 180 !== 0
        layer.style.width = `${sideways ? vp.height : vp.width}px`
        layer.style.height = `${sideways ? vp.width : vp.height}px`
        await textLayer.render()
        if (!disposed) setTextLayerReady(true)
      } catch {
        if (!disposed) {
          layer.replaceChildren()
          setTextLayerReady(false)
        }
      }
    })()

    return () => {
      disposed = true
      textLayer?.cancel()
      layer.replaceChildren()
      setTextLayerReady(false)
      registerLayerRef.current(pageNumber, null)
    }
  }, [renderBitmap, enableTextLayer, scale, pdf, pageNumber, getPageProxy])

  useLayoutEffect(() => {
    const layer = textLayerRef.current
    const surface = surfaceRef.current
    if (!renderBitmap || !textLayerReady || !enableTextLayer || !searchQuery || !layer || !surface) {
      setSearchHits([])
      return
    }
    setSearchHits(findTextLayerMatchRects(layer, surface.getBoundingClientRect(), searchQuery))
  }, [renderBitmap, textLayerReady, enableTextLayer, searchQuery, scale])

  const panMatchRef = useRef(onPanToMatchHit)
  panMatchRef.current = onPanToMatchHit
  useLayoutEffect(() => {
    if (activeMatchOccurrence < 0) return
    const firstRect = searchHits[activeMatchOccurrence]?.[0]
    if (firstRect) panMatchRef.current(pageNumber, firstRect)
  }, [activeMatchOccurrence, searchHits, pageNumber])

  useEffect(() => () => {
    const bitmap = canvasRef.current
    if (bitmap) {
      bitmap.width = 0
      bitmap.height = 0
    }
    onEvictPageProxyRef.current(pageNumber)
  }, [pageNumber])

  return (
    <div
      className="rc-pdf-page-wrap"
      style={{ top: slot.y, left: slot.x, width }}
    >
      <div className="rc-pdf-page-label" aria-label={t('pageOf', { page: pageNumber, total: totalPages })}>
        {pageNumber} / {totalPages}
      </div>
      <div
        className="rc-pdf-surface"
        ref={surfaceRef}
        data-lod={inViewport && !renderBitmap ? 'skeleton' : undefined}
        style={{ width, height }}
        onPointerEnter={() => onPagePointerEnter(pageNumber)}
        onPointerDown={(event) => {
          onPagePointerDown(pageNumber)
          if (regionMode || !event.altKey || event.button !== 0 || !event.isPrimary) return
          event.preventDefault()
          event.stopPropagation()
          event.currentTarget.setPointerCapture(event.pointerId)
          const bounds = event.currentTarget.getBoundingClientRect()
          const start = normalizedPoint(event.clientX, event.clientY, bounds)
          altDragRef.current = { id: event.pointerId, start, bounds }
          setAltPreview({ x: start.x, y: start.y, width: 0, height: 0 })
        }}
        onPointerMove={(event) => {
          const drag = altDragRef.current
          if (drag?.id !== event.pointerId) return
          const pt = normalizedPoint(event.clientX, event.clientY, drag.bounds)
          setAltPreview(rectBetween(drag.start, pt))
        }}
        onPointerUp={(event) => {
          const drag = altDragRef.current
          if (drag?.id !== event.pointerId) return
          altDragRef.current = null
          setAltPreview(null)
          const rect = rectBetween(drag.start, normalizedPoint(event.clientX, event.clientY, drag.bounds))
          if (rect.width * drag.bounds.width >= 3 && rect.height * drag.bounds.height >= 3) onAddRegion(pageNumber, rect)
        }}
        onPointerCancel={(event) => {
          if (altDragRef.current?.id === event.pointerId) {
            altDragRef.current = null
            setAltPreview(null)
          }
        }}
      >
        {inViewport && !keepBitmap && <div className="rc-pdf-skeleton" aria-hidden="true" />}
        {keepBitmap && (
          <>
            <canvas className="rc-pdf-bitmap" ref={canvasRef} aria-hidden="true" />
            {renderBitmap && (
              <div
                className="rc-pdf-text-layer"
                ref={textLayerRef}
                style={{ '--total-scale-factor': scale } as CSSProperties}
              />
            )}
          </>
        )}
        {inViewport && annotations.length > 0 && (
          <PageHighlights
            annotations={annotations}
            focusedAnnotationId={focusedAnnotationId}
            selectedIds={selectedIds}
            lineageActiveIds={lineageActiveIds}
            pulsedAnnotationId={pulsedAnnotationId}
            selecting={selecting}
            busy={busy}
            running={running}
            onFocusAnnotation={onFocusAnnotation}
            onSelectToggle={onSelectToggle}
            onHoverAnnotation={onHoverAnnotation}
            onStartReply={onStartReply}
            onSummonOne={onSummonOne}
            onKeepAnnotation={onKeepAnnotation}
            onDeleteAnnotation={onDeleteAnnotation}
            t={t}
          />
        )}
        {renderBitmap && textLayerReady && searchHits.length > 0 && (
          <div className="rc-search-overlay" aria-hidden="true">
            {searchHits.map((rects, occIndex) => {
              const isActive = occIndex === activeMatchOccurrence
              return rects.map((rect, rectIndex) => (
                <span
                  key={`${occIndex}:${rectIndex}`}
                  className="rc-search-hit"
                  data-active={isActive || undefined}
                  style={rectangleStyle(rect)}
                />
              ))
            })}
          </div>
        )}
        {altPreview && <span aria-hidden="true" className="rc-region-preview" style={rectangleStyle(altPreview)} />}
        {inViewport && regionMode && (
          <RegionCapture
            t={t}
            instructions={instructionsId}
            cancel={onCancelRegion}
            onAdd={(rect) => onAddRegion(pageNumber, rect)}
          />
        )}
      </div>
    </div>
  )
})

const ImageViewer = memo(function ImageViewer({
  material, url, readerX, readerY, headerHeight, bodyRef, annotations,
  focusedAnnotationId, selectedIds, lineageActiveIds, pulsedAnnotationId, focusRequest,
  selecting, busy, running,
  onCreateAnchor, onFocusAnnotation, onSelectToggle, onHoverAnnotation,
  onStartReply, onSummonOne, onKeepAnnotation, onDeleteAnnotation,
  onReportBodyGeometry, onPanToWorldRect, onToolbarState, requestCollapse, t,
}: {
  material: MaterialSummary
  url: string
  readerX: number
  readerY: number
  headerHeight: number
  bodyRef: RefObject<HTMLDivElement | null>
  annotations: readonly Annotation[]
  focusedAnnotationId: string | null
  selectedIds: ReadonlySet<string>
  lineageActiveIds: ReadonlySet<string> | null
  pulsedAnnotationId: string | null
  focusRequest: ReaderFocusRequest | null
  selecting: boolean
  busy: boolean
  running: boolean
  onCreateAnchor(anchor: Anchor): void
  onFocusAnnotation(id: string): void
  onSelectToggle(id: string): void
  onHoverAnnotation(id: string | null): void
  onStartReply(annotation: Annotation): void
  onSummonOne(id: string): void
  onKeepAnnotation(id: string, revision: number): Promise<void>
  onDeleteAnnotation(id: string, revision: number): Promise<void>
  onReportBodyGeometry(geom: ReaderBodyGeometry): void
  onPanToWorldRect(worldBox: Box, alignTop?: boolean): void
  onToolbarState(state: ReaderToolbarState | null): void
  requestCollapse(): void
  t: Translate
}) {
  const [loaded, setLoaded] = useState(false)
  const [regionMode, setRegionMode] = useState(false)
  const [lightbox, setLightbox] = useState(false)
  const [altPreview, setAltPreview] = useState<Rect | null>(null)
  const altDragRef = useRef<{ readonly id: number; readonly start: Point; readonly bounds: DOMRectReadOnly } | null>(null)
  const surfaceRef = useRef<HTMLDivElement>(null)
  const instructionsId = useId()
  const lightboxLabels = useMemo(() => ({ dialog: material.name, close: t('closeLightbox') }), [material.name, t])
  const regionAnnotations = useMemo(
    () => annotations.filter((a) => a.anchor?.kind === 'region' && a.anchor.page === 1),
    [annotations],
  )

  const reportGeometryRef = useRef(onReportBodyGeometry)
  reportGeometryRef.current = onReportBodyGeometry

  const syncGeometry = useCallback(() => {
    const surface = surfaceRef.current
    const bodyEl = bodyRef.current
    if (!surface || !bodyEl) return
    const box = elementRelativeBox(surface, bodyEl)
    if (box) reportGeometryRef.current({ kind: 'image', surface: box })
  }, [bodyRef])

  useLayoutEffect(() => {
    const surface = surfaceRef.current
    if (!surface || !loaded) return
    const observer = new ResizeObserver(syncGeometry)
    observer.observe(surface)
    syncGeometry()
    return () => observer.disconnect()
  }, [loaded, syncGeometry])

  const panRef = useRef(onPanToWorldRect)
  panRef.current = onPanToWorldRect
  const handledFocusKeyRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (!focusRequest || !loaded || handledFocusKeyRef.current === focusRequest.key) return
    const anchor = focusRequest.annotation?.anchor
    if (anchor?.kind !== 'region') return
    const surface = surfaceRef.current
    const bodyEl = bodyRef.current
    if (!surface || !bodyEl) return
    const rel = elementRelativeBox(surface, bodyEl)
    if (!rel) return
    handledFocusKeyRef.current = focusRequest.key
    panRef.current({
      x: readerX + rel.x + anchor.rect.x * rel.width,
      y: readerY + headerHeight + rel.y + anchor.rect.y * rel.height,
      width: Math.max(24, anchor.rect.width * rel.width),
      height: Math.max(24, anchor.rect.height * rel.height),
    }, false)
  }, [focusRequest?.key, loaded, bodyRef, readerX, readerY, headerHeight])

  const requestCollapseRef = useRef(requestCollapse)
  requestCollapseRef.current = requestCollapse
  const onToolbarStateRef = useRef(onToolbarState)
  onToolbarStateRef.current = onToolbarState

  useEffect(() => {
    onToolbarStateRef.current({
      kind: 'image',
      materialId: material.id,
      code: material.code,
      name: material.name,
      loaded,
      regionMode,
      setRegionMode,
      openLightbox: () => setLightbox(true),
      requestCollapse: () => requestCollapseRef.current(),
    })
  }, [material.id, material.code, material.name, loaded, regionMode])

  return (
    <div className="rc-image-reader">
      <div
        className="rc-image-surface"
        ref={surfaceRef}
        onPointerDown={(event) => {
          if (regionMode || !loaded || !event.altKey || event.button !== 0 || !event.isPrimary) return
          event.preventDefault()
          event.stopPropagation()
          event.currentTarget.setPointerCapture(event.pointerId)
          const bounds = event.currentTarget.getBoundingClientRect()
          const start = normalizedPoint(event.clientX, event.clientY, bounds)
          altDragRef.current = { id: event.pointerId, start, bounds }
          setAltPreview({ x: start.x, y: start.y, width: 0, height: 0 })
        }}
        onPointerMove={(event) => {
          const drag = altDragRef.current
          if (drag?.id !== event.pointerId) return
          const pt = normalizedPoint(event.clientX, event.clientY, drag.bounds)
          setAltPreview(rectBetween(drag.start, pt))
        }}
        onPointerUp={(event) => {
          const drag = altDragRef.current
          if (drag?.id !== event.pointerId) return
          altDragRef.current = null
          setAltPreview(null)
          const rect = rectBetween(drag.start, normalizedPoint(event.clientX, event.clientY, drag.bounds))
          if (rect.width * drag.bounds.width >= 3 && rect.height * drag.bounds.height >= 3) {
            onCreateAnchor({ kind: 'region', materialId: material.id, page: 1, rect })
          }
        }}
        onPointerCancel={(event) => {
          if (altDragRef.current?.id === event.pointerId) {
            altDragRef.current = null
            setAltPreview(null)
          }
        }}
      >
        <img
          src={url}
          alt={material.name}
          draggable={false}
          onLoad={() => {
            setLoaded(true)
            syncGeometry()
          }}
        />
        {loaded && (
          <PageHighlights
            annotations={regionAnnotations}
            focusedAnnotationId={focusedAnnotationId}
            selectedIds={selectedIds}
            lineageActiveIds={lineageActiveIds}
            pulsedAnnotationId={pulsedAnnotationId}
            selecting={selecting}
            busy={busy}
            running={running}
            onFocusAnnotation={onFocusAnnotation}
            onSelectToggle={onSelectToggle}
            onHoverAnnotation={onHoverAnnotation}
            onStartReply={onStartReply}
            onSummonOne={onSummonOne}
            onKeepAnnotation={onKeepAnnotation}
            onDeleteAnnotation={onDeleteAnnotation}
            t={t}
          />
        )}
        {altPreview && <span aria-hidden="true" className="rc-region-preview" style={rectangleStyle(altPreview)} />}
        {regionMode && loaded && (
          <RegionCapture
            t={t}
            instructions={instructionsId}
            cancel={() => setRegionMode(false)}
            onAdd={(rect) => {
              setRegionMode(false)
              onCreateAnchor({ kind: 'region', materialId: material.id, page: 1, rect })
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
})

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

const PageHighlights = memo(function PageHighlights({
  annotations, focusedAnnotationId, selectedIds, lineageActiveIds, pulsedAnnotationId,
  selecting, busy, running,
  onFocusAnnotation, onSelectToggle, onHoverAnnotation,
  onStartReply, onSummonOne, onKeepAnnotation, onDeleteAnnotation, t,
}: {
  annotations: readonly Annotation[]
  focusedAnnotationId: string | null
  selectedIds: ReadonlySet<string>
  lineageActiveIds: ReadonlySet<string> | null
  pulsedAnnotationId: string | null
  selecting: boolean
  busy: boolean
  running: boolean
  onFocusAnnotation(id: string): void
  onSelectToggle(id: string): void
  onHoverAnnotation(id: string | null): void
  onStartReply(annotation: Annotation): void
  onSummonOne(id: string): void
  onKeepAnnotation(id: string, revision: number): Promise<void>
  onDeleteAnnotation(id: string, revision: number): Promise<void>
  t: Translate
}) {
  return (
    <div className="rc-highlights-overlay">
      {annotations.map((annotation) => {
        const { anchor, id, code, author, text, pendingDeletion } = annotation
        if (anchor?.kind !== 'pdf-text' && anchor?.kind !== 'region') return null
        const rects = anchor.kind === 'region' ? [anchor.rect] : anchor.rects
        const first = rects[0]
        const isFocused = id === focusedAnnotationId
        const isSelected = selectedIds.has(id)
        const isLineage = lineageActiveIds !== null && lineageActiveIds.has(id)
        const isPulsed = id === pulsedAnnotationId
        const inPlace = isInPlaceAnchorAnnotation(annotation)
        return (
          <div key={id} className="rc-highlight-group">
            {rects.map((rect, index) => (
              <button
                key={`${id}:${index}`}
                type="button"
                className="rc-highlight-rect"
                style={rectangleStyle(rect)}
                data-author={author}
                data-region={anchor.kind === 'region' || undefined}
                data-focused={isFocused || undefined}
                data-selected={isSelected || undefined}
                data-lineage={isLineage || undefined}
                data-pulse={isPulsed || undefined}
                data-pending-deletion={pendingDeletion || undefined}
                title={`${code}${text ? `: ${text}` : ''}`}
                aria-label={`${code}${text ? `: ${text}` : ''}`}
                onMouseEnter={() => onHoverAnnotation(id)}
                onMouseLeave={() => onHoverAnnotation(null)}
                onClick={(e) => {
                  e.stopPropagation()
                  if (selecting || e.shiftKey) onSelectToggle(id)
                  else onFocusAnnotation(id)
                }}
              />
            ))}
            {inPlace && first && (
              <span
                className="rc-inplace-badge"
                style={{ left: `${first.x * 100}%`, top: `${first.y * 100}%` }}
                data-author={author}
                data-region={anchor.kind === 'region' || undefined}
                data-focused={isFocused || undefined}
                data-selected={isSelected || undefined}
                data-pending-deletion={pendingDeletion || undefined}
              >
                {code}
              </span>
            )}
            {inPlace && isFocused && first && (
              <InPlaceMicroBar
                annotation={annotation}
                style={{ left: `${first.x * 100}%`, top: `${first.y * 100}%` }}
                busy={busy}
                running={running}
                onSummonOne={onSummonOne}
                onStartReply={onStartReply}
                onKeep={onKeepAnnotation}
                onDelete={onDeleteAnnotation}
                t={t}
              />
            )}
          </div>
        )
      })}
    </div>
  )
})

function RegionCapture({
  t, instructions, onAdd, cancel,
}: {
  t: Translate
  instructions: string
  onAdd(rect: Rect): void
  cancel(): void
}) {
  const boardRef = useRef<HTMLDivElement>(null)
  const pointer = useRef<{ id: number; start: Point; bounds: DOMRectReadOnly } | null>(null)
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

  function pointAt(event: PointerEvent<HTMLDivElement>, bounds?: DOMRectReadOnly) {
    return normalizedPoint(event.clientX, event.clientY, bounds ?? event.currentTarget.getBoundingClientRect())
  }

  function start(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0 || pointer.current) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.focus({ preventScroll: true })
    event.currentTarget.setPointerCapture(event.pointerId)
    const bounds = event.currentTarget.getBoundingClientRect()
    const point = pointAt(event, bounds)
    pointer.current = { id: event.pointerId, start: point, bounds }
    setCursor(point)
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary) return
    const current = pointer.current
    const bounds = current?.id === event.pointerId ? current.bounds : undefined
    const point = pointAt(event, bounds)
    setCursor(point)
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
    const point = pointAt(event, current.bounds)
    resetPointer(event)
    const rect = rectBetween(current.start, point)
    if (rect.width * current.bounds.width >= 3 && rect.height * current.bounds.height >= 3) onAdd(rect)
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
