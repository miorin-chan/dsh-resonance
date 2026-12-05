/** PDF processing runs off the Host event loop in a persistent worker caching parsed documents. */
import { parentPort } from 'node:worker_threads'
import { getDocumentProxy, renderPageAsImage } from 'unpdf'
import type { PdfOutlineEntry, Rect } from '../core/contract.js'
import { findPageSearchMatches, type PdfSearchMatch } from '../core/geometry.js'
import { locatePdfTextItems, type PdfRawTextItem, type PdfViewportInfo } from './anchor-resolve.js'

export interface PdfPageRequest {
  readonly bytes: Uint8Array
  readonly page: number
  readonly visual: boolean
}

export type PdfPageResult =
  | {
      readonly ok: true
      readonly pages: number
      readonly text: string
      readonly image?: Uint8Array
      readonly imageWidth?: number
      readonly imageHeight?: number
      readonly visualError?: string
      readonly outline?: readonly PdfOutlineEntry[]
      readonly outlineTruncated?: boolean
    }
  | { readonly ok: false; readonly errorCode?: 'pdf-page-out-of-range'; readonly pages?: number; readonly message: string }

export type PdfPageCountResult =
  | {
      readonly ok: true
      readonly pages: number
      readonly outline?: readonly PdfOutlineEntry[]
      readonly outlineTruncated?: boolean
    }
  | { readonly ok: false; readonly message: string }

export type PdfSearchResult =
  | {
      readonly ok: true
      readonly pages: number
      readonly matches: readonly PdfSearchMatch[]
      readonly truncated: boolean
    }
  | { readonly ok: false; readonly message: string }

export type PdfLocateQuoteResult =
  | { readonly ok: true; readonly pages: number; readonly quote: string; readonly rects: readonly Rect[] }
  | {
      readonly ok: false
      readonly errorCode?: 'pdf-page-out-of-range' | 'quote-mismatch'
      readonly pages?: number
      readonly message: string
    }

export type PdfWorkerCommand =
  | {
      readonly kind: 'read'
      readonly id: number
      readonly docKey: string
      readonly bytes?: Uint8Array
      readonly page: number
      readonly visual: boolean
      readonly outline?: boolean
    }
  | {
      readonly kind: 'page-count'
      readonly id: number
      readonly docKey: string
      readonly bytes?: Uint8Array
      readonly outline?: boolean
    }
  | {
      readonly kind: 'search'
      readonly id: number
      readonly docKey: string
      readonly bytes?: Uint8Array
      readonly query: string
      readonly limit: number
    }
  | {
      readonly kind: 'locate-quote'
      readonly id: number
      readonly docKey: string
      readonly bytes?: Uint8Array
      readonly page: number
      readonly quote: string
      readonly occurrence?: number
      readonly contextBefore?: string
      readonly contextAfter?: string
    }
  | { readonly kind: 'shutdown' }

export type PdfWorkerReply =
  | {
      readonly id: number
      readonly ok: true
      readonly pages: number
      readonly text?: string
      readonly image?: Uint8Array
      readonly imageWidth?: number
      readonly imageHeight?: number
      readonly visualError?: string
      readonly quote?: string
      readonly rects?: readonly Rect[]
      readonly outline?: readonly PdfOutlineEntry[]
      readonly outlineTruncated?: boolean
      readonly matches?: readonly PdfSearchMatch[]
      readonly truncated?: boolean
    }
  | { readonly id: number; readonly ok: false; readonly cacheMiss: true }
  | {
      readonly id: number
      readonly ok: false
      readonly errorCode?: 'pdf-page-out-of-range' | 'quote-mismatch'
      readonly pages?: number
      readonly message: string
    }

const MAX_WORKER_DOCS = 4
const MAX_OUTLINE_ITEMS = 200

type DocumentProxy = Awaited<ReturnType<typeof getDocumentProxy>>

interface CachedPageText {
  readonly text: string
  readonly items: readonly PdfRawTextItem[]
  readonly viewport: PdfViewportInfo
}

