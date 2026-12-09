import type { WorkbenchErrorCode, WorkbenchErrorParams } from './errors.js'

/** Domain contract, spatial layout constants, and browser-to-host API types. */
export const PACKAGE = '@miorin/dsh-resonance'
export const PRESET = 'resonance'
export const BYTE_LIMIT = 20 * 1024 * 1024
export const MAX_FILES = 12
export const MAX_TEXT = 20_000
export const MAX_QUOTE = 2000

export const READER_DEFAULT_SIZE = { width: 680, height: 880 } as const
export const READER_MIN_SIZE = { width: 340, height: 320 } as const
export const READER_MAX_SIZE = { width: 1600, height: 1400 } as const
export const ANNOTATION_CARD_WIDTH = 320
export const ANNOTATION_CARD_WIDTH_READING = 430
export const ANNOTATION_CARD_WIDTH_WIDE = 540
export const ANNOTATION_CARD_WIDTH_SNAP_TARGETS = [
  ANNOTATION_CARD_WIDTH,
  ANNOTATION_CARD_WIDTH_READING,
  ANNOTATION_CARD_WIDTH_WIDE,
] as const
export const ANNOTATION_CARD_WIDTH_SNAP_THRESHOLD = 10
export const ANNOTATION_CARD_MIN_HEIGHT = 84
export const ANNOTATION_BODY_SOFT_MAX_HEIGHT = 440
export const ANNOTATION_BODY_SOFT_FOLD_HYSTERESIS = 40
export const ANNOTATION_INLINE_BODY_SOFT_MAX_HEIGHT = 140
export const ANNOTATION_INLINE_BODY_SOFT_FOLD_HYSTERESIS = 24
export const ANNOTATION_EDIT_MIN_WIDTH = 400
export const ANNOTATION_MIN_SIZE = { width: 220, height: 72 } as const
export const ANNOTATION_MAX_SIZE = { width: 960, height: 1200 } as const

export type MaterialCode = `M${number}`
export type AnnotationCode = `A${number}`

export interface CanvasPoint {
  readonly x: number
  readonly y: number
  readonly pinned: boolean
}

export interface AnnotationLayout extends CanvasPoint {
  readonly width?: number
  readonly height?: number
}

export interface MaterialLayout extends CanvasPoint {
  readonly width: number
  readonly height: number
}

export interface Rect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export type Anchor =
  | { readonly kind: 'article'; readonly materialId: string }
  | { readonly kind: 'text'; readonly materialId: string; readonly start: number; readonly end: number; readonly quote: string }
  | { readonly kind: 'pdf-text'; readonly materialId: string; readonly page: number; readonly quote: string; readonly rects: readonly Rect[] }
  | { readonly kind: 'region'; readonly materialId: string; readonly page: number; readonly rect: Rect }

export interface AnnotationInput {
  readonly text: string
  readonly replyTo: readonly string[]
  readonly anchor: Anchor | null
}

export type AnnotationPresentation = 'card' | 'inline'

export interface AnnotationVersion extends AnnotationInput {
  readonly version: number
  readonly author: 'user' | 'model'
  readonly createdAt: number
  readonly turn?: number
}

export interface Annotation extends AnnotationInput {
  readonly id: string
  readonly code: AnnotationCode
  readonly author: 'user' | 'model'
  readonly revision: number
  readonly activeVersion?: number
  readonly versions?: readonly AnnotationVersion[]
  readonly pendingDeletion: boolean
  readonly presentation?: AnnotationPresentation
  readonly createdAt: number
  readonly updatedAt: number
  readonly turn?: number
  readonly layout: AnnotationLayout
}

/** Return the immutable version history for an annotation, synthesizing v1 for legacy records. */
export function annotationVersionsOf(
  annotation: Pick<Annotation, 'author' | 'text' | 'replyTo' | 'anchor' | 'createdAt' | 'turn' | 'versions'>,
): readonly AnnotationVersion[] {
  if (annotation.versions && annotation.versions.length > 0) return annotation.versions
  return [{
    version: 1,
    author: annotation.author,
    text: annotation.text,
    replyTo: annotation.replyTo,
    anchor: annotation.anchor,
    createdAt: annotation.createdAt,
    ...(annotation.turn !== undefined ? { turn: annotation.turn } : {}),
  }]
}

/** Return the currently active version number for an annotation. */
export function activeAnnotationVersionOf(
  annotation: Pick<Annotation, 'author' | 'text' | 'replyTo' | 'anchor' | 'createdAt' | 'turn' | 'activeVersion' | 'versions'>,
): number {
  if (annotation.activeVersion !== undefined) return annotation.activeVersion
  const versions = annotationVersionsOf(annotation)
  return versions[versions.length - 1]!.version
}

