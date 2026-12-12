import type { AttachmentStore, FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { FileBlobRef, ImageBlobRef, MaterialBlobStore } from './resonance.js'

function toFileRef(ref: FileBlobRef): FileAttachmentRef {
  return {
    attachmentId: ref.attachmentId as FileAttachmentRef['attachmentId'],
    name: ref.name,
    bytes: ref.bytes,
  }
}

function toImageRef(ref: ImageBlobRef): ImageAttachmentRef {
  return {
    attachmentId: ref.attachmentId as ImageAttachmentRef['attachmentId'],
    name: ref.name,
    bytes: ref.bytes,
    mediaType: ref.mediaType,
    width: ref.width,
    height: ref.height,
  }
}

/** Adapt DSH's branded AttachmentStore to the harness-agnostic MaterialBlobStore contract. */
export function dshMaterialBlobStore(attachments: AttachmentStore): MaterialBlobStore {
  return {
    readFileStream(ref, signal) {
      return attachments.readFileStream(toFileRef(ref), signal)
    },
    readImage(ref, signal) {
      return attachments.readImage(toImageRef(ref), signal)
    },
    saveFileStream(input) {
      return attachments.saveFileStream(input)
    },
    fileHostPath(ref) {
      return attachments.fileHostPath?.(toFileRef(ref))
    },
    imageHostPath(ref) {
      return attachments.imageHostPath?.(toImageRef(ref))
    },
  }
}
