import { randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import type { AttachmentStore, FileAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { BYTE_LIMIT, type MaterialSummary } from './contract.js'
import type { StoredMaterial } from './schema.js'

const textExtensions = new Set(['.txt', '.md', '.markdown', '.rst', '.tex', '.csv', '.tsv', '.json', '.xml', '.html', '.htm', '.log'])
const imageExtensions: Readonly<Record<string, ImageMediaType>> = {
  '.png': 'image/png', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
}

export function describeFile(file: FileAttachmentRef): StoredMaterial {
  if (file.bytes > BYTE_LIMIT) throw new Error('Each original must be 20 MiB or smaller.')
  const extension = extname(file.name).toLowerCase()
  let format: MaterialSummary['format'] = 'file'
  let mediaType = 'application/octet-stream'
  if (extension === '.pdf') {
    format = 'pdf'
    mediaType = 'application/pdf'
  } else if (textExtensions.has(extension)) {
    format = 'text'
    mediaType = 'text/plain'
  } else if (Object.hasOwn(imageExtensions, extension)) {
    format = 'image'
    mediaType = imageExtensions[extension]
  }
  return { ...file, id: randomUUID(), format, mediaType, presentation: 'expanded', articleAnnotationId: null }
}

export async function readOriginal(attachments: AttachmentStore, material: StoredMaterial, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const ref: FileAttachmentRef = {
    attachmentId: material.attachmentId as FileAttachmentRef['attachmentId'], name: material.name, bytes: material.bytes,
  }
  const result = new Uint8Array(ref.bytes)
  let offset = 0
  for await (const chunk of attachments.readFileStream(ref, signal)) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  signal.throwIfAborted()
  if (offset !== ref.bytes) throw new Error('The original file length changed.')
  return result
}
