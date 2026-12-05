import { Worker } from 'node:worker_threads'
import type {
  PdfLocateQuoteResult, PdfPageCountResult, PdfPageResult, PdfSearchResult, PdfWorkerCommand, PdfWorkerReply,
} from './pdf-worker.js'

export interface PdfWorkerClientOptions {
  readonly idleMs?: number
  readonly timeoutMs?: number
  readonly maxDocs?: number
  readonly workerUrl?: URL
}

export interface PdfWorkerReadOptions {
  readonly docKey: string
  readonly page: number
  readonly visual: boolean
  readonly outline?: boolean
  readonly loadBytes: () => Promise<Uint8Array>
}

export interface PdfWorkerPageCountOptions {
  readonly docKey: string
  readonly outline?: boolean
  readonly loadBytes: () => Promise<Uint8Array>
}

export interface PdfWorkerSearchOptions {
  readonly docKey: string
  readonly query: string
  readonly limit: number
  readonly loadBytes: () => Promise<Uint8Array>
}

export interface PdfWorkerLocateQuoteOptions {
  readonly docKey: string
  readonly page: number
  readonly quote: string
  readonly occurrence?: number
  readonly contextBefore?: string
  readonly contextAfter?: string
  readonly loadBytes: () => Promise<Uint8Array>
}

type WorkerPayload =
  | Omit<Extract<PdfWorkerCommand, { kind: 'read' }>, 'id'>
  | Omit<Extract<PdfWorkerCommand, { kind: 'page-count' }>, 'id'>
  | Omit<Extract<PdfWorkerCommand, { kind: 'search' }>, 'id'>
  | Omit<Extract<PdfWorkerCommand, { kind: 'locate-quote' }>, 'id'>

const DEFAULT_IDLE_MS = 30_000
const DEFAULT_TIMEOUT_MS = 25_000
const DEFAULT_MAX_DOCS = 4

/** Own a persistent, lazily spawned PDF worker thread with LRU document tracking and idle shutdown. */
export class PdfWorkerClient {
  private readonly idleMs: number
  private readonly timeoutMs: number
  private readonly maxDocs: number
  private readonly workerUrl: URL
  private worker: Worker | null = null
  private loadedKeys = new Set<string>()
  private queue: Promise<void> = Promise.resolve()
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private activeCount = 0
  private nextId = 1
  private closed = false
  private spawns = 0

  constructor(options: PdfWorkerClientOptions = {}) {
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.maxDocs = Math.max(1, options.maxDocs ?? DEFAULT_MAX_DOCS)
    this.workerUrl = options.workerUrl ?? new URL('./pdf-worker.js', import.meta.url)
  }

  get spawnCount(): number {
    return this.spawns
  }

  get hasWorker(): boolean {
    return this.worker !== null
  }

  readPage(options: PdfWorkerReadOptions, signal: AbortSignal): Promise<PdfPageResult> {
    return this.enqueue(
      options.docKey,
      options.loadBytes,
      (bytes) => ({
        kind: 'read',
        docKey: options.docKey,
        page: options.page,
        visual: options.visual,
        ...(options.outline ? { outline: true } : {}),
        ...(bytes ? { bytes } : {}),
      }),
      toPageResult,
      signal,
    )
  }

  pageCount(options: PdfWorkerPageCountOptions, signal: AbortSignal): Promise<PdfPageCountResult> {
    return this.enqueue(
      options.docKey,
      options.loadBytes,
      (bytes) => ({
        kind: 'page-count',
        docKey: options.docKey,
        ...(options.outline ? { outline: true } : {}),
        ...(bytes ? { bytes } : {}),
      }),
      toPageCountResult,
      signal,
    )
  }

  search(options: PdfWorkerSearchOptions, signal: AbortSignal): Promise<PdfSearchResult> {
    return this.enqueue(
      options.docKey,
      options.loadBytes,
      (bytes) => ({
        kind: 'search',
        docKey: options.docKey,
        query: options.query,
        limit: options.limit,
        ...(bytes ? { bytes } : {}),
      }),
      toSearchResult,
      signal,
    )
  }

