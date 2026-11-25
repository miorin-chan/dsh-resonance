import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type { MaterialBackupState, WorkbenchSnapshot } from '../core/contract.js'
import { WorkbenchError } from '../core/errors.js'
import { emptyRecord } from '../core/graph.js'
import { sessionRecord, type SessionRecord, type StoredMaterial } from '../core/schema.js'

export const STORAGE_VERSION = 1
export const RESONANCE_DIR = join('.dsh', 'resonance')

const SESSION_ID_RE = /^[A-Za-z0-9_-]+$/
const ATTACHMENT_ID_RE = /^[A-Za-z0-9._-]+$/

export const storedSessionDocument = z.strictObject({
  version: z.literal(STORAGE_VERSION),
  record: sessionRecord,
})

/** Resolve the per-session canvas file inside `<workspace>/.dsh/resonance/sessions/`. */
export function sessionFilePath(cwd: string, sessionId: string): string {
  if (!isAbsolute(cwd)) {
    throw new WorkbenchError('workspace-required', 'Open a Resonance session inside a workspace directory.')
  }
  if (!SESSION_ID_RE.test(sessionId)) {
    throw new Error('Invalid Resonance session ID.')
  }
  return join(cwd, RESONANCE_DIR, 'sessions', `${sessionId}.json`)
}

/** Resolve a workspace-local backup path for an attachment ID, or `null` if unsafe. */
export function workspaceAttachmentPath(cwd: string, attachmentId: string): string | null {
  if (!isAbsolute(cwd) || !ATTACHMENT_ID_RE.test(attachmentId) || attachmentId === '.' || attachmentId === '..') {
    return null
  }
  return join(cwd, RESONANCE_DIR, 'attachments', attachmentId)
}

export interface SessionFileIO {
  read(filePath: string, signal?: AbortSignal): Promise<SessionRecord | undefined>
  write(filePath: string, record: SessionRecord): Promise<void>
}

export const defaultSessionFileIO: SessionFileIO = {
  async read(filePath, signal) {
    let raw: string
    try {
      raw = await readFile(filePath, { encoding: 'utf8', signal })
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return undefined
      throw error
    }
    return storedSessionDocument.parse(JSON.parse(raw)).record
  },
  async write(filePath, record) {
    const validated = sessionRecord.parse(record)
    await mkdir(dirname(filePath), { recursive: true })
    const temp = `${filePath}.${randomBytes(6).toString('hex')}.tmp`
    const payload = `${JSON.stringify({ version: STORAGE_VERSION, record: validated }, null, 2)}\n`
    try {
      await writeFile(temp, payload, { encoding: 'utf8', flag: 'wx' })
      await rename(temp, filePath)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined)
      throw error
    }
  },
}

/** Serialize changes within a session and publish only committed records. */
export class WorkbenchStore {
  private readonly pending = new Map<string, Promise<void>>()
  private readonly listeners = new Map<string, Set<() => void>>()
  private readonly lifetime = new AbortController()

  constructor(private readonly io: SessionFileIO = defaultSessionFileIO) {}

  async read(id: string, cwd: string, signal?: AbortSignal): Promise<SessionRecord> {
    return (await this.io.read(sessionFilePath(cwd, id), signal)) ?? emptyRecord()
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

  async update<T>(
    id: string,
    cwd: string,
    signal: AbortSignal,
    change: (draft: SessionRecord) => T | Promise<T>,
  ): Promise<T> {
    return this.serial(id, signal, async () => {
      const filePath = sessionFilePath(cwd, id)
      const draft = structuredClone((await this.io.read(filePath, signal)) ?? emptyRecord())
      const value = await change(draft)
      signal.throwIfAborted()
      this.lifetime.signal.throwIfAborted()
      await this.io.write(filePath, draft)
      this.notify(id)
      return value
    })
  }

  notify(id: string): void {
    for (const listener of this.listeners.get(id) ?? []) listener()
  }

  async *watch(
    id: string,
    cwd: string,
    state: () => Pick<WorkbenchSnapshot, 'activity' | 'inputError'>,
    callerSignal: AbortSignal,
    projectMaterial?: (material: StoredMaterial) => Promise<MaterialBackupState | undefined> | MaterialBackupState | undefined,
  ): AsyncIterable<WorkbenchSnapshot> {
    sessionFilePath(cwd, id)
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
        let record: SessionRecord
        try {
          record = await this.read(id, cwd, signal)
        } catch (error) {
          if (signal.aborted) return
          throw error
        }
        if (signal.aborted) return
        const materials = await Promise.all(record.materials.map(async ({ attachmentId, image, ...material }, index) => {
          const backupState = projectMaterial ? await projectMaterial(record.materials[index]!) : undefined
          return backupState !== undefined ? { ...material, backupState } : material
        }))
        if (signal.aborted) return
        yield {
          materials,
          annotations: record.annotations,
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
