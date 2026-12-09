import { memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react'
import {
  activeAnnotationVersionOf, ANNOTATION_MAX_SIZE, ANNOTATION_MIN_SIZE, annotationVersionsOf,
  hiddenExpandedArticleAnnotationIds, isInPlaceAnchorAnnotation,
  READER_MAX_SIZE, READER_MIN_SIZE, sameAnchor, sameAnnotation, sameMaterialSummary,
  type Anchor, type Annotation, type AnnotationInput, type AnnotationPresentation,
  type MaterialPresentation, type MaterialSummary, type Mutation, type WorkbenchApi,
} from '../../lib/core/contract.js'
import {
  boxIntersectsRect, boxVisibleInViewport, clampZoom, descendantIdsOf, findUpstreamMaterialAnchorAnnotation,
  fitBoundsCamera, focusNearestMaterialCamera, focusTopReadableCamera, focusWorldPoint, gridStepForZoom,
  lineageOf, screenToWorld, shouldRenderAnnotationBody, snapToDevicePixel, visibleWorldRect, zoomAtPoint,
  anchorWorldRect, type Camera, type MaterialAnchorGeometry, type ViewportInsets,
} from '../../lib/core/geometry.js'
import { resolveInlinePresentation } from '../../lib/core/inline.js'
import {
  annotationWidthOf, computeTidyLayout, estimateAnnotationHeight, snapAnnotationWidth,
  type Box, type TidyLayoutPlan,
} from '../../lib/core/layout.js'
import { formatInputError, formatWorkbenchError, type Translate } from '../format.js'
import type { WorkbenchKey } from '../labels.js'
import {
  Button, IconCloseOutlineRegular, IconDeliverDocRegular, IconFullscreenOutlineRegular,
  IconGoalOutlineRegular, IconLayersOutlineRegular, IconListPenOutlineRegular, StateDot, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { AnnotationIndex } from './AnnotationIndex.js'
import {
  annotationPreview, AnnotationNode, type AnnotationResizeAxis, type InlinedContextView,
  type ReplyOptionSummary, type ReplyTargetSummary, type ResolvedSourceTarget,
} from './AnnotationNode.js'
import { ensureCanvasStyles } from './canvas-style.js'
import { EdgesLayer } from './EdgesLayer.js'
import { MaterialsBackupPanel } from './MaterialsBackupPanel.js'
import { ReaderFrame, type ReaderFocusRequest } from './ReaderFrame.js'
import { ReaderToolbar, type ReaderToolbarState } from './ReaderToolbar.js'
import { ActivityDrawer, ModelFocusNode } from './ResonanceOverlay.js'
import { SelectionBar } from './SelectionBar.js'
import {
  createActivityStore, useActivityFocus, useCanvasActivityMeta, useInputError, type ActivityStore,
} from './activity-store.js'
import { createZoomScaleRegistry, ZoomRegistryContext } from './zoom-registry.js'

const EMPTY_MATERIALS: readonly MaterialSummary[] = []
const EMPTY_ANNOTATIONS: readonly Annotation[] = []
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
const EMPTY_REPLY_TARGETS: readonly ReplyTargetSummary[] = []
const EMPTY_INLINED_CONTEXTS: readonly InlinedContextView[] = []

function sameInlinedContextView(a: InlinedContextView, b: InlinedContextView): boolean {
  return a.annotation === b.annotation
    && a.material === b.material
    && a.replyTargets === b.replyTargets
    && a.hostCount === b.hostCount
    && a.direct === b.direct
    && a.selected === b.selected
    && a.focused === b.focused
    && a.lineageActive === b.lineageActive
    && a.turnBadge === b.turnBadge
    && a.pulsed === b.pulsed
    && a.resolvedSourceTarget === b.resolvedSourceTarget
}

function scopeSetByMaterial(
  sourceSet: ReadonlySet<string> | null,
  annotationsByMaterial: ReadonlyMap<string, readonly Annotation[]>,
  cacheRef: { current: Map<string, ReadonlySet<string>> },
): ReadonlyMap<string, ReadonlySet<string>> {
  const next = new Map<string, ReadonlySet<string>>()
  if (!sourceSet || sourceSet.size === 0) {
    if (cacheRef.current.size > 0) cacheRef.current = new Map()
    return next
  }
  for (const [materialId, list] of annotationsByMaterial) {
    const hits: string[] = []
    for (const item of list) {
      if (sourceSet.has(item.id)) hits.push(item.id)
    }
    if (hits.length === 0) continue
    const prev = cacheRef.current.get(materialId)
    if (prev && prev.size === hits.length && hits.every((id) => prev.has(id))) {
      next.set(materialId, prev)
    } else {
      next.set(materialId, new Set(hits))
    }
  }
  cacheRef.current = next
  return next
}

function sameToolbarState(a: ReaderToolbarState | undefined, b: ReaderToolbarState | null): boolean {
  if (!a || !b) return a === b
  if (a.kind !== b.kind || a.materialId !== b.materialId || a.code !== b.code || a.name !== b.name) {
    return false
  }
  switch (a.kind) {
    case 'basic':
      return true
    case 'markdown':
      return b.kind === 'markdown' && a.mode === b.mode
    case 'image':
      return b.kind === 'image' && a.loaded === b.loaded && a.regionMode === b.regionMode
    case 'pdf':
      return (
        b.kind === 'pdf'
        && a.ready === b.ready
        && a.currentPage === b.currentPage
        && a.totalPages === b.totalPages
        && a.outline === b.outline
        && a.outlineOpen === b.outlineOpen
        && a.searchOpen === b.searchOpen
        && a.searchQuery === b.searchQuery
        && a.searchMatchesCount === b.searchMatchesCount
        && a.activeMatchIdx === b.activeMatchIdx
        && a.searchIndexing === b.searchIndexing
        && a.regionMode === b.regionMode
      )
  }
}

export interface ResonanceCanvasProps {
  readonly sessionId?: string
  readonly api: WorkbenchApi
  t: Translate
}

interface SessionViewState {
  camera: Camera
  didAutoFit: boolean
  dismissedRunId: string | null
}

const COMPOSER_HINT_KEY = 'dsh-resonance:composer-hint-dismissed'
let composerHintFallback = false

function readComposerHintDismissed(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(COMPOSER_HINT_KEY) === '1'
  } catch {
    return composerHintFallback
  }
}

function writeComposerHintDismissed(): void {
  composerHintFallback = true
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(COMPOSER_HINT_KEY, '1')
  } catch {
    // Ignore storage quota / privacy mode restrictions
  }
}

const sessionViewCache = new Map<string, SessionViewState>()

function saveSessionView(sessionId: string | undefined, state: SessionViewState): void {
  if (!sessionId) return
  sessionViewCache.delete(sessionId)
  sessionViewCache.set(sessionId, state)
  if (sessionViewCache.size > 32) {
    const oldest = sessionViewCache.keys().next().value
    if (oldest !== undefined) sessionViewCache.delete(oldest)
  }
}

type Connection =
  | { readonly kind: 'loading'; readonly hasSnapshot: boolean; readonly materials: readonly MaterialSummary[]; readonly annotations: readonly Annotation[] }
  | { readonly kind: 'live'; readonly hasSnapshot: true; readonly materials: readonly MaterialSummary[]; readonly annotations: readonly Annotation[] }
  | { readonly kind: 'error'; readonly hasSnapshot: boolean; readonly materials: readonly MaterialSummary[]; readonly annotations: readonly Annotation[]; readonly error?: unknown }

type InlineErrorState =
  | { readonly kind: 'key'; readonly key: WorkbenchKey }
  | { readonly kind: 'error'; readonly error: unknown }
  | null

type InlineComposerState = {
  readonly kind: 'reply'
  readonly parent: Annotation
  readonly x: number
  readonly y: number
}

type Gesture =
  | { readonly kind: 'pan'; readonly startX: number; readonly startY: number; readonly originX: number; readonly originY: number }
  | { readonly kind: 'marquee'; readonly startWX: number; readonly startWY: number; readonly currentWX: number; readonly currentWY: number }
  | { readonly kind: 'moveMaterial'; readonly id: string; readonly startX: number; readonly startY: number; readonly originX: number; readonly originY: number; readonly originPinned: boolean; readonly moved: boolean }
  | { readonly kind: 'resizeMaterial'; readonly id: string; readonly startX: number; readonly startY: number; readonly originX: number; readonly originY: number; readonly originW: number; readonly originH: number }
  | { readonly kind: 'moveAnnotation'; readonly id: string; readonly startX: number; readonly startY: number; readonly originX: number; readonly originY: number; readonly originPinned: boolean; readonly moved: boolean }
  | {
      readonly kind: 'resizeAnnotation'
      readonly id: string
      readonly axis: AnnotationResizeAxis
      readonly startX: number
      readonly startY: number
      readonly originX: number
      readonly originY: number
      readonly originW: number
      readonly originH: number
      readonly minHeight: number
      readonly originPersistedW: number | null
      readonly originPersistedH: number | null
      readonly prevStyleWidth: string
      readonly prevStyleHeight: string
      readonly prevCustomHeight: string | undefined
      readonly moved: boolean
    }

type UndoEntry =
  | { readonly kind: 'applyLayout'; readonly before: TidyLayoutPlan; readonly after: TidyLayoutPlan }
  | { readonly kind: 'resizeMaterial'; readonly materialId: string; readonly before: { readonly width: number; readonly height: number }; readonly after: { readonly width: number; readonly height: number } }
  | {
      readonly kind: 'resizeAnnotation'
      readonly id: string
      readonly before: { readonly width: number | null; readonly height: number | null }
      readonly after: { readonly width: number | null; readonly height: number | null }
    }
  | { readonly kind: 'addAnnotation'; readonly anchor: Anchor; readonly createdAfter: number }
  | { readonly kind: 'selectVersion'; readonly id: string; readonly beforeVersion: number; readonly afterVersion: number }
  | { readonly kind: 'markDeletion'; readonly id: string; readonly beforePending: boolean; readonly afterPending: boolean }
  | { readonly kind: 'presentAnnotation'; readonly id: string; readonly before: AnnotationPresentation; readonly after: AnnotationPresentation }
  | { readonly kind: 'presentMaterial'; readonly materialId: string; readonly before: MaterialPresentation; readonly after: MaterialPresentation; readonly excerpt?: string }
  | { readonly kind: 'deleteAnnotation'; readonly deleted: Annotation; readonly restoredAt?: number }

function formatMarkSummaryDetail(mark: Annotation, material: MaterialSummary, t: Translate): string {
  const page = mark.anchor && 'page' in mark.anchor ? mark.anchor.page : undefined
  const preview = annotationPreview(mark, material, t)
  return [
    mark.code,
    page !== undefined ? t('pageShort', { page }) : null,
    preview || null,
  ].filter(Boolean).join(' · ')
}

function toResolvedSourceTarget(mark: Annotation, material: MaterialSummary, t: Translate): ResolvedSourceTarget {
  const page = mark.anchor && 'page' in mark.anchor ? mark.anchor.page : undefined
  const preview = annotationPreview(mark, material, t)
  return {
    annotationId: mark.id,
    code: mark.code,
    ...(page !== undefined ? { page } : {}),
    ...(preview ? { preview } : {}),
  }
}

function sameResolvedSourceTarget(a: ResolvedSourceTarget | undefined, b: ResolvedSourceTarget): boolean {
  return a !== undefined
    && a.annotationId === b.annotationId
    && a.code === b.code
    && a.page === b.page
    && a.preview === b.preview
}

function resolveMaterialJumpMark(
  sourceAnnotationId: string | null | undefined,
  materialId: string,
  annotations: readonly Annotation[],
  annotationsById: ReadonlyMap<string, Annotation>,
  anchorBoxes: ReadonlyMap<string, Box>,
  referenceY?: number,
): Annotation | null {
  if (!sourceAnnotationId) return null
  const source = annotationsById.get(sourceAnnotationId)
  if (!source) return null
  if (source.anchor && source.anchor.materialId === materialId && source.anchor.kind !== 'article') {
    return null
  }
  return findUpstreamMaterialAnchorAnnotation(sourceAnnotationId, materialId, annotations, {
    byId: annotationsById,
    referenceY,
    anchorCenterY: (cand) => {
      const box = anchorBoxes.get(cand.id)
      return box ? box.y + box.height / 2 : undefined
    },
  })
}

function viewportCenterWorldY(
  camera: Camera,
  viewportHeight: number,
  insets: ViewportInsets,
): number | undefined {
  if (viewportHeight <= 0 || camera.zoom <= 0) return undefined
  const availH = Math.max(80, viewportHeight - (insets.top ?? 0) - (insets.bottom ?? 0))
  return ((insets.top ?? 0) + availH / 2 - camera.y) / camera.zoom
}

const FocusActiveButton = memo(function FocusActiveButton({
  activityStore,
  activeSelected,
  focusedId,
  annotationAnchorBoxes,
  annotationBoxes,
  materialBoxes,
  materialGeometries,
  materialsById,
  viewportSizeRef,
  getViewportInsets,
  panToBox,
  focusMaterialNearest,
  updateCamera,
  t,
}: {
  readonly activityStore: ActivityStore
  readonly activeSelected: readonly Annotation[]
  readonly focusedId: string | null
  readonly annotationAnchorBoxes: ReadonlyMap<string, Box>
  readonly annotationBoxes: ReadonlyMap<string, Box>
  readonly materialBoxes: ReadonlyMap<string, Box>
  readonly materialGeometries: ReadonlyMap<string, MaterialAnchorGeometry>
  readonly materialsById: ReadonlyMap<string, MaterialSummary>
  readonly viewportSizeRef: { readonly current: { readonly width: number; readonly height: number } }
  readonly getViewportInsets: () => ViewportInsets
  readonly panToBox: (box: Box) => void
  readonly focusMaterialNearest: (box: Box) => void
  readonly updateCamera: (next: Camera, mode?: 'immediate' | 'interactive') => void
  readonly t: Translate
}) {
  const { run, focus } = useActivityFocus(activityStore)

  const activeFocusBoxes = useMemo(() => {
    const boxes: Box[] = []
    if (activeSelected.length > 0) {
      for (const item of activeSelected) {
        const b = annotationAnchorBoxes.get(item.id)
        if (b) boxes.push(b)
      }
      return boxes
    }
    if (focusedId) {
      const b = annotationAnchorBoxes.get(focusedId)
      if (b) return [b]
    }
    if (run.kind === 'running' && focus) {
      if ('materialId' in focus && focus.materialId !== undefined) {
        const mat = materialsById.get(focus.materialId)
        let b = mat?.presentation === 'expanded'
          ? materialBoxes.get(mat.id)
          : mat?.articleAnnotationId
            ? annotationBoxes.get(mat.articleAnnotationId)
            : undefined
        if (b && mat?.presentation === 'expanded' && 'page' in focus && focus.page !== undefined) {
          const geom = materialGeometries.get(mat.id)
          if (geom?.kind === 'pdf') {
            const pageSlot = geom.pages.get(focus.page)
            if (pageSlot) {
              b = { x: b.x + pageSlot.x, y: b.y + geom.headerHeight + pageSlot.y, width: pageSlot.width, height: pageSlot.height }
            }
          }
        }
        if (b) boxes.push(b)
      }
      for (const id of focus.annotationIds) {
        const b = annotationAnchorBoxes.get(id)
        if (b) boxes.push(b)
      }
    }
    return boxes
  }, [activeSelected, focusedId, run.kind, focus, annotationAnchorBoxes, annotationBoxes, materialBoxes, materialGeometries, materialsById])

  const focusActive = useCallback(() => {
    if (activeFocusBoxes.length === 0) return
    if (activeFocusBoxes.length === 1) {
      const only = activeFocusBoxes[0]!
      if (only.height > 1100) focusMaterialNearest(only)
      else panToBox(only)
      return
    }
    const { width, height } = viewportSizeRef.current
    if (width <= 0 || height <= 0) return
    updateCamera(fitBoundsCamera(activeFocusBoxes, width, height, getViewportInsets()), 'immediate')
  }, [activeFocusBoxes, viewportSizeRef, panToBox, focusMaterialNearest, getViewportInsets, updateCamera])

  if (activeFocusBoxes.length === 0) return null
  return (
    <Tooltip label={t('focusActive')} portal>
      <button type="button" className="rc-hud-btn rc-hud-icon-btn" aria-label={t('focusActive')} onClick={focusActive}>
        <IconGoalOutlineRegular size={14} />
      </button>
    </Tooltip>
  )
})

const BannerStack = memo(function BannerStack({
  activityStore,
  connection,
  mutationError,
  deleteToast,
  undoBusy,
  onUndo,
  onDismissDeleteToast,
  onRetryConnection,
  onRetryInput,
  onDismissMutationError,
  t,
}: {
  readonly activityStore: ActivityStore
  readonly connection: Connection
  readonly mutationError: { readonly error: unknown; readonly fallback: WorkbenchKey } | null
  readonly deleteToast: { readonly code: string } | null
  readonly undoBusy: boolean
  readonly onUndo: () => Promise<void>
  readonly onDismissDeleteToast: () => void
  readonly onRetryConnection: () => void
  readonly onRetryInput: () => void
  readonly onDismissMutationError: () => void
  readonly t: Translate
}) {
  const inputError = useInputError(activityStore)
  if (connection.kind === 'live' && !inputError && !mutationError && !deleteToast) return null
  return (
    <div className="rc-banner-stack">
      {deleteToast && (
        <div className="rc-banner" role="status">
          <span>{t('deletedUndoHint', { code: deleteToast.code })}</span>
          <Button variant="outline" size="sm" disabled={undoBusy} onClick={() => void onUndo()}>
            {t('undo')}
          </Button>
          <button type="button" className="rc-icon-btn" aria-label={t('dismiss')} onClick={onDismissDeleteToast}>
            <IconCloseOutlineRegular size={14} />
          </button>
        </div>
      )}
      {connection.kind !== 'live' && (
        <div className="rc-banner rc-banner-top" role={connection.kind === 'error' ? 'alert' : 'status'}>
          {connection.kind === 'loading' ? (
            <span>{t('loading')}</span>
          ) : (
            <>
              <span className="rc-error-text">
                {connection.error !== undefined ? formatWorkbenchError(connection.error, 'watchError', t) : t('watchError')}
              </span>
              <Button variant="outline" size="sm" onClick={onRetryConnection}>{t('retry')}</Button>
            </>
          )}
        </div>
      )}

      {(inputError || mutationError) && (
        <div className="rc-banner rc-banner-error" role="alert">
          <span className="rc-error-text">
            {inputError
              ? formatInputError(inputError, t)
              : mutationError
                ? formatWorkbenchError(mutationError.error, mutationError.fallback, t)
                : ''}
          </span>
          {inputError ? (
            <Button variant="outline" size="sm" onClick={onRetryInput}>
              {t('retry')}
            </Button>
          ) : (
            <button type="button" className="rc-icon-btn" aria-label={t('dismiss')} onClick={onDismissMutationError}>
              <IconCloseOutlineRegular size={14} />
            </button>
          )}
        </div>
      )}
    </div>
  )
})

function UndoIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M5.5 4.25L2.75 7L5.5 9.75M3.25 7H9.5C11.57 7 13.25 8.68 13.25 10.75C13.25 12.15 12.48 13.38 11.34 14"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function RedoIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M10.5 4.25L13.25 7L10.5 9.75M12.75 7H6.5C4.43 7 2.75 8.68 2.75 10.75C2.75 12.15 3.52 13.38 4.66 14"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function TidyLayoutIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="2.5" width="4.5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.3" />
      <rect x="9.5" y="2.5" width="4.5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.3" />
      <rect x="2" y="9" width="4.5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.3" />
      <rect x="9.5" y="9" width="4.5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  )
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

function isSpaceInteractiveTarget(target: EventTarget | null): boolean {
  if (isEditableTarget(target)) return true
  return target instanceof HTMLElement
    && Boolean(target.closest('button, a, summary, [role="button"], [role="link"]'))
}

function computeMinAnnotationHeight(cardEl: HTMLElement | null): number {
  if (!cardEl) return ANNOTATION_MIN_SIZE.height
  let chromeHeight = 24
  let visibleChildren = 0
  let hasBody = false
  for (const child of Array.from(cardEl.children)) {
    if (!(child instanceof HTMLElement)) continue
    if (child.hasAttribute('data-no-drag')) continue
    visibleChildren++
    if (child.classList.contains('rc-node-body-wrap') || child.classList.contains('rc-node-body')) {
      hasBody = true
    } else if (child.classList.contains('rc-inline-contexts')) {
      chromeHeight += Math.min(child.offsetHeight, 96)
    } else {
      chromeHeight += child.offsetHeight
    }
  }
  const gaps = Math.max(0, visibleChildren - 1) * 8
  const minBody = hasBody ? 44 : 0
  return Math.round(Math.min(ANNOTATION_MAX_SIZE.height, Math.max(ANNOTATION_MIN_SIZE.height, chromeHeight + gaps + minBody)))
}

function useWorkbenchWatch(api: WorkbenchApi, activityStore: ActivityStore) {
  const [connection, setConnection] = useState<Connection>({
    kind: 'loading',
    hasSnapshot: false,
    materials: EMPTY_MATERIALS,
    annotations: EMPTY_ANNOTATIONS,
  })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const fail = (error?: unknown) => {
      if (!signal.aborted) {
        setConnection((prev) => ({
          kind: 'error',
          hasSnapshot: prev.hasSnapshot,
          materials: prev.materials,
          annotations: prev.annotations,
          error,
        }))
      }
    }

    setConnection((prev) => ({
      kind: 'loading',
      hasSnapshot: prev.hasSnapshot,
      materials: prev.materials,
      annotations: prev.annotations,
    }))
    void (async () => {
      try {
        for await (const event of api.watch(signal)) {
          if (signal.aborted) return
          if (event.kind === 'snapshot') {
            activityStore.update(event.snapshot.activity, event.snapshot.inputError)
            setConnection({
              kind: 'live',
              hasSnapshot: true,
              materials: event.snapshot.materials,
              annotations: event.snapshot.annotations,
            })
          } else if (event.kind === 'session') {
            activityStore.update(event.activity, event.inputError)
          } else {
            activityStore.applyReasoningDelta(event.runId, event.delta, event.focus)
          }
        }
        fail()
      } catch (error) {
        fail(error)
      }
    })()

    return () => controller.abort()
  }, [api, activityStore, attempt])

  return { connection, retry: useCallback(() => setAttempt((n) => n + 1), []) }
}

