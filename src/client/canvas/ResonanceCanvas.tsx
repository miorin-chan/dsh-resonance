import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react'
import {
  ANNOTATION_CARD_MIN_HEIGHT, ANNOTATION_CARD_WIDTH, READER_MAX_SIZE, READER_MIN_SIZE,
  type Anchor, type Annotation, type AnnotationInput, type LiveActivity,
  type MaterialSummary, type Mutation, type WorkbenchApi, type WorkbenchSnapshot,
} from '../../lib/core/contract.js'
import {
  boxIntersectsRect, boxVisibleInViewport, clampZoom, fitBoundsCamera, focusWorldPoint,
  lineageOf, screenToWorld, zoomAtPoint, type Camera, type ViewportInsets,
} from '../../lib/core/geometry.js'
import type { Box } from '../../lib/core/layout.js'
import { formatInputError, formatWorkbenchError, type Translate } from '../format.js'
import type { WorkbenchKey } from '../labels.js'
import { Button, IconCloseOutlineRegular, IconLayersOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { AnnotationIndex } from './AnnotationIndex.js'
import { AnnotationNode } from './AnnotationNode.js'
import { canvasStyles } from './canvas-style.js'
import { EdgesLayer } from './EdgesLayer.js'
import { ReaderFrame, type ReaderFocusRequest } from './ReaderFrame.js'
import { ActivityDrawer, ModelFocusNode } from './ResonanceOverlay.js'
import { SelectionBar } from './SelectionBar.js'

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
  | { kind: 'loading'; snapshot: WorkbenchSnapshot | null }
  | { kind: 'live'; snapshot: WorkbenchSnapshot }
  | { kind: 'error'; snapshot: WorkbenchSnapshot | null; error?: unknown }

type InlineErrorState =
  | { readonly kind: 'key'; readonly key: WorkbenchKey }
  | { readonly kind: 'error'; readonly error: unknown }
  | null

type InlineComposerState =
  | { readonly kind: 'anchor'; readonly anchor: Anchor; readonly quote: string | null; readonly x: number; readonly y: number }
  | { readonly kind: 'reply'; readonly parent: Annotation; readonly x: number; readonly y: number }

type Gesture =
  | { readonly kind: 'pan'; readonly startX: number; readonly startY: number; readonly originX: number; readonly originY: number }
  | { readonly kind: 'marquee'; readonly startWX: number; readonly startWY: number; readonly currentWX: number; readonly currentWY: number }
  | { readonly kind: 'moveMaterial'; readonly id: string; readonly startX: number; readonly startY: number; readonly originX: number; readonly originY: number; readonly moved: boolean }
  | { readonly kind: 'resizeMaterial'; readonly id: string; readonly startX: number; readonly startY: number; readonly originW: number; readonly originH: number }
  | { readonly kind: 'moveAnnotation'; readonly id: string; readonly startX: number; readonly startY: number; readonly originX: number; readonly originY: number; readonly moved: boolean }

const IDLE_ACTIVITY: LiveActivity = {
  run: { kind: 'idle' },
  reasoning: '',
  focus: null,
  steps: [],
  turnCreatedIds: [],
  turnUpdatedIds: [],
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

function useWorkbenchWatch(api: WorkbenchApi) {
  const [connection, setConnection] = useState<Connection>({ kind: 'loading', snapshot: null })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const fail = (error?: unknown) => {
      if (!signal.aborted) setConnection(({ snapshot }) => ({ kind: 'error', snapshot, error }))
    }

    setConnection(({ snapshot }) => ({ kind: 'loading', snapshot }))
    void (async () => {
      try {
        for await (const snapshot of api.watch(signal)) {
          if (signal.aborted) return
          setConnection({ kind: 'live', snapshot })
        }
        fail()
      } catch (error) {
        fail(error)
      }
    })()

    return () => controller.abort()
  }, [api, attempt])

  return { connection, retry: () => setAttempt((n) => n + 1) }
}

