import type { PDFDocumentProxy, PDFWorker, TextLayer, getDocument, AnnotationMode } from 'pdfjs-dist'
import type { WorkbenchApi } from '../../lib/core/contract.js'

export interface PdfJsModule {
  readonly AnnotationMode: typeof AnnotationMode
  readonly PDFWorker: typeof PDFWorker
  readonly TextLayer: typeof TextLayer
  readonly getDocument: typeof getDocument
}

export interface PdfRuntime {
  readonly pdfjs: PdfJsModule
  readonly workerBytes: Uint8Array<ArrayBuffer>
}

export type { PDFDocumentProxy }

let cachedRuntime: Promise<PdfRuntime> | null = null

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

async function fetchPdfRuntime(readPdfAsset: WorkbenchApi['readPdfAsset']): Promise<PdfRuntime> {
  const controller = new AbortController()
  const [displayBytes, workerBytes] = await Promise.all([
    readPdfAsset('display', 'pdf.mjs', controller.signal),
    readPdfAsset('worker', 'pdf.worker.min.mjs', controller.signal),
  ])
  const blobUrl = URL.createObjectURL(new Blob([displayBytes], { type: 'text/javascript' }))
  try {
    const mod = (await import(/* @vite-ignore */ blobUrl)) as PdfJsModule
    return {
      pdfjs: {
        AnnotationMode: mod.AnnotationMode,
        PDFWorker: mod.PDFWorker,
        TextLayer: mod.TextLayer,
        getDocument: mod.getDocument,
      },
      workerBytes,
    }
  } finally {
    URL.revokeObjectURL(blobUrl)
  }
}

/** Load and cache PDF.js display module + worker bytes on demand, never bundling them into client.js. */
export function loadPdfRuntime(
  readPdfAsset: WorkbenchApi['readPdfAsset'],
  signal: AbortSignal,
): Promise<PdfRuntime> {
  if (!cachedRuntime) {
    cachedRuntime = fetchPdfRuntime(readPdfAsset).catch((error) => {
      cachedRuntime = null
      throw error
    })
  }
  return raceAbort(cachedRuntime, signal)
}

/** Create a PDF.js BinaryDataFactory backed by the Host's on-demand readPdfAsset RPC. */
export function createPdfDataFactory(readPdfAsset: WorkbenchApi['readPdfAsset']) {
  const assetCache = new Map<string, Promise<Uint8Array<ArrayBuffer>>>()

  return class RemotePdfDataFactory {
    async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
      const assetKind = kind === 'cMapUrl' ? 'cmaps' : kind === 'standardFontDataUrl' ? 'standard_fonts' : null
      if (!assetKind) throw new Error(`Unsupported PDF resource kind: ${kind}`)
      const key = `${assetKind}:${filename}`
      let pending = assetCache.get(key)
      if (!pending) {
        const controller = new AbortController()
        pending = readPdfAsset(assetKind, filename, controller.signal).catch((error) => {
          assetCache.delete(key)
          throw error
        })
        assetCache.set(key, pending)
      }
      const bytes = await pending
      return new Uint8Array(bytes)
    }
  }
}
