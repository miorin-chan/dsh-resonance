/** PDF processing runs off the Host event loop in a persistent worker caching parsed documents. */
import { parentPort } from 'node:worker_threads'
import { getDocumentProxy, renderPageAsImage } from 'unpdf'

export interface PdfPageRequest {
  readonly bytes: Uint8Array
  readonly page: number
  readonly visual: boolean
}

export type PdfPageResult =
  | { readonly ok: true; readonly pages: number; readonly text: string; readonly image?: Uint8Array; readonly visualError?: string }
  | { readonly ok: false; readonly message: string }

export type PdfWorkerCommand =
  | {
      readonly kind: 'read'
      readonly id: number
      readonly docKey: string
      readonly bytes?: Uint8Array
      readonly page: number
      readonly visual: boolean
    }
  | { readonly kind: 'shutdown' }

export type PdfWorkerReply =
  | { readonly id: number; readonly ok: true; readonly pages: number; readonly text: string; readonly image?: Uint8Array; readonly visualError?: string }
  | { readonly id: number; readonly ok: false; readonly cacheMiss: true }
  | { readonly id: number; readonly ok: false; readonly message: string }

const MAX_WORKER_DOCS = 4

type DocumentProxy = Awaited<ReturnType<typeof getDocumentProxy>>

interface CachedPdfDocument {
  readonly doc: DocumentProxy
  readonly pageTexts: Map<number, string>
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

async function handleRead(cmd: Extract<PdfWorkerCommand, { kind: 'read' }>): Promise<{
  readonly reply: PdfWorkerReply
  readonly transfer?: ArrayBuffer[]
}> {
  let entry = docs.get(cmd.docKey)
  if (entry) {
    docs.delete(cmd.docKey)
    docs.set(cmd.docKey, entry)
  } else {
    if (!cmd.bytes) {
      return { reply: { id: cmd.id, ok: false, cacheMiss: true } }
    }
    entry = await openCachedDocument(cmd.docKey, cmd.bytes)
  }

  if (cmd.page < 1 || cmd.page > entry.doc.numPages) {
    return { reply: { id: cmd.id, ok: false, message: `This PDF has ${entry.doc.numPages} pages.` } }
  }

  let text = entry.pageTexts.get(cmd.page)
  if (text === undefined) {
    const proxy = await entry.doc.getPage(cmd.page)
    const content = await proxy.getTextContent()
    text = content.items.flatMap((item) => ('str' in item ? [item.str + (item.hasEOL ? '\n' : ' ')] : [])).join('').trimEnd()
    entry.pageTexts.set(cmd.page, text)
  }

  if (!cmd.visual) {
    return { reply: { id: cmd.id, ok: true, pages: entry.doc.numPages, text } }
  }

  try {
    const proxy = await entry.doc.getPage(cmd.page)
    const viewport = proxy.getViewport({ scale: 1 })
    const scale = Math.min(2, 1400 / Math.max(viewport.width, viewport.height))
    const rendered = await renderPageAsImage(entry.doc, cmd.page, {
      scale,
      format: 'png',
      canvasImport: () => import('@napi-rs/canvas'),
    })
    const image = rendered instanceof Uint8Array ? rendered : new Uint8Array(rendered)
    const transfer = image.byteOffset === 0
      && image.byteLength === image.buffer.byteLength
      && image.buffer instanceof ArrayBuffer
      ? [image.buffer]
      : undefined
    return {
      reply: { id: cmd.id, ok: true, pages: entry.doc.numPages, text, image },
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
      },
    }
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
        const { reply, transfer } = await handleRead(cmd)
        if (transfer) port.postMessage(reply, transfer)
        else port.postMessage(reply)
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
