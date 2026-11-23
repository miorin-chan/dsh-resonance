/** Stored workbench records and the operations exposed to its browser client. */
export const PACKAGE = '@miorin/dsh-resonance'
export const PRESET = 'resonance'
export const PANEL = 'resonance'
export const BYTE_LIMIT = 20 * 1024 * 1024
export const MAX_FILES = 12
export const MAX_TEXT = 20_000
export const MAX_QUOTE = 2000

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

export interface Annotation extends AnnotationInput {
  readonly id: string
  readonly author: 'user' | 'model'
  readonly revision: number
  readonly pendingDeletion: boolean
}

export interface MaterialSummary {
  readonly id: string
  readonly name: string
  readonly format: 'text' | 'pdf' | 'image' | 'file'
  readonly mediaType: string
  readonly bytes: number
  readonly presentation: 'expanded' | 'annotation'
  readonly articleAnnotationId: string | null
}

export type RunState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'running' | 'completed' | 'stopped'; readonly id: string }
  | { readonly kind: 'failed'; readonly id: string; readonly message: string }

export interface WorkbenchSnapshot {
  readonly materials: readonly MaterialSummary[]
  readonly annotations: readonly Annotation[]
  readonly run: RunState
}

export type Mutation =
  | { readonly kind: 'save'; readonly submissionId: string; readonly text: string; readonly receiptIds: readonly string[] }
  | { readonly kind: 'add'; readonly annotation: AnnotationInput }
  | { readonly kind: 'edit'; readonly id: string; readonly revision: number; readonly annotation: AnnotationInput }
  | { readonly kind: 'delete' | 'markDeletion' | 'keep'; readonly id: string; readonly revision: number }
  | { readonly kind: 'present'; readonly materialId: string; readonly presentation: MaterialSummary['presentation']; readonly excerpt?: string }

export interface WorkbenchApi {
  /** Every subscription starts with the latest committed snapshot. */
  watch(signal: AbortSignal): AsyncIterable<WorkbenchSnapshot>
  mutate(operation: Mutation): Promise<void>
  /** Uploads in order, then commits the raw text and uploaded receipts atomically. */
  save(submissionId: string, text: string, files: readonly File[]): Promise<void>
  readMaterial(materialId: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>>
  summon(selection: readonly string[]): Promise<void>
  stop(): Promise<void>
}
