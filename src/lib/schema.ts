import { z } from 'zod'
import { BYTE_LIMIT, MAX_FILES, MAX_QUOTE, MAX_TEXT } from './contract.js'

export const id = z.uuid()
export const sessionId = z.string().min(1).max(256)
const body = z.string().max(MAX_TEXT)
const revision = z.number().int().positive()
const quote = z.string().min(1).max(MAX_QUOTE)
const page = z.number().int().min(1)
const unit = z.number().min(0).max(1)
const rect = z.strictObject({ x: unit, y: unit, width: unit.gt(0), height: unit.gt(0) })
  .refine(({ x, y, width, height }) => x + width <= 1.000001 && y + height <= 1.000001, 'The rectangle must be inside the page.')
export const ids = z.array(id).max(128).refine(items => new Set(items).size === items.length, 'IDs must be distinct.')
export const selection = ids.refine(items => items.length > 0, 'Select at least one annotation.')

const anchor = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('article'), materialId: id }),
  z.strictObject({ kind: z.literal('text'), materialId: id, start: z.number().int().min(0), end: z.number().int().positive(), quote })
    .refine(({ start, end, quote }) => end - start === quote.length, 'The text span must match the quote length.'),
  z.strictObject({ kind: z.literal('pdf-text'), materialId: id, page, quote, rects: z.array(rect).min(1).max(200) }),
  z.strictObject({ kind: z.literal('region'), materialId: id, page, rect }),
])

const annotationFields = { text: body, replyTo: ids, anchor: anchor.nullable() }
export const annotationInput = z.strictObject(annotationFields)
const annotation = z.strictObject({
  ...annotationFields,
  id,
  author: z.enum(['user', 'model']),
  revision,
  pendingDeletion: z.boolean(),
})

const presentation = z.enum(['expanded', 'annotation'])
const materialFields = {
  id,
  name: z.string().min(1),
  format: z.enum(['text', 'pdf', 'image', 'file']),
  mediaType: z.string().min(1),
  bytes: z.number().int().min(0).max(BYTE_LIMIT),
  presentation,
  articleAnnotationId: id.nullable(),
}
export const storedMaterial = z.strictObject({ ...materialFields, attachmentId: z.string().min(1) })
export type StoredMaterial = z.infer<typeof storedMaterial>

export const sessionRecord = z.strictObject({
  annotations: z.array(annotation),
  materials: z.array(storedMaterial),
  submissions: z.array(id),
})
export type SessionRecord = z.infer<typeof sessionRecord>

export const snapshot = z.strictObject({
  annotations: z.array(annotation),
  materials: z.array(z.strictObject(materialFields)),
  run: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('idle') }),
    z.strictObject({ kind: z.literal('running'), id }),
    z.strictObject({ kind: z.literal('completed'), id }),
    z.strictObject({ kind: z.literal('stopped'), id }),
    z.strictObject({ kind: z.literal('failed'), id, message: z.string() }),
  ]),
})

const change = { id, revision }
export const mutation = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('save'), submissionId: id, text: body, receiptIds: z.array(z.string().min(1).max(256)).max(MAX_FILES) })
    .refine(({ text, receiptIds }) => (text.trim().length > 0 || receiptIds.length > 0) && new Set(receiptIds).size === receiptIds.length,
      'Supply text or distinct attachment receipts.'),
  z.strictObject({ kind: z.literal('add'), annotation: annotationInput }),
  z.strictObject({ kind: z.literal('edit'), ...change, annotation: annotationInput }),
  z.strictObject({ kind: z.literal('delete'), ...change }),
  z.strictObject({ kind: z.literal('markDeletion'), ...change }),
  z.strictObject({ kind: z.literal('keep'), ...change }),
  z.strictObject({ kind: z.literal('present'), materialId: id, presentation, excerpt: body.optional() }),
])
