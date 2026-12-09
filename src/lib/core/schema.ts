import { z } from 'zod'
import {
  ANNOTATION_MAX_SIZE, ANNOTATION_MIN_SIZE, BYTE_LIMIT, MAX_QUOTE, MAX_TEXT, READER_MAX_SIZE, READER_MIN_SIZE,
  type AnnotationCode, type MaterialCode,
} from './contract.js'
import { WORKBENCH_ERROR_CODES } from './errors.js'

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
const annotationWidth = z.number().finite().min(ANNOTATION_MIN_SIZE.width).max(ANNOTATION_MAX_SIZE.width)
const annotationHeight = z.number().finite().min(ANNOTATION_MIN_SIZE.height).max(ANNOTATION_MAX_SIZE.height)
const materialCode = z.string().regex(/^M[1-9]\d*$/) as unknown as z.ZodType<MaterialCode>
const annotationCode = z.string().regex(/^A[1-9]\d*$/) as unknown as z.ZodType<AnnotationCode>

const rect = z.strictObject({ x: unit, y: unit, width: unit.gt(0), height: unit.gt(0) })
  .refine(({ x, y, width, height }) => x + width <= 1.000001 && y + height <= 1.000001, 'The rectangle must be inside the page.')

export const ids = z.array(id).max(128).refine(items => new Set(items).size === items.length, 'IDs must be distinct.')
export const selection = refIds.refine(items => items.length > 0, 'Select at least one annotation.')

const canvasPoint = z.strictObject({ x: coord, y: coord, pinned: z.boolean() })
const annotationLayout = z.strictObject({
  x: coord,
  y: coord,
  pinned: z.boolean(),
  width: annotationWidth.optional(),
  height: annotationHeight.optional(),
})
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

const annotationPresentation = z.enum(['card', 'inline'])
const annotationFields = { text: body, replyTo: ids, anchor: anchor.nullable() }
export const annotationInput = z.strictObject(annotationFields)
export const annotationVersion = z.strictObject({
  ...annotationFields,
  version: z.number().int().positive(),
  author: z.enum(['user', 'model']),
  createdAt: timestamp,
  turn: z.number().int().positive().optional(),
})
export const annotation = z.strictObject({
  ...annotationFields,
  id,
  code: annotationCode,
  author: z.enum(['user', 'model']),
  revision,
  activeVersion: z.number().int().positive().optional(),
  versions: z.array(annotationVersion).min(1).optional(),
  pendingDeletion: z.boolean(),
  presentation: annotationPresentation.optional(),
  createdAt: timestamp,
  updatedAt: timestamp,
  turn: z.number().int().positive().optional(),
  layout: annotationLayout,
}).refine(
  ({ activeVersion, versions }) => {
    if (versions === undefined) return activeVersion === undefined || activeVersion === 1
    for (let i = 1; i < versions.length; i++) {
      if (versions[i]!.version <= versions[i - 1]!.version) return false
    }
    return activeVersion === undefined || versions.some((entry) => entry.version === activeVersion)
  },
  'Annotation versions must be strictly increasing and contain activeVersion.',
)

const presentation = z.enum(['expanded', 'collapsed'])
export const materialBackupState = z.enum(['workspace', 'global', 'missing'])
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

export const workbenchRecord = z.strictObject({
  nextMaterialSeq: z.number().int().min(1),
  nextAnnotationSeq: z.number().int().min(1),
  materials: z.array(storedMaterial),
  annotations: z.array(annotation),
  submissions: z.array(id),
})
export type WorkbenchRecord = z.infer<typeof workbenchRecord>

export const workbenchErrorCode = z.enum(WORKBENCH_ERROR_CODES)
export const errorParams = z.record(z.string(), z.union([z.string(), z.number()]))
export const runFailureCode = z.enum(['max-tokens', 'unfinished', 'no-tool-calls', 'session-closed', 'error'])

export const runState = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('idle') }),
  z.strictObject({ kind: z.literal('running'), id }),
  z.strictObject({ kind: z.literal('completed'), id }),
  z.strictObject({ kind: z.literal('stopped'), id }),
  z.strictObject({ kind: z.literal('failed'), id, code: runFailureCode, message: z.string().optional() }),
])

export const activityStepDetail = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('list-annotations'), codes: z.array(annotationCode).optional(), query: z.string().optional(), count: z.number().int().nonnegative().optional() }),
  z.strictObject({ kind: z.literal('list-materials'), count: z.number().int().nonnegative().optional() }),
  z.strictObject({ kind: z.literal('read-material'), materialCode: z.string().min(1), page: page.optional() }),
  z.strictObject({ kind: z.literal('search-materials'), query: z.string(), materialCode: materialCode.optional(), matchCount: z.number().int().nonnegative().optional() }),
  z.strictObject({ kind: z.literal('add-annotation'), createdCode: annotationCode.optional() }),
  z.strictObject({ kind: z.literal('edit-annotation'), targetCode: z.string() }),
  z.strictObject({ kind: z.literal('mark-deletion'), targetCode: z.string(), pending: z.boolean() }),
  z.strictObject({ kind: z.literal('finish-response') }),
])