/** Highlights and region boxes with no separate note live in-place on the paper instead of floating as cards. */
export function isInPlaceAnchorAnnotation(
  annotation: Pick<Annotation, 'anchor' | 'text'> & { readonly versions?: readonly Pick<AnnotationVersion, 'text'>[] },
): boolean {
  if (annotation.versions?.some((version) => version.text.trim().length > 0)) return false
  return annotation.anchor !== null && annotation.anchor.kind !== 'article' && annotation.text.trim().length === 0
}

/** Expanded readers supersede their collapsed article card on the canvas while keeping the annotation persisted. */
export function hiddenExpandedArticleAnnotationIds(
  materials: readonly Pick<MaterialSummary, 'presentation' | 'articleAnnotationId'>[],
): Set<string> {
  const hidden = new Set<string>()
  for (const material of materials) {
    if (material.presentation === 'expanded' && material.articleAnnotationId !== null) {
      hidden.add(material.articleAnnotationId)
    }
  }
  return hidden
}

export function sameAnchor(a: Anchor | null, b: Anchor | null): boolean {
  if (a === b) return true
  if (!a || !b || a.kind !== b.kind || a.materialId !== b.materialId) return false
  switch (a.kind) {
    case 'article':
      return true
    case 'text':
      return b.kind === 'text' && a.start === b.start && a.end === b.end && a.quote === b.quote
    case 'pdf-text':
      return b.kind === 'pdf-text'
        && a.page === b.page
        && a.quote === b.quote
        && a.rects.length === b.rects.length
        && a.rects.every((rect, index) => {
          const other = b.rects[index]!
          return rect.x === other.x && rect.y === other.y && rect.width === other.width && rect.height === other.height
        })
    case 'region':
      return b.kind === 'region'
        && a.page === b.page
        && a.rect.x === b.rect.x
        && a.rect.y === b.rect.y
        && a.rect.width === b.rect.width
        && a.rect.height === b.rect.height
  }
}

function sameAnnotationVersion(a: AnnotationVersion, b: AnnotationVersion): boolean {
  if (a === b) return true
  return a.version === b.version
    && a.author === b.author
    && a.text === b.text
    && a.createdAt === b.createdAt
    && a.turn === b.turn
    && a.replyTo.length === b.replyTo.length
    && a.replyTo.every((id, index) => id === b.replyTo[index])
    && sameAnchor(a.anchor, b.anchor)
}

export function sameAnnotation(a: Annotation, b: Annotation): boolean {
  if (a === b) return true
  const aVersions = annotationVersionsOf(a)
  const bVersions = annotationVersionsOf(b)
  return a.id === b.id
    && a.code === b.code
    && a.author === b.author
    && a.text === b.text
    && a.revision === b.revision
    && activeAnnotationVersionOf(a) === activeAnnotationVersionOf(b)
    && a.pendingDeletion === b.pendingDeletion
    && (a.presentation ?? 'card') === (b.presentation ?? 'card')
    && a.createdAt === b.createdAt
    && a.updatedAt === b.updatedAt
    && a.turn === b.turn
    && a.layout.x === b.layout.x
    && a.layout.y === b.layout.y
    && a.layout.pinned === b.layout.pinned
    && a.layout.width === b.layout.width
    && a.layout.height === b.layout.height
    && a.replyTo.length === b.replyTo.length
    && a.replyTo.every((id, index) => id === b.replyTo[index])
    && sameAnchor(a.anchor, b.anchor)
    && aVersions.length === bVersions.length
    && aVersions.every((version, index) => sameAnnotationVersion(version, bVersions[index]!))
}

export function sameMaterialSummary(a: MaterialSummary, b: MaterialSummary): boolean {
  if (a === b) return true
  return a.id === b.id
    && a.code === b.code
    && a.name === b.name
    && a.format === b.format
    && a.mediaType === b.mediaType
    && a.bytes === b.bytes
    && a.presentation === b.presentation
    && a.articleAnnotationId === b.articleAnnotationId
    && a.backupState === b.backupState
    && a.layout.x === b.layout.x
    && a.layout.y === b.layout.y
    && a.layout.width === b.layout.width
    && a.layout.height === b.layout.height
    && a.layout.pinned === b.layout.pinned
}

export type MaterialFormat = 'pdf' | 'markdown' | 'text' | 'image' | 'file'
export type MaterialPresentation = 'expanded' | 'collapsed'
export type MaterialBackupState = 'workspace' | 'global' | 'missing'

export interface MaterialSummary {
  readonly id: string
  readonly code: MaterialCode
  readonly name: string
  readonly format: MaterialFormat
  readonly mediaType: string
  readonly bytes: number
  readonly presentation: MaterialPresentation
  readonly articleAnnotationId: string | null
  readonly layout: MaterialLayout
  readonly backupState?: MaterialBackupState
}

