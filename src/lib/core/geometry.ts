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

export function findPageSearchMatches(
  pages: readonly { readonly page: number; readonly text: string }[],
  query: string,
  limit = 200,
): readonly PdfSearchMatch[] {
  const trimmed = query.trim()
  if (!trimmed || limit <= 0) return []
  const needle = trimmed.toLowerCase()
  const matches: PdfSearchMatch[] = []
  for (const entry of pages) {
    const lower = entry.text.toLowerCase()
    let pos = 0
    while (pos <= lower.length - needle.length) {
      const idx = lower.indexOf(needle, pos)
      if (idx < 0) break
      const start = Math.max(0, idx - 24)
      const end = Math.min(entry.text.length, idx + trimmed.length + 24)
      const rawSnippet = entry.text.slice(start, end).replace(/\s+/g, ' ').trim()
      const snippet = `${start > 0 ? '…' : ''}${rawSnippet}${end < entry.text.length ? '…' : ''}`
      matches.push({ page: entry.page, index: idx, snippet })
      if (matches.length >= limit) return matches
      pos = idx + Math.max(1, needle.length)
    }
  }
  return matches
}

export type AnnotationFilter = 'all' | 'user' | 'model' | 'pending-deletion' | 'turn'

export function filterAnnotations(
  annotations: readonly Annotation[],
  options: {
    readonly query?: string
    readonly filter?: AnnotationFilter
    readonly turnIds?: ReadonlySet<string>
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
