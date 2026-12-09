import { randomUUID } from 'node:crypto'
import {
  activeAnnotationVersionOf, ANNOTATION_MAX_SIZE, ANNOTATION_MIN_SIZE, annotationVersionsOf,
  isInPlaceAnchorAnnotation, READER_MAX_SIZE, READER_MIN_SIZE, sameAnchor,
  type Anchor, type Annotation, type AnnotationInput, type AnnotationPresentation, type AnnotationVersion,
  type MaterialPresentation,
} from './contract.js'
export { sameAnchor } from './contract.js'
import { WorkbenchError } from './errors.js'
import { placeNewAnnotation, placeNewMaterial } from './layout.js'
import type { StoredMaterial, WorkbenchRecord } from './schema.js'

export type StoredAnnotation = WorkbenchRecord['annotations'][number]
type StoredAnnotationVersion = NonNullable<StoredAnnotation['versions']>[number]

function cloneVersion(version: AnnotationVersion): StoredAnnotationVersion {
  return {
    version: version.version,
    author: version.author,
    text: version.text,
    replyTo: [...version.replyTo],
    anchor: cloneAnchor(version.anchor),
    createdAt: version.createdAt,
    ...(version.turn !== undefined ? { turn: version.turn } : {}),
  }
}

function cloneAnchor(anchor: Anchor | null): StoredAnnotation['anchor'] {
  if (!anchor) return null
  switch (anchor.kind) {
    case 'article':
      return { kind: 'article', materialId: anchor.materialId }
    case 'text':
      return { kind: 'text', materialId: anchor.materialId, start: anchor.start, end: anchor.end, quote: anchor.quote }
    case 'pdf-text':
      return {
        kind: 'pdf-text',
        materialId: anchor.materialId,
        page: anchor.page,
        quote: anchor.quote,
        rects: anchor.rects.map((rect) => ({ ...rect })),
      }
    case 'region':
      return { kind: 'region', materialId: anchor.materialId, page: anchor.page, rect: { ...anchor.rect } }
  }
}

export function emptyRecord(): WorkbenchRecord {
  return { nextMaterialSeq: 1, nextAnnotationSeq: 1, materials: [], annotations: [], submissions: [] }
}

export function resolveMaterial(record: WorkbenchRecord, ref: string): StoredMaterial {
  const byId = record.materials.find((item) => item.id === ref)
  if (byId) return byId
  const normalized = ref.trim().toUpperCase()
  const byCode = record.materials.find((item) => item.code === normalized)
  if (byCode) return byCode
  throw new WorkbenchError('material-not-found', 'This original does not belong to the current workbench.')
}

export function resolveAnnotation(record: WorkbenchRecord, ref: string, revision?: number): StoredAnnotation {
  const normalized = ref.trim().toUpperCase()
  const annotation = record.annotations.find((item) => item.id === ref || item.code === normalized)
  if (!annotation) throw new WorkbenchError('annotation-not-found', 'This annotation is no longer in the workbench.')
  if (revision !== undefined && annotation.revision !== revision) {
    throw new WorkbenchError('annotation-conflict', 'This annotation has changed. Review its latest revision.')
  }
  return annotation
}

function wouldFormCycle(record: WorkbenchRecord, editingId: string, replyTo: readonly string[]): boolean {
  const byId = new Map(record.annotations.map((item) => [item.id, item]))
  const visited = new Set<string>()
  const queue = [...replyTo]
  while (queue.length > 0) {
    const current = queue.shift()
    if (!current || visited.has(current)) continue
    if (current === editingId) return true
    visited.add(current)
    const node = byId.get(current)
    if (node) queue.push(...node.replyTo)
  }
  return false
}

/** Both browser and model call the same validators before writing an annotation. */
export function checkAnnotation(
  record: WorkbenchRecord,
  input: AnnotationInput,
  editingId?: string,
  skipAnchorFormatCheck = false,
): void {
  const { anchor, replyTo, text } = input
  if (anchor === null && !text.trim()) throw new WorkbenchError('insight-empty', 'An insight needs text or an original position.')
  for (const target of replyTo) {
    if (target === editingId) throw new WorkbenchError('self-reply', 'An annotation cannot reply to itself.')
    resolveAnnotation(record, target)
  }
  if (editingId !== undefined && wouldFormCycle(record, editingId, replyTo)) {
    throw new WorkbenchError('reply-cycle', 'Annotations cannot form a reply cycle.')
  }
  if (anchor === null) return
  const { format } = resolveMaterial(record, anchor.materialId)
  if (skipAnchorFormatCheck) return
  const compatible = anchor.kind === 'article'
    || (anchor.kind === 'text' && (format === 'text' || format === 'markdown'))
    || (anchor.kind === 'pdf-text' && format === 'pdf')
    || (anchor.kind === 'region' && (format === 'pdf' || (format === 'image' && anchor.page === 1)))
  if (!compatible) throw new WorkbenchError('anchor-format-mismatch', 'The position does not match the original format.')
}