export interface PdfOutlineEntry {
  readonly title: string
  readonly depth: number
  readonly page: number | null
}

export type RunFailureCode = 'max-tokens' | 'unfinished' | 'no-tool-calls' | 'session-closed' | 'error'

export type RunState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'running' | 'completed' | 'stopped'; readonly id: string }
  | { readonly kind: 'failed'; readonly id: string; readonly code: RunFailureCode; readonly message?: string }

export type ActivityStepDetail =
  | { readonly kind: 'list-annotations'; readonly codes?: readonly AnnotationCode[]; readonly query?: string; readonly count?: number }
  | { readonly kind: 'list-materials'; readonly count?: number }
  | { readonly kind: 'read-material'; readonly materialCode: string; readonly page?: number }
  | { readonly kind: 'search-materials'; readonly query: string; readonly materialCode?: MaterialCode; readonly matchCount?: number }
  | { readonly kind: 'add-annotation'; readonly createdCode?: AnnotationCode }
  | { readonly kind: 'edit-annotation'; readonly targetCode: string }
  | { readonly kind: 'mark-deletion'; readonly targetCode: string; readonly pending: boolean }
  | { readonly kind: 'finish-response' }

export interface ActivityStep {
  readonly callId: string
  readonly tool: string
  readonly status: 'running' | 'done' | 'error'
  readonly detail: ActivityStepDetail
  readonly errorCode?: WorkbenchErrorCode
  readonly errorParams?: WorkbenchErrorParams
  readonly errorMessage?: string
  readonly materialId?: string
  readonly page?: number
  readonly annotationIds?: readonly string[]
}

export type ActivityFocus =
  | { readonly kind: 'thinking'; readonly annotationIds: readonly string[] }
  | { readonly kind: 'listing-annotations'; readonly query?: string; readonly annotationIds: readonly string[] }
  | { readonly kind: 'reading-annotations'; readonly codes: readonly AnnotationCode[]; readonly annotationIds: readonly string[] }
  | { readonly kind: 'listing-materials'; readonly annotationIds: readonly string[] }
  | { readonly kind: 'reading-material'; readonly materialId?: string; readonly materialCode: string; readonly page?: number; readonly annotationIds: readonly string[] }
  | { readonly kind: 'searching-materials'; readonly query: string; readonly materialId?: string; readonly materialCode?: MaterialCode; readonly annotationIds: readonly string[] }
  | { readonly kind: 'writing-annotation'; readonly annotationIds: readonly string[] }
  | { readonly kind: 'editing-annotation'; readonly targetCode: string; readonly annotationIds: readonly string[] }
  | { readonly kind: 'flagging-deletion'; readonly targetCode: string; readonly pending: boolean; readonly annotationIds: readonly string[] }
  | { readonly kind: 'finishing'; readonly annotationIds: readonly string[] }

export interface LiveActivity {
  readonly run: RunState
  readonly reasoning: string
  readonly focus: ActivityFocus | null
  readonly steps: readonly ActivityStep[]
  readonly turnCreatedIds: readonly string[]
  readonly turnUpdatedIds: readonly string[]
}

export interface InputFailure {
  readonly code?: WorkbenchErrorCode
  readonly params?: WorkbenchErrorParams
  readonly message?: string
  readonly recordedInHistory?: boolean
}

export const MAX_REASONING_CHARS = 24_000

export interface WorkbenchSnapshot {
  readonly materials: readonly MaterialSummary[]
  readonly annotations: readonly Annotation[]
  readonly activity: LiveActivity
  readonly inputError?: InputFailure
}

export type WatchEvent =
  | { readonly kind: 'snapshot'; readonly snapshot: WorkbenchSnapshot }
  | {
      readonly kind: 'session'
      readonly activity: LiveActivity
      readonly inputError?: InputFailure
    }
  | {
      readonly kind: 'reasoning-delta'
      readonly runId: string
      readonly delta: string
      readonly focus?: ActivityFocus | null
    }

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/** Structural equality check for `ActivityFocus | null`. */
export function sameActivityFocus(a: ActivityFocus | null, b: ActivityFocus | null): boolean {
  if (a === b) return true
  if (!a || !b || a.kind !== b.kind) return false
  if (!sameIds(a.annotationIds, b.annotationIds)) return false
  switch (a.kind) {
    case 'thinking':
    case 'listing-materials':
    case 'writing-annotation':
    case 'finishing':
      return true
    case 'listing-annotations':
      return a.query === (b as Extract<ActivityFocus, { kind: 'listing-annotations' }>).query
    case 'reading-annotations':
      return sameIds(a.codes, (b as Extract<ActivityFocus, { kind: 'reading-annotations' }>).codes)
    case 'reading-material': {
      const other = b as Extract<ActivityFocus, { kind: 'reading-material' }>
      return a.materialId === other.materialId && a.materialCode === other.materialCode && a.page === other.page
    }
    case 'searching-materials': {
      const other = b as Extract<ActivityFocus, { kind: 'searching-materials' }>
      return a.query === other.query && a.materialId === other.materialId && a.materialCode === other.materialCode
    }
    case 'editing-annotation':
      return a.targetCode === (b as Extract<ActivityFocus, { kind: 'editing-annotation' }>).targetCode
    case 'flagging-deletion': {
      const other = b as Extract<ActivityFocus, { kind: 'flagging-deletion' }>
      return a.targetCode === other.targetCode && a.pending === other.pending
    }
  }
}