  locateQuote(options: PdfWorkerLocateQuoteOptions, signal: AbortSignal): Promise<PdfLocateQuoteResult> {
    return this.enqueue(
      options.docKey,
      options.loadBytes,
      (bytes) => ({
        kind: 'locate-quote',
        docKey: options.docKey,
        page: options.page,
        quote: options.quote,
        ...(options.occurrence !== undefined ? { occurrence: options.occurrence } : {}),
        ...(options.contextBefore !== undefined ? { contextBefore: options.contextBefore } : {}),
        ...(options.contextAfter !== undefined ? { contextAfter: options.contextAfter } : {}),
        ...(bytes ? { bytes } : {}),
      }),
      toLocateQuoteResult,
      signal,
    )
  }

  async close(): Promise<void> {
    this.closed = true
    this.clearIdleTimer()
    await this.queue.catch(() => undefined)
    await this.shutdownWorker()
  }

  private enqueue<T>(
    docKey: string,
    loadBytes: () => Promise<Uint8Array>,
    makePayload: (bytes?: Uint8Array) => WorkerPayload,
    convert: (reply: Exclude<PdfWorkerReply, { cacheMiss: true }>) => T,
    signal: AbortSignal,
  ): Promise<T> {
    signal.throwIfAborted()
    if (this.closed) {
      return Promise.reject(new Error('PDF worker client has closed.'))
    }
    const task = this.queue.then(async () => {
      signal.throwIfAborted()
      if (this.closed) throw new Error('PDF worker client has closed.')
      const reply = await this.executeWithCache(docKey, loadBytes, makePayload, signal)
      if ('cacheMiss' in reply) {
        return convert({ id: reply.id, ok: false, message: 'PDF document could not be cached.' })
      }
      return convert(reply)
    })
    this.queue = task.then(() => undefined, () => undefined)
    return task
  }

  private async executeWithCache(
    docKey: string,
    loadBytes: () => Promise<Uint8Array>,
    makePayload: (bytes?: Uint8Array) => WorkerPayload,
    signal: AbortSignal,
  ): Promise<PdfWorkerReply> {
    this.clearIdleTimer()
    this.activeCount++
    try {
      if (this.loadedKeys.has(docKey)) {
        const hitReply = await this.sendCommand(makePayload(), signal)
        if (!('cacheMiss' in hitReply)) {
          this.touchLoadedKey(docKey)
          return hitReply
        }
        this.loadedKeys.delete(docKey)
      }

      const bytes = await loadBytes()
      signal.throwIfAborted()
      if (this.closed) throw new Error('PDF worker client has closed.')

      const reply = await this.sendCommand(makePayload(bytes), signal)
      if (!('cacheMiss' in reply)) {
        this.touchLoadedKey(docKey)
      }
      return reply
    } finally {
      this.activeCount--
      this.scheduleIdle()
    }
  }