interface CachedOutline {
  readonly items: readonly PdfOutlineEntry[]
  readonly truncated: boolean
}

interface CachedPdfDocument {
  readonly doc: DocumentProxy
  readonly pageTexts: Map<number, CachedPageText>
  outline?: CachedOutline
}

interface RawOutlineNode {
  readonly title?: unknown
  readonly dest?: unknown
  readonly items?: unknown
}

const docs = new Map<string, CachedPdfDocument>()

async function openCachedDocument(docKey: string, bytes: Uint8Array): Promise<CachedPdfDocument> {
  // unpdf 2.2.2 supplies its own serverless PDF.js build and an optional local canvas renderer.
  const doc = await getDocumentProxy(bytes, { disableFontFace: true, useSystemFonts: false })
  while (docs.size >= MAX_WORKER_DOCS) {
    const oldestKey = docs.keys().next().value
    if (oldestKey === undefined) break
    const oldest = docs.get(oldestKey)
    docs.delete(oldestKey)
    if (oldest) await oldest.doc.loadingTask.destroy().catch(() => undefined)
  }
  const entry: CachedPdfDocument = { doc, pageTexts: new Map() }
  docs.set(docKey, entry)
  return entry
}

async function ensureEntry(
  docKey: string,
  bytes?: Uint8Array,
): Promise<{ readonly entry: CachedPdfDocument } | { readonly cacheMiss: true }> {
  let entry = docs.get(docKey)
  if (entry) {
    docs.delete(docKey)
    docs.set(docKey, entry)
    return { entry }
  }
  if (!bytes) return { cacheMiss: true }
  entry = await openCachedDocument(docKey, bytes)
  return { entry }
}

async function getPageTextData(
  entry: CachedPdfDocument,
  pageNumber: number,
  cleanupProxy = true,
): Promise<CachedPageText> {
  let cached = entry.pageTexts.get(pageNumber)
  if (cached !== undefined) return cached
  const proxy = await entry.doc.getPage(pageNumber)
  const viewport = proxy.getViewport({ scale: 1 })
  const content = await proxy.getTextContent()
  if (cleanupProxy) {
    try {
      proxy.cleanup()
    } catch {
      // Ignore optional proxy cleanup errors
    }
  }
  const items: PdfRawTextItem[] = []
  for (const item of content.items) {
    if (!('str' in item)) continue
    items.push({
      str: item.str,
      transform: item.transform,
      width: item.width,
      height: item.height,
      hasEOL: item.hasEOL,
    })
  }
  const text = items.map((item) => item.str + (item.hasEOL ? '\n' : ' ')).join('').trimEnd()
  cached = {
    text,
    items,
    viewport: { width: viewport.width, height: viewport.height, transform: viewport.transform },
  }
  entry.pageTexts.set(pageNumber, cached)
  return cached
}

