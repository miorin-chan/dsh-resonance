import type { Anchor, Annotation } from './contract.js'
import type { Box } from './layout.js'

export interface Camera {
  readonly x: number
  readonly y: number
  readonly zoom: number
}

export interface Point {
  readonly x: number
  readonly y: number
}

export interface ViewportInsets {
  readonly top?: number
  readonly right?: number
  readonly bottom?: number
  readonly left?: number
}

function resolveInsets(padding: number | ViewportInsets): Required<ViewportInsets> {
  if (typeof padding === 'number') {
    return { top: padding, right: padding, bottom: padding, left: padding }
  }
  return {
    top: padding.top ?? 64,
    right: padding.right ?? 64,
    bottom: padding.bottom ?? 64,
    left: padding.left ?? 64,
  }
}

export const ZOOM_MIN = 0.1
export const ZOOM_MAX = 2.5
export const PDF_BITMAP_MIN_SCREEN_WIDTH = 280
export const PDF_TEXT_LAYER_MIN_SCREEN_WIDTH = 300
export const PDF_MAX_CANVAS_AXIS = 8192
export const PDF_MAX_CANVAS_PIXELS = 16 * 1024 * 1024
export const PDF_PROGRESSIVE_PASS_MIN_PIXELS = 4_500_000
export const ANNOTATION_LOD_MIN_ZOOM = 0.34

export function shouldRenderAnnotationBody(zoom: number, focused: boolean, editing: boolean): boolean {
  return focused || editing || !Number.isFinite(zoom) || zoom >= ANNOTATION_LOD_MIN_ZOOM
}

export function effectivePdfRenderZoom(cameraZoom: number): number {
  if (!Number.isFinite(cameraZoom) || cameraZoom <= 0) return 1
  const clamped = Math.min(ZOOM_MAX, Math.max(0.25, cameraZoom))
  return Math.round(clamped * 1000) / 1000
}

export function snapToDevicePixel(value: number, devicePixelRatio = 1): number {
  if (!Number.isFinite(value)) return 0
  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1
  return Math.round(value * dpr) / dpr
}

export function computePdfCanvasDimensions(
  viewportWidth: number,
  viewportHeight: number,
  devicePixelRatio: number,
  renderZoom: number,
  maxAxis = PDF_MAX_CANVAS_AXIS,
  maxPixels = PDF_MAX_CANVAS_PIXELS,
): { readonly width: number; readonly height: number } {
  const safeW = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1
  const safeH = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 1
  const safeDpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1
  const safeZoom = Number.isFinite(renderZoom) && renderZoom > 0 ? renderZoom : 1
  const targetScale = Math.max(1, safeDpr) * Math.max(0.25, safeZoom)
  const dpr = Math.min(
    targetScale,
    maxAxis / safeW,
    maxAxis / safeH,
    Math.sqrt(maxPixels / (safeW * safeH)),
  )
  let width = Math.max(1, Math.round(safeW * dpr))
  let height = Math.max(1, Math.round(safeH * dpr))
  if (width > maxAxis) width = Math.max(1, Math.floor(safeW * dpr))
  if (height > maxAxis) height = Math.max(1, Math.floor(safeH * dpr))
  if (width * height > maxPixels) {
    width = Math.max(1, Math.floor(safeW * dpr))
    height = Math.max(1, Math.floor(safeH * dpr))
  }
  return { width, height }
}

/** Return half-resolution preview dimensions when a full PDF render exceeds the pixel threshold. */
export function computePdfProgressivePreviewDimensions(
  targetWidth: number,
  targetHeight: number,
  minPixels = PDF_PROGRESSIVE_PASS_MIN_PIXELS,
): { readonly width: number; readonly height: number } | null {
  if (!Number.isFinite(targetWidth) || !Number.isFinite(targetHeight) || targetWidth <= 0 || targetHeight <= 0) {
    return null
  }
  if (targetWidth * targetHeight < minPixels) return null
  return {
    width: Math.max(1, Math.floor(targetWidth * 0.5)),
    height: Math.max(1, Math.floor(targetHeight * 0.5)),
  }
}

export function computePdfPageVisibility(
  slot: PdfPageSlot,
  readerX: number,
  readerY: number,
  headerHeight: number,
  enterWorld: Box,
  keepWorld: Box,
): { readonly inEnter: boolean; readonly inKeep: boolean; readonly centerDistSq: number } {
  const box: Box = {
    x: readerX + slot.x,
    y: readerY + headerHeight + slot.surfaceY,
    width: slot.width,
    height: slot.height,
  }
  const cx = box.x + box.width / 2
  const cy = box.y + box.height / 2
  const ecx = enterWorld.x + enterWorld.width / 2
  const ecy = enterWorld.y + enterWorld.height / 2
  const dx = cx - ecx
  const dy = cy - ecy
  return {
    inEnter: boxIntersectsRect(box, enterWorld),
    inKeep: boxIntersectsRect(box, keepWorld),
    centerDistSq: dx * dx + dy * dy,
  }
}