function sameBoxRect(
  a: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | undefined,
  b: { readonly x: number; readonly y: number; readonly width: number; readonly height: number } | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function sameMaterialGeometry(a: MaterialAnchorGeometry | undefined, b: MaterialAnchorGeometry): boolean {
  if (!a || a.kind !== b.kind || a.headerHeight !== b.headerHeight) return false
  if (a.kind === 'pdf' && b.kind === 'pdf') {
    if (a.pages.size !== b.pages.size) return false
    for (const [k, v] of a.pages) {
      if (!sameBoxRect(v, b.pages.get(k))) return false
    }
    return true
  }
  if (a.kind === 'image' && b.kind === 'image') {
    return sameBoxRect(a.surface, b.surface)
  }
  if (a.kind === 'text' && b.kind === 'text') {
    if (!sameBoxRect(a.surface, b.surface) || a.textLength !== b.textLength) return false
    const am = a.markBoxes
    const bm = b.markBoxes
    if ((am?.size ?? 0) !== (bm?.size ?? 0)) return false
    if (am && bm) {
      for (const [k, v] of am) {
        if (!sameBoxRect(v, bm.get(k))) return false
      }
    }
    return true
  }
  return false
}

export function ResonanceCanvas({ sessionId, api, t }: ResonanceCanvasProps) {
  const cachedView = sessionId ? sessionViewCache.get(sessionId) : undefined
  const activityStore = useMemo(() => createActivityStore(), [api])
  const { connection, retry } = useWorkbenchWatch(api, activityStore)
  const activityMeta = useCanvasActivityMeta(activityStore)
  const ready = connection.kind === 'live'
  const hasSnapshot = connection.hasSnapshot
  const rawMaterials = connection.materials
  const rawAnnotations = connection.annotations

  const prevMaterialsMapRef = useRef(new Map<string, MaterialSummary>())
  const prevMaterialsListRef = useRef<readonly MaterialSummary[]>(EMPTY_MATERIALS)
  const materials = useMemo(() => {
    const nextMap = new Map<string, MaterialSummary>()
    const nextList = rawMaterials.map((item) => {
      const prev = prevMaterialsMapRef.current.get(item.id)
      const resolved = prev && sameMaterialSummary(prev, item) ? prev : item
      nextMap.set(item.id, resolved)
      return resolved
    })
    prevMaterialsMapRef.current = nextMap
    const prevList = prevMaterialsListRef.current
    if (prevList.length === nextList.length && prevList.every((item, idx) => item === nextList[idx])) {
      return prevList
    }
    prevMaterialsListRef.current = nextList
    return nextList
  }, [rawMaterials])

  const prevAnnotationsMapRef = useRef(new Map<string, Annotation>())
  const prevAnnotationsListRef = useRef<readonly Annotation[]>(EMPTY_ANNOTATIONS)
  const annotations = useMemo(() => {
    const nextMap = new Map<string, Annotation>()
    const nextList = rawAnnotations.map((item) => {
      const prev = prevAnnotationsMapRef.current.get(item.id)
      const resolved = prev && sameAnnotation(prev, item) ? prev : item
      nextMap.set(item.id, resolved)
      return resolved
    })
    prevAnnotationsMapRef.current = nextMap
    const prevList = prevAnnotationsListRef.current
    if (prevList.length === nextList.length && prevList.every((item, idx) => item === nextList[idx])) {
      return prevList
    }
    prevAnnotationsListRef.current = nextList
    return nextList
  }, [rawAnnotations])

  const materialsById = useMemo(() => new Map(materials.map((m) => [m.id, m])), [materials])
  const annotationsById = useMemo(() => new Map(annotations.map((a) => [a.id, a])), [annotations])

  const sectionRef = useRef<HTMLElement>(null)
  const worldRef = useRef<HTMLDivElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const zoomReadoutRef = useRef<HTMLButtonElement>(null)
  const [camera, setCamera] = useState<Camera>(() => cachedView?.camera ?? { x: 0, y: 0, zoom: 1 })
  const cameraRef = useRef(camera)
  const committedCameraRef = useRef(camera)
  const zoomRegistry = useMemo(() => createZoomScaleRegistry(cachedView?.camera.zoom ?? 1), [])
  const lastGridStepRef = useRef(gridStepForZoom(camera.zoom))
  const cameraRafRef = useRef(0)
  const cameraMovingRef = useRef(false)
  const lastMotionKindRef = useRef<'pan' | 'zoom'>('pan')
  const cameraSettleTimerRef = useRef<number | undefined>(undefined)
  const cameraMoveStartListenersRef = useRef(new Set<() => void>())
  const cameraSettleListenersRef = useRef(new Set<() => void>())
  const lastInteractiveSyncRef = useRef(0)

  const subscribeCameraMoveStart = useCallback((listener: () => void) => {
    cameraMoveStartListenersRef.current.add(listener)
    return () => {
      cameraMoveStartListenersRef.current.delete(listener)
    }
  }, [])

  const subscribeCameraSettle = useCallback((listener: () => void) => {
    cameraSettleListenersRef.current.add(listener)
    return () => {
      cameraSettleListenersRef.current.delete(listener)
    }
  }, [])

  const viewportRef = useRef<HTMLDivElement>(null)
  const viewportRectRef = useRef<{ readonly left: number; readonly top: number; readonly width: number; readonly height: number } | null>(null)
  const syncViewportRect = useCallback(() => {
    const el = viewportRef.current
    if (el) viewportRectRef.current = el.getBoundingClientRect()
  }, [])
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 })

  useLayoutEffect(() => {
    ensureCanvasStyles(sectionRef.current?.ownerDocument)
  }, [])
  const viewportSizeRef = useRef(viewportSize)
  viewportSizeRef.current = viewportSize
  const didAutoFitRef = useRef(cachedView?.didAutoFit ?? false)
  const seenMaterialIdsRef = useRef<Set<string> | null>(null)
  const seenAnnotationIdsRef = useRef<Set<string> | null>(null)

  const [spaceHeld, setSpaceHeld] = useState(false)
  const spaceHeldRef = useRef(false)
  spaceHeldRef.current = spaceHeld
  const [shiftHeld, setShiftHeld] = useState(false)
  const [selectMode, setSelectMode] = useState(false)
  const selecting = shiftHeld || selectMode

  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const focusedIdRef = useRef(focusedId)
  focusedIdRef.current = focusedId
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const hoverTimerRef = useRef<number | undefined>(undefined)
  const [hoveredSourceTarget, setHoveredSourceTarget] = useState<{ readonly materialId: string; readonly annotationId: string } | null>(null)
  const [pulsedSource, setPulsedSource] = useState<{ readonly materialId: string; readonly annotationId: string } | null>(null)
  const sourcePulseTimerRef = useRef<number | undefined>(undefined)
  const [pulsedInline, setPulsedInline] = useState<{ readonly hostId: string; readonly annotationId: string } | null>(null)
  const inlinePulseTimerRef = useRef<number | undefined>(undefined)
  const lastInlineHostRef = useRef(new Map<string, string>())
  const [frontMaterialId, setFrontMaterialId] = useState<string | null>(null)
  const [frontAnnotationId, setFrontAnnotationId] = useState<string | null>(null)
  const [measuredHeights, setMeasuredHeights] = useState<ReadonlyMap<string, number>>(() => new Map())
  const [materialHeights, setMaterialHeights] = useState<ReadonlyMap<string, number>>(() => new Map())
  const [materialGeometries, setMaterialGeometries] = useState<ReadonlyMap<string, MaterialAnchorGeometry>>(() => new Map())
  const materialGeometriesRef = useRef(materialGeometries)
  materialGeometriesRef.current = materialGeometries
  const [toolbarStates, setToolbarStates] = useState<ReadonlyMap<string, ReaderToolbarState>>(() => new Map())
  const pendingFocusAnchorRef = useRef<{ readonly anchor: Anchor; readonly createdAfter: number } | null>(null)

  const [dragOverrides, setDragOverrides] = useState<ReadonlyMap<string, { readonly x: number; readonly y: number; readonly settled?: boolean }>>(() => new Map())
  const [resizeOverrides, setResizeOverrides] = useState<ReadonlyMap<string, { readonly width: number; readonly height: number; readonly settled?: boolean }>>(() => new Map())
  const [annotationResizeOverrides, setAnnotationResizeOverrides] = useState<ReadonlyMap<string, { readonly width: number | null; readonly height: number | null; readonly settled?: boolean }>>(() => new Map())
  const annotationResizeOverridesRef = useRef(annotationResizeOverrides)
  annotationResizeOverridesRef.current = annotationResizeOverrides
  const marqueeRef = useRef<HTMLDivElement>(null)
  const gestureRef = useRef<Gesture | null>(null)
  const liveDomBoxOverridesRef = useRef(new Map<string, Box>())
  const activeDragElRef = useRef<HTMLElement | null>(null)
  const readerResizeGhostRef = useRef<HTMLDivElement>(null)
  const edgesDrawRef = useRef<((cam?: Camera, boxOverrides?: ReadonlyMap<string, Box>) => void) | null>(null)
  const cardElementsRef = useRef(new Map<string, HTMLElement>())
  const cardElementIdsRef = useRef(new WeakMap<Element, string>())
  const pendingMeasuredHeightsRef = useRef(new Map<string, number>())
  const measureRafRef = useRef(0)
  const cardResizeObserverRef = useRef<ResizeObserver | null>(null)
  const suppressClickIdRef = useRef<string | null>(null)
  const suppressDragClickRef = useRef(false)
  const suppressTimerRef = useRef<number | undefined>(undefined)

  const [inlineComposer, setInlineComposer] = useState<InlineComposerState | null>(null)
  const [inlineText, setInlineText] = useState('')
  const [inlineBusy, setInlineBusy] = useState(false)
  const [inlineError, setInlineError] = useState<InlineErrorState>(null)

  const [focusRequest, setFocusRequest] = useState<ReaderFocusRequest | null>(null)
  const focusSeqRef = useRef(1)
  const [dismissedRunId, setDismissedRunId] = useState<string | null>(() => cachedView?.dismissedRunId ?? null)
  const [lastSummonIds, setLastSummonIds] = useState<readonly string[]>([])
  const [indexOpen, setIndexOpen] = useState(false)
  const [backupPanelOpen, setBackupPanelOpen] = useState(false)
  const [backupBusy, setBackupBusy] = useState(false)
  const backupBusyRef = useRef(backupBusy)
  backupBusyRef.current = backupBusy
  const [backupError, setBackupError] = useState<unknown>(null)
  const [composerHintDismissed, setComposerHintDismissed] = useState(readComposerHintDismissed)
  const [undoStack, setUndoStack] = useState<readonly UndoEntry[]>([])
  const [redoStack, setRedoStack] = useState<readonly UndoEntry[]>([])
  const undoStackRef = useRef(undoStack)
  undoStackRef.current = undoStack
  const redoStackRef = useRef(redoStack)
  redoStackRef.current = redoStack
  const [undoBusy, setUndoBusy] = useState(false)
  const undoBusyRef = useRef(false)
  undoBusyRef.current = undoBusy
  const [deleteToast, setDeleteToast] = useState<{ readonly code: string } | null>(null)
  const deleteToastTimerRef = useRef<number | undefined>(undefined)
  const [mutationError, setMutationError] = useState<{ readonly error: unknown; readonly fallback: WorkbenchKey } | null>(null)
  const [summonError, setSummonError] = useState<{ readonly error: unknown } | null>(null)

  const activeSelected = useMemo(
    () => annotations.filter((a) => selectedIds.has(a.id)),
    [annotations, selectedIds],
  )
  const activeSelectedSet = useMemo(() => new Set(activeSelected.map((a) => a.id)), [activeSelected])
  const activeSelectedSetRef = useRef(activeSelectedSet)
  activeSelectedSetRef.current = activeSelectedSet
  const hasMissingMaterial = useMemo(
    () => materials.some((m) => m.backupState === 'missing'),
    [materials],
  )

  const materialBoxes = useMemo(() => {
    const map = new Map<string, Box>()
    for (const m of materials) {
      if (m.presentation !== 'expanded') continue
      const pos = dragOverrides.get(`mat:${m.id}`)
      const size = resizeOverrides.get(m.id)
      map.set(m.id, {
        x: pos?.x ?? m.layout.x,
        y: pos?.y ?? m.layout.y,
        width: size?.width ?? m.layout.width,
        height: materialHeights.get(m.id) ?? m.layout.height,
      })
    }
    return map
  }, [materials, dragOverrides, resizeOverrides, materialHeights])
  const materialBoxesRef = useRef(materialBoxes)
  materialBoxesRef.current = materialBoxes

  const inPlaceAnnotationIds = useMemo(() => {
    const set = new Set<string>()
    for (const a of annotations) {
      if (isInPlaceAnchorAnnotation(a)) set.add(a.id)
    }
    return set
  }, [annotations])
  const inPlaceAnnotationIdsRef = useRef(inPlaceAnnotationIds)
  inPlaceAnnotationIdsRef.current = inPlaceAnnotationIds

  const hiddenArticleAnnotationIds = useMemo(
    () => hiddenExpandedArticleAnnotationIds(materials),
    [materials],
  )
  const hiddenArticleAnnotationIdsRef = useRef(hiddenArticleAnnotationIds)
  hiddenArticleAnnotationIdsRef.current = hiddenArticleAnnotationIds

  const collapsedArticleIds = useMemo(() => {
    const set = new Set<string>()
    for (const m of materials) {
      if (m.presentation !== 'expanded' && m.articleAnnotationId !== null) set.add(m.articleAnnotationId)
    }
    return set
  }, [materials])
  const collapsedArticleIdsRef = useRef(collapsedArticleIds)
  collapsedArticleIdsRef.current = collapsedArticleIds

  const inPlaceCountByMaterial = useMemo(() => {
    const counts = new Map<string, number>()
    for (const a of annotations) {
      if (!inPlaceAnnotationIds.has(a.id) || !a.anchor) continue
      counts.set(a.anchor.materialId, (counts.get(a.anchor.materialId) ?? 0) + 1)
    }
    return counts
  }, [annotations, inPlaceAnnotationIds])

  const prevAnnsByMatRef = useRef(new Map<string, readonly Annotation[]>())
  const annotationsByMaterial = useMemo(() => {
    const grouped = new Map<string, Annotation[]>()
    for (const item of annotations) {
      if (!item.anchor) continue
      let list = grouped.get(item.anchor.materialId)
      if (!list) grouped.set(item.anchor.materialId, list = [])
      list.push(item)
    }
    const map = new Map<string, readonly Annotation[]>()
    for (const [materialId, list] of grouped) {
      const prev = prevAnnsByMatRef.current.get(materialId)
      if (prev && prev.length === list.length && prev.every((item, idx) => item === list[idx])) {
        map.set(materialId, prev)
      } else {
        map.set(materialId, list)
      }
    }
    prevAnnsByMatRef.current = map
    return map
  }, [annotations])
  const annotationsByMaterialRef = useRef(annotationsByMaterial)
  annotationsByMaterialRef.current = annotationsByMaterial

  const prevSelectedByMatRef = useRef(new Map<string, ReadonlySet<string>>())
  const selectedByMaterial = useMemo(
    () => scopeSetByMaterial(activeSelectedSet, annotationsByMaterial, prevSelectedByMatRef),
    [activeSelectedSet, annotationsByMaterial],
  )

  const materialsRef = useRef(materials)
  materialsRef.current = materials
  const annotationsRef = useRef(annotations)
  annotationsRef.current = annotations
  const materialsByIdRef = useRef(materialsById)
  materialsByIdRef.current = materialsById
  const annotationsByIdRef = useRef(annotationsById)
  annotationsByIdRef.current = annotationsById

  const inlineState = useMemo(
    () => resolveInlinePresentation(materials, annotations),
    [materials, annotations],
  )
  const inlineStateRef = useRef(inlineState)
  inlineStateRef.current = inlineState

  const annotationBoxes = useMemo(() => {
    const map = new Map<string, Box>()
    for (const a of annotations) {
      if (
        inPlaceAnnotationIds.has(a.id)
        || hiddenArticleAnnotationIds.has(a.id)
        || inlineState.effectivelyInlinedIds.has(a.id)
      ) continue
      const isMaterialProxy = collapsedArticleIds.has(a.id)
      const pos = dragOverrides.get(`ann:${a.id}`)
      const size = annotationResizeOverrides.get(a.id)
      const width = (size ? size.width : a.layout.width) ?? annotationWidthOf(a, { isMaterialProxy })
      const inlinedContexts = inlineState.inlinedEntriesByHostId.get(a.id)?.map((entry) => entry.annotation)
      const height = (size ? size.height ?? undefined : undefined)
        ?? measuredHeights.get(a.id)
        ?? (size ? undefined : a.layout.height)
        ?? estimateAnnotationHeight(a, {
          isMaterialProxy,
          width,
          inlinedContexts,
          excludedReplyIds: inlineState.effectivelyInlinedIds,
        })
      map.set(a.id, {
        x: pos?.x ?? a.layout.x,
        y: pos?.y ?? a.layout.y,
        width,
        height,
      })
    }
    return map
  }, [annotations, inPlaceAnnotationIds, hiddenArticleAnnotationIds, collapsedArticleIds, inlineState, dragOverrides, annotationResizeOverrides, measuredHeights])
  const annotationBoxesRef = useRef(annotationBoxes)
  annotationBoxesRef.current = annotationBoxes

  const annotationAnchorBoxes = useMemo(() => {
    const map = new Map<string, Box>(annotationBoxes)
    for (const a of annotations) {
      if (hiddenArticleAnnotationIds.has(a.id) && a.anchor) {
        const matBox = materialBoxes.get(a.anchor.materialId)
        if (matBox) map.set(a.id, matBox)
        continue
      }
      if (!inPlaceAnnotationIds.has(a.id) || !a.anchor || a.anchor.kind === 'article') continue
      const mat = materialsById.get(a.anchor.materialId)
      if (!mat) continue
      if (mat.presentation === 'expanded') {
        const matBox = materialBoxes.get(mat.id)
        if (!matBox) continue
        map.set(a.id, anchorWorldRect(a.anchor, matBox, materialGeometries.get(mat.id), a.id))
      } else if (mat.articleAnnotationId) {
        const articleBox = annotationBoxes.get(mat.articleAnnotationId)
        if (articleBox) map.set(a.id, articleBox)
      }
    }
    return map
  }, [annotations, inPlaceAnnotationIds, hiddenArticleAnnotationIds, annotationBoxes, materialsById, materialBoxes, materialGeometries])
  const annotationAnchorBoxesRef = useRef(annotationAnchorBoxes)
  annotationAnchorBoxesRef.current = annotationAnchorBoxes

  const focusAnchorBoxes = useMemo(() => {
    if (inlineState.hostsByInlinedId.size === 0) return annotationAnchorBoxes
    const map = new Map<string, Box>(annotationAnchorBoxes)
    for (const [inlinedId, hosts] of inlineState.hostsByInlinedId) {
      for (const hostId of hosts) {
        const box = annotationAnchorBoxes.get(hostId)
        if (box) {
          map.set(inlinedId, box)
          break
        }
      }
    }
    return map
  }, [annotationAnchorBoxes, inlineState.hostsByInlinedId])

  const currentSourceAnnotationId = focusedId ?? (activeSelected.length === 1 ? activeSelected[0]!.id : null)
  const currentSourceAnnotationIdRef = useRef(currentSourceAnnotationId)
  currentSourceAnnotationIdRef.current = currentSourceAnnotationId

  const prevResolvedSourceTargetsRef = useRef(new Map<string, ResolvedSourceTarget>())
  const resolvedSourceTargetsByAnnotationId = useMemo(() => {
    const map = new Map<string, ResolvedSourceTarget>()
    for (const a of annotations) {
      if (
        !a.anchor
        || a.anchor.kind !== 'article'
        || hiddenArticleAnnotationIds.has(a.id)
        || collapsedArticleIds.has(a.id)
      ) {
        continue
      }
      const mat = materialsById.get(a.anchor.materialId)
      if (!mat || mat.presentation !== 'expanded') continue
      const cardBox = annotationBoxes.get(a.id)
      const refY = cardBox ? cardBox.y + cardBox.height / 2 : undefined
      const upstream = resolveMaterialJumpMark(a.id, mat.id, annotations, annotationsById, annotationAnchorBoxes, refY)
      if (!upstream) continue
      const next = toResolvedSourceTarget(upstream, mat, t)
      const prev = prevResolvedSourceTargetsRef.current.get(a.id)
      map.set(a.id, sameResolvedSourceTarget(prev, next) ? prev! : next)
    }
    prevResolvedSourceTargetsRef.current = map
    return map
  }, [annotations, annotationsById, materialsById, hiddenArticleAnnotationIds, collapsedArticleIds, annotationBoxes, annotationAnchorBoxes, t])

  const prevReplyTargetsRef = useRef(new Map<string, readonly ReplyTargetSummary[]>())
  const replyTargetsByAnnotationId = useMemo(() => {
    const map = new Map<string, readonly ReplyTargetSummary[]>()
    for (const a of annotations) {
      const replyIds = inlineState.effectivelyInlinedIds.has(a.id)
        ? a.replyTo
        : a.replyTo.filter((targetId) => !inlineState.effectivelyInlinedIds.has(targetId))
      if (replyIds.length === 0) continue
      const cardBox = annotationBoxes.get(a.id)
      const refY = cardBox ? cardBox.y + cardBox.height / 2 : undefined
      const next: ReplyTargetSummary[] = replyIds.map((targetId) => {
        const target = annotationsById.get(targetId)
        if (!target) return { id: targetId, code: null }
        const targetMat = target.anchor ? materialsById.get(target.anchor.materialId) : undefined
        if (hiddenArticleAnnotationIds.has(targetId) && target.anchor && targetMat?.presentation === 'expanded') {
          const upstream = resolveMaterialJumpMark(a.id, targetMat.id, annotations, annotationsById, annotationAnchorBoxes, refY)
          const targetLabel = upstream
            ? `${targetMat.code} ${targetMat.name} · ${formatMarkSummaryDetail(upstream, targetMat, t)}`
            : `${targetMat.code} ${targetMat.name}`
          const sourceTarget = upstream && upstream.anchor
            ? { materialId: upstream.anchor.materialId, annotationId: upstream.id }
            : { materialId: targetMat.id, annotationId: targetId }
          return {
            id: targetId,
            code: target.code,
            author: target.author,
            sourceTarget,
            tooltip: t('jumpTo', { target: targetLabel }),
          }
        }
        const preview = annotationPreview(target, targetMat, t)
        const sourceTarget = target.anchor
          ? { materialId: target.anchor.materialId, annotationId: target.id }
          : undefined
        return {
          id: targetId,
          code: target.code,
          author: target.author,
          ...(sourceTarget ? { sourceTarget } : {}),
          tooltip: t('jumpTo', { target: preview ? `${target.code} · ${preview}` : target.code }),
        }
      })
      const prev = prevReplyTargetsRef.current.get(a.id)
      if (
        prev
        && prev.length === next.length
        && prev.every((item, idx) => {
          const other = next[idx]!
          return item.id === other.id
            && item.code === other.code
            && item.author === other.author
            && item.tooltip === other.tooltip
            && item.sourceTarget?.materialId === other.sourceTarget?.materialId
            && item.sourceTarget?.annotationId === other.sourceTarget?.annotationId
        })
      ) {
        map.set(a.id, prev)
      } else {
        map.set(a.id, next)
      }
    }
    prevReplyTargetsRef.current = map
    return map
  }, [annotations, annotationsById, materialsById, hiddenArticleAnnotationIds, inlineState.effectivelyInlinedIds, annotationBoxes, annotationAnchorBoxes, t])

  const activeToolbar = useMemo(() => {
    const expandedWithToolbar = materials.filter((m) => m.presentation === 'expanded' && toolbarStates.has(m.id))
    if (expandedWithToolbar.length === 0) return null
    const vis = viewportSize.width > 0 && viewportSize.height > 0
      ? visibleWorldRect(viewportSize.width, viewportSize.height, camera, 0)
      : null
    if (frontMaterialId) {
      const frontState = toolbarStates.get(frontMaterialId)
      const frontBox = materialBoxes.get(frontMaterialId)
      const frontMat = materialsById.get(frontMaterialId)
      if (frontState && frontMat?.presentation === 'expanded' && (!vis || (frontBox && boxIntersectsRect(frontBox, vis)))) {
        return frontState
      }
    }
    if (vis) {
      let bestId: string | null = null
      let bestArea = 0
      for (const m of expandedWithToolbar) {
        const box = materialBoxes.get(m.id)
        if (!box) continue
        const ix = Math.max(0, Math.min(box.x + box.width, vis.x + vis.width) - Math.max(box.x, vis.x))
        const iy = Math.max(0, Math.min(box.y + box.height, vis.y + vis.height) - Math.max(box.y, vis.y))
        const area = ix * iy
        if (area > bestArea) {
          bestArea = area
          bestId = m.id
        }
      }
      if (bestId) return toolbarStates.get(bestId) ?? null
    }
    return toolbarStates.get(expandedWithToolbar[0]!.id) ?? null
  }, [materials, toolbarStates, viewportSize.width, viewportSize.height, camera, frontMaterialId, materialBoxes, materialsById])

  const resolvedMaterialJumpTooltip = useCallback((material: MaterialSummary): string | undefined => {
    if (material.presentation !== 'expanded' || !currentSourceAnnotationId) return undefined
    const upstream = resolveMaterialJumpMark(
      currentSourceAnnotationId,
      material.id,
      annotations,
      annotationsById,
      annotationAnchorBoxes,
    )
    if (!upstream) return undefined
    return t('jumpTo', { target: `${material.code} ${material.name} · ${formatMarkSummaryDetail(upstream, material, t)}` })
  }, [currentSourceAnnotationId, annotations, annotationsById, annotationAnchorBoxes, t])

  const activeToolbarPaperTooltip = useMemo(() => {
    if (!activeToolbar) return undefined
    const mat = materialsById.get(activeToolbar.materialId)
    return mat ? resolvedMaterialJumpTooltip(mat) : undefined
  }, [activeToolbar, materialsById, resolvedMaterialJumpTooltip])

  const materialJumpTooltips = useMemo(() => {
    if (!backupPanelOpen || !currentSourceAnnotationId) return undefined
    const map = new Map<string, string>()
    for (const mat of materials) {
      const tip = resolvedMaterialJumpTooltip(mat)
      if (tip) map.set(mat.id, tip)
    }
    return map.size > 0 ? map : undefined
  }, [backupPanelOpen, currentSourceAnnotationId, materials, resolvedMaterialJumpTooltip])

  const dragOverridesRef = useRef(dragOverrides)
  dragOverridesRef.current = dragOverrides
  const resizeOverridesRef = useRef(resizeOverrides)
  resizeOverridesRef.current = resizeOverrides

  const focusLineage = useMemo(
    () => (focusedId && annotationsById.has(focusedId) ? lineageOf(focusedId, annotations) : null),
    [focusedId, annotationsById, annotations],
  )
  const hoverLineage = useMemo(
    () => (!focusLineage && hoveredId && annotationsById.has(hoveredId) ? lineageOf(hoveredId, annotations) : null),
    [focusLineage, hoveredId, annotationsById, annotations],
  )
  const lineage = focusLineage ?? hoverLineage
  const dimUnrelated = focusLineage !== null

  useEffect(() => {
    saveSessionView(sessionId, { camera, didAutoFit: didAutoFitRef.current, dismissedRunId })
  }, [sessionId, camera, dismissedRunId])

  const runMutation = useCallback(async (op: Mutation, fallbackKey: WorkbenchKey = 'annotationError') => {
    setMutationError(null)
    try {
      await api.mutate(op)
    } catch (error) {
      setMutationError({ error, fallback: fallbackKey })
      throw error
    }
  }, [api])
  const runMutationRef = useRef(runMutation)
  runMutationRef.current = runMutation

  const pushUndo = useCallback((entry: UndoEntry) => {
    setUndoStack((prev) => [...prev.slice(-39), entry])
    setRedoStack([])
  }, [])
  const pushUndoRef = useRef(pushUndo)
  pushUndoRef.current = pushUndo

  const showDeleteToast = useCallback((code: string) => {
    window.clearTimeout(deleteToastTimerRef.current)
    setDeleteToast({ code })
    deleteToastTimerRef.current = window.setTimeout(() => setDeleteToast(null), 8000)
  }, [])

  const applyUndoOrRedo = useCallback(async (direction: 'undo' | 'redo', entry: UndoEntry): Promise<UndoEntry | null> => {
    const revOf = (id: string) => {
      const target = annotationsByIdRef.current.get(id)
      return target?.revision
    }
    switch (entry.kind) {
      case 'applyLayout': {
        const target = direction === 'undo' ? entry.before : entry.after
        await runMutationRef.current({ kind: 'applyLayout', materials: target.materials, annotations: target.annotations })
        return entry
      }
      case 'resizeMaterial': {
        const size = direction === 'undo' ? entry.before : entry.after
        await runMutationRef.current({ kind: 'resizeMaterial', materialId: entry.materialId, width: size.width, height: size.height })
        return entry
      }
      case 'resizeAnnotation': {
        const size = direction === 'undo' ? entry.before : entry.after
        await runMutationRef.current({ kind: 'resizeAnnotation', id: entry.id, width: size.width, height: size.height })
        return entry
      }
      case 'addAnnotation': {
        if (direction === 'undo') {
          const target = [...annotationsRef.current].reverse().find((item) => (
            item.text.trim() === ''
            && sameAnchor(item.anchor, entry.anchor)
            && item.createdAt >= entry.createdAfter - 2000
          ))
          if (!target) return null
          await runMutationRef.current({ kind: 'delete', id: target.id, revision: target.revision })
          return entry
        }
        const startedAt = Date.now()
        await runMutationRef.current({ kind: 'add', annotation: { text: '', replyTo: [], anchor: entry.anchor } })
        return { ...entry, createdAfter: startedAt }
      }
      case 'selectVersion': {
        const rev = revOf(entry.id)
        if (rev === undefined) return null
        const version = direction === 'undo' ? entry.beforeVersion : entry.afterVersion
        await runMutationRef.current({ kind: 'selectVersion', id: entry.id, revision: rev, version })
        return entry
      }
      case 'markDeletion': {
        const rev = revOf(entry.id)
        if (rev === undefined) return null
        const pending = direction === 'undo' ? entry.beforePending : entry.afterPending
        await runMutationRef.current({ kind: pending ? 'markDeletion' : 'keep', id: entry.id, revision: rev })
        return entry
      }
      case 'presentAnnotation': {
        const presentation = direction === 'undo' ? entry.before : entry.after
        await runMutationRef.current({ kind: 'presentAnnotation', id: entry.id, presentation })
        return entry
      }
      case 'presentMaterial': {
        const presentation = direction === 'undo' ? entry.before : entry.after
        await runMutationRef.current({
          kind: 'present',
          materialId: entry.materialId,
          presentation,
          ...(presentation === 'collapsed' && entry.excerpt !== undefined ? { excerpt: entry.excerpt } : {}),
        }, 'presentError')
        return entry
      }
      case 'deleteAnnotation': {
        if (direction === 'undo') {
          const startedAt = Date.now()
          if (entry.deleted.anchor?.kind === 'article') {
            await runMutationRef.current({
              kind: 'present',
              materialId: entry.deleted.anchor.materialId,
              presentation: 'collapsed',
              excerpt: entry.deleted.text,
            }, 'presentError')
          } else {
            const liveParents = entry.deleted.replyTo.filter((pid) => annotationsByIdRef.current.has(pid))
            const hasSize = entry.deleted.layout.width !== undefined || entry.deleted.layout.height !== undefined
            await runMutationRef.current({
              kind: 'add',
              annotation: { text: entry.deleted.text, replyTo: liveParents, anchor: entry.deleted.anchor },
              position: { x: entry.deleted.layout.x, y: entry.deleted.layout.y },
              ...(hasSize
                ? {
                    size: {
                      ...(entry.deleted.layout.width !== undefined ? { width: entry.deleted.layout.width } : {}),
                      ...(entry.deleted.layout.height !== undefined ? { height: entry.deleted.layout.height } : {}),
                    },
                  }
                : {}),
            })
          }
          return { ...entry, restoredAt: startedAt }
        }
        if (entry.deleted.anchor?.kind === 'article') {
          const mat = materialsByIdRef.current.get(entry.deleted.anchor.materialId)
          const article = mat?.articleAnnotationId ? annotationsByIdRef.current.get(mat.articleAnnotationId) : undefined
          if (!article) return null
          await runMutationRef.current({ kind: 'delete', id: article.id, revision: article.revision })
          return entry
        }
        const restored = [...annotationsRef.current].reverse().find((item) => (
          item.text === entry.deleted.text
          && item.layout.x === entry.deleted.layout.x
          && item.layout.y === entry.deleted.layout.y
          && (entry.restoredAt === undefined || item.createdAt >= entry.restoredAt - 2000)
        ))
        if (!restored) return null
        await runMutationRef.current({ kind: 'delete', id: restored.id, revision: restored.revision })
        return entry
      }
    }
  }, [])

  const handleUndo = useCallback(async () => {
    if (undoBusyRef.current || undoStackRef.current.length === 0) return
    const entry = undoStackRef.current.at(-1)!
    setUndoBusy(true)
    setDeleteToast(null)
    try {
      const nextRedo = await applyUndoOrRedo('undo', entry)
      setUndoStack((prev) => prev.slice(0, -1))
      if (nextRedo) setRedoStack((prev) => [...prev.slice(-39), nextRedo])
    } catch {
      // Keep stack unchanged and surface error via runMutation
    } finally {
      setUndoBusy(false)
    }
  }, [applyUndoOrRedo])

  const handleRedo = useCallback(async () => {
    if (undoBusyRef.current || redoStackRef.current.length === 0) return
    const entry = redoStackRef.current.at(-1)!
    setUndoBusy(true)
    try {
      const nextUndo = await applyUndoOrRedo('redo', entry)
      setRedoStack((prev) => prev.slice(0, -1))
      if (nextUndo) setUndoStack((prev) => [...prev.slice(-39), nextUndo])
    } catch {
      // Keep stack unchanged and surface error via runMutation
    } finally {
      setUndoBusy(false)
    }
  }, [applyUndoOrRedo])

  const handleUndoRef = useRef(handleUndo)
  handleUndoRef.current = handleUndo
  const handleRedoRef = useRef(handleRedo)
  handleRedoRef.current = handleRedo

  useEffect(() => () => {
    window.clearTimeout(deleteToastTimerRef.current)
  }, [])

  const measureHeight = useCallback((id: string, height: number) => {
    setMeasuredHeights((prev) => {
      if (prev.get(id) === height) return prev
      const next = new Map(prev)
      next.set(id, height)
      return next
    })
  }, [])

  const flushMeasuredHeights = useCallback(() => {
    measureRafRef.current = 0
    const pending = pendingMeasuredHeightsRef.current
    if (pending.size === 0) return
    const batch = new Map(pending)
    pending.clear()
    setMeasuredHeights((prev) => {
      let next: Map<string, number> | null = null
      for (const [id, height] of batch) {
        if (prev.get(id) === height) continue
        next ??= new Map(prev)
        next.set(id, height)
      }
      return next ?? prev
    })
  }, [])

  const queueMeasuredHeight = useCallback((id: string, height: number) => {
    pendingMeasuredHeightsRef.current.set(id, height)
    if (!measureRafRef.current) {
      measureRafRef.current = window.requestAnimationFrame(flushMeasuredHeights)
    }
  }, [flushMeasuredHeights])

  const getCardResizeObserver = useCallback(() => {
    if (cardResizeObserverRef.current || typeof ResizeObserver === 'undefined') {
      return cardResizeObserverRef.current
    }
    cardResizeObserverRef.current = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const target = entry.target as HTMLElement
        if (target.dataset.lodCompact === 'true') continue
        const id = cardElementIdsRef.current.get(target)
        if (!id) continue
        const borderBlock = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
        const height = Math.round(borderBlock > 0 ? borderBlock : target.offsetHeight)
        if (height > 0) queueMeasuredHeight(id, height)
      }
    })
    return cardResizeObserverRef.current
  }, [queueMeasuredHeight])

  const registerCardMeasureElement = useCallback((id: string, el: HTMLElement | null) => {
    const prev = cardElementsRef.current.get(id)
    const observer = getCardResizeObserver()
    if (prev && prev !== el) {
      observer?.unobserve(prev)
      cardElementIdsRef.current.delete(prev)
      cardElementsRef.current.delete(id)
    }
    if (!el) return
    cardElementsRef.current.set(id, el)
    cardElementIdsRef.current.set(el, id)
    observer?.observe(el)
  }, [getCardResizeObserver])

  useEffect(() => () => {
    if (measureRafRef.current) window.cancelAnimationFrame(measureRafRef.current)
    cardResizeObserverRef.current?.disconnect()
    cardResizeObserverRef.current = null
  }, [])

  const handleMaterialGeometryChange = useCallback((materialId: string, totalHeight: number, geometry: MaterialAnchorGeometry) => {
    setMaterialHeights((prev) => {
      if (prev.get(materialId) === totalHeight) return prev
      const next = new Map(prev)
      next.set(materialId, totalHeight)
      return next
    })
    setMaterialGeometries((prev) => {
      if (sameMaterialGeometry(prev.get(materialId), geometry)) return prev
      const next = new Map(prev)
      next.set(materialId, geometry)
      return next
    })
  }, [])

  const handleToolbarState = useCallback((materialId: string, state: ReaderToolbarState | null) => {
    setToolbarStates((prev) => {
      const existing = prev.get(materialId)
      if (sameToolbarState(existing, state)) return prev
      const next = new Map(prev)
      if (state === null) next.delete(materialId)
      else next.set(materialId, state)
      return next
    })
  }, [])

  const applyCameraToDom = useCallback((cam: Camera, moving: boolean) => {
    const world = worldRef.current
    if (world) {
      const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1
      const tx = moving ? cam.x : snapToDevicePixel(cam.x, dpr)
      const ty = moving ? cam.y : snapToDevicePixel(cam.y, dpr)
      world.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${cam.zoom})`
    }
    zoomRegistry.setZoom(cam.zoom)
    if (gridRef.current) {
      const targetStep = gridStepForZoom(cam.zoom)
      if (!moving && lastGridStepRef.current !== targetStep) {
        lastGridStepRef.current = targetStep
        gridRef.current.style.backgroundSize = `${targetStep}px ${targetStep}px`
      }
      const step = lastGridStepRef.current
      const ox = ((cam.x % step) + step) % step
      const oy = ((cam.y % step) + step) % step
      gridRef.current.style.transform = `translate3d(${ox}px, ${oy}px, 0)`
    }
    if (zoomReadoutRef.current) {
      zoomReadoutRef.current.textContent = `${Math.round(cam.zoom * 100)}%`
    }
    edgesDrawRef.current?.(cam, liveDomBoxOverridesRef.current)
  }, [zoomRegistry])

  const updateCamera = useCallback((nextOrFn: Camera | ((prev: Camera) => Camera), mode: 'immediate' | 'interactive' = 'immediate') => {
    const prevCam = cameraRef.current
    const next = typeof nextOrFn === 'function' ? nextOrFn(prevCam) : nextOrFn
    const isZoomStep = Math.abs(next.zoom - prevCam.zoom) > 1e-6
    cameraRef.current = next
    if (!cameraRafRef.current) {
      cameraRafRef.current = window.requestAnimationFrame(() => {
        cameraRafRef.current = 0
        applyCameraToDom(cameraRef.current, cameraMovingRef.current)
      })
    }
    if (mode === 'immediate') {
      cameraMovingRef.current = false
      lastMotionKindRef.current = 'pan'
      window.clearTimeout(cameraSettleTimerRef.current)
      committedCameraRef.current = next
      setCamera(next)
      for (const listener of cameraSettleListenersRef.current) listener()
      return
    }
    const wasMoving = cameraMovingRef.current
    cameraMovingRef.current = true
    if (isZoomStep) lastMotionKindRef.current = 'zoom'
    else if (!wasMoving) lastMotionKindRef.current = 'pan'
    if (!wasMoving) {
      window.clearTimeout(hoverTimerRef.current)
      for (const listener of cameraMoveStartListenersRef.current) listener()
    }
    const now = performance.now()
    const committed = committedCameraRef.current
    const zoomChanged = Math.abs(next.zoom - committed.zoom) > 0.001
    if (
      !zoomChanged
      && now - lastInteractiveSyncRef.current >= 360
      && (Math.abs(next.x - committed.x) >= 720 || Math.abs(next.y - committed.y) >= 720)
    ) {
      lastInteractiveSyncRef.current = now
      committedCameraRef.current = next
      startTransition(() => setCamera(next))
    }
    window.clearTimeout(cameraSettleTimerRef.current)
    const settleMs = lastMotionKindRef.current === 'zoom' ? 220 : 150
    cameraSettleTimerRef.current = window.setTimeout(() => {
      cameraMovingRef.current = false
      lastMotionKindRef.current = 'pan'
      applyCameraToDom(cameraRef.current, false)
      committedCameraRef.current = cameraRef.current
      setCamera(cameraRef.current)
      for (const listener of cameraSettleListenersRef.current) listener()
    }, settleMs)
  }, [applyCameraToDom])

  useEffect(() => () => {
    if (cameraRafRef.current) window.cancelAnimationFrame(cameraRafRef.current)
    window.clearTimeout(cameraSettleTimerRef.current)
    window.clearTimeout(hoverTimerRef.current)
    window.clearTimeout(sourcePulseTimerRef.current)
    window.clearTimeout(inlinePulseTimerRef.current)
  }, [])

  const getViewportInsets = useCallback((): ViewportInsets => {
    const el = sectionRef.current
    const composerH = el ? parseFloat(getComputedStyle(el).getPropertyValue('--dsh-composer-height')) || 0 : 0
    return { top: 68, right: 40, bottom: Math.round(composerH + 64), left: 40 }
  }, [])

  const panToBox = useCallback((box: Box) => {
    const { width, height } = viewportSizeRef.current
    if (width <= 0 || height <= 0) return
    const insets = getViewportInsets()
    updateCamera((prev) => focusWorldPoint(
      box.x + box.width / 2,
      box.y + box.height / 2,
      width,
      height,
      Math.max(0.75, prev.zoom),
      insets,
    ), 'immediate')
  }, [getViewportInsets, updateCamera])

  const focusMaterialTop = useCallback((box: Box) => {
    const { width, height } = viewportSizeRef.current
    if (width <= 0 || height <= 0) return
    const insets = getViewportInsets()
    updateCamera((prev) => focusTopReadableCamera(box, width, height, insets, Math.max(1, prev.zoom)), 'immediate')
  }, [getViewportInsets, updateCamera])

  const focusMaterialNearest = useCallback((box: Box, preferredWorldY?: number) => {
    const { width, height } = viewportSizeRef.current
    if (width <= 0 || height <= 0) return
    const insets = getViewportInsets()
    updateCamera(
      (prev) => focusNearestMaterialCamera(box, width, height, prev, insets, preferredWorldY),
      'immediate',
    )
  }, [getViewportInsets, updateCamera])

  const currentViewportCenterWorldY = useCallback(
    () => viewportCenterWorldY(cameraRef.current, viewportSizeRef.current.height, getViewportInsets()),
    [getViewportInsets],
  )

  const panToWorldRect = useCallback((worldBox: Box, alignTop = false) => {
    const { width, height } = viewportSizeRef.current
    if (width <= 0 || height <= 0) return
    const insets = getViewportInsets()
    if (alignTop) {
      updateCamera((prev) => {
        const zoom = clampZoom(Math.max(0.75, prev.zoom))
        const availW = Math.max(80, width - (insets.left ?? 0) - (insets.right ?? 0))
        const screenCenterX = (insets.left ?? 0) + availW / 2
        return {
          x: Math.round(screenCenterX - (worldBox.x + worldBox.width / 2) * zoom),
          y: Math.round((insets.top ?? 0) + 20 - worldBox.y * zoom),
          zoom,
        }
      }, 'immediate')
      return
    }
    panToBox(worldBox)
  }, [getViewportInsets, panToBox, updateCamera])

  const ensureBoxVisible = useCallback((box: Box, minZoom = 0.75) => {
    const { width, height } = viewportSizeRef.current
    if (width <= 0 || height <= 0) return
    const insets = getViewportInsets()
    const current = cameraRef.current
    if (current.zoom < minZoom || !boxVisibleInViewport(box, width, height, current, insets)) {
      updateCamera(focusWorldPoint(
        box.x + box.width / 2,
        box.y + box.height / 2,
        width,
        height,
        Math.max(minZoom, current.zoom),
        insets,
      ), 'immediate')
    }
  }, [getViewportInsets, updateCamera])

  const fitCanvas = useCallback(() => {
    const { width, height } = viewportSizeRef.current
    const boxes = [...materialBoxes.values(), ...annotationBoxes.values()]
    updateCamera(fitBoundsCamera(boxes, width, height, getViewportInsets()), 'immediate')
  }, [materialBoxes, annotationBoxes, getViewportInsets, updateCamera])

  const zoomViewport = useCallback((factor: number | 'reset') => {
    const rect = viewportRectRef.current ?? (viewportRectRef.current = viewportRef.current?.getBoundingClientRect() ?? null)
    if (!rect) {
      if (factor === 'reset') updateCamera((c) => ({ ...c, zoom: clampZoom(1) }), 'immediate')
      return
    }
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    updateCamera((c) => zoomAtPoint(c, factor === 'reset' ? 1 / c.zoom : factor, cx, cy, rect), 'immediate')
  }, [updateCamera])

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const sync = () => {
      viewportRectRef.current = el.getBoundingClientRect()
    }
    const observer = new ResizeObserver(([entry]) => {
      sync()
      setViewportSize({
        width: Math.floor(entry.contentRect.width),
        height: Math.floor(entry.contentRect.height),
      })
    })
    observer.observe(el)
    window.addEventListener('resize', sync)
    sync()
    setViewportSize({ width: el.clientWidth, height: el.clientHeight })
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', sync)
    }
  }, [])

  useEffect(() => {
    if (!hasSnapshot) return
    const prevMats = seenMaterialIdsRef.current
    const prevAnns = seenAnnotationIdsRef.current
    if (!prevMats || !prevAnns) {
      seenMaterialIdsRef.current = new Set(materials.map((m) => m.id))
      seenAnnotationIdsRef.current = new Set(annotations.map((a) => a.id))
    } else {
      const addedMaterial = materials.find((m) => !prevMats.has(m.id))
      const addedUserAnnotation = [...annotations].reverse().find((a) => !prevAnns.has(a.id) && a.author === 'user')
      for (const m of materials) prevMats.add(m.id)
      for (const a of annotations) prevAnns.add(a.id)

      if (didAutoFitRef.current && viewportSize.width > 0 && viewportSize.height > 0) {
        const pending = pendingFocusAnchorRef.current
        if (pending && addedUserAnnotation && sameAnchor(addedUserAnnotation.anchor, pending.anchor)) {
          pendingFocusAnchorRef.current = null
          setFocusedId(addedUserAnnotation.id)
        } else {
          const targetBox = addedMaterial
            ? materialBoxes.get(addedMaterial.id)
            : addedUserAnnotation && !isInPlaceAnchorAnnotation(addedUserAnnotation)
              ? annotationBoxes.get(addedUserAnnotation.id)
              : undefined
          if (targetBox && !boxVisibleInViewport(targetBox, viewportSize.width, viewportSize.height, cameraRef.current, getViewportInsets())) {
            if (addedMaterial && targetBox.height > 1100) focusMaterialTop(targetBox)
            else panToBox(targetBox)
          }
        }
      }
    }

    if (didAutoFitRef.current || viewportSize.width <= 0 || viewportSize.height <= 0) return
    if (materials.length === 0 && annotations.length === 0) return
    didAutoFitRef.current = true
    const expandedBoxes = [...materialBoxes.values()]
    const boxes = [...expandedBoxes, ...annotationBoxes.values()]
    const nextCam = expandedBoxes.length > 0 && Math.max(...expandedBoxes.map((b) => b.height)) > 1100
      ? focusTopReadableCamera(expandedBoxes[0]!, viewportSize.width, viewportSize.height, getViewportInsets(), 1)
      : fitBoundsCamera(boxes, viewportSize.width, viewportSize.height, getViewportInsets())
    updateCamera(nextCam, 'immediate')
    saveSessionView(sessionId, { camera: nextCam, didAutoFit: true, dismissedRunId })
  }, [hasSnapshot, materials, annotations, viewportSize.width, viewportSize.height, materialBoxes, annotationBoxes, getViewportInsets, panToBox, focusMaterialTop, updateCamera, sessionId, dismissedRunId])

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const onWheel = (event: WheelEvent) => {
      const target = event.target as HTMLElement | null
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault()
        const rawDelta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY
        const clamped = Math.max(-40, Math.min(40, rawDelta))
        const factor = Math.exp(-clamped * 0.006)
        const rect = viewportRectRef.current ?? (viewportRectRef.current = el.getBoundingClientRect())
        updateCamera((prev) => zoomAtPoint(prev, factor, event.clientX, event.clientY, rect), 'interactive')
        return
      }
      if (!spaceHeldRef.current) {
        if (target?.closest('.rc-activity-body, .rc-reply-picker ul, .rc-index-list, .rc-pdf-outline-panel, textarea')) {
          return
        }
        const scrollableBody = target?.closest('.rc-annotation-node[data-focused="true"][data-custom-height="true"] .rc-node-body') as HTMLElement | null
        if (scrollableBody && scrollableBody.scrollHeight > scrollableBody.clientHeight + 1) {
          return
        }
        const scrollableInline = target?.closest('.rc-annotation-node[data-custom-height="true"]:is([data-focused="true"], :has(.rc-inline-item[data-focused="true"])) .rc-inline-contexts') as HTMLElement | null
        if (scrollableInline && scrollableInline.scrollHeight > scrollableInline.clientHeight + 1) {
          return
        }
        if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
          const wideBlock = target?.closest(
            '.rc-annotation-node[data-focused="true"] .rc-node-body pre,'
            + ' .rc-annotation-node[data-focused="true"] .rc-node-body table,'
            + ' .rc-annotation-node[data-focused="true"] .rc-node-body .katex-display,'
            + ' .rc-annotation-node[data-focused="true"] .rc-node-body :is(p, h1, h2, h3, h4, h5, h6, ul, ol):has(.katex),'
            + ' .rc-inline-item[data-focused="true"] .rc-inline-item-body pre,'
            + ' .rc-inline-item[data-focused="true"] .rc-inline-item-body table,'
            + ' .rc-inline-item[data-focused="true"] .rc-inline-item-body .katex-display,'
            + ' .rc-inline-item[data-focused="true"] .rc-inline-item-body :is(p, h1, h2, h3, h4, h5, h6, ul, ol):has(.katex)',
          ) as HTMLElement | null
          if (wideBlock && wideBlock.scrollWidth > wideBlock.clientWidth + 1) {
            return
          }
        }
      }
      event.preventDefault()
      updateCamera((prev) => ({
        ...prev,
        x: prev.x - event.deltaX,
        y: prev.y - event.deltaY,
      }), 'interactive')
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [updateCamera])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Shift' && !isEditableTarget(event.target)) {
        setShiftHeld(true)
      } else if (event.code === 'Space' && !isSpaceInteractiveTarget(event.target)) {
        event.preventDefault()
        setSpaceHeld(true)
      } else if ((event.metaKey || event.ctrlKey) && !event.altKey && !isEditableTarget(event.target)) {
        const key = event.key.toLowerCase()
        if (key === 'z') {
          event.preventDefault()
          if (event.shiftKey) void handleRedoRef.current()
          else void handleUndoRef.current()
        } else if (key === 'y' && !event.shiftKey) {
          event.preventDefault()
          void handleRedoRef.current()
        }
      } else if (event.key === 'Escape' && !isEditableTarget(event.target)) {
        setInlineComposer(null)
        setIndexOpen(false)
        setBackupPanelOpen(false)
        setSelectMode(false)
        setSelectedIds(new Set())
        setFocusedId(null)
      }
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === 'Shift') setShiftHeld(false)
      else if (event.code === 'Space') setSpaceHeld(false)
    }
    const onBlur = () => {
      setShiftHeld(false)
      setSpaceHeld(false)
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  useEffect(() => {
    setDragOverrides((prev) => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Map(prev)
      for (const [key, pos] of prev) {
        if (!pos.settled) continue
        if (key.startsWith('mat:')) {
          const mat = materialsById.get(key.slice(4))
          if (!mat || (mat.layout.x === pos.x && mat.layout.y === pos.y)) {
            next.delete(key)
            changed = true
          }
        } else if (key.startsWith('ann:')) {
          const ann = annotationsById.get(key.slice(4))
          if (!ann || (ann.layout.x === pos.x && ann.layout.y === pos.y)) {
            next.delete(key)
            changed = true
          }
        }
      }
      if (!changed) return prev
      dragOverridesRef.current = next
      return next
    })
    setResizeOverrides((prev) => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Map(prev)
      for (const [id, size] of prev) {
        if (!size.settled) continue
        const mat = materialsById.get(id)
        if (!mat || (mat.layout.width === size.width && mat.layout.height === size.height)) {
          next.delete(id)
          changed = true
        }
      }
      if (!changed) return prev
      resizeOverridesRef.current = next
      return next
    })
    setAnnotationResizeOverrides((prev) => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Map(prev)
      for (const [id, size] of prev) {
        if (!size.settled) continue
        const ann = annotationsById.get(id)
        if (!ann || ((ann.layout.width ?? null) === size.width && (ann.layout.height ?? null) === size.height)) {
          next.delete(id)
          changed = true
        }
      }
      if (!changed) return prev
      annotationResizeOverridesRef.current = next
      return next
    })
  }, [materialsById, annotationsById])

  useEffect(() => {
    let dragRaf = 0
    let pendingDrag: {
      readonly kind: 'mat' | 'ann'
      readonly id: string
      readonly key: string
      readonly originX: number
      readonly originY: number
      readonly pos: { readonly x: number; readonly y: number }
    } | null = null
    let pendingResize: { readonly id: string; readonly x: number; readonly y: number; readonly width: number; readonly height: number } | null = null
    let pendingAnnResize: {
      readonly id: string
      readonly axis: AnnotationResizeAxis
      readonly originX: number
      readonly originY: number
      readonly originW: number
      readonly originH: number
      readonly width: number | null
      readonly height: number | null
    } | null = null
    let pendingMarquee: Box | null = null
    let activeDrag: { readonly key: string; readonly pos: { readonly x: number; readonly y: number } } | null = null
    let activeResize: { readonly id: string; readonly width: number; readonly height: number } | null = null
    let activeAnnResize: { readonly id: string; readonly width: number | null; readonly height: number | null } | null = null

    const setDragOverride = (key: string, pos: { readonly x: number; readonly y: number; readonly settled?: boolean }) => {
      const next = new Map(dragOverridesRef.current)
      next.set(key, pos)
      dragOverridesRef.current = next
      setDragOverrides(next)
    }

    const resetLiveDomVisuals = () => {
      const el = activeDragElRef.current
      if (el) {
        el.style.transform = ''
        el.style.willChange = ''
        delete el.dataset.resizing
        activeDragElRef.current = null
      }
      if (readerResizeGhostRef.current) {
        readerResizeGhostRef.current.style.display = 'none'
      }
      if (marqueeRef.current) {
        marqueeRef.current.style.display = 'none'
      }
      if (liveDomBoxOverridesRef.current.size > 0) {
        liveDomBoxOverridesRef.current.clear()
      }
    }

    const flushPendingGesture = () => {
      dragRaf = 0
      if (pendingDrag) {
        const drag = pendingDrag
        pendingDrag = null
        activeDrag = { key: drag.key, pos: drag.pos }
        const dx = drag.pos.x - drag.originX
        const dy = drag.pos.y - drag.originY
        const el = activeDragElRef.current
        if (el) {
          el.style.willChange = 'transform'
          el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`
        }
        const overrides = liveDomBoxOverridesRef.current
        overrides.clear()
        if (drag.kind === 'ann') {
          const baseBox = annotationAnchorBoxesRef.current.get(drag.id)
          if (baseBox) overrides.set(drag.id, { ...baseBox, x: drag.pos.x, y: drag.pos.y })
        } else {
          const matBox = materialBoxesRef.current.get(drag.id)
          const mat = materialsByIdRef.current.get(drag.id)
          if (mat?.articleAnnotationId && hiddenArticleAnnotationIdsRef.current.has(mat.articleAnnotationId) && matBox) {
            overrides.set(mat.articleAnnotationId, { ...matBox, x: drag.pos.x, y: drag.pos.y })
          }
          for (const ann of annotationsByMaterialRef.current.get(drag.id) ?? []) {
            if (!inPlaceAnnotationIdsRef.current.has(ann.id)) continue
            const baseBox = annotationAnchorBoxesRef.current.get(ann.id)
            if (baseBox) overrides.set(ann.id, { ...baseBox, x: baseBox.x + dx, y: baseBox.y + dy })
          }
        }
        edgesDrawRef.current?.(cameraRef.current, overrides)
      }
      if (pendingResize) {
        const resize = pendingResize
        pendingResize = null
        activeResize = { id: resize.id, width: resize.width, height: resize.height }
        const ghost = readerResizeGhostRef.current
        if (ghost) {
          ghost.style.display = 'block'
          ghost.style.left = `${resize.x}px`
          ghost.style.top = `${resize.y}px`
          ghost.style.width = `${resize.width}px`
          ghost.style.height = `${resize.height}px`
        }
      }
      if (pendingAnnResize) {
        const resize = pendingAnnResize
        pendingAnnResize = null
        activeAnnResize = { id: resize.id, width: resize.width, height: resize.height }
        const el = activeDragElRef.current
        if (el) {
          if (resize.width !== null) el.style.width = `${resize.width}px`
          if (resize.height !== null) {
            el.style.height = `${resize.height}px`
            el.dataset.customHeight = 'true'
          }
          el.dataset.resizing = 'true'
        }
        const liveW = resize.width ?? resize.originW
        const liveH = resize.height ?? (el && el.offsetHeight > 0 ? Math.round(el.offsetHeight) : resize.originH)
        const overrides = liveDomBoxOverridesRef.current
        overrides.clear()
        overrides.set(resize.id, {
          x: resize.originX,
          y: resize.originY,
          width: liveW,
          height: liveH,
        })
        edgesDrawRef.current?.(cameraRef.current, overrides)
      }
      if (pendingMarquee) {
        const box = pendingMarquee
        pendingMarquee = null
        const marquee = marqueeRef.current
        if (marquee) {
          marquee.style.display = 'block'
          marquee.style.left = `${box.x}px`
          marquee.style.top = `${box.y}px`
          marquee.style.width = `${box.width}px`
          marquee.style.height = `${box.height}px`
        }
      }
    }

    const scheduleGestureFlush = () => {
      if (!dragRaf) dragRaf = window.requestAnimationFrame(flushPendingGesture)
    }

    const clearDragOverride = (key: string) => {
      setDragOverrides((prev) => {
        if (!prev.has(key)) return prev
        const next = new Map(prev)
        next.delete(key)
        dragOverridesRef.current = next
        return next
      })
    }

    const clearResizeOverride = (id: string) => {
      setResizeOverrides((prev) => {
        if (!prev.has(id)) return prev
        const next = new Map(prev)
        next.delete(id)
        resizeOverridesRef.current = next
        return next
      })
    }

    const clearAnnResizeOverride = (id: string) => {
      setAnnotationResizeOverrides((prev) => {
        if (!prev.has(id)) return prev
        const next = new Map(prev)
        next.delete(id)
        annotationResizeOverridesRef.current = next
        return next
      })
    }

    const onPointerMove = (event: PointerEvent) => {
      const gesture = gestureRef.current
      if (!gesture) return
      const zoom = cameraRef.current.zoom

      if (gesture.kind === 'pan') {
        const dx = event.clientX - gesture.startX
        const dy = event.clientY - gesture.startY
        updateCamera((prev) => ({ ...prev, x: gesture.originX + dx, y: gesture.originY + dy }), 'interactive')
        return
      }

      if (gesture.kind === 'marquee') {
        const rect = viewportRectRef.current ?? (viewportRectRef.current = viewportRef.current?.getBoundingClientRect() ?? null)
        if (!rect) return
        const world = screenToWorld(event.clientX, event.clientY, rect, cameraRef.current)
        gestureRef.current = { ...gesture, currentWX: world.x, currentWY: world.y }
        pendingMarquee = {
          x: Math.min(gesture.startWX, world.x),
          y: Math.min(gesture.startWY, world.y),
          width: Math.abs(world.x - gesture.startWX),
          height: Math.abs(world.y - gesture.startWY),
        }
        scheduleGestureFlush()
        return
      }

      if (gesture.kind === 'moveMaterial') {
        const dx = (event.clientX - gesture.startX) / zoom
        const dy = (event.clientY - gesture.startY) / zoom
        if (!gesture.moved && Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) < 4) return
        gestureRef.current = { ...gesture, moved: true }
        const pos = { x: Math.round(gesture.originX + dx), y: Math.round(gesture.originY + dy) }
        pendingDrag = {
          kind: 'mat',
          id: gesture.id,
          key: `mat:${gesture.id}`,
          originX: gesture.originX,
          originY: gesture.originY,
          pos,
        }
        scheduleGestureFlush()
        return
      }

      if (gesture.kind === 'resizeMaterial') {
        const dw = (event.clientX - gesture.startX) / zoom
        const width = Math.round(Math.min(READER_MAX_SIZE.width, Math.max(READER_MIN_SIZE.width, gesture.originW + dw)))
        pendingResize = { id: gesture.id, x: gesture.originX, y: gesture.originY, width, height: gesture.originH }
        scheduleGestureFlush()
        return
      }

      if (gesture.kind === 'moveAnnotation') {
        const dx = (event.clientX - gesture.startX) / zoom
        const dy = (event.clientY - gesture.startY) / zoom
        if (!gesture.moved && Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) < 4) return
        gestureRef.current = { ...gesture, moved: true }
        const pos = { x: Math.round(gesture.originX + dx), y: Math.round(gesture.originY + dy) }
        pendingDrag = {
          kind: 'ann',
          id: gesture.id,
          key: `ann:${gesture.id}`,
          originX: gesture.originX,
          originY: gesture.originY,
          pos,
        }
        scheduleGestureFlush()
        return
      }

      if (gesture.kind === 'resizeAnnotation') {
        if (!gesture.moved && Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) < 3) return
        gestureRef.current = { ...gesture, moved: true }
        const dw = (event.clientX - gesture.startX) / zoom
        const dh = (event.clientY - gesture.startY) / zoom
        const width = gesture.axis === 'height'
          ? null
          : snapAnnotationWidth(gesture.originW + dw, event.altKey)
        const height = gesture.axis === 'width'
          ? null
          : Math.round(Math.min(ANNOTATION_MAX_SIZE.height, Math.max(gesture.minHeight, gesture.originH + dh)))
        if (sectionRef.current) {
          sectionRef.current.dataset.resizing = gesture.axis === 'width'
            ? 'annotation-width'
            : gesture.axis === 'height'
              ? 'annotation-height'
              : 'annotation'
        }
        pendingAnnResize = {
          id: gesture.id,
          axis: gesture.axis,
          originX: gesture.originX,
          originY: gesture.originY,
          originW: gesture.originW,
          originH: gesture.originH,
          width,
          height,
        }
        scheduleGestureFlush()
      }
    }

    const onPointerUp = (event: PointerEvent) => {
      const gesture = gestureRef.current
      if (!gesture) return
      gestureRef.current = null
      if (dragRaf) {
        window.cancelAnimationFrame(dragRaf)
        dragRaf = 0
      }
      if (gesture.kind === 'marquee') pendingMarquee = null
      flushPendingGesture()
      const cancelled = event.type === 'pointercancel'
      const resizedCardEl = gesture.kind === 'resizeAnnotation' ? activeDragElRef.current : null
      resetLiveDomVisuals()
      if (sectionRef.current) {
        delete sectionRef.current.dataset.resizing
      }

      if (gesture.kind === 'pan') {
        updateCamera(cameraRef.current, 'immediate')
        return
      }

      if (gesture.kind === 'marquee') {
        const box = {
          x: Math.min(gesture.startWX, gesture.currentWX),
          y: Math.min(gesture.startWY, gesture.currentWY),
          width: Math.abs(gesture.currentWX - gesture.startWX),
          height: Math.abs(gesture.currentWY - gesture.startWY),
        }
        if (!cancelled && (box.width > 6 || box.height > 6)) {
          setSelectedIds((prev) => {
            const next = new Set(prev)
            for (const ann of annotationsRef.current) {
              if (hiddenArticleAnnotationIdsRef.current.has(ann.id) || inlineStateRef.current.effectivelyInlinedIds.has(ann.id)) continue
              const annBox = annotationAnchorBoxesRef.current.get(ann.id)
              if (annBox && boxIntersectsRect(annBox, box)) next.add(ann.id)
            }
            return next
          })
        }
        return
      }

      if (gesture.kind === 'moveMaterial' && gesture.moved) {
        const key = `mat:${gesture.id}`
        const drag = activeDrag
        activeDrag = null
        if (!cancelled && drag && drag.key === key) {
          const { pos } = drag
          setDragOverride(key, { x: pos.x, y: pos.y, settled: true })
          void runMutationRef.current({ kind: 'moveMaterial', materialId: gesture.id, x: pos.x, y: pos.y })
            .then(() => {
              pushUndoRef.current({
                kind: 'applyLayout',
                before: { materials: [{ materialId: gesture.id, x: gesture.originX, y: gesture.originY, pinned: gesture.originPinned }], annotations: [] },
                after: { materials: [{ materialId: gesture.id, x: pos.x, y: pos.y, pinned: true }], annotations: [] },
              })
              const committed = materialsRef.current.find((m) => m.id === gesture.id)
              if (!committed || (committed.layout.x === pos.x && committed.layout.y === pos.y)) {
                clearDragOverride(key)
              }
            })
            .catch(() => clearDragOverride(key))
        } else {
          edgesDrawRef.current?.(cameraRef.current)
        }
        return
      }

      if (gesture.kind === 'resizeMaterial') {
        const size = activeResize
        activeResize = null
        if (!cancelled && size && size.id === gesture.id) {
          const mat = materialsRef.current.find((m) => m.id === gesture.id)
          const persistHeight = mat?.layout.height ?? size.height
          const next = new Map(resizeOverridesRef.current)
          next.set(gesture.id, { width: size.width, height: persistHeight, settled: true })
          resizeOverridesRef.current = next
          setResizeOverrides(next)
          void runMutationRef.current({ kind: 'resizeMaterial', materialId: gesture.id, width: size.width, height: persistHeight })
            .then(() => {
              if (size.width !== gesture.originW) {
                pushUndoRef.current({
                  kind: 'resizeMaterial',
                  materialId: gesture.id,
                  before: { width: gesture.originW, height: persistHeight },
                  after: { width: size.width, height: persistHeight },
                })
              }
              const committed = materialsRef.current.find((m) => m.id === gesture.id)
              if (!committed || committed.layout.width === size.width) {
                clearResizeOverride(gesture.id)
              }
            })
            .catch(() => clearResizeOverride(gesture.id))
        }
        return
      }

      if (gesture.kind === 'moveAnnotation' && gesture.moved) {
        const key = `ann:${gesture.id}`
        const drag = activeDrag
        activeDrag = null
        suppressClickIdRef.current = gesture.id
        suppressDragClickRef.current = true
        window.clearTimeout(suppressTimerRef.current)
        suppressTimerRef.current = window.setTimeout(() => {
          if (suppressClickIdRef.current === gesture.id) suppressClickIdRef.current = null
          suppressDragClickRef.current = false
        }, 0)
        if (!cancelled && drag && drag.key === key) {
          const { pos } = drag
          setDragOverride(key, { x: pos.x, y: pos.y, settled: true })
          void runMutationRef.current({ kind: 'moveAnnotation', id: gesture.id, x: pos.x, y: pos.y })
            .then(() => {
              pushUndoRef.current({
                kind: 'applyLayout',
                before: { materials: [], annotations: [{ id: gesture.id, x: gesture.originX, y: gesture.originY, pinned: gesture.originPinned }] },
                after: { materials: [], annotations: [{ id: gesture.id, x: pos.x, y: pos.y, pinned: true }] },
              })
              const committed = annotationsRef.current.find((a) => a.id === gesture.id)
              if (!committed || (committed.layout.x === pos.x && committed.layout.y === pos.y)) {
                clearDragOverride(key)
              }
            })
            .catch(() => clearDragOverride(key))
        } else {
          edgesDrawRef.current?.(cameraRef.current)
        }
        return
      }

      if (gesture.kind === 'resizeAnnotation') {
        const size = activeAnnResize
        activeAnnResize = null
        if (resizedCardEl) {
          resizedCardEl.style.width = gesture.prevStyleWidth
          resizedCardEl.style.height = gesture.prevStyleHeight
          if (gesture.prevCustomHeight === undefined) delete resizedCardEl.dataset.customHeight
          else resizedCardEl.dataset.customHeight = gesture.prevCustomHeight
        }
        if (gesture.moved) {
          suppressClickIdRef.current = gesture.id
          suppressDragClickRef.current = true
          window.clearTimeout(suppressTimerRef.current)
          suppressTimerRef.current = window.setTimeout(() => {
            if (suppressClickIdRef.current === gesture.id) suppressClickIdRef.current = null
            suppressDragClickRef.current = false
          }, 0)
          if (!cancelled && size && size.id === gesture.id) {
            const nextWidth = gesture.axis === 'height' ? gesture.originPersistedW : size.width
            const nextHeight = gesture.axis === 'width' ? gesture.originPersistedH : size.height
            if (nextWidth !== gesture.originPersistedW || nextHeight !== gesture.originPersistedH) {
              const next = new Map(annotationResizeOverridesRef.current)
              next.set(gesture.id, { width: nextWidth, height: nextHeight, settled: true })
              annotationResizeOverridesRef.current = next
              setAnnotationResizeOverrides(next)
              void runMutationRef.current({ kind: 'resizeAnnotation', id: gesture.id, width: nextWidth, height: nextHeight })
                .then(() => {
                  pushUndoRef.current({
                    kind: 'resizeAnnotation',
                    id: gesture.id,
                    before: { width: gesture.originPersistedW, height: gesture.originPersistedH },
                    after: { width: nextWidth, height: nextHeight },
                  })
                  const committed = annotationsRef.current.find((a) => a.id === gesture.id)
                  if (!committed || ((committed.layout.width ?? null) === nextWidth && (committed.layout.height ?? null) === nextHeight)) {
                    clearAnnResizeOverride(gesture.id)
                  }
                })
                .catch(() => clearAnnResizeOverride(gesture.id))
            } else {
              edgesDrawRef.current?.(cameraRef.current)
            }
          } else {
            edgesDrawRef.current?.(cameraRef.current)
          }
        }
      }
    }

    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerUp)
    return () => {
      if (dragRaf) window.cancelAnimationFrame(dragRaf)
      resetLiveDomVisuals()
      if (sectionRef.current) {
        delete sectionRef.current.dataset.resizing
      }
      window.clearTimeout(suppressTimerRef.current)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerUp)
    }
  }, [updateCamera])

  function onViewportPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    syncViewportRect()
    const liveCamera = cameraRef.current
    if (event.button === 1 || (event.button === 0 && spaceHeld)) {
      event.preventDefault()
      gestureRef.current = {
        kind: 'pan',
        startX: event.clientX,
        startY: event.clientY,
        originX: liveCamera.x,
        originY: liveCamera.y,
      }
      return
    }
    if (event.button !== 0) return
    const target = event.target as HTMLElement
    if (selecting) {
      if (target.closest('button, a, input, textarea, select, .rc-hud-cluster, .rc-viewport-dock, .rc-reader-toolbar-dock, .rc-index-panel, .rc-selection-dock, .rc-activity-drawer, .rc-composer-hint, .rc-inline-composer, .rc-banner')) {
        return
      }
      const rect = viewportRectRef.current ?? (viewportRectRef.current = viewportRef.current?.getBoundingClientRect() ?? null)
      if (!rect) return
      const world = screenToWorld(event.clientX, event.clientY, rect, liveCamera)
      gestureRef.current = {
        kind: 'marquee',
        startWX: world.x,
        startWY: world.y,
        currentWX: world.x,
        currentWY: world.y,
      }
      return
    }
    if (target.closest('.rc-reader-frame, .rc-annotation-node, .rc-hud-cluster, .rc-viewport-dock, .rc-reader-toolbar-dock, .rc-index-panel, .rc-selection-dock, .rc-activity-drawer, .rc-composer-hint, .rc-inline-composer, .rc-banner')) {
      return
    }
    setFocusedId(null)
    setIndexOpen(false)
    setBackupPanelOpen(false)
    gestureRef.current = {
      kind: 'pan',
      startX: event.clientX,
      startY: event.clientY,
      originX: liveCamera.x,
      originY: liveCamera.y,
    }
  }

  const triggerSourcePulse = useCallback((materialId: string, annotationId: string) => {
    window.clearTimeout(sourcePulseTimerRef.current)
    setPulsedSource({ materialId, annotationId })
    sourcePulseTimerRef.current = window.setTimeout(() => {
      setPulsedSource(null)
    }, 1100)
  }, [])

  const triggerInlinePulse = useCallback((hostId: string, annotationId: string) => {
    window.clearTimeout(inlinePulseTimerRef.current)
    setPulsedInline({ hostId, annotationId })
    inlinePulseTimerRef.current = window.setTimeout(() => {
      setPulsedInline(null)
    }, 1100)
  }, [])

  const pickNearestHost = useCallback((hosts: readonly string[]): string => {
    if (hosts.length <= 1) return hosts[0]!
    const { width, height } = viewportSizeRef.current
    const cam = cameraRef.current
    if (width <= 0 || height <= 0 || cam.zoom <= 0) return hosts[0]!
    const insets = getViewportInsets()
    const availW = Math.max(80, width - (insets.left ?? 0) - (insets.right ?? 0))
    const availH = Math.max(80, height - (insets.top ?? 0) - (insets.bottom ?? 0))
    const centerWX = ((insets.left ?? 0) + availW / 2 - cam.x) / cam.zoom
    const centerWY = ((insets.top ?? 0) + availH / 2 - cam.y) / cam.zoom
    let best = hosts[0]!
    let bestDist = Infinity
    for (const hostId of hosts) {
      const box = annotationBoxesRef.current.get(hostId)
      if (!box) continue
      const dx = box.x + box.width / 2 - centerWX
      const dy = box.y + box.height / 2 - centerWY
      const dist = dx * dx + dy * dy
      if (dist < bestDist) {
        bestDist = dist
        best = hostId
      }
    }
    return best
  }, [getViewportInsets])

  const jumpToExpandedMaterialMark = useCallback((material: MaterialSummary, mark: Annotation, focusMark = true) => {
    setFrontMaterialId(material.id)
    if (focusMark) setFocusedId(mark.id)
    const anchor = mark.anchor
    if (anchor && anchor.kind !== 'article') {
      const mBox = materialBoxesRef.current.get(material.id)
      if (mBox) {
        panToBox(anchorWorldRect(anchor, mBox, materialGeometriesRef.current.get(material.id), mark.id))
      }
    }
    triggerSourcePulse(material.id, mark.id)
    setFocusRequest({ key: focusSeqRef.current++, materialId: material.id, annotation: mark })
  }, [panToBox, triggerSourcePulse])

  async function handleFocusAnnotation(id: string, sourceAnnotationId?: string) {
    if (inlineStateRef.current.effectivelyInlinedIds.has(id)) {
      const hosts = inlineStateRef.current.hostsByInlinedId.get(id) ?? []
      if (sourceAnnotationId && hosts.includes(sourceAnnotationId)) {
        lastInlineHostRef.current.set(id, sourceAnnotationId)
        setFrontAnnotationId(sourceAnnotationId)
        setFocusedId(id)
        const hostBox = annotationBoxes.get(sourceAnnotationId)
        if (hostBox) ensureBoxVisible(hostBox, 0.75)
        triggerInlinePulse(sourceAnnotationId, id)
        return
      }
      handleCycleInlineHostRef.current(id)
      return
    }
    setFocusedId(id)
    const ann = annotationsById.get(id)
    if (ann && hiddenArticleAnnotationIds.has(id) && ann.anchor) {
      const mat = materialsById.get(ann.anchor.materialId)
      if (mat && mat.presentation === 'expanded') {
        const refSourceId = sourceAnnotationId ?? currentSourceAnnotationIdRef.current
        const upstreamMark = resolveMaterialJumpMark(
          refSourceId,
          mat.id,
          annotations,
          annotationsById,
          annotationAnchorBoxes,
          currentViewportCenterWorldY(),
        )
        if (upstreamMark) {
          jumpToExpandedMaterialMark(mat, upstreamMark, true)
          return
        }
        const mBox = materialBoxes.get(mat.id)
        if (mBox) {
          setFrontMaterialId(mat.id)
          if (mBox.height > 1100) focusMaterialNearest(mBox)
          else panToBox(mBox)
          return
        }
      }
    }
    if (ann && isInPlaceAnchorAnnotation(ann) && ann.anchor && ann.anchor.kind !== 'article') {
      const mat = materialsById.get(ann.anchor.materialId)
      if (mat?.presentation === 'collapsed') {
        await runMutation({ kind: 'present', materialId: mat.id, presentation: 'expanded' }, 'presentError')
        setFrontMaterialId(mat.id)
        triggerSourcePulse(mat.id, id)
        setFocusRequest({ key: focusSeqRef.current++, materialId: mat.id, annotation: ann })
        return
      }
      setFrontMaterialId(ann.anchor.materialId)
      const exactBox = annotationAnchorBoxes.get(id)
      if (exactBox) {
        panToBox(exactBox)
        triggerSourcePulse(ann.anchor.materialId, id)
        return
      }
      triggerSourcePulse(ann.anchor.materialId, id)
      setFocusRequest({ key: focusSeqRef.current++, materialId: ann.anchor.materialId, annotation: ann })
      return
    }
    const box = annotationBoxes.get(id)
    if (box) panToBox(box)
  }

  async function handleJumpToAnchor(annotation: Annotation) {
    const anchor = annotation.anchor
    if (!anchor) return
    const material = materialsById.get(anchor.materialId)
    if (!material) return
    const wasCollapsed = material.presentation === 'collapsed'
    const proxyBox = wasCollapsed && material.articleAnnotationId
      ? annotationBoxes.get(material.articleAnnotationId)
      : undefined
    const resolvedMark = anchor.kind === 'article' && !wasCollapsed
      ? resolveMaterialJumpMark(
          annotation.id,
          material.id,
          annotations,
          annotationsById,
          annotationAnchorBoxes,
          currentViewportCenterWorldY(),
        )
      : anchor.kind === 'article' && wasCollapsed
        ? findUpstreamMaterialAnchorAnnotation(annotation.id, material.id, annotations, { byId: annotationsById })
        : null
    const targetAnnotation = resolvedMark ?? annotation
    const targetAnchor = targetAnnotation.anchor ?? anchor
    setFocusedId(targetAnnotation.id)
    setFrontMaterialId(material.id)
    if (wasCollapsed) {
      await runMutation({ kind: 'present', materialId: material.id, presentation: 'expanded' }, 'presentError')
    }
    if (targetAnchor.kind !== 'article') {
      if (!wasCollapsed) {
        const matBox = materialBoxes.get(material.id)
        if (matBox) {
          panToBox(anchorWorldRect(targetAnchor, matBox, materialGeometries.get(material.id), targetAnnotation.id))
        }
      }
    } else {
      const targetBox = materialBoxes.get(material.id) ?? {
        x: proxyBox?.x ?? material.layout.x,
        y: proxyBox?.y ?? material.layout.y,
        width: material.layout.width,
        height: material.layout.height,
      }
      if (wasCollapsed) {
        if (targetBox.height > 1100) focusMaterialTop(targetBox)
        else panToBox(targetBox)
      } else if (targetBox.height > 1100) {
        focusMaterialNearest(targetBox)
      } else {
        panToBox(targetBox)
      }
    }
    triggerSourcePulse(material.id, targetAnnotation.id)
    setFocusRequest({ key: focusSeqRef.current++, materialId: material.id, annotation: targetAnnotation })
  }

  async function createInPlaceAnchor(anchor: Anchor) {
    const startedAt = Date.now()
    pendingFocusAnchorRef.current = { anchor, createdAfter: startedAt }
    try {
      await runMutation({ kind: 'add', annotation: { text: '', replyTo: [], anchor } })
      pushUndo({ kind: 'addAnnotation', anchor, createdAfter: startedAt })
    } catch {
      pendingFocusAnchorRef.current = null
    }
  }

  async function handleStepWidth(materialId: string, delta: number) {
    const mat = materialsById.get(materialId)
    if (!mat) return
    const beforeW = materialBoxes.get(materialId)?.width ?? mat.layout.width
    const nextW = Math.round(Math.min(READER_MAX_SIZE.width, Math.max(READER_MIN_SIZE.width, beforeW + delta)))
    if (nextW === beforeW) return
    await runMutation({ kind: 'resizeMaterial', materialId, width: nextW, height: mat.layout.height })
    pushUndo({
      kind: 'resizeMaterial',
      materialId,
      before: { width: beforeW, height: mat.layout.height },
      after: { width: nextW, height: mat.layout.height },
    })
  }

  function openReplyComposer(parent: Annotation, anchorHostId?: string) {
    const effectiveHostBox = anchorHostId ? annotationBoxes.get(anchorHostId) : undefined
    const inPlace = !effectiveHostBox && isInPlaceAnchorAnnotation(parent)
    const anchorBox = effectiveHostBox ?? annotationAnchorBoxes.get(parent.id)
    const matBox = !effectiveHostBox && parent.anchor ? materialBoxes.get(parent.anchor.materialId) : undefined
    const isMaterialProxy = !effectiveHostBox && collapsedArticleIdsRef.current.has(parent.id)
    const parentWidth = anchorBox?.width ?? annotationWidthOf(parent, { isMaterialProxy })
    const x = inPlace && matBox
      ? Math.round(matBox.x + matBox.width + 48)
      : Math.round((anchorBox?.x ?? parent.layout.x) + parentWidth + 52)
    const y = Math.round(anchorBox?.y ?? parent.layout.y)
    setInlineText('')
    setInlineError(null)
    setInlineComposer({ kind: 'reply', parent, x, y })
    ensureBoxVisible({ x, y, width: 310, height: 220 }, 0.75)
  }

  async function submitInlineComposer() {
    if (!inlineComposer || inlineBusy) return
    if (!inlineText.trim()) {
      setInlineError({ kind: 'key', key: 'noTextOrAnchor' })
      return
    }
    setInlineBusy(true)
    setInlineError(null)
    try {
      const annotation: AnnotationInput = { text: inlineText.trim(), replyTo: [inlineComposer.parent.id], anchor: null }
      await runMutation({
        kind: 'add',
        annotation,
        position: { x: inlineComposer.x, y: inlineComposer.y },
      })
      setInlineComposer(null)
      setInlineText('')
    } catch (error) {
      setInlineError({ kind: 'error', error })
    } finally {
      setInlineBusy(false)
    }
  }

  const handleSummon = useCallback(async (ids: readonly string[]) => {
    setSummonError(null)
    setLastSummonIds(ids)
    try {
      await api.summon(ids)
      setDismissedRunId(null)
      setSelectedIds(new Set())
      setSelectMode(false)
    } catch (error) {
      if (activeSelectedSetRef.current.size > 0) setSummonError({ error })
      else setMutationError({ error, fallback: 'summonError' })
    }
  }, [api])

  const handleFocusAnnotationRef = useRef(handleFocusAnnotation)
  handleFocusAnnotationRef.current = handleFocusAnnotation
  const handleJumpToAnchorRef = useRef(handleJumpToAnchor)
  handleJumpToAnchorRef.current = handleJumpToAnchor
  const openReplyComposerRef = useRef(openReplyComposer)
  openReplyComposerRef.current = openReplyComposer
  const handleSummonRef = useRef(handleSummon)
  handleSummonRef.current = handleSummon
  const createInPlaceAnchorRef = useRef(createInPlaceAnchor)
  createInPlaceAnchorRef.current = createInPlaceAnchor
  const handleStepWidthRef = useRef(handleStepWidth)
  handleStepWidthRef.current = handleStepWidth

  useEffect(() => {
    if (focusedId !== null) setHoveredId(null)
  }, [focusedId])

  const getReplyOptions = useCallback((id: string): readonly ReplyOptionSummary[] => {
    const list = annotationsRef.current
    const mats = materialsByIdRef.current
    const excluded = descendantIdsOf(id, list)
    const options: ReplyOptionSummary[] = []
    for (const item of list) {
      if (item.id === id || excluded.has(item.id)) continue
      const mat = item.anchor ? mats.get(item.anchor.materialId) : undefined
      options.push({ id: item.id, code: item.code, preview: annotationPreview(item, mat, t) })
    }
    return options
  }, [t])

  const handleSelectToggle = useCallback((id: string) => {
    setFrontAnnotationId(id)
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const handleAnnotationFocus = useCallback((id: string) => {
    if (!inlineStateRef.current.effectivelyInlinedIds.has(id)) {
      setFrontAnnotationId(id)
    }
    if (suppressClickIdRef.current === id || suppressDragClickRef.current) {
      suppressClickIdRef.current = null
      suppressDragClickRef.current = false
      return
    }
    setFocusedId(id)
  }, [])

  const handleAnnotationJump = useCallback((id: string, sourceAnnotationId?: string) => {
    setFrontAnnotationId(id)
    void handleFocusAnnotationRef.current(id, sourceAnnotationId)
  }, [])

  const handleHoverAnnotation = useCallback((id: string | null) => {
    window.clearTimeout(hoverTimerRef.current)
    if (focusedIdRef.current !== null || cameraMovingRef.current) return
    hoverTimerRef.current = window.setTimeout(() => {
      hoverTimerRef.current = undefined
      if (!cameraMovingRef.current) setHoveredId((prev) => (prev === id ? prev : id))
    }, id === null ? 60 : 45)
  }, [])

  const handleHoverSource = useCallback((target: { readonly materialId: string; readonly annotationId: string } | null) => {
    if (target !== null && cameraMovingRef.current) return
    setHoveredSourceTarget(target)
  }, [])

  const handleReplySelection = useCallback(async (ids: readonly string[], text: string) => {
    await runMutationRef.current({ kind: 'add', annotation: { text, replyTo: ids, anchor: null } })
  }, [])

  const handleClearSelection = useCallback(() => {
    setSelectedIds(new Set())
    setSelectMode(false)
    setSummonError(null)
  }, [])

  const handleIndexToggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const handleIndexSelectMany = useCallback((ids: readonly string[]) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      for (const id of ids) next.add(id)
      return next
    })
  }, [])

  const handleIndexDeselectMany = useCallback((ids: readonly string[]) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      for (const id of ids) next.delete(id)
      return next
    })
  }, [])

  const handleCloseIndex = useCallback(() => setIndexOpen(false), [])

  const handleBackupMaterial = useCallback(async (materialId?: string) => {
    if (backupBusyRef.current) return
    setBackupBusy(true)
    setBackupError(null)
    try {
      await api.mutate(materialId ? { kind: 'backupToWorkspace', materialId } : { kind: 'backupToWorkspace' })
    } catch (error) {
      setBackupError(error)
    } finally {
      setBackupBusy(false)
    }
  }, [api])

  const handleRemoveBackup = useCallback(async (materialId?: string) => {
    if (backupBusyRef.current) return
    setBackupBusy(true)
    setBackupError(null)
    try {
      await api.mutate(materialId ? { kind: 'removeWorkspaceBackup', materialId } : { kind: 'removeWorkspaceBackup' })
    } catch (error) {
      setBackupError(error)
    } finally {
      setBackupBusy(false)
    }
  }, [api])

  const handleJumpMaterial = useCallback((materialId: string) => {
    const material = materialsByIdRef.current.get(materialId)
    if (!material) return
    if (material.presentation === 'expanded') {
      const upstreamMark = resolveMaterialJumpMark(
        currentSourceAnnotationIdRef.current,
        materialId,
        annotationsRef.current,
        annotationsByIdRef.current,
        annotationAnchorBoxesRef.current,
        currentViewportCenterWorldY(),
      )
      if (upstreamMark) {
        jumpToExpandedMaterialMark(material, upstreamMark, true)
        return
      }
      setFrontMaterialId(materialId)
      const mBox = materialBoxesRef.current.get(materialId)
      if (mBox) {
        if (mBox.height > 1100) focusMaterialNearest(mBox)
        else panToBox(mBox)
      }
    } else if (material.articleAnnotationId) {
      setFrontAnnotationId(material.articleAnnotationId)
      void handleFocusAnnotationRef.current(material.articleAnnotationId)
    }
  }, [currentViewportCenterWorldY, focusMaterialNearest, jumpToExpandedMaterialMark, panToBox])

  const handleCloseBackupPanel = useCallback(() => setBackupPanelOpen(false), [])

  const handleDismissDeleteToast = useCallback(() => setDeleteToast(null), [])

  const handleRetryInput = useCallback(() => {
    void runMutationRef.current({ kind: 'retryInput' })
  }, [])

  const handleDismissMutationError = useCallback(() => setMutationError(null), [])

  const handleStopActivity = useCallback(async () => {
    try {
      await api.stop()
    } catch (error) {
      setMutationError({ error, fallback: 'stopError' })
    }
  }, [api])

  const handleRetrySummon = useMemo(
    () => (lastSummonIds.length > 0 ? () => handleSummon(lastSummonIds) : undefined),
    [lastSummonIds, handleSummon],
  )

  const handleJumpToActivityTarget = useCallback((
    target: { readonly materialId?: string; readonly page?: number; readonly annotationId?: string },
  ) => {
    if (target.annotationId) {
      void handleFocusAnnotationRef.current(target.annotationId)
      return
    }
    if (!target.materialId) return
    const material = materialsByIdRef.current.get(target.materialId)
    if (!material) return
    if (material.presentation === 'expanded') {
      setFrontMaterialId(material.id)
      if (target.page !== undefined) {
        setFocusRequest({ key: focusSeqRef.current++, materialId: material.id, page: target.page })
        return
      }
      const upstreamMark = resolveMaterialJumpMark(
        currentSourceAnnotationIdRef.current,
        material.id,
        annotationsRef.current,
        annotationsByIdRef.current,
        annotationAnchorBoxesRef.current,
        currentViewportCenterWorldY(),
      )
      if (upstreamMark) {
        jumpToExpandedMaterialMark(material, upstreamMark, true)
        return
      }
      const mBox = materialBoxesRef.current.get(material.id)
      if (mBox) {
        if (mBox.height > 1100) focusMaterialNearest(mBox)
        else panToBox(mBox)
      }
    } else if (material.articleAnnotationId) {
      void handleFocusAnnotationRef.current(material.articleAnnotationId)
    }
  }, [currentViewportCenterWorldY, focusMaterialNearest, jumpToExpandedMaterialMark, panToBox])

  const handleReaderInteract = useCallback((materialId: string, clearFocus: boolean) => {
    setFrontMaterialId(materialId)
    if (clearFocus) setFocusedId(null)
  }, [])

  const handleStartMoveMaterial = useCallback((materialId: string, event: ReactPointerEvent<HTMLElement>) => {
    const mat = materialsByIdRef.current.get(materialId)
    const box = materialBoxesRef.current.get(materialId)
    if (!mat || !box) return
    activeDragElRef.current = worldRef.current?.querySelector<HTMLElement>(`[data-material-id="${CSS.escape(materialId)}"]`) ?? null
    gestureRef.current = {
      kind: 'moveMaterial',
      id: materialId,
      startX: event.clientX,
      startY: event.clientY,
      originX: box.x,
      originY: box.y,
      originPinned: mat.layout.pinned,
      moved: false,
    }
  }, [])

  const handleStartResizeMaterial = useCallback((materialId: string, event: ReactPointerEvent<HTMLElement>) => {
    const box = materialBoxesRef.current.get(materialId)
    if (!box) return
    gestureRef.current = {
      kind: 'resizeMaterial',
      id: materialId,
      startX: event.clientX,
      startY: event.clientY,
      originX: box.x,
      originY: box.y,
      originW: box.width,
      originH: box.height,
    }
  }, [])

  const handleStepWidthCb = useCallback((materialId: string, delta: number) => {
    void handleStepWidthRef.current(materialId, delta)
  }, [])

  const handleCreateAnchorCb = useCallback((anchor: Anchor) => {
    void createInPlaceAnchorRef.current(anchor)
  }, [])

  const handleReaderFocusAnnotation = useCallback((materialId: string, id: string) => {
    setFrontMaterialId(materialId)
    setFocusedId(id)
  }, [])

  const handleCollapseMaterial = useCallback(async (id: string) => {
    await runMutationRef.current({ kind: 'present', materialId: id, presentation: 'collapsed' }, 'presentError')
    pushUndoRef.current({ kind: 'presentMaterial', materialId: id, before: 'expanded', after: 'collapsed' })
  }, [])

  const handleStartMoveAnnotation = useCallback((id: string, event: ReactPointerEvent<HTMLElement>) => {
    setFrontAnnotationId(id)
    const box = annotationBoxesRef.current.get(id)
    const ann = annotationsByIdRef.current.get(id)
    if (!ann) return
    activeDragElRef.current = cardElementsRef.current.get(id) ?? null
    gestureRef.current = {
      kind: 'moveAnnotation',
      id,
      startX: event.clientX,
      startY: event.clientY,
      originX: box?.x ?? ann.layout.x,
      originY: box?.y ?? ann.layout.y,
      originPinned: ann.layout.pinned,
      moved: false,
    }
  }, [])

  const handleStartResizeAnnotation = useCallback((
    id: string,
    event: ReactPointerEvent<HTMLElement>,
    axis: AnnotationResizeAxis = 'both',
  ) => {
    setFrontAnnotationId(id)
    const box = annotationBoxesRef.current.get(id)
    const ann = annotationsByIdRef.current.get(id)
    if (!ann) return
    const isMaterialProxy = collapsedArticleIdsRef.current.has(id)
    const cardEl = cardElementsRef.current.get(id) ?? null
    activeDragElRef.current = cardEl
    const defaultW = annotationWidthOf(ann, { isMaterialProxy })
    const originW = box?.width ?? defaultW
    const fallbackH = estimateAnnotationHeight(ann, { isMaterialProxy, width: originW })
    gestureRef.current = {
      kind: 'resizeAnnotation',
      id,
      axis,
      startX: event.clientX,
      startY: event.clientY,
      originX: box?.x ?? ann.layout.x,
      originY: box?.y ?? ann.layout.y,
      originW,
      originH: box?.height ?? ((cardEl?.offsetHeight || ann.layout.height) ?? fallbackH),
      minHeight: computeMinAnnotationHeight(cardEl),
      originPersistedW: ann.layout.width ?? null,
      originPersistedH: ann.layout.height ?? null,
      prevStyleWidth: cardEl?.style.width ?? '',
      prevStyleHeight: cardEl?.style.height ?? '',
      prevCustomHeight: cardEl?.dataset.customHeight,
      moved: false,
    }
  }, [])

  const handleResetAnnotationSize = useCallback((id: string, axis: AnnotationResizeAxis = 'both') => {
    const ann = annotationsByIdRef.current.get(id)
    if (!ann) return
    const prevW = ann.layout.width ?? null
    const prevH = ann.layout.height ?? null
    const nextW = axis === 'height' ? prevW : null
    const nextH = axis === 'width' ? prevH : null
    if (nextW === prevW && nextH === prevH) return
    const before = { width: prevW, height: prevH }
    const after = { width: nextW, height: nextH }
    const next = new Map(annotationResizeOverridesRef.current)
    next.set(id, { width: nextW, height: nextH, settled: true })
    annotationResizeOverridesRef.current = next
    setAnnotationResizeOverrides(next)
    void runMutationRef.current({ kind: 'resizeAnnotation', id, width: nextW, height: nextH })
      .then(() => {
        pushUndoRef.current({
          kind: 'resizeAnnotation',
          id,
          before,
          after,
        })
      })
      .catch(() => {
        setAnnotationResizeOverrides((prev) => {
          if (!prev.has(id)) return prev
          const rollback = new Map(prev)
          rollback.delete(id)
          annotationResizeOverridesRef.current = rollback
          return rollback
        })
      })
  }, [])

  const handleOpenReply = useCallback((parent: Annotation, anchorHostId?: string) => {
    openReplyComposerRef.current(parent, anchorHostId)
  }, [])

  const handleSummonOne = useCallback((id: string) => {
    void handleSummonRef.current([id])
  }, [])

  const handleJumpToAnchorCb = useCallback((ann: Annotation) => {
    void handleJumpToAnchorRef.current(ann)
  }, [])

  const handleExpandMaterial = useCallback(async (materialId: string) => {
    const mat = materialsByIdRef.current.get(materialId)
    const articleId = mat?.articleAnnotationId ?? null
    const excerpt = articleId
      ? annotationsByIdRef.current.get(articleId)?.text
      : undefined
    await runMutationRef.current({ kind: 'present', materialId, presentation: 'expanded' }, 'presentError')
    if (articleId) {
      setFocusedId((prev) => (prev === articleId ? null : prev))
      setHoveredId((prev) => (prev === articleId ? null : prev))
      setSelectedIds((prev) => {
        if (!prev.has(articleId)) return prev
        const next = new Set(prev)
        next.delete(articleId)
        return next
      })
    }
    setFrontMaterialId(materialId)
    pushUndoRef.current({ kind: 'presentMaterial', materialId, before: 'collapsed', after: 'expanded', excerpt })
  }, [])

  const handleToggleMaterialPresent = useCallback((materialId: string, next: MaterialPresentation) => {
    if (next === 'collapsed') void handleCollapseMaterial(materialId)
    else void handleExpandMaterial(materialId)
  }, [handleCollapseMaterial, handleExpandMaterial])

  const handleFocusPaper = useCallback((materialId: string) => {
    const material = materialsByIdRef.current.get(materialId)
    if (material?.presentation === 'expanded') {
      const upstreamMark = resolveMaterialJumpMark(
        currentSourceAnnotationIdRef.current,
        materialId,
        annotationsRef.current,
        annotationsByIdRef.current,
        annotationAnchorBoxesRef.current,
        currentViewportCenterWorldY(),
      )
      if (upstreamMark) {
        jumpToExpandedMaterialMark(material, upstreamMark, true)
        return
      }
    }
    const mBox = materialBoxesRef.current.get(materialId)
    if (!mBox) return
    setFrontMaterialId(materialId)
    if (mBox.height > 1100) focusMaterialNearest(mBox)
    else panToBox(mBox)
  }, [currentViewportCenterWorldY, focusMaterialNearest, jumpToExpandedMaterialMark, panToBox])

  const handleEditAnnotation = useCallback(async (id: string, revision: number, input: AnnotationInput) => {
    const prevAnn = annotationsByIdRef.current.get(id)
    await runMutationRef.current({ kind: 'edit', id, revision, annotation: input })
    if (prevAnn) {
      const beforeVersion = activeAnnotationVersionOf(prevAnn)
      const latest = annotationsByIdRef.current.get(id)
      const afterVersion = latest && activeAnnotationVersionOf(latest) !== beforeVersion
        ? activeAnnotationVersionOf(latest)
        : (annotationVersionsOf(prevAnn).at(-1)?.version ?? 1) + 1
      pushUndoRef.current({
        kind: 'selectVersion',
        id,
        beforeVersion,
        afterVersion,
      })
    }
  }, [])

  const handleSelectAnnotationVersion = useCallback(async (id: string, revision: number, version: number) => {
    const prevAnn = annotationsByIdRef.current.get(id)
    const beforeVersion = prevAnn ? activeAnnotationVersionOf(prevAnn) : undefined
    if (beforeVersion === version) return
    await runMutationRef.current({ kind: 'selectVersion', id, revision, version })
    if (beforeVersion !== undefined) {
      pushUndoRef.current({
        kind: 'selectVersion',
        id,
        beforeVersion,
        afterVersion: version,
      })
    }
  }, [])

  const handleKeepAnnotation = useCallback(async (id: string, revision: number) => {
    await runMutationRef.current({ kind: 'keep', id, revision })
    pushUndoRef.current({ kind: 'markDeletion', id, beforePending: true, afterPending: false })
  }, [])

  const handleDeleteAnnotation = useCallback(async (id: string, revision: number) => {
    const target = annotationsByIdRef.current.get(id)
    await runMutationRef.current({ kind: 'delete', id, revision })
    if (target) {
      pushUndoRef.current({ kind: 'deleteAnnotation', deleted: target })
      showDeleteToast(target.code)
    }
  }, [showDeleteToast])

  const handleCycleInlineHost = useCallback((inlinedId: string, currentHostId?: string) => {
    const hosts = inlineStateRef.current.hostsByInlinedId.get(inlinedId)
    if (!hosts || hosts.length === 0) return
    let targetHostId: string
    if (currentHostId) {
      const idx = hosts.indexOf(currentHostId)
      targetHostId = idx >= 0 ? hosts[(idx + 1) % hosts.length]! : hosts[0]!
    } else {
      const lastHost = lastInlineHostRef.current.get(inlinedId)
      if (focusedIdRef.current === inlinedId && lastHost && hosts.includes(lastHost) && hosts.length > 1) {
        const idx = hosts.indexOf(lastHost)
        targetHostId = hosts[(idx + 1) % hosts.length]!
      } else {
        targetHostId = pickNearestHost(hosts)
      }
    }
    lastInlineHostRef.current.set(inlinedId, targetHostId)
    setFrontAnnotationId(targetHostId)
    setFocusedId(inlinedId)
    const box = annotationBoxesRef.current.get(targetHostId)
    if (box) panToBox(box)
    triggerInlinePulse(targetHostId, inlinedId)
  }, [panToBox, pickNearestHost, triggerInlinePulse])
  const handleCycleInlineHostRef = useRef(handleCycleInlineHost)
  handleCycleInlineHostRef.current = handleCycleInlineHost

  const handlePresentAnnotation = useCallback(async (id: string, presentation: AnnotationPresentation) => {
    const ann = annotationsByIdRef.current.get(id)
    const before: AnnotationPresentation = ann?.presentation === 'inline' ? 'inline' : 'card'
    await runMutationRef.current({ kind: 'presentAnnotation', id, presentation })
    if (before !== presentation) {
      pushUndoRef.current({ kind: 'presentAnnotation', id, before, after: presentation })
    }
    if (presentation === 'inline') {
      const predicted = resolveInlinePresentation(
        materialsRef.current,
        annotationsRef.current.map((item) => (item.id === id ? { ...item, presentation: 'inline' } : item)),
      )
      const hosts = predicted.hostsByInlinedId.get(id) ?? []
      if (hosts.length > 0) {
        const { width, height } = viewportSizeRef.current
        const insets = getViewportInsets()
        const cam = cameraRef.current
        const visibleHost = width > 0 && height > 0
          ? hosts.find((hid) => {
              const box = annotationBoxesRef.current.get(hid)
              return box ? boxVisibleInViewport(box, width, height, cam, insets) : false
            })
          : undefined
        const targetHost = visibleHost ?? pickNearestHost(hosts)
        lastInlineHostRef.current.set(id, targetHost)
        setFrontAnnotationId(targetHost)
        setFocusedId(id)
        if (!visibleHost) {
          const box = annotationBoxesRef.current.get(targetHost)
          if (box) panToBox(box)
        }
        triggerInlinePulse(targetHost, id)
      }
      return
    }
    setFrontAnnotationId(id)
    setFocusedId(id)
    if (ann) {
      const w = ann.layout.width ?? annotationWidthOf(ann, { isMaterialProxy: false })
      const h = ann.layout.height ?? estimateAnnotationHeight(ann, { isMaterialProxy: false, width: w })
      ensureBoxVisible({ x: ann.layout.x, y: ann.layout.y, width: w, height: h }, 0.75)
    }
  }, [ensureBoxVisible, getViewportInsets, panToBox, pickNearestHost, triggerInlinePulse])

  const handlePopOutInline = useCallback((id: string) => {
    void handlePresentAnnotation(id, 'card')
  }, [handlePresentAnnotation])

  const handleTidyLayout = useCallback(async () => {
    if (!ready || (materials.length === 0 && annotations.length === 0)) return
    const before: TidyLayoutPlan = {
      materials: materials.map((m) => ({ materialId: m.id, x: m.layout.x, y: m.layout.y, pinned: m.layout.pinned })),
      annotations: annotations.map((a) => ({ id: a.id, x: a.layout.x, y: a.layout.y, pinned: a.layout.pinned })),
    }
    const after = computeTidyLayout({ materials, annotations }, measuredHeights, materialHeights, materialGeometries)
    await runMutation({ kind: 'applyLayout', materials: after.materials, annotations: after.annotations })
    pushUndo({ kind: 'applyLayout', before, after })
  }, [ready, materials, annotations, measuredHeights, materialHeights, materialGeometries, runMutation, pushUndo])

  const createdTurnSet = useMemo(() => new Set(activityMeta.turnCreatedIds), [activityMeta.turnCreatedIds])
  const updatedTurnSet = useMemo(() => new Set(activityMeta.turnUpdatedIds), [activityMeta.turnUpdatedIds])
  const turnAnnotationSet = useMemo(
    () => new Set([...activityMeta.turnCreatedIds, ...activityMeta.turnUpdatedIds]),
    [activityMeta.turnCreatedIds, activityMeta.turnUpdatedIds],
  )
  const prevInlinedContextsRef = useRef(new Map<string, readonly InlinedContextView[]>())
  const inlinedContextsByHostId = useMemo(() => {
    const map = new Map<string, readonly InlinedContextView[]>()
    for (const [hostId, entries] of inlineState.inlinedEntriesByHostId) {
      const next: InlinedContextView[] = entries.map((entry) => {
        const ann = entry.annotation
        const turnBadge = createdTurnSet.has(ann.id)
          ? 'new'
          : updatedTurnSet.has(ann.id)
            ? 'updated'
            : null
        return {
          annotation: ann,
          material: ann.anchor ? materialsById.get(ann.anchor.materialId) : undefined,
          replyTargets: replyTargetsByAnnotationId.get(ann.id) ?? EMPTY_REPLY_TARGETS,
          hostCount: inlineState.hostsByInlinedId.get(ann.id)?.length ?? 0,
          direct: entry.direct,
          selected: activeSelectedSet.has(ann.id),
          focused: focusedId === ann.id,
          lineageActive: Boolean(lineage?.nodes.has(ann.id)),
          turnBadge,
          pulsed: pulsedInline?.hostId === hostId && pulsedInline.annotationId === ann.id,
          resolvedSourceTarget: resolvedSourceTargetsByAnnotationId.get(ann.id) ?? null,
        }
      })
      const prev = prevInlinedContextsRef.current.get(hostId)
      if (prev && prev.length === next.length && prev.every((item, idx) => sameInlinedContextView(item, next[idx]!))) {
        map.set(hostId, prev)
      } else {
        map.set(hostId, next)
      }
    }
    prevInlinedContextsRef.current = map
    return map
  }, [
    inlineState.inlinedEntriesByHostId, inlineState.hostsByInlinedId, materialsById, replyTargetsByAnnotationId,
    activeSelectedSet, focusedId, lineage, createdTurnSet, updatedTurnSet, pulsedInline, resolvedSourceTargetsByAnnotationId,
  ])
  const activeSelectedIds = useMemo(() => activeSelected.map((a) => a.id), [activeSelected])
  const fallbackAnnotationIds = lastSummonIds.length > 0 ? lastSummonIds : activeSelectedIds
  const running = activityMeta.run.kind === 'running'
  const isEmpty = ready && materials.length === 0 && annotations.length === 0
  const activityVisible = activityMeta.run.kind !== 'idle' && (running || dismissedRunId !== activityMeta.run.id)
  const showComposerHint = !isEmpty && ready && !composerHintDismissed && activeSelected.length === 0 && !selecting && !activityVisible

  const prevLineageByMatRef = useRef(new Map<string, ReadonlySet<string>>())
  const lineageByMaterial = useMemo(
    () => scopeSetByMaterial(lineage?.nodes ?? null, annotationsByMaterial, prevLineageByMatRef),
    [lineage, annotationsByMaterial],
  )
  const focusedMaterialId = focusedId ? (annotationsById.get(focusedId)?.anchor?.materialId ?? null) : null
  const showMaterialCode = materials.length >= 2
  const liveCamera = cameraRef.current
  const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1
  const worldTx = cameraMovingRef.current ? liveCamera.x : snapToDevicePixel(liveCamera.x, dpr)
  const worldTy = cameraMovingRef.current ? liveCamera.y : snapToDevicePixel(liveCamera.y, dpr)
  const gridStep = lastGridStepRef.current
  const cullRect = viewportSize.width > 0 && viewportSize.height > 0
    ? visibleWorldRect(viewportSize.width, viewportSize.height, camera, 960)
    : null

  // @deepseek-ai/dsh-client-ui-conversation 0.2.2-rc.5, ConversationRoot.module.css:
  // opts this view into full-bleed viewport sizing with the native composer overlaid at bottom.
  return (
    <section
      ref={sectionRef}
      className="dsh-resonance-canvas"
      aria-label={t('summary')}
      data-conversation-composer-overlay=""
      data-selecting={selecting || undefined}
      data-panning={spaceHeld || undefined}
    >
      <div className="rc-viewport" ref={viewportRef} onPointerEnter={syncViewportRect} onPointerDown={onViewportPointerDown}>
        <div
          ref={gridRef}
          className="rc-grid-backdrop"
          style={{
            backgroundSize: `${gridStep}px ${gridStep}px`,
            transform: `translate3d(${((liveCamera.x % gridStep) + gridStep) % gridStep}px, ${((liveCamera.y % gridStep) + gridStep) % gridStep}px, 0)`,
          }}
        />

        <ZoomRegistryContext.Provider value={zoomRegistry}>
        <div
          ref={worldRef}
          className="rc-world"
          style={{
            transform: `translate3d(${worldTx}px, ${worldTy}px, 0) scale(${liveCamera.zoom})`,
          }}
        >
          <ModelFocusNode
            activityStore={activityStore}
            materialsById={materialsById}
            materialBoxes={materialBoxes}
            materialGeometries={materialGeometries}
            annotationBoxes={focusAnchorBoxes}
            fallbackAnnotationIds={fallbackAnnotationIds}
            t={t}
          />

          {materials.map((material) => {
            if (material.presentation !== 'expanded') return null
            const box = materialBoxes.get(material.id)
            if (!box) return null
            const ownAnnotations = annotationsByMaterial.get(material.id) ?? EMPTY_ANNOTATIONS
            return (
              <ReaderFrame
                key={material.id}
                material={material}
                x={box.x}
                y={box.y}
                width={box.width}
                height={box.height}
                annotations={ownAnnotations}
                focusedAnnotationId={focusedMaterialId === material.id ? focusedId : null}
                selectedIds={selectedByMaterial.get(material.id) ?? EMPTY_STRING_SET}
                lineageActiveIds={lineageByMaterial.get(material.id) ?? null}
                sourceHighlightAnnotationId={hoveredSourceTarget?.materialId === material.id ? hoveredSourceTarget.annotationId : null}
                pulsedAnnotationId={pulsedSource?.materialId === material.id ? pulsedSource.annotationId : null}
                focusRequest={focusRequest?.materialId === material.id ? focusRequest : null}
                dim={dimUnrelated}
                front={frontMaterialId === material.id}
                selecting={selecting}
                busy={!ready}
                running={running}
                camera={material.format === 'pdf' ? camera : null}
                viewportSize={material.format === 'pdf' ? viewportSize : null}
                isCameraMovingRef={material.format === 'pdf' ? cameraMovingRef : undefined}
                onCameraMoveStartSubscribe={material.format === 'pdf' ? subscribeCameraMoveStart : undefined}
                onCameraSettleSubscribe={material.format === 'pdf' ? subscribeCameraSettle : undefined}
                readMaterial={api.readMaterial}
                readPdfAsset={api.readPdfAsset}
                onReplaceMaterial={api.replaceMaterial}
                onInteract={handleReaderInteract}
                onStartMove={handleStartMoveMaterial}
                onStartResize={handleStartResizeMaterial}
                onStepWidth={handleStepWidthCb}
                onCreateAnchor={handleCreateAnchorCb}
                onFocusAnnotation={handleReaderFocusAnnotation}
                onSelectToggle={handleSelectToggle}
                onHoverAnnotation={handleHoverAnnotation}
                onStartReply={handleOpenReply}
                onSummonOne={handleSummonOne}
                onKeepAnnotation={handleKeepAnnotation}
                onDeleteAnnotation={handleDeleteAnnotation}
                onCollapse={handleCollapseMaterial}
                onGeometryChange={handleMaterialGeometryChange}
                onPanToWorldRect={panToWorldRect}
                onToolbarState={handleToolbarState}
                t={t}
              />
            )
          })}

          {annotations.map((annotation) => {
            if (
              inPlaceAnnotationIds.has(annotation.id)
              || hiddenArticleAnnotationIds.has(annotation.id)
              || inlineState.effectivelyInlinedIds.has(annotation.id)
            ) return null
            const box = annotationBoxes.get(annotation.id)
            const isFocused = focusedId === annotation.id
            const isSelected = activeSelectedSet.has(annotation.id)
            const inlinedContexts = inlinedContextsByHostId.get(annotation.id) ?? EMPTY_INLINED_CONTEXTS
            const hasInlinedFocus = inlinedContexts.some((entry) => entry.focused)
            const hasInlinedFocusOrSelect = hasInlinedFocus || inlinedContexts.some((entry) => entry.selected)
            const isDraggingOrResizing = dragOverrides.has(`ann:${annotation.id}`) || annotationResizeOverrides.has(annotation.id)
            const isComposerTarget = inlineComposer?.parent.id === annotation.id
            if (cullRect && box && !isFocused && !isSelected && !hasInlinedFocusOrSelect && !isDraggingOrResizing && !isComposerTarget && !boxIntersectsRect(box, cullRect)) {
              return null
            }
            const pos = { x: box?.x ?? annotation.layout.x, y: box?.y ?? annotation.layout.y }
            const lineageState = lineage === null
              ? 'normal'
              : lineage.nodes.has(annotation.id)
                ? 'active'
                : dimUnrelated
                  ? 'dimmed'
                  : 'normal'
            const turnBadge = createdTurnSet.has(annotation.id)
              ? 'new'
              : updatedTurnSet.has(annotation.id)
                ? 'updated'
                : null
            const inPlaceCount = annotation.anchor?.kind === 'article'
              ? (inPlaceCountByMaterial.get(annotation.anchor.materialId) ?? 0)
              : 0
            const mat = annotation.anchor ? materialsById.get(annotation.anchor.materialId) : undefined
            const isMaterialProxy = annotation.anchor?.kind === 'article' && mat?.articleAnnotationId === annotation.id
            const sourceTargetActive = Boolean(
              isMaterialProxy && mat && hoveredSourceTarget?.materialId === mat.id,
            )
            const resizeOverride = annotationResizeOverrides.get(annotation.id)
            const cardWidth = resizeOverride ? (resizeOverride.width ?? undefined) : annotation.layout.width
            const cardHeight = resizeOverride ? (resizeOverride.height ?? undefined) : annotation.layout.height
            const isResizing = Boolean(resizeOverride && !resizeOverride.settled)
            const lodCompact = !shouldRenderAnnotationBody(camera.zoom, isFocused || hasInlinedFocus, false)
            const isFront = frontAnnotationId === annotation.id || hasInlinedFocus
            return (
              <AnnotationNode
                key={annotation.id}
                annotation={annotation}
                x={pos.x}
                y={pos.y}
                width={cardWidth}
                height={cardHeight}
                measuredHeight={measuredHeights.get(annotation.id)}
                lodCompact={lodCompact}
                resizing={isResizing}
                material={mat}
                replyTargets={replyTargetsByAnnotationId.get(annotation.id) ?? EMPTY_REPLY_TARGETS}
                citingCount={inlineState.citingHostCountById.get(annotation.id) ?? 0}
                inlinedContexts={inlinedContexts}
                selected={isSelected}
                focused={isFocused}
                front={isFront}
                selecting={selecting}
                lineageState={lineageState}
                turnBadge={turnBadge}
                inPlaceCount={inPlaceCount}
                showMaterialCode={showMaterialCode}
                sourceTargetActive={sourceTargetActive}
                resolvedSourceTarget={resolvedSourceTargetsByAnnotationId.get(annotation.id) ?? null}
                busy={!ready}
                running={running}
                getReplyOptions={getReplyOptions}
                onSelectToggle={handleSelectToggle}
                onFocus={handleAnnotationFocus}
                onJumpToAnnotation={handleAnnotationJump}
                onHover={handleHoverAnnotation}
                onHoverSource={handleHoverSource}
                onStartMove={handleStartMoveAnnotation}
                onStartResize={handleStartResizeAnnotation}
                onResetSize={handleResetAnnotationSize}
                onStartReply={handleOpenReply}
                onSummonOne={handleSummonOne}
                onPresentAnnotation={handlePresentAnnotation}
                onCycleInlineHost={handleCycleInlineHost}
                onJumpToAnchor={handleJumpToAnchorCb}
                onExpandMaterial={handleExpandMaterial}
                onEdit={handleEditAnnotation}
                onSelectVersion={handleSelectAnnotationVersion}
                onKeep={handleKeepAnnotation}
                onDelete={handleDeleteAnnotation}
                onMeasureHeight={measureHeight}
                registerMeasureElement={registerCardMeasureElement}
                t={t}
              />
            )
          })}

          {inlineComposer && (
            <div
              className="rc-inline-composer"
              style={{ left: inlineComposer.x, top: inlineComposer.y }}
              onPointerDown={(e) => e.stopPropagation()}
            >
              <div className="rc-inline-composer-head">
                <strong>{`${t('reply')} → ${inlineComposer.parent.code}`}</strong>
                <button type="button" className="rc-icon-btn" aria-label={t('cancel')} onClick={() => setInlineComposer(null)}>
                  <IconCloseOutlineRegular size={14} />
                </button>
              </div>
              <textarea
                className="rc-textarea"
                rows={3}
                autoFocus
                value={inlineText}
                disabled={inlineBusy}
                placeholder={t('replyPlaceholder')}
                onChange={(e) => setInlineText(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault()
                    void submitInlineComposer()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    setInlineComposer(null)
                  }
                }}
              />
              {inlineError && (
                <p className="rc-error-text" role="alert">
                  {inlineError.kind === 'key' ? t(inlineError.key) : formatWorkbenchError(inlineError.error, 'annotationError', t)}
                </p>
              )}
              <div className="rc-popover-actions">
                <Button variant="ghost" size="sm" onClick={() => setInlineComposer(null)} disabled={inlineBusy}>
                  {t('cancel')}
                </Button>
                <Button variant="primary" size="sm" onClick={() => void submitInlineComposer()} disabled={inlineBusy}>
                  {t('save')}
                </Button>
              </div>
            </div>
          )}

          <div ref={marqueeRef} className="rc-marquee" aria-hidden="true" />

          <div ref={readerResizeGhostRef} className="rc-reader-resize-ghost" aria-hidden="true" />
        </div>
        </ZoomRegistryContext.Provider>

        <EdgesLayer
          annotations={annotations}
          annotationAnchorBoxes={annotationAnchorBoxes}
          lineageEdges={lineage?.edges ?? null}
          excludedNodeIds={inlineState.effectivelyInlinedIds}
          dimUnrelated={dimUnrelated}
          viewportWidth={viewportSize.width}
          viewportHeight={viewportSize.height}
          cameraRef={cameraRef}
          drawRef={edgesDrawRef}
        />

        <div className="rc-hud-bar">
          <div className="rc-hud-cluster rc-hud-left" onPointerDown={(e) => e.stopPropagation()}>
            {(annotations.length > 0 || materials.length > 0) && (
              <div className="rc-hud-island">
                {annotations.length > 0 && (
                  <button
                    type="button"
                    className="rc-hud-btn"
                    data-active={indexOpen || undefined}
                    aria-expanded={indexOpen}
                    aria-label={t('annotationsIndex', { count: annotations.length })}
                    onClick={() => {
                      setBackupPanelOpen(false)
                      setIndexOpen((v) => !v)
                    }}
                  >
                    <IconListPenOutlineRegular size={14} />
                    <span>{t('annotationsNav')}</span>
                    <span className="rc-hud-count">{annotations.length}</span>
                  </button>
                )}
                {annotations.length > 0 && materials.length > 0 && (
                  <span className="rc-hud-sep" aria-hidden="true" />
                )}
                {materials.length > 0 && (
                  <button
                    type="button"
                    className="rc-hud-btn"
                    data-active={backupPanelOpen || undefined}
                    aria-expanded={backupPanelOpen}
                    aria-label={t('materialsPanelTitle')}
                    onClick={() => {
                      setIndexOpen(false)
                      setBackupError(null)
                      setBackupPanelOpen((v) => !v)
                    }}
                  >
                    <IconDeliverDocRegular size={14} />
                    <span>{t('materialsNav')}</span>
                    <span className="rc-hud-count">{materials.length}</span>
                    {hasMissingMaterial && <StateDot state="error" size={6} />}
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="rc-hud-cluster rc-hud-center" onPointerDown={(e) => e.stopPropagation()}>
            <ReaderToolbar
              state={activeToolbar}
              showMaterialName={showMaterialCode}
              paperTooltip={activeToolbarPaperTooltip}
              onFocusPaper={handleFocusPaper}
              t={t}
            />
          </div>

          <div className="rc-hud-cluster rc-hud-right" onPointerDown={(e) => e.stopPropagation()}>
            <div className="rc-hud-island">
              <Tooltip label={t('selectModeHint')} shortcutKeys={['Shift']} portal>
                <button
                  type="button"
                  className="rc-hud-btn"
                  data-active={selecting || undefined}
                  aria-pressed={selectMode}
                  aria-label={t(selecting ? 'selectModeActive' : 'selectMode')}
                  onClick={() => setSelectMode((v) => !v)}
                >
                  <IconLayersOutlineRegular size={14} />
                  <span className="rc-hud-label">{t('selectMode')}</span>
                </button>
              </Tooltip>
              <span className="rc-hud-sep" aria-hidden="true" />
              <Tooltip label={t('tidyLayout')} portal>
                <button
                  type="button"
                  className="rc-hud-btn"
                  aria-label={t('tidyLayout')}
                  disabled={!ready || (materials.length === 0 && annotations.length === 0)}
                  onClick={() => void handleTidyLayout()}
                >
                  <TidyLayoutIcon />
                  <span className="rc-hud-label">{t('tidyLayout')}</span>
                </button>
              </Tooltip>
              <span className="rc-hud-sep" aria-hidden="true" />
              <Tooltip label={t('undo')} portal>
                <button
                  type="button"
                  className="rc-hud-btn rc-hud-icon-btn"
                  aria-label={t('undo')}
                  disabled={!ready || undoBusy || undoStack.length === 0}
                  onClick={() => void handleUndo()}
                >
                  <UndoIcon />
                </button>
              </Tooltip>
              <Tooltip label={t('redo')} portal>
                <button
                  type="button"
                  className="rc-hud-btn rc-hud-icon-btn"
                  aria-label={t('redo')}
                  disabled={!ready || undoBusy || redoStack.length === 0}
                  onClick={() => void handleRedo()}
                >
                  <RedoIcon />
                </button>
              </Tooltip>
            </div>
          </div>
        </div>

        <div className="rc-viewport-dock" onPointerDown={(e) => e.stopPropagation()}>
          <div className="rc-hud-island">
            <Tooltip label={t('zoomOut')} portal>
              <button type="button" className="rc-hud-btn rc-hud-icon-btn" aria-label={t('zoomOut')} onClick={() => zoomViewport(1 / 1.2)}>
                −
              </button>
            </Tooltip>
            <Tooltip label={t('resetZoom')} portal>
              <button
                ref={zoomReadoutRef}
                type="button"
                className="rc-hud-btn rc-zoom-btn"
                aria-label={t('resetZoom')}
                onClick={() => zoomViewport('reset')}
              >
                {Math.round(liveCamera.zoom * 100)}%
              </button>
            </Tooltip>
            <Tooltip label={t('zoomIn')} portal>
              <button type="button" className="rc-hud-btn rc-hud-icon-btn" aria-label={t('zoomIn')} onClick={() => zoomViewport(1.2)}>
                +
              </button>
            </Tooltip>
            <span className="rc-hud-sep" aria-hidden="true" />
            <Tooltip label={t('fitView')} portal>
              <button type="button" className="rc-hud-btn rc-hud-icon-btn" aria-label={t('fitView')} onClick={fitCanvas}>
                <IconFullscreenOutlineRegular size={14} />
              </button>
            </Tooltip>
            <FocusActiveButton
              activityStore={activityStore}
              activeSelected={activeSelected}
              focusedId={focusedId}
              annotationAnchorBoxes={focusAnchorBoxes}
              annotationBoxes={focusAnchorBoxes}
              materialBoxes={materialBoxes}
              materialGeometries={materialGeometries}
              materialsById={materialsById}
              viewportSizeRef={viewportSizeRef}
              getViewportInsets={getViewportInsets}
              panToBox={panToBox}
              focusMaterialNearest={focusMaterialNearest}
              updateCamera={updateCamera}
              t={t}
            />
          </div>
        </div>

        {indexOpen && annotations.length > 0 && (
          <AnnotationIndex
            annotations={annotations}
            materialsById={materialsById}
            selectedIds={activeSelectedSet}
            focusedId={focusedId}
            turnIds={turnAnnotationSet}
            inlinedIds={inlineState.effectivelyInlinedIds}
            inlinedHostCounts={inlineState.citingHostCountById}
            onToggleSelect={handleIndexToggleSelect}
            onSelectMany={handleIndexSelectMany}
            onDeselectMany={handleIndexDeselectMany}
            onJump={handleAnnotationJump}
            onPopOutInline={handlePopOutInline}
            onClose={handleCloseIndex}
            t={t}
          />
        )}

        {backupPanelOpen && materials.length > 0 && (
          <MaterialsBackupPanel
            materials={materials}
            materialJumpTooltips={materialJumpTooltips}
            busy={backupBusy}
            error={backupError}
            onTogglePresent={handleToggleMaterialPresent}
            onBackup={handleBackupMaterial}
            onRemoveBackup={handleRemoveBackup}
            onJump={handleJumpMaterial}
            onClose={handleCloseBackupPanel}
            t={t}
          />
        )}

        <BannerStack
          activityStore={activityStore}
          connection={connection}
          mutationError={mutationError}
          deleteToast={deleteToast}
          undoBusy={undoBusy}
          onUndo={handleUndo}
          onDismissDeleteToast={handleDismissDeleteToast}
          onRetryConnection={retry}
          onRetryInput={handleRetryInput}
          onDismissMutationError={handleDismissMutationError}
          t={t}
        />

        {isEmpty && (
          <div className="rc-empty-state">
            <h2>{t('emptyCanvasTitle')}</h2>
            <p>{t('emptyCanvasHint')}</p>
          </div>
        )}

        <div className="rc-bottom-dock">
          {showComposerHint && (
            <div className="rc-composer-hint" role="note" onPointerDown={(e) => e.stopPropagation()}>
              <span>{t('composerHint')}</span>
              <button
                type="button"
                className="rc-icon-btn"
                aria-label={t('dismiss')}
                onClick={() => {
                  writeComposerHintDismissed()
                  setComposerHintDismissed(true)
                }}
              >
                <IconCloseOutlineRegular size={14} />
              </button>
            </div>
          )}
          <SelectionBar
            selected={activeSelected}
            selecting={selecting}
            running={running}
            summonError={summonError ? formatWorkbenchError(summonError.error, 'summonError', t) : null}
            onSummon={handleSummon}
            onReplySelection={handleReplySelection}
            onClear={handleClearSelection}
            t={t}
          />
          <ActivityDrawer
            activityStore={activityStore}
            dismissedRunId={dismissedRunId}
            onDismiss={setDismissedRunId}
            onStop={handleStopActivity}
            onRetry={handleRetrySummon}
            onJumpToTarget={handleJumpToActivityTarget}
            t={t}
          />
        </div>
      </div>
    </section>
  )
}
