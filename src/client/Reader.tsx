import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, PointerEvent, ReactNode, RefObject } from 'react'
import type { PageViewport, PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, PDFWorker, RenderTask, TextLayer } from 'pdfjs-dist'
import { MAX_QUOTE } from '../lib/contract.js'
import type { Anchor, Annotation, MaterialSummary, Rect, WorkbenchApi } from '../lib/contract.js'
import { readerStyles } from './reader-style.js'

export type ReaderKey = 'readerLoading' | 'readerError' | 'downloadOriginal' | 'previousPage' | 'nextPage'
  | 'highlightText' | 'highlightRegion' | 'cancelRegion' | 'readerRegionInstructions' | 'readerUnsupported' | 'page'

type ReaderProps = {
  material: MaterialSummary
  annotations: readonly Annotation[]
  focusId?: string | null
  readMaterial: WorkbenchApi['readMaterial']
  onAdd(anchor: Anchor): void
  t: (key: ReaderKey) => string
}

type Point = { x: number; y: number }
type Content =
  | { kind: 'text'; url: string; text: string }
  | { kind: 'pdf'; url: string; bytes: Uint8Array<ArrayBuffer> }
  | { kind: 'image' | 'unsupported'; url: string }
  | { kind: 'error'; url?: string }
type ViewProps = Pick<ReaderProps, 'material' | 'annotations' | 'focusId' | 'onAdd' | 't'> & { url: string }

// pdfjs-dist 6.3.289, src/display/api.js (PDFWorker, getDocument), src/display/text_layer.js (TextLayer).
// These trusted inputs come from scripts/build.mts and contain no material bytes.
declare const RESONANCE_PDF_WORKER_SOURCE: string
declare const RESONANCE_PDF_DATA: Record<string, Record<string, string>>
const PDF_RECT_LIMIT = 200 // Kept in sync with the Host's PDF anchor schema.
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

export function Reader(props: ReaderProps) {
  return <MaterialReader key={`${props.material.id}:${props.material.format}`} {...props} />
}