export function shouldRenderPdfTextLayer(renderZoom: number, hasSearchQuery: boolean): boolean {
  return renderZoom >= 0.5 || hasSearchQuery
}

export function shouldRenderPdfBitmap(pageScreenWidth: number, hasSearchQuery: boolean): boolean {
  return hasSearchQuery || (Number.isFinite(pageScreenWidth) && pageScreenWidth >= PDF_BITMAP_MIN_SCREEN_WIDTH)
}

export function shouldMountPdfTextLayer(
  pageScreenWidth: number,
  isActivePage: boolean,
  hasSearchQuery: boolean,
): boolean {
  return hasSearchQuery || (
    isActivePage
    && Number.isFinite(pageScreenWidth)
    && pageScreenWidth >= PDF_TEXT_LAYER_MIN_SCREEN_WIDTH
  )
}

export function gridStepForZoom(zoom: number): number {
  let step = 24 * (Number.isFinite(zoom) && zoom > 0 ? zoom : 1)
  while (step < 16) step *= 2
  while (step > 48) step /= 2
  return Math.round(step * 10) / 10
}

export interface PdfPageSlot {
  readonly page: number
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly surfaceY: number
  readonly scale: number
}

export type MaterialAnchorGeometry =
  | {
      readonly kind: 'pdf'
      readonly headerHeight: number
      readonly pages: ReadonlyMap<number, { readonly x: number; readonly y: number; readonly width: number; readonly height: number }>
    }
  | {
      readonly kind: 'image'
      readonly headerHeight: number
      readonly surface: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
    }
  | {
      readonly kind: 'text'
      readonly headerHeight: number
      readonly surface: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
      readonly textLength: number
      readonly markBoxes?: ReadonlyMap<string, { readonly x: number; readonly y: number; readonly width: number; readonly height: number }>
    }

const MAX_PDF_AXIS = 8192

export function computePdfPageLayout(
  pageSizes: readonly { readonly width: number; readonly height: number }[],
  contentWidth: number,
  options?: {
    readonly padX?: number
    readonly padTop?: number
    readonly padBottom?: number
    readonly gap?: number
    readonly labelHeight?: number
    readonly labelGap?: number
  },
): { readonly pages: readonly PdfPageSlot[]; readonly totalHeight: number } {
  const padX = options?.padX ?? 14
  const padTop = options?.padTop ?? 12
  const padBottom = options?.padBottom ?? 20
  const gap = options?.gap ?? 14
  const labelHeight = options?.labelHeight ?? 18
  const labelGap = options?.labelGap ?? 4
  const pages: PdfPageSlot[] = []
  let cursorY = padTop

  for (let i = 0; i < pageSizes.length; i++) {
    const base = pageSizes[i]!
    const fitScale = Math.max(0.3, (contentWidth - padX * 2) / Math.max(1, base.width))
    const scale = Math.min(2.5, fitScale, MAX_PDF_AXIS / Math.max(1, base.height))
    const width = Math.max(1, Math.round(base.width * scale))
    const height = Math.max(1, Math.round(base.height * scale))
    const x = Math.max(padX, Math.round((contentWidth - width) / 2))
    const surfaceY = cursorY + labelHeight + labelGap
    pages.push({ page: i + 1, x, y: cursorY, width, height, surfaceY, scale })
    cursorY = surfaceY + height + gap
  }

  const totalHeight = pages.length > 0 ? cursorY - gap + padBottom : padTop + padBottom
  return { pages, totalHeight }
}

