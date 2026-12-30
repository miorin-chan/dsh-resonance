import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { lstat, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AttachmentStore, FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  BYTE_LIMIT, createDirectoryBlobStore, defaultWorkbenchFileIO, WorkbenchError,
  type BlobRef, type WorkbenchFileIO, type WorkbenchRecord,
} from './resonance.js'

type Attachment =
  | { readonly type: 'file'; readonly attachment: FileAttachmentRef }
  | { readonly type: 'image'; readonly attachment: ImageAttachmentRef }

/** An attachment of DSH, as an original of the canvas. */
export function originalOf({ type, attachment }: Attachment): BlobRef {
  if (type === 'file') return attachment
  const { attachmentId, bytes, mediaType, width, height, name = `image.${mediaType.slice('image/'.length)}` } = attachment
  return { attachmentId, name, bytes, image: { mediaType, width, height } }
}

/** The other way round. DSH keeps pictures and files apart. */
function attachmentOf({ attachmentId, name, bytes, image }: BlobRef): Attachment {
  const id = attachmentId as FileAttachmentRef['attachmentId']
  return image === undefined
    ? { type: 'file', attachment: { attachmentId: id, name, bytes } }
    : { type: 'image', attachment: { attachmentId: id, name, bytes, ...image } }
}

/** DSH validates its files while reading. A failed or incomplete stream must never become a local original. */
async function* contents(attachments: AttachmentStore, ref: BlobRef, signal: AbortSignal) {
  if (ref.bytes > BYTE_LIMIT) throw new WorkbenchError('file-too-large')
  const { type, attachment } = attachmentOf(ref)
  const hash = createHash('sha256')
  let length = 0
  try {
    const data = type === 'file'
      ? attachments.readFileStream(attachment, signal)
      : [(await attachments.readImage(attachment, signal)).data]
    for await (const chunk of data) {
      length += chunk.byteLength
      if (length > ref.bytes) throw new WorkbenchError('file-length-changed')
      hash.update(chunk)
      yield chunk
    }
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    if (code === 'ATTACHMENT_NOT_FOUND' || code === 'INVALID_ATTACHMENT_REF' || code === 'ATTACHMENT_CORRUPT') {
      throw new WorkbenchError('material-source-missing')
    }
    throw error
  }
  if (length !== ref.bytes) throw new WorkbenchError('file-length-changed')
  if (`sha256:${hash.digest('hex')}` !== ref.attachmentId) throw new WorkbenchError('material-source-missing')
}

async function localEntry(path: string) {
  const info = await lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  if (info?.isSymbolicLink()) throw new WorkbenchError('workbench-unavailable')
  return info
}

/** Keep the host's reference in the record so that existing backups and duplicate uploads share one local file. */
async function importOriginal(
  dir: string, ref: BlobRef, attachments: AttachmentStore, signal: AbortSignal,
): Promise<string | undefined> {
  const store = createDirectoryBlobStore(dir)
  const target = store.hostPath!(ref)!
  const info = await localEntry(target)
  if (info && !info.isFile()) throw new WorkbenchError('workbench-unavailable')
  if (info?.size === ref.bytes) return
  // Originals created locally by @mentions have their own ids, with no DSH object to look up.
  if (!/^sha256:[a-f0-9]{64}$/.test(ref.attachmentId)) throw new WorkbenchError('material-source-missing')
  const staged = await store.save({ name: ref.name, data: contents(attachments, ref, signal) }, signal)
  const temporary = store.hostPath!(staged)!
  try {
    signal.throwIfAborted()
    await rename(temporary, target)
    return info ? undefined : target
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

/**
 * Only the native input or the replacement that caused a write can bring in new DSH files.
 * Carry its uploads through the workbench's per-workspace queue, including a retry with the same attachment id.
 */
export class WorkspaceFiles implements WorkbenchFileIO {
  private readonly inputs = new AsyncLocalStorage<{ files: readonly BlobRef[]; signal: AbortSignal }>()

  constructor(private readonly attachments: AttachmentStore, private readonly lifetime: AbortSignal) {}

  withUploads(files: readonly BlobRef[], signal: AbortSignal, commit: () => Promise<void>): Promise<void> {
    return this.inputs.run({ files, signal: AbortSignal.any([this.lifetime, signal]) }, commit)
  }

  async fingerprint(path: string, signal?: AbortSignal) {
    // The workbench gives us the canonical workspace followed by .dsh/resonance/workbench.json.
    const dir = dirname(path)
    await localEntry(dirname(dir))
    await localEntry(dir)
    await localEntry(join(dir, 'attachments'))
    await localEntry(path)
    return defaultWorkbenchFileIO.fingerprint!(path, signal)
  }

  async read(path: string, signal = this.lifetime) {
    const record = await defaultWorkbenchFileIO.read(path, signal)
    const dir = join(dirname(path), 'attachments')
    for (const ref of record?.materials ?? []) {
      signal.throwIfAborted()
      try {
        await importOriginal(dir, ref, this.attachments, signal)
      } catch (error) {
        // Old records remain usable even if a source has vanished or failed the host's validation.
        if (error instanceof WorkbenchError && (error.code === 'material-source-missing' || error.code === 'file-length-changed')) continue
        if ((error as { code?: unknown } | null)?.code === 'ATTACHMENT_READ_FAILED' && !signal.aborted) continue
        throw error
      }
    }
    return record
  }

  async write(path: string, record: WorkbenchRecord) {
    const input = this.inputs.getStore()
    if (!input?.files.length) return defaultWorkbenchFileIO.write(path, record)
    const dir = join(dirname(path), 'attachments')
    const saved: string[] = []
    try {
      for (const ref of input.files) {
        const file = await importOriginal(dir, ref, this.attachments, input.signal)
        if (file) saved.push(file)
      }
      input.signal.throwIfAborted()
      await defaultWorkbenchFileIO.write(path, record)
    } catch (error) {
      await Promise.all(saved.map((file) => rm(file, { force: true })))
      throw error
    }
  }
}