function MaterialReader({ material, annotations, focusId, readMaterial, onAdd, t }: ReaderProps) {
  const [content, setContent] = useState<Content | null>(null)
  const root = useRef<HTMLElement>(null)
  const { id, format } = material
  const ownAnnotations = useMemo(() => annotations.filter(item => item.anchor?.materialId === id), [annotations, id])
  const articleFocused = ownAnnotations.some(item => item.id === focusId && item.anchor?.kind === 'article')

  useEffect(() => {
    const lifetime = new AbortController()
    let url: string | undefined
    setContent(null)
    void (async () => {
      try {
        const bytes = await readMaterial(id, lifetime.signal)
        if (lifetime.signal.aborted) return
        const mime = format === 'image' ? rasterMime(bytes) : null
        url = URL.createObjectURL(new Blob([bytes], { type: mime ?? 'application/octet-stream' }))
        if (format === 'text') {
          const text = new TextDecoder().decode(bytes)
          setContent({ kind: 'text', url, text })
        } else if (format === 'pdf') {
          setContent({ kind: 'pdf', url, bytes })
        } else {
          setContent({ kind: mime ? 'image' : 'unsupported', url })
        }
      } catch {
        if (!lifetime.signal.aborted) setContent({ kind: 'error', url })
      }
    })()
    return () => {
      lifetime.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [id, format, readMaterial])

  useLayoutEffect(() => {
    if (articleFocused) root.current?.scrollIntoView({ block: 'nearest' })
  }, [articleFocused, focusId])

  const view = { material, annotations: ownAnnotations, focusId, onAdd, t }
  let body: ReactNode
  switch (content?.kind) {
    case 'text':
      body = <TextReader {...view} url={content.url} text={content.text} />
      break
    case 'pdf':
      body = <PdfReader {...view} url={content.url} bytes={content.bytes} />
      break
    case 'image':
      body = <ImageReader {...view} url={content.url} />
      break
    default:
      body = <>
        {content?.url && <ReaderToolbar material={material} t={t} url={content.url} />}
        <ReaderStatus t={t} state={content?.kind ?? 'loading'} />
      </>
  }
  return <section className="resonance-reader" aria-label={material.name} ref={root}>
    <style>{readerStyles}</style>
    {body}
  </section>
}

function ReaderToolbar({ material, t, url, children }: Pick<ViewProps, 'material' | 't' | 'url'> & { children?: ReactNode }) {
  return <div className="resonance-reader__toolbar">
    {children}
    <a className="resonance-reader__control" href={url} download={material.name}>{t('downloadOriginal')}</a>
  </div>
}

function ReaderStatus({ t, state }: Pick<ViewProps, 't'> & { state: 'loading' | 'error' | 'unsupported' }) {
  const key = { loading: 'readerLoading', error: 'readerError', unsupported: 'readerUnsupported' } as const
  return <p className="resonance-reader__status" role={state === 'error' ? 'alert' : 'status'}>{t(key[state])}</p>
}

function selectedRange(root: HTMLElement | null): Range | null {
  const selection = root?.ownerDocument.getSelection()
  if (!root || !selection || selection.rangeCount !== 1 || selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  return root.contains(range.startContainer) && root.contains(range.endContainer) ? range : null
}

function useSelection(root: RefObject<HTMLElement | null>, enabled: boolean) {
  const [selected, setSelected] = useState(false)
  useEffect(() => {
    const doc = root.current?.ownerDocument
    const update = () => setSelected(enabled && selectedRange(root.current) !== null)
    update()
    if (!enabled || !doc) return
    doc.addEventListener('selectionchange', update)
    return () => doc.removeEventListener('selectionchange', update)
  }, [root, enabled])
  return enabled && selected
}

function HighlightText({ enabled, onClick, t }: Pick<ViewProps, 't'> & { enabled: boolean; onClick(): void }) {
  return <button type="button" className="resonance-reader__control" disabled={!enabled}
    onMouseDown={event => event.preventDefault()} onClick={onClick}>{t('highlightText')}</button>
}

/** Cap offsets in UTF-16 and keep a surrogate pair together at the cap. */
function boundedEnd(text: string, start: number, end: number, limit: number): number {
  const boundary = Math.min(end, start + limit)
  const next = text.charCodeAt(boundary)
  const previous = text.charCodeAt(boundary - 1)
  return boundary > start && next >= 0xdc00 && next <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff
    ? boundary - 1 : boundary
}

type TextHighlight = { id: string; anchor: Extract<Anchor, { kind: 'text' }> }

function TextReader(props: ViewProps & { text: string }) {
  const { material, annotations, focusId, onAdd, t, text } = props
  const source = useRef<HTMLPreElement>(null)
  const target = useRef<HTMLElement>(null)
  const selected = useSelection(source, true)
  const [highlights, focused] = useMemo(() => {
    const spans: TextHighlight[] = []
    for (const { id, anchor } of annotations) {
      if (anchor?.kind === 'text' && anchor.start >= 0 && anchor.end > anchor.start && anchor.end <= text.length) {
        spans.push({ id, anchor })
      }
    }
    return [spans, spans.find(item => item.id === focusId)?.anchor] as const
  }, [annotations, focusId, text.length])

  const sections = useMemo(() => {
    // Split at annotation boundaries so overlapping anchors still form one exact text stream.
    const edges = new Map<number, number>([[0, 0], [text.length, 0]])
    for (const { anchor: { start, end } } of highlights) {
      edges.set(start, (edges.get(start) ?? 0) + 1)
      edges.set(end, (edges.get(end) ?? 0) - 1)
    }
    const positions = Array.from(edges.keys()).sort((a, b) => a - b)
    let active = 0
    return positions.slice(0, -1).map((start, index) => {
      active += edges.get(start) ?? 0
      return { start, end: positions[index + 1], highlighted: active > 0 }
    })
  }, [highlights, text.length])

  useLayoutEffect(() => {
    target.current?.scrollIntoView({ block: 'nearest' })
  }, [focused?.start, focused?.end, focusId])

  function highlight() {
    const root = source.current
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
    onAdd({ kind: 'text', materialId: material.id, start, end, quote })
  }

  return <>
    <ReaderToolbar {...props}><HighlightText t={t} enabled={selected} onClick={highlight} /></ReaderToolbar>
    <pre className="resonance-reader__view resonance-reader__text" tabIndex={0} ref={source}>{sections.map(({ start, end, highlighted }) => {
      const segment = text.slice(start, end)
      const focusedSegment = focused && start >= focused.start && end <= focused.end
      return highlighted
        ? <mark key={start} data-focused={focusedSegment || undefined}
          ref={start === focused?.start ? target : undefined}>{segment}</mark>
        : segment
    })}</pre>
  </>
}

/** PDF.js calls this with names from its own resource tables. The factory serves bundled data. */
class EmbeddedPdfData {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const group = Object.hasOwn(RESONANCE_PDF_DATA, kind) ? RESONANCE_PDF_DATA[kind] : undefined
    if (!group || !Object.hasOwn(group, filename)) throw new Error('PDF resource unavailable')
    return Uint8Array.from(atob(group[filename]), character => character.charCodeAt(0))
  }
}

type PdfDocument = { document: PDFDocumentProxy; TextLayer: typeof TextLayer; disableAnnotations: number }

function PdfReader(props: ViewProps & { bytes: Uint8Array<ArrayBuffer> }) {
  const [pdf, setPdf] = useState<PdfDocument | 'error' | null>(null)
  const [page, setPage] = useState(1)
  const { annotations, bytes, focusId, t } = props
  const focused = annotations.find(item => item.id === focusId)?.anchor
  const requestedPage = focused?.kind === 'pdf-text' || focused?.kind === 'region' ? focused.page : undefined
  const pageCount = pdf && pdf !== 'error' ? pdf.document.numPages : undefined

  useEffect(() => {
    const lifetime = new AbortController()
    let workerUrl: string | undefined
    let port: Worker | undefined
    let worker: PDFWorker | undefined
    let task: PDFDocumentLoadingTask | undefined
    let textLayerClass: typeof TextLayer | undefined

    function release() {
      worker?.destroy()
      port?.terminate()
      textLayerClass?.cleanup()
      if (workerUrl) URL.revokeObjectURL(workerUrl)
      worker = undefined
      port = undefined
      workerUrl = undefined
    }

    function workerError(event: Event) {
      event.preventDefault()
      setPdf('error')
      dispose()
    }

    void (async () => {
      try {
        const { AnnotationMode, PDFWorker, TextLayer, getDocument } = await import('pdfjs-dist')
        if (lifetime.signal.aborted) return
        textLayerClass = TextLayer
        workerUrl = URL.createObjectURL(new Blob([RESONANCE_PDF_WORKER_SOURCE], { type: 'text/javascript' }))
        port = new Worker(workerUrl, { type: 'module', name: 'resonance-pdf' })
        port.addEventListener('error', workerError, { signal: lifetime.signal })
        port.addEventListener('messageerror', workerError, { signal: lifetime.signal })
        worker = PDFWorker.create({ port })
        task = getDocument({
          data: bytes.slice(), worker, useWorkerFetch: false, useWasm: false, enableXfa: false,
          cMapUrl: 'cmaps/', standardFontDataUrl: 'standard_fonts/', BinaryDataFactory: EmbeddedPdfData,
          maxImageSize: MAX_CANVAS_PIXELS, disableFontFace: true, useSystemFonts: true,
        })
        const document = await task.promise
        if (lifetime.signal.aborted) return
        URL.revokeObjectURL(workerUrl)
        workerUrl = undefined
        setPdf({ document, TextLayer, disableAnnotations: AnnotationMode.DISABLE })
      } catch {
        if (!lifetime.signal.aborted) setPdf('error')
        dispose()
      }
    })()

    function dispose() {
      if (lifetime.signal.aborted) return
      lifetime.abort()
      if (!task || !port) {
        release()
        return
      }
      const closing = task
      task = undefined
      // Allow PDF.js to release its page resources, with bounded worker teardown.
      const force = window.setTimeout(release, 1000)
      void closing.destroy().catch(() => {}).finally(() => {
        window.clearTimeout(force)
        release()
      })
    }

    return dispose
  }, [bytes])

  useLayoutEffect(() => {
    if (requestedPage !== undefined && pageCount !== undefined && requestedPage >= 1 && requestedPage <= pageCount) {
      setPage(requestedPage)
    }
  }, [requestedPage, focusId, pageCount])

  if (!pdf || pdf === 'error') return <>
    <ReaderToolbar {...props} />
    <ReaderStatus t={t} state={pdf === 'error' ? 'error' : 'loading'} />
  </>

  const pagination = <div className="resonance-reader__pagination">
    <button type="button" className="resonance-reader__control" disabled={page <= 1}
      onClick={() => setPage(value => Math.max(1, value - 1))}>{t('previousPage')}</button>
    <span aria-live="polite">{t('page')} {page} / {pdf.document.numPages}</span>
    <button type="button" className="resonance-reader__control" disabled={page >= pdf.document.numPages}
      onClick={() => setPage(value => Math.min(pdf.document.numPages, value + 1))}>{t('nextPage')}</button>
  </div>

  return <PdfPage {...props} pdf={pdf} page={page} pagination={pagination} />
}

function PdfPage(props: ViewProps & { pdf: PdfDocument; page: number; pagination: ReactNode }) {
  const { material, pdf, page, pagination, annotations, focusId, onAdd, t } = props
  const [pageResult, setPageResult] = useState<{ page: number; proxy: PDFPageProxy | 'error' } | null>(null)
  const [paint, setPaint] = useState<{ viewport: PageViewport; state: 'ready' | 'error' } | null>(null)
  const [activeRegion, setActiveRegion] = useState(false)
  const [width, setWidth] = useState(0)
  const well = useRef<HTMLDivElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const textLayer = useRef<HTMLDivElement>(null)
  const regionButton = useRef<HTMLButtonElement>(null)
  const instructions = useId()
  const proxy = pageResult?.page === page ? pageResult.proxy : null
  const viewport = useMemo(() => {
    if (!proxy || proxy === 'error' || width <= 0) return null
    const base = proxy.getViewport({ scale: 1 })
    if (base.width <= 0 || base.height <= 0 || !Number.isFinite(base.width * base.height)) return null
    return proxy.getViewport({ scale: Math.min(4 / 3, width / base.width, MAX_CANVAS_AXIS / base.height) })
  }, [proxy, width])
  const rendered = viewport && paint?.viewport === viewport ? paint.state : 'loading'
  const loaded = rendered === 'ready'
  const region = loaded && activeRegion
  const failed = proxy === 'error' || rendered === 'error' || (proxy !== null && width > 0 && !viewport)
  const selected = useSelection(textLayer, loaded && !region)

  useLayoutEffect(() => {
    setActiveRegion(false)
    if (well.current) well.current.scrollTop = 0
  }, [page])

  useLayoutEffect(() => {
    const element = well.current
    if (!element) return
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)))
    observer.observe(element)
    setWidth(element.clientWidth)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    let disposed = false
    void pdf.document.getPage(page).then(
      value => { if (!disposed) setPageResult({ page, proxy: value }) },
      () => { if (!disposed) setPageResult({ page, proxy: 'error' }) },
    )
    return () => { disposed = true }
  }, [page, pdf])

  useEffect(() => {
    const bitmap = canvas.current
    const layer = textLayer.current
    if (!proxy || proxy === 'error' || !viewport || !bitmap || !layer) return
    let disposed = false
    let task: RenderTask | undefined
    let selectable: TextLayer | undefined

    void (async () => {
      try {
        const resolution = Math.min(window.devicePixelRatio || 1,
          MAX_CANVAS_AXIS / viewport.width, MAX_CANVAS_AXIS / viewport.height,
          Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)))
        bitmap.width = Math.max(1, Math.floor(viewport.width * resolution))
        bitmap.height = Math.max(1, Math.floor(viewport.height * resolution))
        task = proxy.render({ canvas: bitmap, viewport, annotationMode: pdf.disableAnnotations,
          transform: [bitmap.width / viewport.width, 0, 0, bitmap.height / viewport.height, 0, 0] })
        await task.promise
        task = undefined
      } catch {
        if (!disposed) setPaint({ viewport, state: 'error' })
        return
      }
      if (disposed) return

      try {
        selectable = new pdf.TextLayer({ textContentSource: proxy.streamTextContent(), container: layer, viewport })
        const sideways = viewport.rotation % 180 !== 0
        layer.style.width = `${sideways ? viewport.height : viewport.width}px`
        layer.style.height = `${sideways ? viewport.width : viewport.height}px`
        await selectable.render()
      } catch {
        if (!disposed) layer.replaceChildren()
      }
      if (!disposed) setPaint({ viewport, state: 'ready' })
    })()

    return () => {
      disposed = true
      task?.cancel()
      selectable?.cancel()
      layer.replaceChildren()
      bitmap.width = bitmap.height = 0
    }
  }, [proxy, viewport, pdf])

  useEffect(() => () => { if (proxy && proxy !== 'error') proxy.cleanup() }, [proxy])

  function highlight() {
    const source = textLayer.current
    const range = selectedRange(source)
    if (!source || !range || !surface.current) return
    const selection = pdfSelection(source, range, surface.current.getBoundingClientRect())
    if (!selection) return
    source.ownerDocument.getSelection()?.removeAllRanges()
    onAdd({ kind: 'pdf-text', materialId: material.id, page, ...selection })
  }

  function cancelRegion() {
    setActiveRegion(false)
    regionButton.current?.focus({ preventScroll: true })
  }

  return <>
    <ReaderToolbar {...props}>
      {pagination}
      <HighlightText t={t} enabled={selected} onClick={highlight} />
      <RegionButton t={t} enabled={loaded} active={activeRegion} buttonRef={regionButton} onClick={() => {
        if (selectedRange(textLayer.current)) textLayer.current?.ownerDocument.getSelection()?.removeAllRanges()
        setActiveRegion(value => !value)
      }} />
    </ReaderToolbar>
    {region && <RegionInstructions t={t} id={instructions} />}
    {!loaded && <ReaderStatus t={t} state={failed ? 'error' : 'loading'} />}
    <div className="resonance-reader__view resonance-reader__pdf-well" ref={well}
      tabIndex={loaded ? 0 : undefined} role="group" aria-label={`${t('page')} ${page}`}>
      {viewport && <div className="resonance-reader__surface" ref={surface}
        style={{ width: viewport.width, height: viewport.height }} hidden={failed}>
        <canvas className="resonance-reader__bitmap" ref={canvas} aria-hidden="true" />
        <div className="resonance-reader__pdf-text" ref={textLayer}
          style={{ '--total-scale-factor': viewport.scale * viewport.userUnit } as CSSProperties} />
        {loaded && <PageHighlights annotations={annotations} focusId={focusId} page={page} />}
        {region && <RegionCapture t={t} instructions={instructions} cancel={cancelRegion} onAdd={rect => {
          cancelRegion()
          onAdd({ kind: 'region', materialId: material.id, page, rect })
        }} />}
      </div>}
    </div>
  </>
}