export function anchorWorldRect(
  anchor: Exclude<Anchor, { kind: 'article' }>,
  materialBox: Box,
  geometry?: MaterialAnchorGeometry,
  annotationId?: string,
): Box {
  const fallback: Box = {
    x: materialBox.x + 24,
    y: materialBox.y + 80,
    width: Math.max(40, materialBox.width - 48),
    height: 24,
  }
  if (!geometry) return fallback

  const bodyTop = materialBox.y + geometry.headerHeight
  if (anchor.kind === 'pdf-text') {
    if (geometry.kind !== 'pdf') return fallback
    const pageBox = geometry.pages.get(anchor.page)
    if (!pageBox || anchor.rects.length === 0) return fallback
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const r of anchor.rects) {
      minX = Math.min(minX, r.x)
      minY = Math.min(minY, r.y)
      maxX = Math.max(maxX, r.x + r.width)
      maxY = Math.max(maxY, r.y + r.height)
    }
    return {
      x: materialBox.x + pageBox.x + minX * pageBox.width,
      y: bodyTop + pageBox.y + minY * pageBox.height,
      width: Math.max(8, (maxX - minX) * pageBox.width),
      height: Math.max(8, (maxY - minY) * pageBox.height),
    }
  }

  if (anchor.kind === 'region') {
    const surface = geometry.kind === 'pdf'
      ? geometry.pages.get(anchor.page)
      : geometry.kind === 'image'
        ? geometry.surface
        : undefined
    if (!surface) return fallback
    return {
      x: materialBox.x + surface.x + anchor.rect.x * surface.width,
      y: bodyTop + surface.y + anchor.rect.y * surface.height,
      width: Math.max(8, anchor.rect.width * surface.width),
      height: Math.max(8, anchor.rect.height * surface.height),
    }
  }

  if (geometry.kind !== 'text') return fallback
  const exact = annotationId ? geometry.markBoxes?.get(annotationId) : undefined
  if (exact) {
    return {
      x: materialBox.x + exact.x,
      y: bodyTop + exact.y,
      width: Math.max(8, exact.width),
      height: Math.max(8, exact.height),
    }
  }
  const len = Math.max(1, geometry.textLength)
  const ratio = Math.min(1, Math.max(0, anchor.start / len))
  const spanRatio = Math.min(0.25, Math.max(0.02, (anchor.end - anchor.start) / len))
  return {
    x: materialBox.x + geometry.surface.x,
    y: bodyTop + geometry.surface.y + ratio * geometry.surface.height,
    width: Math.max(40, geometry.surface.width),
    height: Math.max(20, spanRatio * geometry.surface.height),
  }
}

export function visibleWorldRect(
  viewportWidth: number,
  viewportHeight: number,
  camera: Camera,
  padScreen = 0,
): Box {
  const min = screenToWorld(-padScreen, -padScreen, { left: 0, top: 0 }, camera)
  const max = screenToWorld(viewportWidth + padScreen, viewportHeight + padScreen, { left: 0, top: 0 }, camera)
  return {
    x: min.x,
    y: min.y,
    width: Math.max(1, max.x - min.x),
    height: Math.max(1, max.y - min.y),
  }
}

export function focusTopReadableCamera(
  box: Box,
  viewportWidth: number,
  viewportHeight: number,
  insets?: ViewportInsets,
  preferredZoom = 1,
): Camera {
  if (viewportWidth <= 0 || viewportHeight <= 0) return { x: 0, y: 0, zoom: 1 }
  const left = insets?.left ?? 0
  const right = insets?.right ?? 0
  const top = insets?.top ?? 0
  const bottom = insets?.bottom ?? 0
  const availW = Math.max(80, viewportWidth - left - right)
  const availH = Math.max(80, viewportHeight - top - bottom)
  const zoom = clampZoom(Math.min(preferredZoom, availW / Math.max(1, box.width + 64)))
  if (box.height * zoom <= availH) {
    return focusWorldPoint(box.x + box.width / 2, box.y + box.height / 2, viewportWidth, viewportHeight, zoom, insets)
  }
  const screenCenterX = left + availW / 2
  return {
    x: Math.round(screenCenterX - (box.x + box.width / 2) * zoom),
    y: Math.round(top + 20 - box.y * zoom),
    zoom,
  }
}

/**
 * Pan onto a material while preserving the nearest vertical reading position within its bounds.
 */
export function focusNearestMaterialCamera(
  box: Box,
  viewportWidth: number,
  viewportHeight: number,
  currentCamera: Camera,
  insets?: ViewportInsets,
  preferredWorldY?: number,
): Camera {
  if (viewportWidth <= 0 || viewportHeight <= 0) return { x: 0, y: 0, zoom: 1 }
  const left = insets?.left ?? 0
  const right = insets?.right ?? 0
  const top = insets?.top ?? 0
  const bottom = insets?.bottom ?? 0
  const availW = Math.max(80, viewportWidth - left - right)
  const availH = Math.max(80, viewportHeight - top - bottom)
  const fitWidthZoom = availW / Math.max(1, box.width + 64)
  const readableZoom = clampZoom(Math.min(1, fitWidthZoom))
  const currentZoom = currentCamera.zoom > 0 ? currentCamera.zoom : 1
  const zoom = box.height * readableZoom <= availH
    ? readableZoom
    : clampZoom(Math.min(Math.max(currentZoom, readableZoom), Math.max(readableZoom, fitWidthZoom)))
  const centerX = box.x + box.width / 2
  if (box.height * zoom <= availH) {
    return focusWorldPoint(centerX, box.y + box.height / 2, viewportWidth, viewportHeight, zoom, insets)
  }
  const currentCenterWorldY = (top + availH / 2 - currentCamera.y) / currentZoom
  const desiredWorldY = preferredWorldY ?? currentCenterWorldY
  const padY = Math.min(20, availH / 4)
  const topWorld = box.y + (availH / 2 - padY) / zoom
  const bottomWorld = box.y + box.height - (availH / 2 - padY) / zoom
  const minWorldY = Math.min(topWorld, bottomWorld)
  const maxWorldY = Math.max(topWorld, bottomWorld)
  const targetWorldY = Math.max(minWorldY, Math.min(maxWorldY, desiredWorldY))
  return focusWorldPoint(centerX, targetWorldY, viewportWidth, viewportHeight, zoom, insets)
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom))
}