  private sendCommand(payload: WorkerPayload, signal: AbortSignal): Promise<PdfWorkerReply> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)])
    deadline.throwIfAborted()
    const worker = this.ensureWorker()
    const id = this.nextId++

    return new Promise<PdfWorkerReply>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        deadline.removeEventListener('abort', onAbort)
        worker.off('message', onMessage)
        worker.off('error', onError)
        worker.off('exit', onExit)
      }
      const failStuck = (error: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        this.resetWorker(worker)
        reject(error)
      }
      const onAbort = () => {
        failStuck(deadline.reason)
      }
      const onError = (error: unknown) => {
        failStuck(error)
      }
      const onExit = (code: number) => {
        failStuck(new Error(`PDF worker closed before returning a page (${code}).`))
      }
      const onMessage = (msg: PdfWorkerReply) => {
        if (!msg || msg.id !== id || settled) return
        settled = true
        cleanup()
        resolve(msg)
      }

      deadline.addEventListener('abort', onAbort, { once: true })
      worker.on('message', onMessage)
      worker.once('error', onError)
      worker.once('exit', onExit)
      try {
        worker.postMessage({ ...payload, id } satisfies PdfWorkerCommand)
      } catch (error) {
        failStuck(error)
      }
    })
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker
    const worker = new Worker(this.workerUrl)
    this.spawns++
    this.worker = worker
    worker.once('exit', () => {
      if (this.worker === worker) {
        this.worker = null
        this.loadedKeys.clear()
        this.clearIdleTimer()
      }
    })
    return worker
  }

  private touchLoadedKey(docKey: string): void {
    this.loadedKeys.delete(docKey)
    this.loadedKeys.add(docKey)
    while (this.loadedKeys.size > this.maxDocs) {
      const oldest = this.loadedKeys.values().next().value
      if (oldest === undefined) break
      this.loadedKeys.delete(oldest)
    }
  }

  private resetWorker(target: Worker): void {
    if (this.worker === target) {
      this.worker = null
      this.loadedKeys.clear()
      this.clearIdleTimer()
    }
    void target.terminate().catch(() => undefined)
  }

  private async shutdownWorker(): Promise<void> {
    const worker = this.worker
    if (!worker) return
    this.worker = null
    this.loadedKeys.clear()
    this.clearIdleTimer()
    const exited = new Promise<void>((resolve) => {
      const done = () => resolve()
      worker.once('exit', done)
      const fallback = setTimeout(() => {
        worker.off('exit', done)
        void worker.terminate().then(done, done)
      }, 250)
      fallback.unref?.()
    })
    try {
      worker.postMessage({ kind: 'shutdown' } satisfies PdfWorkerCommand)
    } catch {
      await worker.terminate().catch(() => undefined)
      return
    }
    await exited
  }

  private scheduleIdle(): void {
    this.clearIdleTimer()
    if (this.closed || !this.worker || this.activeCount > 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      if (!this.closed && this.activeCount === 0) {
        void this.shutdownWorker()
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

function toPageResult(reply: Exclude<PdfWorkerReply, { cacheMiss: true }>): PdfPageResult {
  if (!reply.ok) {
    return {
      ok: false,
      ...(reply.errorCode === 'pdf-page-out-of-range' ? { errorCode: reply.errorCode } : {}),
      ...(reply.pages !== undefined ? { pages: reply.pages } : {}),
      message: reply.message,
    }
  }
  return {
    ok: true,
    pages: reply.pages,
    text: reply.text ?? '',
    ...(reply.image !== undefined ? { image: reply.image } : {}),
    ...(reply.imageWidth !== undefined ? { imageWidth: reply.imageWidth } : {}),
    ...(reply.imageHeight !== undefined ? { imageHeight: reply.imageHeight } : {}),
    ...(reply.visualError !== undefined ? { visualError: reply.visualError } : {}),
    ...(reply.outline !== undefined ? { outline: reply.outline } : {}),
    ...(reply.outlineTruncated !== undefined ? { outlineTruncated: reply.outlineTruncated } : {}),
  }
}

function toPageCountResult(reply: Exclude<PdfWorkerReply, { cacheMiss: true }>): PdfPageCountResult {
  if (!reply.ok) return { ok: false, message: reply.message }
  return {
    ok: true,
    pages: reply.pages,
    ...(reply.outline !== undefined ? { outline: reply.outline } : {}),
    ...(reply.outlineTruncated !== undefined ? { outlineTruncated: reply.outlineTruncated } : {}),
  }
}

function toSearchResult(reply: Exclude<PdfWorkerReply, { cacheMiss: true }>): PdfSearchResult {
  if (!reply.ok) return { ok: false, message: reply.message }
  return {
    ok: true,
    pages: reply.pages,
    matches: reply.matches ?? [],
    truncated: reply.truncated === true,
  }
}

function toLocateQuoteResult(reply: Exclude<PdfWorkerReply, { cacheMiss: true }>): PdfLocateQuoteResult {
  if (!reply.ok) {
    return {
      ok: false,
      ...(reply.errorCode !== undefined ? { errorCode: reply.errorCode } : {}),
      ...(reply.pages !== undefined ? { pages: reply.pages } : {}),
      message: reply.message,
    }
  }
  return {
    ok: true,
    pages: reply.pages,
    quote: reply.quote ?? '',
    rects: reply.rects ?? [],
  }
}
