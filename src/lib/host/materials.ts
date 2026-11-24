import { randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import type { AttachmentStore, FileAttachmentRef, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { BYTE_LIMIT, type MaterialFormat } from '../core/contract.js'
import { WorkbenchError } from '../core/errors.js'
import type { StoredMaterial } from '../core/schema.js'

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

export async function readOriginal(
  attachments: AttachmentStore,
  material: StoredMaterial,
  signal: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  if (material.image !== undefined) {
    const { data } = await attachments.readImage({
      ...material.image,
      attachmentId: material.attachmentId as ImageAttachmentRef['attachmentId'],
      name: material.name,
      bytes: material.bytes,
    }, signal)
    signal.throwIfAborted()
    return Uint8Array.from(data)
  }
  const ref: FileAttachmentRef = {
    attachmentId: material.attachmentId as FileAttachmentRef['attachmentId'],
    name: material.name,
    bytes: material.bytes,
  }
  const result = new Uint8Array(ref.bytes)
  let offset = 0
  for await (const chunk of attachments.readFileStream(ref, signal)) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  signal.throwIfAborted()
  if (offset !== ref.bytes) throw new WorkbenchError('file-length-changed', 'The original file length changed.')
  return result
}
