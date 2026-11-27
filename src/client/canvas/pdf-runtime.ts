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

const sharedPdfAssetCache = new Map<string, Promise<Uint8Array<ArrayBuffer>>>()

/** Create a PDF.js BinaryDataFactory backed by a shared module-level asset cache and on-demand RPC. */
export function createPdfDataFactory(readPdfAsset: WorkbenchApi['readPdfAsset']) {
  return class RemotePdfDataFactory {
    async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
      const assetKind = kind === 'cMapUrl' ? 'cmaps' : kind === 'standardFontDataUrl' ? 'standard_fonts' : null
      if (!assetKind) throw new Error(`Unsupported PDF resource kind: ${kind}`)
      const key = `${assetKind}:${filename}`
      let pending = sharedPdfAssetCache.get(key)
      if (!pending) {
        const controller = new AbortController()
        pending = readPdfAsset(assetKind, filename, controller.signal).catch((error) => {
          if (sharedPdfAssetCache.get(key) === pending) {
            sharedPdfAssetCache.delete(key)
          }
          throw error
        })
        sharedPdfAssetCache.set(key, pending)
      }
      const bytes = await pending
      return new Uint8Array(bytes)
    }
  }
}

export interface SharedPdfWorkerEntry {
  readonly worker: PDFWorker
  onError(cb: () => void): () => void
  dispose(): void
}

export interface SharedPdfWorkerLease {
  readonly worker: PDFWorker
  onError(cb: () => void): () => void
  release(): void
  invalidate(): void
}

interface PoolSlot {
  readonly entry: SharedPdfWorkerEntry
  refCount: number
  disposed: boolean
}

function createBrowserPdfWorkerEntry(runtime: PdfRuntime): SharedPdfWorkerEntry {
  const workerUrl = URL.createObjectURL(new Blob([runtime.workerBytes], { type: 'text/javascript' }))
  const port = new Worker(workerUrl, { type: 'module', name: 'resonance-pdf' })
  const worker = runtime.pdfjs.PDFWorker.create({ port })
  const errorListeners = new Set<() => void>()
  const onPortError = (e: Event) => {
    e.preventDefault()
    for (const cb of [...errorListeners]) cb()
  }
  port.addEventListener('error', onPortError)
  let disposed = false
  return {
    worker,
    onError(cb) {
      errorListeners.add(cb)
      return () => {
        errorListeners.delete(cb)
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      port.removeEventListener('error', onPortError)
      errorListeners.clear()
      try {
        worker.destroy()
      } catch {
        // Ignore PDFWorker destroy errors
      }
      try {
        port.terminate()
      } catch {
        // Ignore Worker terminate errors
      }
      URL.revokeObjectURL(workerUrl)
    },
  }
}

/** Pool a single reference-counted PDF.js worker across open PDF readers with idle teardown. */
export class SharedPdfWorkerPool {
  private slot: PoolSlot | null = null
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private readonly idleMs: number
  private readonly createEntry: (runtime: PdfRuntime) => SharedPdfWorkerEntry

  constructor(options?: {
    readonly idleMs?: number
    readonly createEntry?: (runtime: PdfRuntime) => SharedPdfWorkerEntry
  }) {
    this.idleMs = options?.idleMs ?? 15_000
    this.createEntry = options?.createEntry ?? createBrowserPdfWorkerEntry
  }

  get activeLeases(): number {
    return this.slot?.refCount ?? 0
  }

  get hasWorker(): boolean {
    return this.slot !== null && !this.slot.disposed
  }

  acquire(runtime: PdfRuntime): SharedPdfWorkerLease {
    this.clearIdleTimer()
    if (!this.slot || this.slot.disposed) {
      const entry = this.createEntry(runtime)
      const createdSlot: PoolSlot = { entry, refCount: 0, disposed: false }
      entry.onError(() => {
        this.disposeSlot(createdSlot)
      })
      this.slot = createdSlot
    }
    const ownedSlot = this.slot
    ownedSlot.refCount++
    let active = true
    return {
      worker: ownedSlot.entry.worker,
      onError: (cb) => ownedSlot.entry.onError(cb),
      release: () => {
        if (!active) return
        active = false
        if (ownedSlot.disposed) return
        ownedSlot.refCount = Math.max(0, ownedSlot.refCount - 1)
        if (ownedSlot.refCount === 0 && this.slot === ownedSlot) {
          this.scheduleIdle(ownedSlot)
        }
      },
      invalidate: () => {
        if (active) {
          active = false
        }
        this.disposeSlot(ownedSlot)
      },
    }
  }

  disposeNow(): void {
    if (this.slot) this.disposeSlot(this.slot)
  }

  private disposeSlot(target: PoolSlot): void {
    if (this.slot === target) {
      this.clearIdleTimer()
      this.slot = null
    }
    if (target.disposed) return
    target.disposed = true
    target.refCount = 0
    target.entry.dispose()
  }

  private scheduleIdle(target: PoolSlot): void {
    this.clearIdleTimer()
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (this.slot === target && target.refCount === 0) {
        this.disposeSlot(target)
      }
    }, this.idleMs)
    this.idleTimer.unref?.()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer === undefined) return
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }
}

