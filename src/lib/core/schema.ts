import { z } from 'zod'
import {
  BYTE_LIMIT, MAX_QUOTE, MAX_TEXT, READER_MAX_SIZE, READER_MIN_SIZE,
  type AnnotationCode, type MaterialCode,
} from './contract.js'

export const id = z.uuid()
export const sessionId = z.string().min(1).max(256)
export const refId = z.string().min(1).max(128)
export const refIds = z.array(refId).max(128).refine(items => new Set(items).size === items.length, 'IDs must be distinct.')

const body = z.string().max(MAX_TEXT)
const revision = z.number().int().positive()
const timestamp = z.number().int().nonnegative()
const quote = z.string().min(1).max(MAX_QUOTE)
const page = z.number().int().min(1)
const unit = z.number().min(0).max(1)
const coord = z.number().finite().min(-100_000).max(100_000)
const readerWidth = z.number().finite().min(READER_MIN_SIZE.width).max(READER_MAX_SIZE.width)
const readerHeight = z.number().finite().min(READER_MIN_SIZE.height).max(READER_MAX_SIZE.height)
const materialCode = z.string().regex(/^M[1-9]\d*$/) as unknown as z.ZodType<MaterialCode>
const annotationCode = z.string().regex(/^A[1-9]\d*$/) as unknown as z.ZodType<AnnotationCode>

const rect = z.strictObject({ x: unit, y: unit, width: unit.gt(0), height: unit.gt(0) })
  .refine(({ x, y, width, height }) => x + width <= 1.000001 && y + height <= 1.000001, 'The rectangle must be inside the page.')

export const ids = z.array(id).max(128).refine(items => new Set(items).size === items.length, 'IDs must be distinct.')
export const selection = refIds.refine(items => items.length > 0, 'Select at least one annotation.')

const canvasPoint = z.strictObject({ x: coord, y: coord, pinned: z.boolean() })
const materialLayout = z.strictObject({
  x: coord, y: coord, pinned: z.boolean(), width: readerWidth, height: readerHeight,
})

const anchor = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('article'), materialId: id }),
  z.strictObject({ kind: z.literal('text'), materialId: id, start: z.number().int().min(0), end: z.number().int().positive(), quote })
    .refine(({ start, end, quote }) => end - start === quote.length, 'The text span must match the quote length.'),
  z.strictObject({ kind: z.literal('pdf-text'), materialId: id, page, quote, rects: z.array(rect).min(1).max(200) }),
  z.strictObject({ kind: z.literal('region'), materialId: id, page, rect }),
])

const annotationFields = { text: body, replyTo: ids, anchor: anchor.nullable() }
export const annotationInput = z.strictObject(annotationFields)
export const annotation = z.strictObject({
  ...annotationFields,
  id,
  code: annotationCode,
  author: z.enum(['user', 'model']),
  revision,
  pendingDeletion: z.boolean(),
  createdAt: timestamp,
  updatedAt: timestamp,
  turn: z.number().int().positive().optional(),
  layout: canvasPoint,
})

const presentation = z.enum(['expanded', 'collapsed'])
const materialFields = {
  id,
  code: materialCode,
  name: z.string().min(1),
  format: z.enum(['pdf', 'markdown', 'text', 'image', 'file']),
  mediaType: z.string().min(1),
  bytes: z.number().int().min(0).max(BYTE_LIMIT),
  presentation,
  articleAnnotationId: id.nullable(),
  layout: materialLayout,
}
export const storedMaterial = z.strictObject({
  ...materialFields,
  attachmentId: z.string().min(1),
  image: z.strictObject({
    mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  }).optional(),
})
export type StoredMaterial = z.infer<typeof storedMaterial>

export const sessionRecord = z.strictObject({
  nextMaterialSeq: z.number().int().min(1),
  nextAnnotationSeq: z.number().int().min(1),
  materials: z.array(storedMaterial),
  annotations: z.array(annotation),
  submissions: z.array(id),
})
export type SessionRecord = z.infer<typeof sessionRecord>

export const runState = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('idle') }),
  z.strictObject({ kind: z.literal('running'), id }),
  z.strictObject({ kind: z.literal('completed'), id }),
  z.strictObject({ kind: z.literal('stopped'), id }),
  z.strictObject({ kind: z.literal('failed'), id, message: z.string() }),
])

export const activityStep = z.strictObject({
  callId: z.string().min(1),
  tool: z.string().min(1),
  status: z.enum(['running', 'done', 'error']),
  summary: z.string(),
  materialId: id.optional(),
  page: page.optional(),
  annotationIds: z.array(id).optional(),
})

export const activityFocus = z.strictObject({
  kind: z.enum(['thinking', 'reading-material', 'reading-annotations', 'writing']),
  label: z.string(),
  materialId: id.optional(),
  page: page.optional(),
  annotationIds: z.array(id),
})

export const liveActivity = z.strictObject({
  run: runState,
  reasoning: z.string(),
  focus: activityFocus.nullable(),
  steps: z.array(activityStep),
  turnCreatedIds: z.array(id),
  turnUpdatedIds: z.array(id),
})

export const snapshot = z.strictObject({
  materials: z.array(z.strictObject(materialFields)),
  annotations: z.array(annotation),
  activity: liveActivity,
  inputError: z.string().optional(),
})

export const pdfAssetKind = z.enum(['display', 'worker', 'cmaps', 'standard_fonts'])
export const pdfAssetName = z.string().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/)

const change = { id, revision }
export const mutation = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('retryInput') }),
  z.strictObject({ kind: z.literal('add'), annotation: annotationInput, position: z.strictObject({ x: coord, y: coord }).optional() }),
  z.strictObject({ kind: z.literal('edit'), ...change, annotation: annotationInput }),
  z.strictObject({ kind: z.literal('delete'), ...change }),
  z.strictObject({ kind: z.literal('markDeletion'), ...change }),
  z.strictObject({ kind: z.literal('keep'), ...change }),
  z.strictObject({ kind: z.literal('present'), materialId: id, presentation, excerpt: body.optional() }),
  z.strictObject({ kind: z.literal('moveMaterial'), materialId: id, x: coord, y: coord }),
  z.strictObject({ kind: z.literal('resizeMaterial'), materialId: id, width: readerWidth, height: readerHeight }),
  z.strictObject({ kind: z.literal('moveAnnotation'), id, x: coord, y: coord }),
])