export function ResonanceCanvas({ sessionId, api, t }: ResonanceCanvasProps) {
  const cachedView = sessionId ? sessionViewCache.get(sessionId) : undefined
  const { connection, retry } = useWorkbenchWatch(api)
  const snapshot = connection.snapshot
  const ready = connection.kind === 'live'
  const materials = snapshot?.materials ?? []
  const annotations = snapshot?.annotations ?? []
  const activity = snapshot?.activity ?? IDLE_ACTIVITY

  const materialsById = useMemo(() => new Map(materials.map((m) => [m.id, m])), [materials])
  const annotationsById = useMemo(() => new Map(annotations.map((a) => [a.id, a])), [annotations])

  const sectionRef = useRef<HTMLElement>(null)
  const [camera, setCamera] = useState<Camera>(() => cachedView?.camera ?? { x: 0, y: 0, zoom: 1 })
  const cameraRef = useRef(camera)
  cameraRef.current = camera

  const viewportRef = useRef<HTMLDivElement>(null)
  const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 })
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
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [frontMaterialId, setFrontMaterialId] = useState<string | null>(null)
  const [frontAnnotationId, setFrontAnnotationId] = useState<string | null>(null)
  const [measuredHeights, setMeasuredHeights] = useState<ReadonlyMap<string, number>>(() => new Map())

  const [dragOverrides, setDragOverrides] = useState<ReadonlyMap<string, { readonly x: number; readonly y: number; readonly settled?: boolean }>>(() => new Map())
  const [resizeOverrides, setResizeOverrides] = useState<ReadonlyMap<string, { readonly width: number; readonly height: number; readonly settled?: boolean }>>(() => new Map())
  const [marqueeRect, setMarqueeRect] = useState<{ x: number; y: number; width: number; height: number } | null>(null)
  const gestureRef = useRef<Gesture | null>(null)
  const suppressClickIdRef = useRef<string | null>(null)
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
  const [composerHintDismissed, setComposerHintDismissed] = useState(readComposerHintDismissed)
  const [mutationError, setMutationError] = useState<{ readonly error: unknown; readonly fallback: WorkbenchKey } | null>(null)
  const [summonError, setSummonError] = useState<{ readonly error: unknown } | null>(null)

  const activeSelected = useMemo(
    () => annotations.filter((a) => selectedIds.has(a.id)),
    [annotations, selectedIds],
  )
  const activeSelectedSet = useMemo(() => new Set(activeSelected.map((a) => a.id)), [activeSelected])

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
        height: size?.height ?? m.layout.height,
      })
    }
    return map
  }, [materials, dragOverrides, resizeOverrides])

  const materialsRef = useRef(materials)
  materialsRef.current = materials
  const annotationsRef = useRef(annotations)
  annotationsRef.current = annotations

  const annotationBoxes = useMemo(() => {
    const map = new Map<string, Box>()
    for (const a of annotations) {
      const pos = dragOverrides.get(`ann:${a.id}`)
      map.set(a.id, {
        x: pos?.x ?? a.layout.x,
        y: pos?.y ?? a.layout.y,
        width: ANNOTATION_CARD_WIDTH,
        height: measuredHeights.get(a.id) ?? ANNOTATION_CARD_MIN_HEIGHT,
      })
    }
    return map
  }, [annotations, dragOverrides, measuredHeights])
  const annotationBoxesRef = useRef(annotationBoxes)
  annotationBoxesRef.current = annotationBoxes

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

  const measureHeight = useCallback((id: string, height: number) => {
    setMeasuredHeights((prev) => {
      if (prev.get(id) === height) return prev
      const next = new Map(prev)
      next.set(id, height)
      return next
    })
  }, [])

  const getViewportInsets = useCallback((): ViewportInsets => {
    const el = sectionRef.current
    const composerH = el ? parseFloat(getComputedStyle(el).getPropertyValue('--dsh-composer-height')) || 0 : 0
    return { top: 68, right: 48, bottom: Math.round(composerH + 68), left: 48 }
  }, [])

  const panToBox = useCallback((box: Box) => {
    const { width, height } = viewportSizeRef.current
    if (width <= 0 || height <= 0) return
    const insets = getViewportInsets()
    setCamera((prev) => focusWorldPoint(
      box.x + box.width / 2,
      box.y + box.height / 2,
      width,
      height,
      Math.max(0.75, prev.zoom),
      insets,
    ))
  }, [getViewportInsets])

  const ensureBoxVisible = useCallback((box: Box, minZoom = 0.75) => {
    const { width, height } = viewportSizeRef.current
    if (width <= 0 || height <= 0) return
    const insets = getViewportInsets()
    const current = cameraRef.current
    if (current.zoom < minZoom || !boxVisibleInViewport(box, width, height, current, insets)) {
      setCamera(focusWorldPoint(
        box.x + box.width / 2,
        box.y + box.height / 2,
        width,
        height,
        Math.max(minZoom, current.zoom),
        insets,
      ))
    }
  }, [getViewportInsets])

  const fitCanvas = useCallback(() => {
    const { width, height } = viewportSizeRef.current
    const boxes = [...materialBoxes.values(), ...annotationBoxes.values()]
    setCamera(fitBoundsCamera(boxes, width, height, getViewportInsets()))
  }, [materialBoxes, annotationBoxes, getViewportInsets])

  useEffect(() => {
    const el = viewportRef.current
    if (!el) return
    const observer = new ResizeObserver(([entry]) => {
      setViewportSize({
        width: Math.floor(entry.contentRect.width),
        height: Math.floor(entry.contentRect.height),
      })
    })
    observer.observe(el)
    setViewportSize({ width: el.clientWidth, height: el.clientHeight })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!snapshot) return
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
        const targetBox = addedMaterial
          ? materialBoxes.get(addedMaterial.id)
          : addedUserAnnotation
            ? annotationBoxes.get(addedUserAnnotation.id)
            : undefined
        if (targetBox && !boxVisibleInViewport(targetBox, viewportSize.width, viewportSize.height, cameraRef.current, getViewportInsets())) {
          panToBox(targetBox)
        }
      }
    }

    if (didAutoFitRef.current || viewportSize.width <= 0 || viewportSize.height <= 0) return
    if (materials.length === 0 && annotations.length === 0) return
    didAutoFitRef.current = true
    const boxes = [...materialBoxes.values(), ...annotationBoxes.values()]
    const nextCam = fitBoundsCamera(boxes, viewportSize.width, viewportSize.height, getViewportInsets())
    setCamera(nextCam)
    saveSessionView(sessionId, { camera: nextCam, didAutoFit: true, dismissedRunId })
  }, [snapshot, materials, annotations, viewportSize.width, viewportSize.height, materialBoxes, annotationBoxes, getViewportInsets, panToBox, sessionId, dismissedRunId])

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
        const rect = el.getBoundingClientRect()
        setCamera((prev) => zoomAtPoint(prev, factor, event.clientX, event.clientY, rect))
        return
      }
      if (!spaceHeldRef.current) {
        if (target?.closest('[data-reader-scroll], .rc-activity-body, .rc-reply-picker ul, .rc-index-list, textarea')) {
          return
        }
        const scrollableBody = target?.closest('.rc-node-body') as HTMLElement | null
        if (scrollableBody && scrollableBody.scrollHeight > scrollableBody.clientHeight + 1) {
          return
        }
      }
      event.preventDefault()
      setCamera((prev) => ({
        ...prev,
        x: prev.x - event.deltaX,
        y: prev.y - event.deltaY,
      }))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Shift' && !isEditableTarget(event.target)) {
        setShiftHeld(true)
      } else if (event.code === 'Space' && !isSpaceInteractiveTarget(event.target)) {
        event.preventDefault()
        setSpaceHeld(true)
      } else if (event.key === 'Escape' && !isEditableTarget(event.target)) {
        setInlineComposer(null)
        setIndexOpen(false)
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
  }, [materialsById, annotationsById])

  useEffect(() => {
    const setDragOverride = (key: string, pos: { readonly x: number; readonly y: number; readonly settled?: boolean }) => {
      const next = new Map(dragOverridesRef.current)
      next.set(key, pos)
      dragOverridesRef.current = next
      setDragOverrides(next)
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

    const onPointerMove = (event: PointerEvent) => {
      const gesture = gestureRef.current
      if (!gesture) return
      const zoom = cameraRef.current.zoom

      if (gesture.kind === 'pan') {
        const dx = event.clientX - gesture.startX
        const dy = event.clientY - gesture.startY
        setCamera((prev) => ({ ...prev, x: gesture.originX + dx, y: gesture.originY + dy }))
        return
      }

      if (gesture.kind === 'marquee') {
        const rect = viewportRef.current?.getBoundingClientRect()
        if (!rect) return
        const world = screenToWorld(event.clientX, event.clientY, rect, cameraRef.current)
        gestureRef.current = { ...gesture, currentWX: world.x, currentWY: world.y }
        setMarqueeRect({
          x: Math.min(gesture.startWX, world.x),
          y: Math.min(gesture.startWY, world.y),
          width: Math.abs(world.x - gesture.startWX),
          height: Math.abs(world.y - gesture.startWY),
        })
        return
      }

      if (gesture.kind === 'moveMaterial') {
        const dx = (event.clientX - gesture.startX) / zoom
        const dy = (event.clientY - gesture.startY) / zoom
        if (!gesture.moved && Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) < 4) return
        gestureRef.current = { ...gesture, moved: true }
        setDragOverride(`mat:${gesture.id}`, { x: Math.round(gesture.originX + dx), y: Math.round(gesture.originY + dy) })
        return
      }

      if (gesture.kind === 'resizeMaterial') {
        const dw = (event.clientX - gesture.startX) / zoom
        const dh = (event.clientY - gesture.startY) / zoom
        const width = Math.round(Math.min(READER_MAX_SIZE.width, Math.max(READER_MIN_SIZE.width, gesture.originW + dw)))
        const height = Math.round(Math.min(READER_MAX_SIZE.height, Math.max(READER_MIN_SIZE.height, gesture.originH + dh)))
        const next = new Map(resizeOverridesRef.current)
        next.set(gesture.id, { width, height })
        resizeOverridesRef.current = next
        setResizeOverrides(next)
        return
      }

      if (gesture.kind === 'moveAnnotation') {
        const dx = (event.clientX - gesture.startX) / zoom
        const dy = (event.clientY - gesture.startY) / zoom
        if (!gesture.moved && Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) < 4) return
        gestureRef.current = { ...gesture, moved: true }
        setDragOverride(`ann:${gesture.id}`, { x: Math.round(gesture.originX + dx), y: Math.round(gesture.originY + dy) })
      }
    }

    const onPointerUp = () => {
      const gesture = gestureRef.current
      if (!gesture) return
      gestureRef.current = null

      if (gesture.kind === 'marquee') {
        const box = {
          x: Math.min(gesture.startWX, gesture.currentWX),
          y: Math.min(gesture.startWY, gesture.currentWY),
          width: Math.abs(gesture.currentWX - gesture.startWX),
          height: Math.abs(gesture.currentWY - gesture.startWY),
        }
        setMarqueeRect(null)
        if (box.width > 6 || box.height > 6) {
          setSelectedIds((prev) => {
            const next = new Set(prev)
            for (const ann of annotationsRef.current) {
              const annBox = annotationBoxesRef.current.get(ann.id)
              if (annBox && boxIntersectsRect(annBox, box)) next.add(ann.id)
            }
            return next
          })
        }
        return
      }

      if (gesture.kind === 'moveMaterial' && gesture.moved) {
        const key = `mat:${gesture.id}`
        const pos = dragOverridesRef.current.get(key)
        if (pos) {
          setDragOverride(key, { x: pos.x, y: pos.y, settled: true })
          void runMutationRef.current({ kind: 'moveMaterial', materialId: gesture.id, x: pos.x, y: pos.y })
            .then(() => {
              const committed = materialsRef.current.find((m) => m.id === gesture.id)
              if (!committed || (committed.layout.x === pos.x && committed.layout.y === pos.y)) {
                clearDragOverride(key)
              }
            })
            .catch(() => clearDragOverride(key))
        }
        return
      }

      if (gesture.kind === 'resizeMaterial') {
        const size = resizeOverridesRef.current.get(gesture.id)
        if (size) {
          const next = new Map(resizeOverridesRef.current)
          next.set(gesture.id, { width: size.width, height: size.height, settled: true })
          resizeOverridesRef.current = next
          setResizeOverrides(next)
          void runMutationRef.current({ kind: 'resizeMaterial', materialId: gesture.id, width: size.width, height: size.height })
            .then(() => {
              const committed = materialsRef.current.find((m) => m.id === gesture.id)
              if (!committed || (committed.layout.width === size.width && committed.layout.height === size.height)) {
                clearResizeOverride(gesture.id)
              }
            })
            .catch(() => clearResizeOverride(gesture.id))
        }
        return
      }

      if (gesture.kind === 'moveAnnotation' && gesture.moved) {
        const key = `ann:${gesture.id}`
        suppressClickIdRef.current = gesture.id
        window.clearTimeout(suppressTimerRef.current)
        suppressTimerRef.current = window.setTimeout(() => {
          if (suppressClickIdRef.current === gesture.id) suppressClickIdRef.current = null
        }, 0)
        const pos = dragOverridesRef.current.get(key)
        if (pos) {
          setDragOverride(key, { x: pos.x, y: pos.y, settled: true })
          void runMutationRef.current({ kind: 'moveAnnotation', id: gesture.id, x: pos.x, y: pos.y })
            .then(() => {
              const committed = annotationsRef.current.find((a) => a.id === gesture.id)
              if (!committed || (committed.layout.x === pos.x && committed.layout.y === pos.y)) {
                clearDragOverride(key)
              }
            })
            .catch(() => clearDragOverride(key))
        }
      }
    }

    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onPointerUp)
    return () => {
      window.clearTimeout(suppressTimerRef.current)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onPointerUp)
    }
  }, [])

  function onViewportPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button === 1 || (event.button === 0 && spaceHeld)) {
      event.preventDefault()
      gestureRef.current = {
        kind: 'pan',
        startX: event.clientX,
        startY: event.clientY,
        originX: camera.x,
        originY: camera.y,
      }
      return
    }
    if (event.button !== 0) return
    const target = event.target as HTMLElement
    if (target.closest('.rc-reader-frame, .rc-annotation-node, .rc-hud, .rc-index-panel, .rc-selection-dock, .rc-activity-drawer, .rc-composer-hint, .rc-inline-composer, .rc-banner')) {
      return
    }
    if (selecting) {
      const rect = viewportRef.current?.getBoundingClientRect()
      if (!rect) return
      const world = screenToWorld(event.clientX, event.clientY, rect, camera)
      gestureRef.current = {
        kind: 'marquee',
        startWX: world.x,
        startWY: world.y,
        currentWX: world.x,
        currentWY: world.y,
      }
      return
    }
    setFocusedId(null)
    gestureRef.current = {
      kind: 'pan',
      startX: event.clientX,
      startY: event.clientY,
      originX: camera.x,
      originY: camera.y,
    }
  }

  function handleFocusAnnotation(id: string) {
    setFocusedId(id)
    const box = annotationBoxes.get(id)
    if (box) panToBox(box)
  }

  async function handleJumpToAnchor(annotation: Annotation) {
    const anchor = annotation.anchor
    if (!anchor) return
    const material = materialsById.get(anchor.materialId)
    if (!material) return
    setFocusedId(annotation.id)
    if (material.presentation === 'collapsed') {
      await runMutation({ kind: 'present', materialId: material.id, presentation: 'expanded' }, 'presentError')
    }
    const targetBox = materialBoxes.get(material.id) ?? {
      x: material.layout.x,
      y: material.layout.y,
      width: material.layout.width,
      height: material.layout.height,
    }
    panToBox(targetBox)
    setFocusRequest({ key: focusSeqRef.current++, materialId: material.id, annotation })
  }

  function openAnchorComposer(anchor: Anchor, screenAnchor: { readonly x: number; readonly y: number }) {
    const matBox = materialBoxes.get(anchor.materialId)
    const rect = viewportRef.current?.getBoundingClientRect()
    const worldY = rect ? screenToWorld(screenAnchor.x, screenAnchor.y, rect, camera).y - 40 : (matBox?.y ?? 60)
    const x = Math.round(matBox ? matBox.x + matBox.width + 44 : 120)
    const y = Math.round(matBox ? Math.max(matBox.y, Math.min(matBox.y + matBox.height - 180, worldY)) : Math.max(60, worldY))
    const quote = anchor.kind === 'text' || anchor.kind === 'pdf-text' ? anchor.quote : null
    setInlineText('')
    setInlineError(null)
    setInlineComposer({ kind: 'anchor', anchor, quote, x, y })
    ensureBoxVisible({ x, y, width: 310, height: 220 }, 0.75)
  }

  function openReplyComposer(parent: Annotation) {
    const box = annotationBoxes.get(parent.id)
    const x = Math.round((box?.x ?? parent.layout.x) + ANNOTATION_CARD_WIDTH + 52)
    const y = Math.round(box?.y ?? parent.layout.y)
    setInlineText('')
    setInlineError(null)
    setInlineComposer({ kind: 'reply', parent, x, y })
    ensureBoxVisible({ x, y, width: 310, height: 220 }, 0.75)
  }

  async function submitInlineComposer() {
    if (!inlineComposer || inlineBusy) return
    if (inlineComposer.kind === 'reply' && !inlineText.trim()) {
      setInlineError({ kind: 'key', key: 'noTextOrAnchor' })
      return
    }
    setInlineBusy(true)
    setInlineError(null)
    try {
      const annotation: AnnotationInput = inlineComposer.kind === 'anchor'
        ? { text: inlineText.trim(), replyTo: [], anchor: inlineComposer.anchor }
        : { text: inlineText.trim(), replyTo: [inlineComposer.parent.id], anchor: null }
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

  async function handleSummon(ids: readonly string[]) {
    setSummonError(null)
    setLastSummonIds(ids)
    try {
      await api.summon(ids)
      setDismissedRunId(null)
      setSelectedIds(new Set())
      setSelectMode(false)
    } catch (error) {
      if (activeSelectedSet.size > 0) setSummonError({ error })
      else setMutationError({ error, fallback: 'summonError' })
    }
  }

  const activeFocusBoxes = useMemo(() => {
    const boxes: Box[] = []
    if (activeSelected.length > 0) {
      for (const item of activeSelected) {
        const b = annotationBoxes.get(item.id)
        if (b) boxes.push(b)
      }
      return boxes
    }
    if (focusedId) {
      const b = annotationBoxes.get(focusedId)
      if (b) return [b]
    }
    if (activity.run.kind === 'running' && activity.focus) {
      if ('materialId' in activity.focus) {
        const mat = materialsById.get(activity.focus.materialId)
        const b = mat?.presentation === 'expanded'
          ? materialBoxes.get(mat.id)
          : mat?.articleAnnotationId
            ? annotationBoxes.get(mat.articleAnnotationId)
            : undefined
        if (b) boxes.push(b)
      }
      for (const id of activity.focus.annotationIds) {
        const b = annotationBoxes.get(id)
        if (b) boxes.push(b)
      }
    }
    return boxes
  }, [activeSelected, focusedId, activity.run.kind, activity.focus, annotationBoxes, materialBoxes, materialsById])

  const focusActive = useCallback(() => {
    if (activeFocusBoxes.length === 0) return
    if (activeFocusBoxes.length === 1) {
      panToBox(activeFocusBoxes[0]!)
      return
    }
    const { width, height } = viewportSizeRef.current
    if (width <= 0 || height <= 0) return
    setCamera(fitBoundsCamera(activeFocusBoxes, width, height, getViewportInsets()))
  }, [activeFocusBoxes, panToBox, getViewportInsets])

  const createdTurnSet = useMemo(() => new Set(activity.turnCreatedIds), [activity.turnCreatedIds])
  const updatedTurnSet = useMemo(() => new Set(activity.turnUpdatedIds), [activity.turnUpdatedIds])
  const turnAnnotationSet = useMemo(
    () => new Set([...activity.turnCreatedIds, ...activity.turnUpdatedIds]),
    [activity.turnCreatedIds, activity.turnUpdatedIds],
  )
  const isEmpty = ready && materials.length === 0 && annotations.length === 0
  const activityVisible = activity.run.kind !== 'idle' && (activity.run.kind === 'running' || dismissedRunId !== activity.run.id)
  const showComposerHint = !isEmpty && ready && !composerHintDismissed && activeSelected.length === 0 && !selecting && !activityVisible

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
      <style>{canvasStyles}</style>

      <div className="rc-viewport" ref={viewportRef} onPointerDown={onViewportPointerDown}>
        <div
          className="rc-grid-backdrop"
          style={{
            backgroundPosition: `${camera.x}px ${camera.y}px`,
            backgroundSize: `${24 * camera.zoom}px ${24 * camera.zoom}px`,
          }}
        />

        <div
          className="rc-world"
          style={{
            transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})`,
            '--rc-zoom': camera.zoom,
          } as CSSProperties}
        >
          <EdgesLayer
            annotations={annotations}
            materialsById={materialsById}
            materialBoxes={materialBoxes}
            annotationBoxes={annotationBoxes}
            lineageEdges={lineage?.edges ?? null}
            dimUnrelated={dimUnrelated}
          />

          <ModelFocusNode
            activity={activity}
            materialsById={materialsById}
            materialBoxes={materialBoxes}
            annotationBoxes={annotationBoxes}
            fallbackAnnotationIds={lastSummonIds.length > 0 ? lastSummonIds : activeSelected.map((a) => a.id)}
            t={t}
          />

          {materials.map((material) => {
            if (material.presentation !== 'expanded') return null
            const box = materialBoxes.get(material.id)
            if (!box) return null
            return (
              <ReaderFrame
                key={material.id}
                material={material}
                box={box}
                annotations={annotations}
                focusedAnnotationId={focusedId}
                selectedIds={activeSelectedSet}
                lineageActiveIds={lineage?.nodes ?? null}
                focusRequest={focusRequest?.materialId === material.id ? focusRequest : null}
                dim={dimUnrelated}
                front={frontMaterialId === material.id}
                canvasZoom={camera.zoom}
                readMaterial={api.readMaterial}
                readPdfAsset={api.readPdfAsset}
                onInteract={(clearFocus) => {
                  setFrontMaterialId(material.id)
                  if (clearFocus) setFocusedId(null)
                }}
                onStartMove={(event) => {
                  gestureRef.current = {
                    kind: 'moveMaterial',
                    id: material.id,
                    startX: event.clientX,
                    startY: event.clientY,
                    originX: box.x,
                    originY: box.y,
                    moved: false,
                  }
                }}
                onStartResize={(event) => {
                  gestureRef.current = {
                    kind: 'resizeMaterial',
                    id: material.id,
                    startX: event.clientX,
                    startY: event.clientY,
                    originW: box.width,
                    originH: box.height,
                  }
                }}
                onCreateAnchor={openAnchorComposer}
                onFocusAnnotation={handleFocusAnnotation}
                onCollapse={async (id, excerpt) => {
                  await runMutation({ kind: 'present', materialId: id, presentation: 'collapsed', excerpt }, 'presentError')
                }}
                t={t}
              />
            )
          })}

          {annotations.map((annotation) => {
            const box = annotationBoxes.get(annotation.id)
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
            return (
              <AnnotationNode
                key={annotation.id}
                annotation={annotation}
                position={pos}
                allAnnotations={annotations}
                annotationsById={annotationsById}
                materialsById={materialsById}
                selected={activeSelectedSet.has(annotation.id)}
                focused={focusedId === annotation.id}
                front={frontAnnotationId === annotation.id}
                selecting={selecting}
                lineageState={lineageState}
                turnBadge={turnBadge}
                busy={!ready}
                running={activity.run.kind === 'running'}
                onSelectToggle={(id) => {
                  setFrontAnnotationId(id)
                  setSelectedIds((prev) => {
                    const next = new Set(prev)
                    if (next.has(id)) next.delete(id)
                    else next.add(id)
                    return next
                  })
                }}
                onFocus={(id) => {
                  setFrontAnnotationId(id)
                  if (suppressClickIdRef.current === id) {
                    suppressClickIdRef.current = null
                    return
                  }
                  setFocusedId(id)
                }}
                onJumpToAnnotation={(id) => {
                  setFrontAnnotationId(id)
                  handleFocusAnnotation(id)
                }}
                onHover={(id) => setHoveredId(id)}
                onStartMove={(id, event) => {
                  setFrontAnnotationId(id)
                  gestureRef.current = {
                    kind: 'moveAnnotation',
                    id,
                    startX: event.clientX,
                    startY: event.clientY,
                    originX: pos.x,
                    originY: pos.y,
                    moved: false,
                  }
                }}
                onStartReply={openReplyComposer}
                onSummonOne={(id) => { void handleSummon([id]) }}
                onJumpToAnchor={(ann) => void handleJumpToAnchor(ann)}
                onExpandMaterial={async (materialId) => {
                  await runMutation({ kind: 'present', materialId, presentation: 'expanded' }, 'presentError')
                }}
                onEdit={async (id, revision, input) => {
                  await runMutation({ kind: 'edit', id, revision, annotation: input })
                }}
                onKeep={async (id, revision) => {
                  await runMutation({ kind: 'keep', id, revision })
                }}
                onDelete={async (id, revision) => {
                  await runMutation({ kind: 'delete', id, revision })
                }}
                onMeasureHeight={measureHeight}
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
                <strong>
                  {inlineComposer.kind === 'anchor'
                    ? t(inlineComposer.anchor.kind === 'region' ? 'regionHighlight' : 'textHighlight')
                    : `${t('reply')} → ${inlineComposer.parent.code}`}
                </strong>
                <button type="button" className="rc-icon-btn" aria-label={t('cancel')} onClick={() => setInlineComposer(null)}>
                  <IconCloseOutlineRegular size={14} />
                </button>
              </div>
              {inlineComposer.kind === 'anchor' && inlineComposer.quote && (
                <blockquote className="rc-node-quote">{inlineComposer.quote}</blockquote>
              )}
              <textarea
                className="rc-textarea"
                rows={3}
                autoFocus
                value={inlineText}
                disabled={inlineBusy}
                placeholder={t(inlineComposer.kind === 'anchor' ? 'commentPlaceholder' : 'replyPlaceholder')}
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

          {marqueeRect && (
            <div
              className="rc-marquee"
              style={{
                left: marqueeRect.x,
                top: marqueeRect.y,
                width: marqueeRect.width,
                height: marqueeRect.height,
              }}
            />
          )}
        </div>

        <div className="rc-hud rc-hud-top-left" onPointerDown={(e) => e.stopPropagation()}>
          {annotations.length > 0 && (
            <button
              type="button"
              className="rc-hud-btn"
              data-active={indexOpen || undefined}
              aria-expanded={indexOpen}
              onClick={() => setIndexOpen((v) => !v)}
            >
              {t('annotationsIndex', { count: annotations.length })}
            </button>
          )}
          {materials.length > 0 && (
            <div className="rc-material-pills">
              {materials.map((m: MaterialSummary) => {
                const targetBox = m.presentation === 'expanded'
                  ? materialBoxes.get(m.id)
                  : m.articleAnnotationId ? annotationBoxes.get(m.articleAnnotationId) : undefined
                return (
                  <button
                    key={m.id}
                    type="button"
                    className="rc-material-pill"
                    data-collapsed={m.presentation === 'collapsed' || undefined}
                    onClick={() => { if (targetBox) panToBox(targetBox) }}
                    title={m.name}
                  >
                    <span className="rc-code-pill">{m.code}</span>
                    <span>{m.name}</span>
                  </button>
                )
              })}
            </div>
          )}
        </div>

        <div className="rc-hud rc-hud-top-right" onPointerDown={(e) => e.stopPropagation()}>
          <Tooltip label={t('selectModeHint')} shortcutKeys={['Shift']} portal>
            <button
              type="button"
              className="rc-hud-btn"
              data-active={selecting || undefined}
              aria-pressed={selectMode}
              onClick={() => setSelectMode((v) => !v)}
            >
              <IconLayersOutlineRegular size={14} />
              <span>{t(selecting ? 'selectModeActive' : 'selectMode')}</span>
            </button>
          </Tooltip>
          <div className="rc-hud-group">
            <button
              type="button"
              className="rc-hud-btn"
              aria-label={t('zoomOut')}
              onClick={() => {
                const rect = viewportRef.current?.getBoundingClientRect()
                if (!rect) return
                setCamera((c) => zoomAtPoint(c, 1 / 1.2, rect.left + rect.width / 2, rect.top + rect.height / 2, rect))
              }}
            >
              −
            </button>
            <button
              type="button"
              className="rc-hud-btn rc-zoom-btn"
              aria-label={t('resetZoom')}
              onClick={() => {
                const rect = viewportRef.current?.getBoundingClientRect()
                setCamera((c) => (rect
                  ? zoomAtPoint(c, 1 / c.zoom, rect.left + rect.width / 2, rect.top + rect.height / 2, rect)
                  : { ...c, zoom: clampZoom(1) }))
              }}
            >
              {Math.round(camera.zoom * 100)}%
            </button>
            <button
              type="button"
              className="rc-hud-btn"
              aria-label={t('zoomIn')}
              onClick={() => {
                const rect = viewportRef.current?.getBoundingClientRect()
                if (!rect) return
                setCamera((c) => zoomAtPoint(c, 1.2, rect.left + rect.width / 2, rect.top + rect.height / 2, rect))
              }}
            >
              +
            </button>
            <button type="button" className="rc-hud-btn" onClick={fitCanvas}>
              {t('fitView')}
            </button>
            {activeFocusBoxes.length > 0 && (
              <button type="button" className="rc-hud-btn" onClick={focusActive}>
                {t('focusActive')}
              </button>
            )}
          </div>
        </div>

        {indexOpen && annotations.length > 0 && (
          <AnnotationIndex
            annotations={annotations}
            materialsById={materialsById}
            selectedIds={activeSelectedSet}
            focusedId={focusedId}
            turnIds={turnAnnotationSet}
            onToggleSelect={(id) => {
              setSelectedIds((prev) => {
                const next = new Set(prev)
                if (next.has(id)) next.delete(id)
                else next.add(id)
                return next
              })
            }}
            onSelectMany={(ids) => {
              setSelectedIds((prev) => {
                const next = new Set(prev)
                for (const id of ids) next.add(id)
                return next
              })
            }}
            onDeselectMany={(ids) => {
              setSelectedIds((prev) => {
                const next = new Set(prev)
                for (const id of ids) next.delete(id)
                return next
              })
            }}
            onJump={(id) => {
              setFrontAnnotationId(id)
              handleFocusAnnotation(id)
            }}
            onClose={() => setIndexOpen(false)}
            t={t}
          />
        )}

        {(connection.kind !== 'live' || snapshot?.inputError || mutationError) && (
          <div className="rc-banner-stack">
            {connection.kind !== 'live' && (
              <div className="rc-banner rc-banner-top" role={connection.kind === 'error' ? 'alert' : 'status'}>
                {connection.kind === 'loading' ? (
                  <span>{t('loading')}</span>
                ) : (
                  <>
                    <span className="rc-error-text">
                      {connection.error !== undefined ? formatWorkbenchError(connection.error, 'watchError', t) : t('watchError')}
                    </span>
                    <Button variant="outline" size="sm" onClick={retry}>{t('retry')}</Button>
                  </>
                )}
              </div>
            )}

            {(snapshot?.inputError || mutationError) && (
              <div className="rc-banner rc-banner-error" role="alert">
                <span className="rc-error-text">
                  {snapshot?.inputError
                    ? formatInputError(snapshot.inputError, t)
                    : mutationError
                      ? formatWorkbenchError(mutationError.error, mutationError.fallback, t)
                      : ''}
                </span>
                {snapshot?.inputError ? (
                  <Button variant="outline" size="sm" onClick={() => void runMutation({ kind: 'retryInput' })}>
                    {t('retry')}
                  </Button>
                ) : (
                  <button type="button" className="rc-icon-btn" aria-label={t('dismiss')} onClick={() => setMutationError(null)}>
                    <IconCloseOutlineRegular size={14} />
                  </button>
                )}
              </div>
            )}
          </div>
        )}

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
            running={activity.run.kind === 'running'}
            summonError={summonError ? formatWorkbenchError(summonError.error, 'summonError', t) : null}
            onSummon={handleSummon}
            onReplySelection={async (ids, text) => {
              await runMutation({ kind: 'add', annotation: { text, replyTo: ids, anchor: null } })
            }}
            onClear={() => {
              setSelectedIds(new Set())
              setSelectMode(false)
              setSummonError(null)
            }}
            t={t}
          />
          <ActivityDrawer
            activity={activity}
            dismissedRunId={dismissedRunId}
            onDismiss={(id) => setDismissedRunId(id)}
            onStop={async () => {
              try {
                await api.stop()
              } catch (error) {
                setMutationError({ error, fallback: 'stopError' })
              }
            }}
            onRetry={lastSummonIds.length > 0 ? () => handleSummon(lastSummonIds) : undefined}
            onJumpToTarget={(target) => {
              if (target.annotationId) {
                handleFocusAnnotation(target.annotationId)
                return
              }
              if (!target.materialId) return
              const material = materialsById.get(target.materialId)
              if (!material) return
              if (material.presentation === 'expanded') {
                const mBox = materialBoxes.get(material.id)
                if (mBox) panToBox(mBox)
                setFrontMaterialId(material.id)
                if (target.page !== undefined) {
                  setFocusRequest({ key: focusSeqRef.current++, materialId: material.id, page: target.page })
                }
              } else if (material.articleAnnotationId) {
                handleFocusAnnotation(material.articleAnnotationId)
              }
            }}
            t={t}
          />
        </div>
      </div>
    </section>
  )
}