export const sharedPdfWorkerPool = new SharedPdfWorkerPool()

interface MaterialBytesEntry {
  readonly materialId: string
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly byteSize: number
}

/** LRU cache for fetched material bytes across reader collapse/expand and tab switches. */
export class MaterialBytesCache {
  private readonly entries = new Map<string, MaterialBytesEntry>()
  private totalBytes = 0

  constructor(private readonly maxBytes = 64 * 1024 * 1024) {}

  get(key: string): Uint8Array<ArrayBuffer> | undefined {
    const existing = this.entries.get(key)
    if (!existing) return undefined
    this.entries.delete(key)
    this.entries.set(key, existing)
    return existing.bytes
  }

  set(key: string, materialId: string, bytes: Uint8Array<ArrayBuffer>): void {
    const byteSize = bytes.byteLength
    const prev = this.entries.get(key)
    if (prev) {
      this.entries.delete(key)
      this.totalBytes -= prev.byteSize
    }
    if (byteSize > this.maxBytes) return
    while (this.totalBytes + byteSize > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.entries.get(oldestKey)!
      this.entries.delete(oldestKey)
      this.totalBytes -= oldest.byteSize
    }
    this.entries.set(key, { materialId, bytes, byteSize })
    this.totalBytes += byteSize
  }

  deleteByMaterialId(materialId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.materialId === materialId) {
        this.entries.delete(key)
        this.totalBytes -= entry.byteSize
      }
    }
  }

  clear(): void {
    this.entries.clear()
    this.totalBytes = 0
  }
}

export const materialBytesCache = new MaterialBytesCache()

export interface PdfBitmapEntry {
  readonly bitmap: ImageBitmap
  readonly width: number
  readonly height: number
  readonly zoom: number
  readonly byteSize: number
}

type PdfBitmapTier = 'full' | 'thumb'

function closeBitmapSafely(bitmap: ImageBitmap | undefined): void {
  try {
    bitmap?.close?.()
  } catch {
    // Ignore close errors on already-closed or stub bitmaps
  }
}

/** Two-tier (full-resolution + thumbnail) LRU ImageBitmap cache for rendered PDF pages. */
export class PdfBitmapCache {
  private readonly full = new Map<string, PdfBitmapEntry>()
  private readonly thumb = new Map<string, PdfBitmapEntry>()
  private fullBytes = 0
  private thumbBytes = 0
  private readonly fullMaxBytes: number
  private readonly thumbMaxBytes: number

  constructor(options?: { readonly fullMaxBytes?: number; readonly thumbMaxBytes?: number }) {
    this.fullMaxBytes = options?.fullMaxBytes ?? 128 * 1024 * 1024
    this.thumbMaxBytes = options?.thumbMaxBytes ?? 12 * 1024 * 1024
  }

  get(key: string, tier: PdfBitmapTier): PdfBitmapEntry | undefined {
    const map = tier === 'full' ? this.full : this.thumb
    const entry = map.get(key)
    if (!entry) return undefined
    map.delete(key)
    map.set(key, entry)
    return entry
  }

  set(key: string, entry: PdfBitmapEntry, tier: PdfBitmapTier): void {
    const map = tier === 'full' ? this.full : this.thumb
    const maxBytes = tier === 'full' ? this.fullMaxBytes : this.thumbMaxBytes
    const prev = map.get(key)
    if (prev) {
      map.delete(key)
      this.adjustBytes(tier, -prev.byteSize)
      if (prev.bitmap !== entry.bitmap) closeBitmapSafely(prev.bitmap)
    }
    if (entry.byteSize > maxBytes) {
      closeBitmapSafely(entry.bitmap)
      return
    }
    while (this.currentBytes(tier) + entry.byteSize > maxBytes && map.size > 0) {
      const oldestKey = map.keys().next().value
      if (oldestKey === undefined) break
      const oldest = map.get(oldestKey)!
      map.delete(oldestKey)
      this.adjustBytes(tier, -oldest.byteSize)
      closeBitmapSafely(oldest.bitmap)
    }
    map.set(key, entry)
    this.adjustBytes(tier, entry.byteSize)
  }