export function screenToWorld(
  clientX: number,
  clientY: number,
  rect: { readonly left: number; readonly top: number },
  camera: Camera,
): Point {
  return {
    x: (clientX - rect.left - camera.x) / camera.zoom,
    y: (clientY - rect.top - camera.y) / camera.zoom,
  }
}

export function zoomAtPoint(
  camera: Camera,
  factor: number,
  clientX: number,
  clientY: number,
  rect: { readonly left: number; readonly top: number },
): Camera {
  const nextZoom = clampZoom(camera.zoom * factor)
  const localX = clientX - rect.left
  const localY = clientY - rect.top
  const worldX = (localX - camera.x) / camera.zoom
  const worldY = (localY - camera.y) / camera.zoom
  return {
    x: localX - worldX * nextZoom,
    y: localY - worldY * nextZoom,
    zoom: nextZoom,
  }
}

export function fitBoundsCamera(
  boxes: readonly Box[],
  viewportWidth: number,
  viewportHeight: number,
  padding: number | ViewportInsets = 64,
): Camera {
  if (boxes.length === 0 || viewportWidth <= 0 || viewportHeight <= 0) {
    return { x: 0, y: 0, zoom: 1 }
  }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const box of boxes) {
    minX = Math.min(minX, box.x)
    minY = Math.min(minY, box.y)
    maxX = Math.max(maxX, box.x + box.width)
    maxY = Math.max(maxY, box.y + box.height)
  }
  const insets = resolveInsets(padding)
  const contentW = Math.max(1, maxX - minX)
  const contentH = Math.max(1, maxY - minY)
  const availW = Math.max(80, viewportWidth - insets.left - insets.right)
  const availH = Math.max(80, viewportHeight - insets.top - insets.bottom)
  const zoom = Math.min(1.05, clampZoom(Math.min(availW / contentW, availH / contentH)))
  const centerX = minX + contentW / 2
  const centerY = minY + contentH / 2
  const screenCenterX = insets.left + availW / 2
  const screenCenterY = insets.top + availH / 2
  return {
    x: Math.round(screenCenterX - centerX * zoom),
    y: Math.round(screenCenterY - centerY * zoom),
    zoom,
  }
}

export function focusWorldPoint(
  worldX: number,
  worldY: number,
  viewportWidth: number,
  viewportHeight: number,
  zoom: number,
  insets?: ViewportInsets,
): Camera {
  const nextZoom = clampZoom(zoom)
  const left = insets?.left ?? 0
  const right = insets?.right ?? 0
  const top = insets?.top ?? 0
  const bottom = insets?.bottom ?? 0
  const screenCenterX = insets ? left + Math.max(80, viewportWidth - left - right) / 2 : viewportWidth / 2
  const screenCenterY = insets ? top + Math.max(80, viewportHeight - top - bottom) / 2 : viewportHeight / 2
  return {
    x: Math.round(screenCenterX - worldX * nextZoom),
    y: Math.round(screenCenterY - worldY * nextZoom),
    zoom: nextZoom,
  }
}

export function boxVisibleInViewport(
  box: Box,
  viewportWidth: number,
  viewportHeight: number,
  camera: Camera,
  insets?: ViewportInsets,
): boolean {
  if (viewportWidth <= 0 || viewportHeight <= 0) return true
  const left = insets?.left ?? 0
  const right = insets?.right ?? 0
  const top = insets?.top ?? 0
  const bottom = insets?.bottom ?? 0
  const visibleLeft = Math.min(viewportWidth, Math.max(0, left))
  const visibleTop = Math.min(viewportHeight, Math.max(0, top))
  const visibleRight = Math.max(visibleLeft + 1, viewportWidth - right)
  const visibleBottom = Math.max(visibleTop + 1, viewportHeight - bottom)
  const worldMin = screenToWorld(visibleLeft, visibleTop, { left: 0, top: 0 }, camera)
  const worldMax = screenToWorld(visibleRight, visibleBottom, { left: 0, top: 0 }, camera)
  return boxIntersectsRect(box, {
    x: worldMin.x,
    y: worldMin.y,
    width: Math.max(1, worldMax.x - worldMin.x),
    height: Math.max(1, worldMax.y - worldMin.y),
  })
}

export interface CubicEdgeGeometry {
  readonly from: Point
  readonly c1: Point
  readonly c2: Point
  readonly to: Point
  readonly bounds: Box
  readonly d: string
}

