import type { AttachmentStore, FileAttachmentRef, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { BlobRef, MaterialBlobStore } from './resonance.js'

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

/** Keeps the originals of a canvas as attachments of DSH. */
export function dshMaterialBlobStore(attachments: AttachmentStore): MaterialBlobStore {
  return {
    async *read(ref, signal) {
      const { type, attachment } = attachmentOf(ref)
      try {
        if (type === 'file') yield* attachments.readFileStream(attachment, signal)
        else yield (await attachments.readImage(attachment, signal)).data
      } catch (error) {
        if ((error as { readonly code?: unknown } | null)?.code !== 'ATTACHMENT_NOT_FOUND') throw error
        throw Object.assign(new Error('The attachment is gone.', { cause: error }), { code: 'ENOENT' })
      }
    },
    save: ({ name, data }, signal) => attachments.saveFileStream({ name, data, signal }),
    hostPath(ref) {
      const { type, attachment } = attachmentOf(ref)
      return type === 'file' ? attachments.fileHostPath(attachment) : attachments.imageHostPath(attachment)
    },
  }
}