function ImageReader(props: ViewProps) {
  const { annotations, focusId, material, onAdd, t, url } = props
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [region, setRegion] = useState(false)
  const regionButton = useRef<HTMLButtonElement>(null)
  const instructions = useId()
  const loaded = status === 'ready'

  function cancelRegion() {
    setRegion(false)
    regionButton.current?.focus({ preventScroll: true })
  }

  return <>
    <ReaderToolbar {...props}>
      <RegionButton t={t} enabled={loaded} active={region} buttonRef={regionButton} onClick={() => setRegion(value => !value)} />
    </ReaderToolbar>
    {region && loaded && <RegionInstructions t={t} id={instructions} />}
    <div className="resonance-reader__view" hidden={status === 'error'} tabIndex={loaded ? 0 : undefined}>
      <div className="resonance-reader__surface resonance-reader__image-surface">
        <img className="resonance-reader__image" src={url} alt={material.name} draggable={false}
          onLoad={() => setStatus('ready')} onError={() => setStatus('error')} />
        {loaded && <PageHighlights annotations={annotations} focusId={focusId} page={1} />}
        {region && loaded && <RegionCapture t={t} instructions={instructions} cancel={cancelRegion} onAdd={rect => {
          cancelRegion()
          onAdd({ kind: 'region', materialId: material.id, page: 1, rect })
        }} />}
      </div>
    </div>
    {!loaded && <ReaderStatus t={t} state={status} />}
  </>
}