function pngDimensions(bytes: Uint8Array): { readonly width: number; readonly height: number } | null {
  if (bytes.byteLength < 24) return null
  if (bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const width = view.getUint32(16, false)
  const height = view.getUint32(20, false)
  return width > 0 && height > 0 ? { width, height } : null
}

async function resolveOutlinePage(doc: DocumentProxy, dest: unknown): Promise<number | null> {
  if (!dest) return null
  try {
    const resolved = typeof dest === 'string'
      ? await doc.getDestination(dest)
      : dest
    const ref = Array.isArray(resolved) ? resolved[0] : null
    let cand: number | null = null
    if (typeof ref === 'number') {
      cand = ref + 1
    } else if (ref && typeof ref === 'object') {
      cand = (await doc.getPageIndex(ref as never)) + 1
    }
    return cand !== null && Number.isInteger(cand) && cand >= 1 && cand <= doc.numPages ? cand : null
  } catch {
    return null
  }
}

async function getOutlineData(entry: CachedPdfDocument): Promise<CachedOutline> {
  if (entry.outline !== undefined) return entry.outline
  let raw: unknown
  try {
    raw = await entry.doc.getOutline()
  } catch {
    raw = null
  }
  const items: PdfOutlineEntry[] = []
  let truncated = false

  async function walk(nodes: readonly RawOutlineNode[] | null | undefined, depth: number): Promise<void> {
    if (!Array.isArray(nodes) || truncated) return
    for (const node of nodes) {
      if (truncated) return
      const title = typeof node?.title === 'string'
        ? node.title.replace(/[\u0000-\u001f\s]+/g, ' ').trim()
        : ''
      if (title) {
        if (items.length >= MAX_OUTLINE_ITEMS) {
          truncated = true
          return
        }
        const page = await resolveOutlinePage(entry.doc, node.dest)
        items.push({ title, depth: Math.min(depth, 4), page })
      }
      if (Array.isArray(node?.items) && node.items.length > 0) {
        await walk(node.items as readonly RawOutlineNode[], title ? depth + 1 : depth)
      }
    }
  }

  await walk(raw as readonly RawOutlineNode[] | null | undefined, 0)
  entry.outline = { items, truncated }
  return entry.outline
}

async function handleRead(cmd: Extract<PdfWorkerCommand, { kind: 'read' }>): Promise<{
  readonly reply: PdfWorkerReply
  readonly transfer?: ArrayBuffer[]
}> {
  const resolved = await ensureEntry(cmd.docKey, cmd.bytes)
  if ('cacheMiss' in resolved) {
    return { reply: { id: cmd.id, ok: false, cacheMiss: true } }
  }
  const { entry } = resolved

  if (cmd.page < 1 || cmd.page > entry.doc.numPages) {
    return {
      reply: {
        id: cmd.id,
        ok: false,
        errorCode: 'pdf-page-out-of-range',
        pages: entry.doc.numPages,
        message: `This PDF has ${entry.doc.numPages} pages.`,
      },
    }
  }

  const { text, viewport } = await getPageTextData(entry, cmd.page, !cmd.visual)
  const outlineData = cmd.outline ? await getOutlineData(entry) : undefined
  const outlineExtra = outlineData
    ? { outline: outlineData.items, ...(outlineData.truncated ? { outlineTruncated: true } : {}) }
    : undefined

  if (!cmd.visual) {
    return { reply: { id: cmd.id, ok: true, pages: entry.doc.numPages, text, ...outlineExtra } }
  }

  try {
    const scale = Math.min(2, 1400 / Math.max(viewport.width, viewport.height))
    const rendered = await renderPageAsImage(entry.doc, cmd.page, {
      scale,
      format: 'png',
      canvasImport: () => import('@napi-rs/canvas'),
    })
    const image = rendered instanceof Uint8Array ? rendered : new Uint8Array(rendered)
    const dims = pngDimensions(image) ?? {
      width: Math.max(1, Math.round(viewport.width * scale)),
      height: Math.max(1, Math.round(viewport.height * scale)),
    }
    const transfer = image.byteOffset === 0
      && image.byteLength === image.buffer.byteLength
      && image.buffer instanceof ArrayBuffer
      ? [image.buffer]
      : undefined
    return {
      reply: {
        id: cmd.id,
        ok: true,
        pages: entry.doc.numPages,
        text,
        image,
        imageWidth: dims.width,
        imageHeight: dims.height,
        ...outlineExtra,
      },
      transfer,
    }
  } catch (error) {
    return {
      reply: {
        id: cmd.id,
        ok: true,
        pages: entry.doc.numPages,
        text,
        visualError: error instanceof Error ? error.message : String(error),
        ...outlineExtra,
      },
    }
  }
}

async function handlePageCount(cmd: Extract<PdfWorkerCommand, { kind: 'page-count' }>): Promise<PdfWorkerReply> {
  const resolved = await ensureEntry(cmd.docKey, cmd.bytes)
  if ('cacheMiss' in resolved) return { id: cmd.id, ok: false, cacheMiss: true }
  const { entry } = resolved
  if (!cmd.outline) return { id: cmd.id, ok: true, pages: entry.doc.numPages }
  const outlineData = await getOutlineData(entry)
  return {
    id: cmd.id,
    ok: true,
    pages: entry.doc.numPages,
    outline: outlineData.items,
    ...(outlineData.truncated ? { outlineTruncated: true } : {}),
  }
}

async function handleSearch(cmd: Extract<PdfWorkerCommand, { kind: 'search' }>): Promise<PdfWorkerReply> {
  const resolved = await ensureEntry(cmd.docKey, cmd.bytes)
  if ('cacheMiss' in resolved) return { id: cmd.id, ok: false, cacheMiss: true }
  const { entry } = resolved
  const safeLimit = Math.max(1, cmd.limit)
  const targetCount = safeLimit + 1
  const collected: PdfSearchMatch[] = []
  for (let pageNumber = 1; pageNumber <= entry.doc.numPages; pageNumber++) {
    const remaining = targetCount - collected.length
    if (remaining <= 0) break
    const data = await getPageTextData(entry, pageNumber)
    const pageHits = findPageSearchMatches([{ page: pageNumber, text: data.text }], cmd.query, remaining, 60)
    for (const hit of pageHits) collected.push(hit)
    if (collected.length >= targetCount) break
  }
  const truncated = collected.length > safeLimit
  return {
    id: cmd.id,
    ok: true,
    pages: entry.doc.numPages,
    matches: truncated ? collected.slice(0, safeLimit) : collected,
    truncated,
  }
}

async function handleLocateQuote(cmd: Extract<PdfWorkerCommand, { kind: 'locate-quote' }>): Promise<PdfWorkerReply> {
  const resolved = await ensureEntry(cmd.docKey, cmd.bytes)
  if ('cacheMiss' in resolved) return { id: cmd.id, ok: false, cacheMiss: true }
  const { entry } = resolved
  if (cmd.page < 1 || cmd.page > entry.doc.numPages) {
    return {
      id: cmd.id,
      ok: false,
      errorCode: 'pdf-page-out-of-range',
      pages: entry.doc.numPages,
      message: `This PDF has ${entry.doc.numPages} pages.`,
    }
  }
  const data = await getPageTextData(entry, cmd.page)
  const located = locatePdfTextItems(data.items, data.viewport, cmd.quote, {
    occurrence: cmd.occurrence,
    contextBefore: cmd.contextBefore,
    contextAfter: cmd.contextAfter,
  })
  if (!located) {
    return {
      id: cmd.id,
      ok: false,
      errorCode: 'quote-mismatch',
      message: 'The quoted text does not match the original.',
    }
  }
  return {
    id: cmd.id,
    ok: true,
    pages: entry.doc.numPages,
    quote: located.quote,
    rects: located.rects,
  }
}

async function shutdownAll(): Promise<void> {
  const entries = [...docs.values()]
  docs.clear()
  for (const entry of entries) {
    await entry.doc.loadingTask.destroy().catch(() => undefined)
  }
}

if (parentPort !== null) {
  const port = parentPort
  let queue = Promise.resolve()

  port.on('message', (cmd: PdfWorkerCommand) => {
    queue = queue.then(async () => {
      if (cmd.kind === 'shutdown') {
        await shutdownAll()
        port.close()
        return
      }
      try {
        if (cmd.kind === 'read') {
          const { reply, transfer } = await handleRead(cmd)
          if (transfer) port.postMessage(reply, transfer)
          else port.postMessage(reply)
          return
        }
        if (cmd.kind === 'page-count') {
          port.postMessage(await handlePageCount(cmd))
          return
        }
        if (cmd.kind === 'search') {
          port.postMessage(await handleSearch(cmd))
          return
        }
        port.postMessage(await handleLocateQuote(cmd))
      } catch (error) {
        port.postMessage({
          id: cmd.id,
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        } satisfies PdfWorkerReply)
      }
    })
  })
}