export const activityStep = z.strictObject({
  callId: z.string().min(1),
  tool: z.string().min(1),
  status: z.enum(['running', 'done', 'error']),
  detail: activityStepDetail,
  errorCode: workbenchErrorCode.optional(),
  errorParams: errorParams.optional(),
  errorMessage: z.string().optional(),
  materialId: id.optional(),
  page: page.optional(),
  annotationIds: z.array(id).optional(),
})

export const activityFocus = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('thinking'), annotationIds: z.array(id) }),
  z.strictObject({ kind: z.literal('listing-annotations'), query: z.string().optional(), annotationIds: z.array(id) }),
  z.strictObject({ kind: z.literal('reading-annotations'), codes: z.array(annotationCode), annotationIds: z.array(id) }),
  z.strictObject({ kind: z.literal('listing-materials'), annotationIds: z.array(id) }),
  z.strictObject({ kind: z.literal('reading-material'), materialId: id.optional(), materialCode: z.string().min(1), page: page.optional(), annotationIds: z.array(id) }),
  z.strictObject({ kind: z.literal('searching-materials'), query: z.string(), materialId: id.optional(), materialCode: materialCode.optional(), annotationIds: z.array(id) }),
  z.strictObject({ kind: z.literal('writing-annotation'), annotationIds: z.array(id) }),
  z.strictObject({ kind: z.literal('editing-annotation'), targetCode: z.string(), annotationIds: z.array(id) }),
  z.strictObject({ kind: z.literal('flagging-deletion'), targetCode: z.string(), pending: z.boolean(), annotationIds: z.array(id) }),
  z.strictObject({ kind: z.literal('finishing'), annotationIds: z.array(id) }),
])

export const liveActivity = z.strictObject({
  run: runState,
  reasoning: z.string(),
  focus: activityFocus.nullable(),
  steps: z.array(activityStep),
  turnCreatedIds: z.array(id),
  turnUpdatedIds: z.array(id),
})

export const inputFailure = z.strictObject({
  code: workbenchErrorCode.optional(),
  params: errorParams.optional(),
  message: z.string().optional(),
  recordedInHistory: z.boolean().optional(),
})

export const snapshot = z.strictObject({
  materials: z.array(z.strictObject({ ...materialFields, backupState: materialBackupState.optional() })),
  annotations: z.array(annotation),
  activity: liveActivity,
  inputError: inputFailure.optional(),
})

export const watchEvent = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('snapshot'),
    snapshot,
  }),
  z.strictObject({
    kind: z.literal('session'),
    activity: liveActivity,
    inputError: inputFailure.optional(),
  }),
  z.strictObject({
    kind: z.literal('reasoning-delta'),
    runId: id,
    delta: z.string(),
    focus: activityFocus.nullable().optional(),
  }),
])

export const pdfAssetKind = z.enum(['display', 'worker', 'cmaps', 'standard_fonts'])
export const pdfAssetName = z.string().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/)

const change = { id, revision }
export const mutation = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('retryInput') }),
  z.strictObject({
    kind: z.literal('add'),
    annotation: annotationInput,
    position: z.strictObject({ x: coord, y: coord }).optional(),
    size: z.strictObject({ width: annotationWidth.optional(), height: annotationHeight.optional() }).optional(),
  }),
  z.strictObject({ kind: z.literal('edit'), ...change, annotation: annotationInput }),
  z.strictObject({ kind: z.literal('selectVersion'), ...change, version: z.number().int().positive() }),
  z.strictObject({ kind: z.literal('delete'), ...change }),
  z.strictObject({ kind: z.literal('markDeletion'), ...change }),
  z.strictObject({ kind: z.literal('keep'), ...change }),
  z.strictObject({ kind: z.literal('presentAnnotation'), id, presentation: annotationPresentation }),
  z.strictObject({ kind: z.literal('present'), materialId: id, presentation, excerpt: body.optional() }),
  z.strictObject({ kind: z.literal('replaceMaterial'), materialId: id, receiptId: z.string().min(1).max(256) }),
  z.strictObject({ kind: z.literal('backupToWorkspace'), materialId: id.optional() }),
  z.strictObject({ kind: z.literal('removeWorkspaceBackup'), materialId: id.optional() }),
  z.strictObject({ kind: z.literal('moveMaterial'), materialId: id, x: coord, y: coord }),
  z.strictObject({ kind: z.literal('resizeMaterial'), materialId: id, width: readerWidth, height: readerHeight }),
  z.strictObject({ kind: z.literal('moveAnnotation'), id, x: coord, y: coord }),
  z.strictObject({ kind: z.literal('resizeAnnotation'), id, width: annotationWidth.nullable(), height: annotationHeight.nullable() }),
  z.strictObject({
    kind: z.literal('applyLayout'),
    materials: z.array(z.strictObject({ materialId: id, x: coord, y: coord, pinned: z.boolean() })).max(512),
    annotations: z.array(z.strictObject({ id, x: coord, y: coord, pinned: z.boolean() })).max(512),
  }),
])