function clamp(value: number) {
  return Math.min(1, Math.max(0, value))
}

function normalizedPoint(clientX: number, clientY: number, bounds: DOMRectReadOnly): Point {
  return { x: clamp((clientX - bounds.left) / bounds.width), y: clamp((clientY - bounds.top) / bounds.height) }
}

function rectBetween(first: Point, second: Point): Rect {
  return { x: Math.min(first.x, second.x), y: Math.min(first.y, second.y),
    width: Math.abs(first.x - second.x), height: Math.abs(first.y - second.y) }
}

function pdfSelection(layer: HTMLElement, selection: Range, bounds: DOMRectReadOnly) {
  if (!(bounds.width > 0 && bounds.height > 0)) return null
  const walker = layer.ownerDocument.createTreeWalker(layer, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
    acceptNode: node => node.nodeType === Node.TEXT_NODE || node.nodeName === 'BR'
      ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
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
    const fragments = Array.from(run.getClientRects(), rect => rectBetween(
      normalizedPoint(rect.left, rect.top, bounds), normalizedPoint(rect.right, rect.bottom, bounds),
    )).filter(rect => rect.width > 0 && rect.height > 0)
    if (rects.length + fragments.length > PDF_RECT_LIMIT) break
    rects.push(...fragments)
    quote += text.slice(start, end)
    if (end < stop) break
  }
  return quote.trim() && rects.length ? { quote, rects } : null
}

