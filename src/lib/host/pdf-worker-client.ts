import { Worker } from 'node:worker_threads'
import type { PdfPageResult, PdfWorkerCommand, PdfWorkerReply } from './pdf-worker.js'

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
  readonly loadBytes: () => Promise<Uint8Array>
}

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
    signal.throwIfAborted()
    if (this.closed) {
      return Promise.reject(new Error('PDF worker client has closed.'))
    }
    const task = this.queue.then(async () => {
      signal.throwIfAborted()
      if (this.closed) throw new Error('PDF worker client has closed.')
      return await this.executeSerialized(options, signal)
    })
    this.queue = task.then(() => undefined, () => undefined)
    return task
  }

  async close(): Promise<void> {
    this.closed = true
    this.clearIdleTimer()
    await this.queue.catch(() => undefined)
    await this.shutdownWorker()
  }

  private async executeSerialized(options: PdfWorkerReadOptions, signal: AbortSignal): Promise<PdfPageResult> {
    this.clearIdleTimer()
    this.activeCount++
    try {
      const { docKey, page, visual, loadBytes } = options
      if (this.loadedKeys.has(docKey)) {
        const hitReply = await this.sendRead({ docKey, page, visual }, signal)
        if (!('cacheMiss' in hitReply)) {
          this.touchLoadedKey(docKey)
          return toPageResult(hitReply)
        }
        this.loadedKeys.delete(docKey)
      }

      const bytes = await loadBytes()
      signal.throwIfAborted()
      if (this.closed) throw new Error('PDF worker client has closed.')

      const reply = await this.sendRead({ docKey, bytes, page, visual }, signal)
      if ('cacheMiss' in reply) {
        return { ok: false, message: 'PDF document could not be cached.' }
      }
      this.touchLoadedKey(docKey)
      return toPageResult(reply)
    } finally {
      this.activeCount--
      this.scheduleIdle()
    }
  }

  private sendRead(
    payload: Omit<Extract<PdfWorkerCommand, { kind: 'read' }>, 'kind' | 'id'>,
    signal: AbortSignal,
  ): Promise<PdfWorkerReply> {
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
        worker.postMessage({ kind: 'read', id, ...payload } satisfies PdfWorkerCommand)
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
  if (!reply.ok) return { ok: false, message: reply.message }
  return {
    ok: true,
    pages: reply.pages,
    text: reply.text,
    ...(reply.image !== undefined ? { image: reply.image } : {}),
    ...(reply.visualError !== undefined ? { visualError: reply.visualError } : {}),
  }
}