  clearDoc(docKey: string): void {
    const prefix = `${docKey}:`
    for (const [key, entry] of this.full) {
      if (key.startsWith(prefix)) {
        this.full.delete(key)
        this.fullBytes -= entry.byteSize
        closeBitmapSafely(entry.bitmap)
      }
    }
    for (const [key, entry] of this.thumb) {
      if (key.startsWith(prefix)) {
        this.thumb.delete(key)
        this.thumbBytes -= entry.byteSize
        closeBitmapSafely(entry.bitmap)
      }
    }
  }

  stats(): { readonly fullCount: number; readonly thumbCount: number; readonly fullBytes: number; readonly thumbBytes: number } {
    return {
      fullCount: this.full.size,
      thumbCount: this.thumb.size,
      fullBytes: this.fullBytes,
      thumbBytes: this.thumbBytes,
    }
  }

  private currentBytes(tier: PdfBitmapTier): number {
    return tier === 'full' ? this.fullBytes : this.thumbBytes
  }

  private adjustBytes(tier: PdfBitmapTier, delta: number): void {
    if (tier === 'full') this.fullBytes += delta
    else this.thumbBytes += delta
  }
}

export const pdfBitmapCache = new PdfBitmapCache()

interface RenderWaiter {
  priority: number
  readonly seq: number
  readonly resolve: (release: () => void) => void
  readonly reject: (reason?: unknown) => void
  cleanup?: () => void
}

/** Priority queue that renders pages closest to viewport center first and yields between pages. */
export class PriorityRenderQueue {
  private readonly concurrency: number
  private readonly isPaused?: () => boolean
  private readonly waiters: RenderWaiter[] = []
  private readonly activeCancelers = new Set<() => void>()
  private active = 0
  private seq = 0
  private dispatchScheduled = false

  constructor(options?: { readonly concurrency?: number; readonly isPaused?: () => boolean }) {
    this.concurrency = Math.max(1, options?.concurrency ?? 1)
    this.isPaused = options?.isPaused
  }

  registerActiveCancel(cancel: () => void): () => void {
    this.activeCancelers.add(cancel)
    return () => {
      this.activeCancelers.delete(cancel)
    }
  }

  pauseAndCancelActive(): void {
    const cancelers = [...this.activeCancelers]
    this.activeCancelers.clear()
    for (const cancel of cancelers) {
      try {
        cancel()
      } catch {
        // Ignore cancellation errors on already-finished tasks
      }
    }
  }

  enqueue(priority: number, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: RenderWaiter = {
        priority: Number.isFinite(priority) ? priority : Infinity,
        seq: this.seq++,
        resolve,
        reject,
      }
      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter)
          if (idx >= 0) this.waiters.splice(idx, 1)
          waiter.cleanup = undefined
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort)
      }
      this.waiters.push(waiter)
      this.scheduleDispatch(false)
    })
  }

  notifyResume(): void {
    if (this.waiters.length > 0 && !this.isPaused?.()) {
      this.scheduleDispatch(false)
    }
  }

  private scheduleDispatch(yieldFrame: boolean): void {
    if (this.dispatchScheduled || this.waiters.length === 0) return
    this.dispatchScheduled = true
    const run = () => {
      this.dispatchScheduled = false
      this.dispatch()
    }
    if (yieldFrame && typeof requestAnimationFrame === 'function' && (typeof document === 'undefined' || !document.hidden)) {
      requestAnimationFrame(() => {
        setTimeout(run, 0)
      })
    } else {
      queueMicrotask(run)
    }
  }

  private dispatch(): void {
    while (this.active < this.concurrency && this.waiters.length > 0 && !this.isPaused?.()) {
      let bestIdx = 0
      for (let i = 1; i < this.waiters.length; i++) {
        const cur = this.waiters[i]!
        const best = this.waiters[bestIdx]!
        if (cur.priority < best.priority || (cur.priority === best.priority && cur.seq < best.seq)) {
          bestIdx = i
        }
      }
      const [next] = this.waiters.splice(bestIdx, 1)
      if (!next) break
      next.cleanup?.()
      next.cleanup = undefined
      this.active++
      let released = false
      next.resolve(() => {
        if (released) return
        released = true
        this.active--
        this.scheduleDispatch(true)
      })
    }
  }
}