export type MaterialPayloadDraft = Pick<StoredMaterial, 'name' | 'format' | 'mediaType' | 'bytes' | 'attachmentId' | 'image'>

export function replaceMaterial(
  record: WorkbenchRecord,
  materialRef: string,
  draft: MaterialPayloadDraft,
): StoredMaterial {
  const material = resolveMaterial(record, materialRef)
  material.name = draft.name
  material.format = draft.format
  material.mediaType = draft.mediaType
  material.bytes = draft.bytes
  material.attachmentId = draft.attachmentId
  if (draft.image !== undefined) material.image = { ...draft.image }
  else delete material.image
  return material
}

export function addMaterial(
  record: WorkbenchRecord,
  draft: Omit<StoredMaterial, 'code' | 'layout'>,
): StoredMaterial {
  const material: StoredMaterial = {
    ...draft,
    code: `M${record.nextMaterialSeq++}`,
    layout: placeNewMaterial(record),
  }
  record.materials.push(material)
  return material
}

export function addAnnotation(
  record: WorkbenchRecord,
  input: AnnotationInput,
  author: Annotation['author'],
  options?: {
    readonly turn?: number
    readonly preferredPosition?: { readonly x: number; readonly y: number }
    readonly size?: { readonly width?: number; readonly height?: number }
    readonly now?: number
  },
): StoredAnnotation {
  checkAnnotation(record, input)
  const now = options?.now ?? Date.now()
  const clampedSize = options?.size && (options.size.width !== undefined || options.size.height !== undefined)
    ? {
        ...(options.size.width !== undefined
          ? { width: Math.round(Math.min(ANNOTATION_MAX_SIZE.width, Math.max(ANNOTATION_MIN_SIZE.width, options.size.width))) }
          : {}),
        ...(options.size.height !== undefined
          ? { height: Math.round(Math.min(ANNOTATION_MAX_SIZE.height, Math.max(ANNOTATION_MIN_SIZE.height, options.size.height))) }
          : {}),
      }
    : undefined
  const initialVersion: StoredAnnotationVersion = {
    version: 1,
    author,
    text: input.text,
    replyTo: [...input.replyTo],
    anchor: cloneAnchor(input.anchor),
    createdAt: now,
    ...(options?.turn !== undefined ? { turn: options.turn } : {}),
  }
  const annotation: StoredAnnotation = {
    text: input.text,
    replyTo: [...input.replyTo],
    anchor: cloneAnchor(input.anchor),
    id: randomUUID(),
    code: `A${record.nextAnnotationSeq++}`,
    author,
    revision: 1,
    activeVersion: 1,
    versions: [initialVersion],
    pendingDeletion: false,
    createdAt: now,
    updatedAt: now,
    ...(options?.turn !== undefined ? { turn: options.turn } : {}),
    layout: placeNewAnnotation(record, input, options?.preferredPosition, clampedSize),
  }
  record.annotations.push(annotation)
  return annotation
}

export interface EditAnnotationOptions {
  readonly author?: Annotation['author']
  readonly turn?: number
  readonly now?: number
}

export function editAnnotation(
  record: WorkbenchRecord,
  ref: string,
  revision: number,
  input: AnnotationInput,
  optionsOrNow?: number | EditAnnotationOptions,
): StoredAnnotation {
  const before = resolveAnnotation(record, ref, revision)
  const now = typeof optionsOrNow === 'number' ? optionsOrNow : (optionsOrNow?.now ?? Date.now())
  const author: Annotation['author'] = typeof optionsOrNow === 'object' && optionsOrNow?.author
    ? optionsOrNow.author
    : before.author
  const turn = typeof optionsOrNow === 'object' ? optionsOrNow?.turn : undefined
  const summary = record.materials.find((material) => material.articleAnnotationId === before.id)
  if (summary && (input.anchor?.kind !== 'article' || input.anchor.materialId !== summary.id)) {
    throw new WorkbenchError('article-anchor-fixed', 'The article annotation stays linked to its original.')
  }
  const anchorUnchanged = sameAnchor(before.anchor, input.anchor)
  checkAnnotation(record, input, before.id, anchorUnchanged)
  const wasInPlace = isInPlaceAnchorAnnotation(before)
  const priorVersions = annotationVersionsOf(before).map(cloneVersion)
  const nextVersionNumber = priorVersions[priorVersions.length - 1]!.version + 1
  const nextVersion: StoredAnnotationVersion = {
    version: nextVersionNumber,
    author,
    text: input.text,
    replyTo: [...input.replyTo],
    anchor: cloneAnchor(input.anchor),
    createdAt: now,
    ...(turn !== undefined ? { turn } : {}),
  }
  const nextVersions = [...priorVersions, nextVersion]
  const nextLayout = wasInPlace
    && !isInPlaceAnchorAnnotation({ anchor: nextVersion.anchor, text: nextVersion.text, versions: nextVersions })
    && !before.layout.pinned
    ? placeNewAnnotation(
        record,
        input,
        undefined,
        before.layout.width !== undefined || before.layout.height !== undefined
          ? {
              ...(before.layout.width !== undefined ? { width: before.layout.width } : {}),
              ...(before.layout.height !== undefined ? { height: before.layout.height } : {}),
            }
          : undefined,
      )
    : before.layout
  Object.assign(before, {
    author: nextVersion.author,
    text: nextVersion.text,
    replyTo: [...nextVersion.replyTo],
    anchor: cloneAnchor(nextVersion.anchor),
    activeVersion: nextVersionNumber,
    versions: nextVersions,
    revision: before.revision + 1,
    updatedAt: now,
    layout: nextLayout,
  })
  if (nextVersion.turn !== undefined) before.turn = nextVersion.turn
  else delete before.turn
  return before
}