export function cubicEdgeGeometry(source: Box, target: Box): CubicEdgeGeometry {
  const sx = source.x + source.width / 2
  const sy = source.y + source.height / 2
  const tx = target.x + target.width / 2
  const ty = target.y + target.height / 2
  const dx = tx - sx
  const dy = ty - sy

  let from: Point
  let to: Point
  let c1: Point
  let c2: Point

  if (Math.abs(dx) >= Math.abs(dy) * 0.65) {
    if (dx >= 0) {
      from = { x: source.x + source.width, y: sy }
      to = { x: target.x, y: ty }
      const offset = Math.max(48, Math.abs(to.x - from.x) * 0.45)
      c1 = { x: from.x + offset, y: from.y }
      c2 = { x: to.x - offset, y: to.y }
    } else {
      from = { x: source.x, y: sy }
      to = { x: target.x + target.width, y: ty }
      const offset = Math.max(48, Math.abs(to.x - from.x) * 0.45)
      c1 = { x: from.x - offset, y: from.y }
      c2 = { x: to.x + offset, y: to.y }
    }
  } else if (dy >= 0) {
    from = { x: sx, y: source.y + source.height }
    to = { x: tx, y: target.y }
    const offset = Math.max(44, Math.abs(to.y - from.y) * 0.45)
    c1 = { x: from.x, y: from.y + offset }
    c2 = { x: to.x, y: to.y - offset }
  } else {
    from = { x: sx, y: source.y }
    to = { x: tx, y: target.y + target.height }
    const offset = Math.max(44, Math.abs(to.y - from.y) * 0.45)
    c1 = { x: from.x, y: from.y - offset }
    c2 = { x: to.x, y: to.y + offset }
  }

  const minX = Math.min(from.x, c1.x, c2.x, to.x) - 12
  const minY = Math.min(from.y, c1.y, c2.y, to.y) - 12
  const maxX = Math.max(from.x, c1.x, c2.x, to.x) + 12
  const maxY = Math.max(from.y, c1.y, c2.y, to.y) + 12
  const bounds: Box = {
    x: minX,
    y: minY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY),
  }
  const d = `M ${from.x.toFixed(1)} ${from.y.toFixed(1)} C ${c1.x.toFixed(1)} ${c1.y.toFixed(1)}, ${c2.x.toFixed(1)} ${c2.y.toFixed(1)}, ${to.x.toFixed(1)} ${to.y.toFixed(1)}`
  return { from, c1, c2, to, bounds, d }
}

export function cubicEdgePath(
  source: Box,
  target: Box,
): { readonly d: string; readonly from: Point; readonly to: Point } {
  const { d, from, to } = cubicEdgeGeometry(source, target)
  return { d, from, to }
}

export interface ReplyEdgeItem {
  readonly key: string
  readonly kind: 'reply'
  readonly geometry: CubicEdgeGeometry
  readonly state: 'active' | 'dimmed' | 'normal'
}

export function buildReplyEdges(
  annotations: readonly Annotation[],
  annotationAnchorBoxes: Pick<ReadonlyMap<string, Box>, 'get'>,
  lineageEdges: ReadonlySet<string> | null,
  dimUnrelated = true,
  visibleWorld?: Box | null,
  excludedNodeIds?: ReadonlySet<string>,
): readonly ReplyEdgeItem[] {
  const inactive: ReplyEdgeItem[] = []
  const active: ReplyEdgeItem[] = []

  for (const annotation of annotations) {
    if (excludedNodeIds?.has(annotation.id)) continue
    const targetBox = annotationAnchorBoxes.get(annotation.id)
    if (!targetBox) continue
    for (const parentId of annotation.replyTo) {
      if (excludedNodeIds?.has(parentId)) continue
      const parentBox = annotationAnchorBoxes.get(parentId)
      if (!parentBox || parentBox === targetBox) continue
      const geometry = cubicEdgeGeometry(parentBox, targetBox)
      if (visibleWorld && !boxIntersectsRect(geometry.bounds, visibleWorld)) continue
      const key = `reply:${parentId}->${annotation.id}`
      const state: ReplyEdgeItem['state'] = !lineageEdges
        ? 'normal'
        : lineageEdges.has(key)
          ? 'active'
          : dimUnrelated
            ? 'dimmed'
            : 'normal'
      const item: ReplyEdgeItem = { key, kind: 'reply', geometry, state }
      if (state === 'active') active.push(item)
      else inactive.push(item)
    }
  }

  return lineageEdges ? [...inactive, ...active] : inactive
}

export function boxIntersectsRect(
  box: Box,
  rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
): boolean {
  return (
    box.x <= rect.x + rect.width &&
    box.x + box.width >= rect.x &&
    box.y <= rect.y + rect.height &&
    box.y + box.height >= rect.y
  )
}