function rectangleStyle({ x, y, width, height }: Rect): CSSProperties {
  return { left: `${x * 100}%`, top: `${y * 100}%`, width: `${width * 100}%`, height: `${height * 100}%` }
}

function PageHighlights({ annotations, focusId, page }: Pick<ViewProps, 'annotations' | 'focusId'> & { page: number }) {
  const target = useRef<HTMLSpanElement>(null)
  const focused = annotations.find(({ anchor, id }) => id === focusId &&
    (anchor?.kind === 'pdf-text' || anchor?.kind === 'region') && anchor.page === page)

  useLayoutEffect(() => {
    target.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [focused?.id, page])

  return <div className="resonance-reader__highlights" aria-hidden="true">
    {annotations.map(({ id, anchor }) => {
      if ((anchor?.kind !== 'pdf-text' && anchor?.kind !== 'region') || anchor.page !== page) return null
      const rects = anchor.kind === 'region' ? [anchor.rect] : anchor.rects
      return rects.map((rect, index) => <span key={`${id}:${index}`} style={rectangleStyle(rect)}
        className="resonance-reader__rect" data-region={anchor.kind === 'region' || undefined}
        data-focused={id === focused?.id || undefined} ref={id === focused?.id && index === 0 ? target : undefined} />)
    })}
  </div>
}

function RegionButton({ t, enabled, active, buttonRef, onClick }: Pick<ViewProps, 't'> & {
  enabled: boolean; active: boolean; buttonRef: RefObject<HTMLButtonElement | null>; onClick(): void
}) {
  return <button type="button" className="resonance-reader__control" ref={buttonRef} disabled={!enabled && !active}
    onClick={onClick}>{t(active ? 'cancelRegion' : 'highlightRegion')}</button>
}

function RegionInstructions({ t, id }: Pick<ViewProps, 't'> & { id: string }) {
  return <p id={id} className="resonance-reader__status">{t('readerRegionInstructions')}</p>
}

function RegionCapture({ t, instructions, onAdd, cancel }: Pick<ViewProps, 't'> & {
  instructions: string; onAdd(rect: Rect): void; cancel(): void
}) {
  const board = useRef<HTMLDivElement>(null)
  const cursorElement = useRef<HTMLSpanElement>(null)
  const pointer = useRef<{ id: number; start: Point } | null>(null)
  const revealCursor = useRef(false)
  const [firstCorner, setFirstCorner] = useState<Point | null>(null)
  const [cursor, setCursor] = useState<Point>({ x: 0.5, y: 0.5 })
  const [dragPreview, setDragPreview] = useState<Rect | null>(null)

  useLayoutEffect(() => { board.current?.focus({ preventScroll: true }) }, [])
  useLayoutEffect(() => {
    if (!revealCursor.current) return
    revealCursor.current = false
    cursorElement.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [cursor])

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
      case 'Enter':
        cursorElement.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        choose(cursor)
        break
      case 'ArrowLeft': setCursor({ ...cursor, x: clamp(cursor.x - step) }); break
      case 'ArrowRight': setCursor({ ...cursor, x: clamp(cursor.x + step) }); break
      case 'ArrowUp': setCursor({ ...cursor, y: clamp(cursor.y - step) }); break
      case 'ArrowDown': setCursor({ ...cursor, y: clamp(cursor.y + step) }); break
      default: return
    }
    revealCursor.current = event.key.startsWith('Arrow')
    event.preventDefault()
    event.stopPropagation()
  }

  const preview = dragPreview ?? (firstCorner && rectBetween(firstCorner, cursor))
  return <div className="resonance-reader__capture" role="group" tabIndex={0} ref={board}
    aria-label={t('highlightRegion')} aria-describedby={instructions}
    onKeyDown={keyDown} onPointerDown={start} onPointerMove={move} onPointerUp={finish}
    onPointerCancel={resetPointer} onLostPointerCapture={resetPointer}>
    {preview && <span aria-hidden="true" className="resonance-reader__rect" data-region="true" data-focused="true"
      style={rectangleStyle(preview)} />}
    <span aria-hidden="true" className="resonance-reader__cursor" ref={cursorElement}
      style={{ left: `${cursor.x * 100}%`, top: `${cursor.y * 100}%` }} />
  </div>
}