export function selectAnnotationVersion(
  record: WorkbenchRecord,
  ref: string,
  revision: number,
  version: number,
  now = Date.now(),
): StoredAnnotation {
  const target = resolveAnnotation(record, ref, revision)
  const versions = annotationVersionsOf(target).map(cloneVersion)
  const entry = versions.find((item) => item.version === version)
  if (!entry) {
    throw new WorkbenchError('annotation-version-not-found', 'This annotation version does not exist.')
  }
  if (activeAnnotationVersionOf(target) === version && target.versions !== undefined) {
    return target
  }
  const summary = record.materials.find((material) => material.articleAnnotationId === target.id)
  if (summary && (entry.anchor?.kind !== 'article' || entry.anchor.materialId !== summary.id)) {
    throw new WorkbenchError('article-anchor-fixed', 'The article annotation stays linked to its original.')
  }
  checkAnnotation(record, entry, target.id, true)
  Object.assign(target, {
    author: entry.author,
    text: entry.text,
    replyTo: [...entry.replyTo],
    anchor: cloneAnchor(entry.anchor),
    activeVersion: entry.version,
    versions,
    revision: target.revision + 1,
    updatedAt: now,
  })
  if (entry.turn !== undefined) target.turn = entry.turn
  else delete target.turn
  return target
}

export function deleteAnnotation(record: WorkbenchRecord, id: string, revision: number, now = Date.now()): void {
  const target = resolveAnnotation(record, id, revision)
  record.annotations = record.annotations.filter((annotation) => annotation.id !== target.id)
  for (const annotation of record.annotations) {
    let changed = false
    if (annotation.replyTo.includes(target.id)) {
      annotation.replyTo = annotation.replyTo.filter((reply) => reply !== target.id)
      changed = true
    }
    if (annotation.versions?.some((version) => version.replyTo.includes(target.id))) {
      annotation.versions = annotation.versions.map((version) => (
        version.replyTo.includes(target.id)
          ? { ...version, replyTo: version.replyTo.filter((reply) => reply !== target.id) }
          : version
      ))
      changed = true
    }
    if (changed) {
      annotation.revision++
      annotation.updatedAt = now
    }
  }
  const material = record.materials.find((item) => item.articleAnnotationId === target.id)
  if (material) Object.assign(material, { articleAnnotationId: null, presentation: 'expanded' })
}

export function markAnnotationDeletion(
  record: WorkbenchRecord,
  ref: string,
  revision: number,
  pending: boolean,
  now = Date.now(),
): StoredAnnotation {
  const item = resolveAnnotation(record, ref, revision)
  if (item.pendingDeletion !== pending) {
    item.pendingDeletion = pending
    item.revision++
    item.updatedAt = now
  }
  return item
}

/** Toggle presentation between standalone card and inline context without altering content revision or saved geometry. */
export function presentAnnotation(
  record: WorkbenchRecord,
  ref: string,
  presentation: AnnotationPresentation,
): StoredAnnotation {
  const item = resolveAnnotation(record, ref)
  if (presentation === 'inline') {
    if (record.materials.some((material) => material.articleAnnotationId === item.id) || isInPlaceAnchorAnnotation(item)) {
      throw new WorkbenchError('annotation-inline-unsupported', 'This annotation cannot be inlined.')
    }
    item.presentation = 'inline'
  } else {
    delete item.presentation
  }
  return item
}