export function lineageOf(
  focusId: string,
  annotations: readonly Annotation[],
): {
  readonly nodes: ReadonlySet<string>
  readonly materialIds: ReadonlySet<string>
  readonly edges: ReadonlySet<string>
} {
  const byId = new Map(annotations.map((item) => [item.id, item]))
  const children = new Map<string, Annotation[]>()
  for (const item of annotations) {
    for (const parentId of item.replyTo) {
      let list = children.get(parentId)
      if (!list) children.set(parentId, list = [])
      list.push(item)
    }
  }

  const nodes = new Set<string>()
  const materialIds = new Set<string>()
  const edges = new Set<string>()
  if (!byId.has(focusId)) return { nodes, materialIds, edges }

  const upQueue = [focusId]
  const upVisited = new Set<string>()
  while (upQueue.length > 0) {
    const id = upQueue.shift()!
    if (upVisited.has(id)) continue
    upVisited.add(id)
    nodes.add(id)
    const item = byId.get(id)
    if (!item) continue
    for (const parentId of item.replyTo) {
      if (!byId.has(parentId)) continue
      edges.add(`reply:${parentId}->${id}`)
      upQueue.push(parentId)
    }
  }

  const downQueue = [focusId]
  const downVisited = new Set<string>()
  while (downQueue.length > 0) {
    const id = downQueue.shift()!
    if (downVisited.has(id)) continue
    downVisited.add(id)
    nodes.add(id)
    for (const child of children.get(id) ?? []) {
      edges.add(`reply:${id}->${child.id}`)
      downQueue.push(child.id)
    }
  }

  for (const id of nodes) {
    const item = byId.get(id)
    if (!item?.anchor) continue
    materialIds.add(item.anchor.materialId)
  }

  return { nodes, materialIds, edges }
}

export function descendantIdsOf(rootId: string, annotations: readonly Annotation[]): ReadonlySet<string> {
  const children = new Map<string, string[]>()
  for (const item of annotations) {
    for (const parentId of item.replyTo) {
      let list = children.get(parentId)
      if (!list) children.set(parentId, list = [])
      list.push(item.id)
    }
  }
  const result = new Set<string>()
  const queue = [...(children.get(rootId) ?? [])]
  while (queue.length > 0) {
    const id = queue.shift()!
    if (id === rootId || result.has(id)) continue
    result.add(id)
    for (const child of children.get(id) ?? []) queue.push(child)
  }
  return result
}

/**
 * Find the closest upstream positioned mark on `materialId` along `replyTo` paths ending at `sourceAnnotationId`.
 */
export function findUpstreamMaterialAnchorAnnotation(
  sourceAnnotationId: string,
  materialId: string,
  annotations: readonly Annotation[],
  options?: {
    readonly byId?: ReadonlyMap<string, Annotation>
    readonly anchorCenterY?: (annotation: Annotation) => number | undefined
    readonly referenceY?: number
  },
): Annotation | null {
  let byId = options?.byId
  if (!byId) {
    const map = new Map<string, Annotation>()
    for (const item of annotations) map.set(item.id, item)
    byId = map
  }
  const source = byId.get(sourceAnnotationId)
  if (!source) return null

  const visited = new Set<string>([sourceAnnotationId])
  let frontier: string[] = [...source.replyTo]
  const candidates: Annotation[] = []

  while (frontier.length > 0 && candidates.length === 0) {
    const nextFrontier: string[] = []
    for (const id of frontier) {
      if (visited.has(id)) continue
      visited.add(id)
      const item = byId.get(id)
      if (!item) continue
      if (item.anchor && item.anchor.materialId === materialId && item.anchor.kind !== 'article') {
        candidates.push(item)
        continue
      }
      for (const parentId of item.replyTo) {
        if (!visited.has(parentId)) nextFrontier.push(parentId)
      }
    }
    frontier = nextFrontier
  }

  if (candidates.length === 0) return null
  if (candidates.length === 1 || !options?.anchorCenterY || options.referenceY === undefined) {
    return candidates[0]!
  }

  const refY = options.referenceY
  let best = candidates[0]!
  let bestDist = Infinity
  for (const cand of candidates) {
    const cy = options.anchorCenterY(cand)
    if (cy === undefined || !Number.isFinite(cy)) continue
    const dist = Math.abs(cy - refY)
    if (dist < bestDist) {
      bestDist = dist
      best = cand
    }
  }
  return best
}

