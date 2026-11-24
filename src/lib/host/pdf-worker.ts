/** PDF processing runs off the Host event loop, in a worker owned by one tool call. */
import { parentPort, workerData } from 'node:worker_threads'
import { getDocumentProxy, renderPageAsImage } from 'unpdf'

export interface PdfPageRequest {
  readonly bytes: Uint8Array
  readonly page: number
  readonly visual: boolean
}

export type PdfPageResult =
  | { readonly ok: true; readonly pages: number; readonly text: string; readonly image?: Uint8Array; readonly visualError?: string }
  | { readonly ok: false; readonly message: string }

async function readPage({ bytes, page, visual }: PdfPageRequest): Promise<PdfPageResult> {
  // unpdf 2.2.2 supplies its own serverless PDF.js build and an optional local canvas renderer.
  const document = await getDocumentProxy(bytes, { disableFontFace: true, useSystemFonts: false })
  try {
    if (page > document.numPages) throw new Error(`This PDF has ${document.numPages} pages.`)
    const proxy = await document.getPage(page)
    const content = await proxy.getTextContent()
    const text = content.items.flatMap((item) => ('str' in item ? [item.str + (item.hasEOL ? '\n' : ' ')] : [])).join('').trimEnd()
    const result = { ok: true as const, pages: document.numPages, text }
    if (!visual) return result
    try {
      const viewport = proxy.getViewport({ scale: 1 })
      const scale = Math.min(2, 1400 / Math.max(viewport.width, viewport.height))
      const image = await renderPageAsImage(document, page, {
        scale,
        format: 'png',
        canvasImport: () => import('@napi-rs/canvas'),
      })
      return { ...result, image }
    } catch (error) {
      return { ...result, visualError: error instanceof Error ? error.message : String(error) }
    }
  } finally {
    await document.loadingTask.destroy()
  }
}

if (parentPort !== null) {
  const port = parentPort
  try {
    port.postMessage(await readPage(workerData as PdfPageRequest))
  } catch (error) {
    port.postMessage({ ok: false, message: error instanceof Error ? error.message : String(error) } satisfies PdfPageResult)
  }
}