export function presentMaterial(
  record: WorkbenchRecord,
  materialRef: string,
  presentation: MaterialPresentation,
  excerpt?: string,
  now = Date.now(),
): void {
  const material = resolveMaterial(record, materialRef)
  if (presentation === 'collapsed') {
    if (material.articleAnnotationId === null) {
      const input: AnnotationInput = {
        text: excerpt?.trim() ? excerpt : '',
        replyTo: [],
        anchor: { kind: 'article', materialId: material.id },
      }
      checkAnnotation(record, input)
      const initialArticleVersion: StoredAnnotationVersion = {
        version: 1,
        author: 'user',
        text: input.text,
        replyTo: [],
        anchor: cloneAnchor(input.anchor),
        createdAt: now,
      }
      const article: StoredAnnotation = {
        text: input.text,
        replyTo: [],
        anchor: cloneAnchor(input.anchor),
        id: randomUUID(),
        code: `A${record.nextAnnotationSeq++}`,
        author: 'user',
        revision: 1,
        activeVersion: 1,
        versions: [initialArticleVersion],
        pendingDeletion: false,
        createdAt: now,
        updatedAt: now,
        layout: {
          x: Math.round(material.layout.x),
          y: Math.round(material.layout.y),
          pinned: material.layout.pinned,
        },
      }
      record.annotations.push(article)
      material.articleAnnotationId = article.id
    } else {
      const article = resolveAnnotation(record, material.articleAnnotationId)
      if (!article.layout.pinned) {
        article.layout = {
          ...article.layout,
          x: Math.round(material.layout.x),
          y: Math.round(material.layout.y),
          pinned: material.layout.pinned,
        }
      }
      if (excerpt !== undefined && article.text !== excerpt) {
        editAnnotation(
          record,
          article.id,
          article.revision,
          { text: excerpt, replyTo: article.replyTo, anchor: article.anchor },
          { author: 'user', now },
        )
      }
    }
    material.presentation = 'collapsed'
    return
  }

  if (material.presentation === 'collapsed' && material.articleAnnotationId !== null) {
    const article = record.annotations.find((item) => item.id === material.articleAnnotationId)
    if (article) {
      material.layout = {
        ...material.layout,
        x: Math.round(article.layout.x),
        y: Math.round(article.layout.y),
        pinned: article.layout.pinned,
      }
    }
  }
  material.presentation = 'expanded'
}

export function moveMaterial(record: WorkbenchRecord, materialId: string, x: number, y: number): void {
  const material = resolveMaterial(record, materialId)
  material.layout = { ...material.layout, x: Math.round(x), y: Math.round(y), pinned: true }
}

export function resizeMaterial(record: WorkbenchRecord, materialId: string, width: number, height: number): void {
  const material = resolveMaterial(record, materialId)
  const clampedWidth = Math.round(Math.min(READER_MAX_SIZE.width, Math.max(READER_MIN_SIZE.width, width)))
  const clampedHeight = Math.round(Math.min(READER_MAX_SIZE.height, Math.max(READER_MIN_SIZE.height, height)))
  material.layout = { ...material.layout, width: clampedWidth, height: clampedHeight }
}

export function moveAnnotation(record: WorkbenchRecord, id: string, x: number, y: number): void {
  const annotation = resolveAnnotation(record, id)
  annotation.layout = { ...annotation.layout, x: Math.round(x), y: Math.round(y), pinned: true }
}

export function resizeAnnotation(
  record: WorkbenchRecord,
  id: string,
  width: number | null,
  height: number | null,
): void {
  const annotation = resolveAnnotation(record, id)
  const next: StoredAnnotation['layout'] = {
    x: annotation.layout.x,
    y: annotation.layout.y,
    pinned: annotation.layout.pinned,
  }
  if (width !== null) {
    next.width = Math.round(Math.min(ANNOTATION_MAX_SIZE.width, Math.max(ANNOTATION_MIN_SIZE.width, width)))
  }
  if (height !== null) {
    next.height = Math.round(Math.min(ANNOTATION_MAX_SIZE.height, Math.max(ANNOTATION_MIN_SIZE.height, height)))
  }
  annotation.layout = next
}

export function applyLayout(
  record: WorkbenchRecord,
  materials: readonly { readonly materialId: string; readonly x: number; readonly y: number; readonly pinned: boolean }[],
  annotations: readonly { readonly id: string; readonly x: number; readonly y: number; readonly pinned: boolean }[],
): void {
  const matsById = new Map(record.materials.map((item) => [item.id, item]))
  for (const item of materials) {
    const mat = matsById.get(item.materialId)
    if (mat) mat.layout = { ...mat.layout, x: Math.round(item.x), y: Math.round(item.y), pinned: item.pinned }
  }
  const annsById = new Map(record.annotations.map((item) => [item.id, item]))
  for (const item of annotations) {
    const ann = annsById.get(item.id)
    if (ann) ann.layout = { ...ann.layout, x: Math.round(item.x), y: Math.round(item.y), pinned: item.pinned }
  }
}