/** Structural equality check for `InputFailure | undefined`. */
export function sameInputFailure(a: InputFailure | undefined, b: InputFailure | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.code !== b.code || a.message !== b.message || a.recordedInHistory !== b.recordedInHistory) return false
  const ap = a.params
  const bp = b.params
  if (ap === bp) return true
  if (!ap || !bp) return false
  const aKeys = Object.keys(ap)
  const bKeys = Object.keys(bp)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (ap[key] !== bp[key]) return false
  }
  return true
}

/** Fold an incoming `WatchEvent` onto the previous committed `WorkbenchSnapshot`. */
export function applyWatchEvent(
  prev: WorkbenchSnapshot | null,
  event: WatchEvent,
  maxReasoningChars = MAX_REASONING_CHARS,
): WorkbenchSnapshot | null {
  if (event.kind === 'snapshot') return event.snapshot
  if (!prev) return null
  if (event.kind === 'session') {
    const base: WorkbenchSnapshot = {
      materials: prev.materials,
      annotations: prev.annotations,
      activity: event.activity,
    }
    return event.inputError === undefined ? base : { ...base, inputError: event.inputError }
  }
  if (prev.activity.run.kind !== 'running' || prev.activity.run.id !== event.runId) {
    return prev
  }
  const combined = prev.activity.reasoning + event.delta
  const reasoning = combined.length > maxReasoningChars ? combined.slice(-maxReasoningChars) : combined
  const focus = event.focus !== undefined ? event.focus : prev.activity.focus
  return {
    ...prev,
    activity: {
      ...prev.activity,
      reasoning,
      focus,
    },
  }
}

export type PdfAssetKind = 'display' | 'worker' | 'cmaps' | 'standard_fonts'

export type Mutation =
  | { readonly kind: 'retryInput' }
  | {
      readonly kind: 'add'
      readonly annotation: AnnotationInput
      readonly position?: { readonly x: number; readonly y: number }
      readonly size?: { readonly width?: number; readonly height?: number }
    }
  | { readonly kind: 'edit'; readonly id: string; readonly revision: number; readonly annotation: AnnotationInput }
  | { readonly kind: 'selectVersion'; readonly id: string; readonly revision: number; readonly version: number }
  | { readonly kind: 'delete' | 'markDeletion' | 'keep'; readonly id: string; readonly revision: number }
  | { readonly kind: 'presentAnnotation'; readonly id: string; readonly presentation: AnnotationPresentation }
  | { readonly kind: 'present'; readonly materialId: string; readonly presentation: MaterialPresentation; readonly excerpt?: string }
  | { readonly kind: 'replaceMaterial'; readonly materialId: string; readonly receiptId: string }
  | { readonly kind: 'backupToWorkspace'; readonly materialId?: string }
  | { readonly kind: 'removeWorkspaceBackup'; readonly materialId?: string }
  | { readonly kind: 'moveMaterial'; readonly materialId: string; readonly x: number; readonly y: number }
  | { readonly kind: 'resizeMaterial'; readonly materialId: string; readonly width: number; readonly height: number }
  | { readonly kind: 'moveAnnotation'; readonly id: string; readonly x: number; readonly y: number }
  | { readonly kind: 'resizeAnnotation'; readonly id: string; readonly width: number | null; readonly height: number | null }
  | {
      readonly kind: 'applyLayout'
      readonly materials: readonly { readonly materialId: string; readonly x: number; readonly y: number; readonly pinned: boolean }[]
      readonly annotations: readonly { readonly id: string; readonly x: number; readonly y: number; readonly pinned: boolean }[]
    }

export interface WorkbenchApi {
  /** Every subscription starts with a `'snapshot'` event containing the latest committed snapshot. */
  watch(signal: AbortSignal): AsyncIterable<WatchEvent>
  mutate(operation: Mutation): Promise<void>
  readMaterial(materialId: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>>
  readPdfAsset(kind: PdfAssetKind, name: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>>
  replaceMaterial(materialId: string, file: File): Promise<void>
  summon(selection: readonly string[]): Promise<void>
  stop(): Promise<void>
}
