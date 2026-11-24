import type { DomainSpec, KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { WorkbenchSnapshot } from '../core/contract.js'
import { emptyRecord } from '../core/graph.js'
import { sessionRecord, type SessionRecord } from '../core/schema.js'

export const spec = {
  name: 'resonance_canvas',
  version: 1,
  layout: 'per-record',
  tables: { sessions: { valueSchema: sessionRecord } },
} satisfies DomainSpec

/** Serialize changes within a session and publish only committed records. */
export class WorkbenchStore {
  private readonly pending = new Map<string, Promise<void>>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private readonly lifetime = new AbortController()

  constructor(private readonly table: KvTable<string, SessionRecord>) {}

  read(id: string): SessionRecord {
    return this.table.get(id) ?? emptyRecord()
  }

  async serial<T>(id: string, signal: AbortSignal, operation: () => T | Promise<T>): Promise<T> {
    const result = (this.pending.get(id) ?? Promise.resolve()).then(() => {
      this.lifetime.signal.throwIfAborted()
      signal.throwIfAborted()
      return operation()
    })
    const tail = result.then(() => undefined, () => undefined)
    this.pending.set(id, tail)
    try {
      return await result
    } finally {
      if (this.pending.get(id) === tail) this.pending.delete(id)
    }
  }

  async update<T>(id: string, signal: AbortSignal, change: (draft: SessionRecord) => T | Promise<T>): Promise<T> {
    return this.serial(id, signal, async () => {
      const draft = structuredClone(this.read(id))
      const value = await change(draft)
      signal.throwIfAborted()
      this.lifetime.signal.throwIfAborted()
      await this.table.put(id, draft)
      this.notify(id)
      return value
    })
  }

  notify(id: string): void {
    for (const listener of this.listeners.get(id) ?? []) listener()
  }

  async *watch(
    id: string,
    state: () => Pick<WorkbenchSnapshot, 'activity' | 'inputError'>,
    callerSignal: AbortSignal,
  ): AsyncIterable<WorkbenchSnapshot> {
    const signal = AbortSignal.any([callerSignal, this.lifetime.signal])
    signal.throwIfAborted()
    const listeners = this.listeners.get(id) ?? new Set<() => void>()
    this.listeners.set(id, listeners)
    let dirty = true
    let wake: (() => void) | undefined
    const changed = () => {
      dirty = true
      wake?.()
    }
    listeners.add(changed)
    signal.addEventListener('abort', changed, { once: true })
    try {
      while (!signal.aborted) {
        if (!dirty) await new Promise<void>((resolve) => { wake = resolve })
        wake = undefined
        if (signal.aborted) return
        dirty = false
        const { materials, annotations } = this.read(id)
        yield {
          materials: materials.map(({ attachmentId, image, ...material }) => material),
          annotations,
          ...state(),
        }
      }
    } finally {
      signal.removeEventListener('abort', changed)
      listeners.delete(changed)
      if (listeners.size === 0) this.listeners.delete(id)
    }
  }

  async close(): Promise<void> {
    this.lifetime.abort()
    await Promise.all(this.pending.values())
  }
}