function normalizeMatchContext(value: string): string {
  return value.replace(/[*`_#>\[\]()~]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
}

function sharedAffixScore(a: string, b: string, fromEnd: boolean): number {
  if (!a || !b) return 0
  const len = Math.min(a.length, b.length, 48)
  let matched = 0
  for (let i = 0; i < len; i++) {
    const ca = fromEnd ? a[a.length - 1 - i] : a[i]
    const cb = fromEnd ? b[b.length - 1 - i] : b[i]
    if (ca !== cb) break
    matched++
  }
  return matched
}

export function findTextAnchorMatch(
  source: string,
  query: string,
  options?: {
    readonly occurrenceIndex?: number
    readonly approxRatio?: number
    readonly contextBefore?: string
    readonly contextAfter?: string
  },
): number | null {
  if (!query) return null
  const matches: number[] = []
  let cursor = 0
  while (cursor <= source.length - query.length) {
    const idx = source.indexOf(query, cursor)
    if (idx < 0) break
    matches.push(idx)
    cursor = idx + 1
  }
  if (matches.length === 0) return null
  if (matches.length === 1) return matches[0]!

  const normBefore = options?.contextBefore ? normalizeMatchContext(options.contextBefore) : ''
  const normAfter = options?.contextAfter ? normalizeMatchContext(options.contextAfter) : ''
  const approxPos = options?.approxRatio !== undefined ? options.approxRatio * source.length : undefined

  let bestIdx = matches[0]!
  let bestScore = -Infinity
  for (let i = 0; i < matches.length; i++) {
    const idx = matches[i]!
    let score = 0
    if (options?.occurrenceIndex !== undefined && i === options.occurrenceIndex) {
      score += 12
    }
    if (normBefore) {
      const srcBefore = normalizeMatchContext(source.slice(Math.max(0, idx - 80), idx))
      score += sharedAffixScore(srcBefore, normBefore, true) * 2
    }
    if (normAfter) {
      const srcAfter = normalizeMatchContext(source.slice(idx + query.length, idx + query.length + 80))
      score += sharedAffixScore(srcAfter, normAfter, false) * 2
    }
    if (approxPos !== undefined) {
      score -= (Math.abs(idx - approxPos) / Math.max(1, source.length)) * 10
    }
    if (score > bestScore) {
      bestScore = score
      bestIdx = idx
    }
  }
  return bestIdx
}

export interface PdfSearchMatch {
  readonly page: number
  readonly index: number
  readonly snippet: string
}

export interface TextSearchMatch {
  readonly offset: number
  readonly line: number
  readonly snippet: string
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

function snapSliceStart(text: string, index: number): number {
  const i = Math.max(0, Math.min(text.length, index))
  if (i > 0 && i < text.length && isLowSurrogate(text.charCodeAt(i)) && isHighSurrogate(text.charCodeAt(i - 1))) {
    return i - 1
  }
  return i
}

function snapSliceEnd(text: string, minEnd: number, index: number): number {
  const i = Math.max(minEnd, Math.min(text.length, index))
  if (i > minEnd && i < text.length && isLowSurrogate(text.charCodeAt(i)) && isHighSurrogate(text.charCodeAt(i - 1))) {
    return i - 1
  }
  return i
}

interface NormalizedSearchHaystack {
  readonly norm: string
  readonly starts: readonly number[]
  readonly ends: readonly number[]
}

function buildNormalizedHaystack(
  text: string,
  options?: { readonly pdfLineBreaks?: boolean; readonly keepHyphenOnWrap?: boolean },
): NormalizedSearchHaystack {
  let norm = ''
  const starts: number[] = []
  const ends: number[] = []
  const pdfLineBreaks = options?.pdfLineBreaks === true
  const keepHyphenOnWrap = options?.keepHyphenOnWrap === true
  let i = 0

  while (i < text.length) {
    if (pdfLineBreaks && text[i] === '-' && i > 0 && !/\s/.test(text[i - 1]!)) {
      const next = text[i + 1]
      const next2 = text[i + 2]
      let afterNl = -1
      if (next === '\n') afterNl = i + 2
      else if (next === '\r' && next2 === '\n') afterNl = i + 3
      if (afterNl >= 0) {
        while (afterNl < text.length && (text[afterNl] === ' ' || text[afterNl] === '\t')) afterNl++
        if (afterNl < text.length && !/\s/.test(text[afterNl]!)) {
          if (keepHyphenOnWrap) {
            norm += '-'
            starts.push(i)
            ends.push(i + 1)
          }
          i = afterNl
          continue
        }
      }
    }

    if (/\s/.test(text[i]!)) {
      let runEnd = i + 1
      while (runEnd < text.length && /\s/.test(text[runEnd]!)) runEnd++
      if (norm.length > 0 && runEnd < text.length) {
        norm += ' '
        starts.push(i)
        ends.push(runEnd)
      }
      i = runEnd
      continue
    }

    const cp = text.codePointAt(i)!
    const charLen = cp > 0xffff ? 2 : 1
    const lowered = text.slice(i, i + charLen).toLowerCase()
    for (let k = 0; k < lowered.length; k++) {
      norm += lowered[k]!
      starts.push(i)
      ends.push(i + charLen)
    }
    i += charLen
  }

  return { norm, starts, ends }
}

function formatSearchSnippet(text: string, matchStart: number, matchEnd: number, pad: number): string {
  const start = snapSliceStart(text, Math.max(0, matchStart - pad))
  const end = snapSliceEnd(text, matchEnd, Math.min(text.length, matchEnd + pad))
  const rawSnippet = text.slice(start, end).replace(/\s+/g, ' ').trim()
  return `${start > 0 ? '…' : ''}${rawSnippet}${end < text.length ? '…' : ''}`
}

export function findPageSearchMatches(
  pages: readonly { readonly page: number; readonly text: string }[],
  query: string,
  limit = 200,
  contextChars = 24,
): readonly PdfSearchMatch[] {
  const needle = query.replace(/\s+/g, ' ').trim().toLowerCase()
  if (!needle || limit <= 0) return []
  const pad = Math.max(0, contextChars)
  const keepHyphenOnWrap = needle.includes('-')
  const matches: PdfSearchMatch[] = []
  for (const entry of pages) {
    const { norm, starts, ends } = buildNormalizedHaystack(entry.text, {
      pdfLineBreaks: true,
      keepHyphenOnWrap,
    })
    let pos = 0
    while (pos <= norm.length - needle.length) {
      const idx = norm.indexOf(needle, pos)
      if (idx < 0) break
      const matchStart = starts[idx]!
      const matchEnd = ends[idx + needle.length - 1]!
      const snippet = formatSearchSnippet(entry.text, matchStart, matchEnd, pad)
      matches.push({ page: entry.page, index: matchStart, snippet })
      if (matches.length >= limit) return matches
      pos = idx + Math.max(1, needle.length)
    }
  }
  return matches
}

export function findTextSearchMatches(
  source: string,
  query: string,
  limit = 50,
  contextChars = 60,
): readonly TextSearchMatch[] {
  const needle = query.replace(/\s+/g, ' ').trim().toLowerCase()
  if (!needle || limit <= 0) return []
  const { norm, starts, ends } = buildNormalizedHaystack(source)
  const pad = Math.max(0, contextChars)
  const matches: TextSearchMatch[] = []
  let pos = 0
  let linePos = 0
  let currentLine = 1
  while (pos <= norm.length - needle.length) {
    const idx = norm.indexOf(needle, pos)
    if (idx < 0) break
    const matchStart = starts[idx]!
    const matchEnd = ends[idx + needle.length - 1]!
    while (linePos < matchStart) {
      const nl = source.indexOf('\n', linePos)
      if (nl < 0 || nl >= matchStart) break
      currentLine++
      linePos = nl + 1
    }
    linePos = matchStart
    const snippet = formatSearchSnippet(source, matchStart, matchEnd, pad)
    matches.push({ offset: matchStart, line: currentLine, snippet })
    if (matches.length >= limit) return matches
    pos = idx + Math.max(1, needle.length)
  }
  return matches
}

export type AnnotationFilter = 'all' | 'user' | 'model' | 'pending-deletion' | 'turn' | 'inlined'

export function filterAnnotations(
  annotations: readonly Annotation[],
  options: {
    readonly query?: string
    readonly filter?: AnnotationFilter
    readonly materialId?: string
    readonly pendingDeletion?: boolean
    readonly turnIds?: ReadonlySet<string>
    readonly inlinedIds?: ReadonlySet<string>
    readonly materialsById?: ReadonlyMap<string, { readonly code: string; readonly name: string }>
  } = {},
): readonly Annotation[] {
  const filter = options.filter ?? 'all'
  const needle = (options.query ?? '').trim().toLowerCase()
  return annotations.filter((item) => {
    if (filter === 'user' && item.author !== 'user') return false
    if (filter === 'model' && item.author !== 'model') return false
    if (filter === 'pending-deletion' && !item.pendingDeletion) return false
    if (filter === 'turn' && !options.turnIds?.has(item.id)) return false
    if (filter === 'inlined' && !options.inlinedIds?.has(item.id)) return false
    if (options.materialId !== undefined && item.anchor?.materialId !== options.materialId) return false
    if (options.pendingDeletion !== undefined && item.pendingDeletion !== options.pendingDeletion) return false
    if (!needle) return true

    if (item.code.toLowerCase().includes(needle)) return true
    if (item.text.toLowerCase().includes(needle)) return true
    const anchor = item.anchor
    if (anchor) {
      if ((anchor.kind === 'text' || anchor.kind === 'pdf-text') && anchor.quote.toLowerCase().includes(needle)) {
        return true
      }
      const mat = options.materialsById?.get(anchor.materialId)
      if (mat && (mat.code.toLowerCase().includes(needle) || mat.name.toLowerCase().includes(needle))) {
        return true
      }
    }
    return false
  })
}
