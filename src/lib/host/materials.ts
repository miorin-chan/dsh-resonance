import { randomBytes, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { constants, copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path'
import type { AttachmentStore, FileAttachmentRef, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { BYTE_LIMIT, type MaterialBackupState, type MaterialFormat } from '../core/contract.js'
import { WorkbenchError } from '../core/errors.js'
import { mentionFallbackPaths, type FileMentionCandidate } from '../core/mentions.js'
import type { StoredMaterial } from '../core/schema.js'
import { workspaceAttachmentPath } from './store.js'

const markdownExtensions = new Set(['.md', '.markdown'])
const textExtensions = new Set(['.txt', '.rst', '.tex', '.csv', '.tsv', '.json', '.xml', '.html', '.htm', '.log'])
const imageExtensions: Readonly<Record<string, ImageMediaType>> = {
  '.png': 'image/png',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

export type NewMaterialDraft = Omit<StoredMaterial, 'code' | 'layout'>

export function describeFile(file: FileAttachmentRef): NewMaterialDraft {
  if (file.bytes > BYTE_LIMIT) throw new WorkbenchError('file-too-large', 'Each original must be 20 MiB or smaller.')
  const extension = extname(file.name).toLowerCase()
  let format: MaterialFormat = 'file'
  let mediaType = 'application/octet-stream'
  if (extension === '.pdf') {
    format = 'pdf'
    mediaType = 'application/pdf'
  } else if (markdownExtensions.has(extension)) {
    format = 'markdown'
    mediaType = 'text/markdown'
  } else if (textExtensions.has(extension)) {
    format = 'text'
    mediaType = 'text/plain'
  } else if (Object.hasOwn(imageExtensions, extension)) {
    format = 'image'
    mediaType = imageExtensions[extension]
  }
  return { ...file, id: randomUUID(), format, mediaType, presentation: 'expanded', articleAnnotationId: null }
}

export function describeImage(image: ImageAttachmentRef): NewMaterialDraft {
  const { attachmentId, bytes, mediaType, width, height } = image
  if (bytes > BYTE_LIMIT) throw new WorkbenchError('file-too-large', 'Each original must be 20 MiB or smaller.')
  return {
    id: randomUUID(),
    attachmentId,
    bytes,
    mediaType,
    format: 'image',
    name: image.name ?? `image.${mediaType.slice('image/'.length)}`,
    presentation: 'expanded',
    articleAnnotationId: null,
    image: { mediaType, width, height },
  }
}

function isMissingAttachmentError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === 'ATTACHMENT_NOT_FOUND' || code === 'ENOENT' || code === 'ENOTDIR'
}

function toExactUint8Array(data: Uint8Array): Uint8Array<ArrayBuffer> {
  if (
    data.buffer instanceof ArrayBuffer
    && data.byteOffset === 0
    && data.byteLength === data.buffer.byteLength
  ) {
    return new Uint8Array(data.buffer, 0, data.byteLength)
  }
  return Uint8Array.from(data)
}

export async function readOriginal(
  attachments: AttachmentStore,
  material: StoredMaterial,
  signal: AbortSignal,
  workspaceCwd?: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const backupPath = workspaceCwd !== undefined ? workspaceAttachmentPath(workspaceCwd, material.attachmentId) : null
  if (backupPath !== null) {
    try {
      const data = await readFile(backupPath, { signal })
      signal.throwIfAborted()
      if (data.byteLength !== material.bytes) {
        throw new WorkbenchError('file-length-changed', 'The original file length changed.')
      }
      return toExactUint8Array(data)
    } catch (error) {
      if (signal.aborted) throw error
      const code = (error as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    }
  }
  if (material.image !== undefined) {
    try {
      const { data } = await attachments.readImage({
        ...material.image,
        attachmentId: material.attachmentId as ImageAttachmentRef['attachmentId'],
        name: material.name,
        bytes: material.bytes,
      }, signal)
      signal.throwIfAborted()
      return toExactUint8Array(data)
    } catch (error) {
      if (signal.aborted) throw error
      if (isMissingAttachmentError(error)) {
        throw new WorkbenchError('material-source-missing', 'The original file is missing.')
      }
      throw error
    }
  }
  const ref: FileAttachmentRef = {
    attachmentId: material.attachmentId as FileAttachmentRef['attachmentId'],
    name: material.name,
    bytes: material.bytes,
  }
  try {
    const result = new Uint8Array(ref.bytes)
    let offset = 0
    for await (const chunk of attachments.readFileStream(ref, signal)) {
      result.set(chunk, offset)
      offset += chunk.byteLength
    }
    signal.throwIfAborted()
    if (offset !== ref.bytes) throw new WorkbenchError('file-length-changed', 'The original file length changed.')
    return result
  } catch (error) {
    if (signal.aborted) throw error
    if (isMissingAttachmentError(error)) {
      throw new WorkbenchError('material-source-missing', 'The original file is missing.')
    }
    throw error
  }
}

function resolveGlobalHostPath(attachments: AttachmentStore, material: StoredMaterial): string | undefined {
  try {
    if (material.image !== undefined) {
      return attachments.imageHostPath?.({
        ...material.image,
        attachmentId: material.attachmentId as ImageAttachmentRef['attachmentId'],
        name: material.name,
        bytes: material.bytes,
      })
    }
    return attachments.fileHostPath?.({
      attachmentId: material.attachmentId as FileAttachmentRef['attachmentId'],
      name: material.name,
      bytes: material.bytes,
    })
  } catch {
    return undefined
  }
}

export async function inspectMaterialBackupState(
  attachments: AttachmentStore,
  material: StoredMaterial,
  workspaceCwd: string,
): Promise<MaterialBackupState> {
  const backupPath = workspaceAttachmentPath(workspaceCwd, material.attachmentId)
  if (backupPath !== null) {
    const size = await statRegularFileSize(backupPath)
    if (size === material.bytes) return 'workspace'
  }
  const hostPath = resolveGlobalHostPath(attachments, material)
  if (hostPath !== undefined) {
    const size = await statRegularFileSize(hostPath)
    return size !== null ? 'global' : 'missing'
  }
  return 'global'
}

export async function backupMaterialToWorkspace(
  attachments: AttachmentStore,
  material: StoredMaterial,
  workspaceCwd: string,
  signal: AbortSignal,
): Promise<'already-backed-up' | 'cloned' | 'copied'> {
  signal.throwIfAborted()
  const targetPath = workspaceAttachmentPath(workspaceCwd, material.attachmentId)
  if (targetPath === null) {
    throw new WorkbenchError('material-source-missing', 'The original file is missing.')
  }
  if ((await statRegularFileSize(targetPath)) === material.bytes) {
    return 'already-backed-up'
  }
  await mkdir(dirname(targetPath), { recursive: true })
  const tempPath = `${targetPath}.${randomBytes(6).toString('hex')}.tmp`
  try {
    const hostPath = resolveGlobalHostPath(attachments, material)
    if (hostPath !== undefined && (await statRegularFileSize(hostPath)) === material.bytes) {
      await copyFile(hostPath, tempPath, constants.COPYFILE_FICLONE)
      signal.throwIfAborted()
      await rename(tempPath, targetPath)
      return 'cloned'
    }
    const bytes = await readOriginal(attachments, material, signal)
    await writeFile(tempPath, bytes, { flag: 'wx' })
    signal.throwIfAborted()
    await rename(tempPath, targetPath)
    return 'copied'
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export async function removeMaterialWorkspaceBackup(
  material: StoredMaterial,
  workspaceCwd: string,
): Promise<boolean> {
  const targetPath = workspaceAttachmentPath(workspaceCwd, material.attachmentId)
  if (targetPath === null) return false
  const existed = (await statRegularFileSize(targetPath)) !== null
  await rm(targetPath, { force: true })
  return existed
}

const MISSING_FILE_CODES = new Set(['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'EINVAL'])

function resolveHostPath(raw: string, cwd: string | undefined): string | null {
  if (isAbsolute(raw) || /^[A-Za-z]:[/\\]/.test(raw) || raw.startsWith('\\\\')) return raw
  if (cwd && cwd !== '') return resolve(cwd, raw)
  return null
}

async function statRegularFileSize(filePath: string): Promise<number | null> {
  try {
    const info = await stat(filePath)
    return info.isFile() ? info.size : null
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code && MISSING_FILE_CODES.has(code)) return null
    throw error
  }
}

export interface ResolvedHostFile {
  readonly path: string
  readonly end: number
  readonly size: number
}

/**
 * Resolve a scanned `@file` mention against the session's workspace root.
 * Returns `null` when the token does not point to an existing regular file.
 */
export async function resolveCandidateFile(
  candidate: FileMentionCandidate,
  cwd: string | undefined,
): Promise<ResolvedHostFile | null> {
  const primary = resolveHostPath(candidate.path, cwd)
  if (!primary) return null
  const primarySize = await statRegularFileSize(primary)
  if (primarySize !== null) {
    if (primarySize > BYTE_LIMIT) throw new WorkbenchError('file-too-large', 'Each original must be 20 MiB or smaller.')
    return { path: primary, end: candidate.end, size: primarySize }
  }
  if (!candidate.quoted) {
    for (const trimmed of mentionFallbackPaths(candidate.path)) {
      const fallback = resolveHostPath(trimmed, cwd)
      if (!fallback) continue
      const fallbackSize = await statRegularFileSize(fallback)
      if (fallbackSize !== null) {
        if (fallbackSize > BYTE_LIMIT) throw new WorkbenchError('file-too-large', 'Each original must be 20 MiB or smaller.')
        return { path: fallback, end: candidate.start + 1 + trimmed.length, size: fallbackSize }
      }
    }
  }
  return null
}

/** Stream a host file into DSH's verbatim AttachmentStore with a 20 MiB cap. */
export async function ingestHostFile(
  attachments: AttachmentStore,
  filePath: string,
  signal: AbortSignal,
): Promise<FileAttachmentRef> {
  signal.throwIfAborted()
  const stream = createReadStream(filePath)
  const onAbort = () => { stream.destroy(signal.reason instanceof Error ? signal.reason : undefined) }
  signal.addEventListener('abort', onAbort, { once: true })

  async function* boundedChunks(): AsyncIterable<Uint8Array> {
    let total = 0
    try {
      for await (const chunk of stream) {
        signal.throwIfAborted()
        const bytes = chunk as Uint8Array
        total += bytes.byteLength
        if (total > BYTE_LIMIT) {
          throw new WorkbenchError('file-too-large', 'Each original must be 20 MiB or smaller.')
        }
        yield bytes
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      stream.destroy()
    }
  }

  const ref = await attachments.saveFileStream({
    data: boundedChunks(),
    name: basename(filePath),
    signal,
  })
  if (ref.bytes > BYTE_LIMIT) {
    throw new WorkbenchError('file-too-large', 'Each original must be 20 MiB or smaller.')
  }
  return ref
}
