import type { Annotation } from './contract.js'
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

export const ZOOM_MIN = 0.25
export const ZOOM_MAX = 2.5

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
  padding = 64,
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
  const contentW = Math.max(1, maxX - minX)
  const contentH = Math.max(1, maxY - minY)
  const availW = Math.max(80, viewportWidth - padding * 2)
  const availH = Math.max(80, viewportHeight - padding * 2)
  const zoom = Math.min(1.05, clampZoom(Math.min(availW / contentW, availH / contentH)))
  const centerX = minX + contentW / 2
  const centerY = minY + contentH / 2
  return {
    x: Math.round(viewportWidth / 2 - centerX * zoom),
    y: Math.round(viewportHeight / 2 - centerY * zoom),
    zoom,
  }
}

export function focusWorldPoint(
  worldX: number,
  worldY: number,
  viewportWidth: number,
  viewportHeight: number,
  zoom: number,
): Camera {
  const nextZoom = clampZoom(zoom)
  return {
    x: Math.round(viewportWidth / 2 - worldX * nextZoom),
    y: Math.round(viewportHeight / 2 - worldY * nextZoom),
    zoom: nextZoom,
  }
}

export function cubicEdgePath(
  source: Box,
  target: Box,
): { readonly d: string; readonly from: Point; readonly to: Point } {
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

  const d = `M ${from.x.toFixed(1)} ${from.y.toFixed(1)} C ${c1.x.toFixed(1)} ${c1.y.toFixed(1)}, ${c2.x.toFixed(1)} ${c2.y.toFixed(1)}, ${to.x.toFixed(1)} ${to.y.toFixed(1)}`
  return { d, from, to }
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
    edges.add(`anchor:${item.anchor.materialId}->${id}`)
  }

  return { nodes, materialIds, edges }
}
