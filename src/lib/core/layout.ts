import {
  ANNOTATION_CARD_MIN_HEIGHT, ANNOTATION_CARD_WIDTH, hiddenExpandedArticleAnnotationIds, isInPlaceAnchorAnnotation,
  READER_DEFAULT_SIZE, type Anchor, type Annotation, type AnnotationInput, type CanvasPoint, type MaterialLayout,
  type MaterialSummary,
} from './contract.js'
import type { SessionRecord } from './schema.js'

export interface Box {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

const DEFAULT_GAP = 28

export function estimateAnnotationHeight(input: {
  readonly text: string
  readonly anchor: Anchor | null
  readonly replyTo: readonly string[]
}): number {
  let height = 74
  if (input.anchor?.kind === 'article') height += 28
  if (input.anchor?.kind === 'text' || input.anchor?.kind === 'pdf-text') height += 54
  if (input.replyTo.length > 0) height += 24 + Math.min(input.replyTo.length, 3) * 18

  const trimmed = input.text.trim()
  if (trimmed) {
    let lines = 0
    for (const rawLine of trimmed.split('\n')) {
      lines += Math.max(1, Math.ceil(rawLine.length / 34))
    }
    height += Math.min(lines, 10) * 20
  }
  return Math.max(ANNOTATION_CARD_MIN_HEIGHT, Math.min(340, height))
}

export function overlaps(a: Box, b: Box, gap = DEFAULT_GAP): boolean {
  return (
    a.x < b.x + b.width + gap &&
    a.x + a.width + gap > b.x &&
    a.y < b.y + b.height + gap &&
    a.y + a.height + gap > b.y
  )
}

export function occupiedBoxes(
  record: SessionRecord,
  exclude?: { readonly materialId?: string; readonly annotationId?: string },
  options?: { readonly materialHeights?: ReadonlyMap<string, number> },
): Box[] {
  const hiddenArticles = hiddenExpandedArticleAnnotationIds(record.materials)
  const boxes: Box[] = []
  for (const material of record.materials) {
    if (material.presentation !== 'expanded' || material.id === exclude?.materialId) continue
    boxes.push({
      x: material.layout.x,
      y: material.layout.y,
      width: material.layout.width,
      height: options?.materialHeights?.get(material.id) ?? material.layout.height,
    })
  }
  for (const annotation of record.annotations) {
    if (annotation.id === exclude?.annotationId || isInPlaceAnchorAnnotation(annotation) || hiddenArticles.has(annotation.id)) continue
    boxes.push({
      x: annotation.layout.x,
      y: annotation.layout.y,
      width: ANNOTATION_CARD_WIDTH,
      height: estimateAnnotationHeight(annotation),
    })
  }
  return boxes
}

export function findFreeSpot(
  preferred: { readonly x: number; readonly y: number },
  size: { readonly width: number; readonly height: number },
  occupied: readonly Box[],
  gap = DEFAULT_GAP,
): { x: number; y: number } {
  const fits = (x: number, y: number) => {
    const candidate: Box = { x, y, width: size.width, height: size.height }
    return !occupied.some((box) => overlaps(candidate, box, gap))
  }

  const baseX = Math.round(preferred.x)
  const baseY = Math.round(preferred.y)
  if (fits(baseX, baseY)) return { x: baseX, y: baseY }

  const stepX = size.width + gap
  const stepY = size.height + gap

  for (let dy = 1; dy <= 12; dy++) {
    const y = baseY + dy * stepY
    if (fits(baseX, y)) return { x: baseX, y }
  }

  for (let dx = 1; dx <= 8; dx++) {
    const x = baseX + dx * stepX
    for (let dy = 0; dy <= 10; dy++) {
      const y = baseY + dy * stepY
      if (fits(x, y)) return { x, y }
    }
  }

  for (let radius = 1; radius <= 24; radius++) {
    for (let dx = -radius; dx <= radius; dx++) {
      for (let dy = -radius; dy <= radius; dy++) {
        if (Math.abs(dx) !== radius && Math.abs(dy) !== radius) continue
        const x = baseX + dx * stepX
        const y = baseY + dy * stepY
        if (x >= 0 && y >= 0 && fits(x, y)) return { x, y }
      }
    }
  }

  const maxRight = occupied.reduce((max, box) => Math.max(max, box.x + box.width), baseX)
  return { x: Math.round(maxRight + gap), y: baseY }
}

export function placeNewMaterial(record: SessionRecord): MaterialLayout {
  const expanded = record.materials.filter((item) => item.presentation === 'expanded')
  const preferred = expanded.length === 0
    ? { x: 60, y: 60 }
    : { x: Math.max(...expanded.map((item) => item.layout.x + item.layout.width)) + 420, y: 60 }
  const spot = findFreeSpot(preferred, READER_DEFAULT_SIZE, occupiedBoxes(record))
  return { x: spot.x, y: spot.y, ...READER_DEFAULT_SIZE, pinned: false }
}

export function placeNewAnnotation(
  record: SessionRecord,
  input: AnnotationInput,
  preferred?: { readonly x: number; readonly y: number },
): CanvasPoint {
  const size = { width: ANNOTATION_CARD_WIDTH, height: estimateAnnotationHeight(input) }
  const occupied = occupiedBoxes(record)

  let target: { x: number; y: number } | undefined = preferred ? { ...preferred } : undefined

  if (!target && input.replyTo.length > 0) {
    const hiddenArticles = hiddenExpandedArticleAnnotationIds(record.materials)
    const parents = input.replyTo
      .map((targetId) => record.annotations.find((item) => item.id === targetId))
      .filter((item): item is SessionRecord['annotations'][number] => item !== undefined)
    if (parents.length > 0) {
      const parentEdges = parents.map((parent) => {
        if (hiddenArticles.has(parent.id) && parent.anchor) {
          const material = record.materials.find((item) => item.id === parent.anchor?.materialId)
          if (material?.presentation === 'expanded') {
            return { rightX: material.layout.x + material.layout.width + 48, y: material.layout.y }
          }
        }
        return { rightX: parent.layout.x + ANNOTATION_CARD_WIDTH + 64, y: parent.layout.y }
      })
      const x = Math.max(...parentEdges.map((edge) => edge.rightX))
      const y = parentEdges.reduce((sum, edge) => sum + edge.y, 0) / parentEdges.length
      target = { x, y }
    }
  }

  if (!target && input.anchor) {
    const material = record.materials.find((item) => item.id === input.anchor?.materialId)
    if (material?.presentation === 'expanded') {
      const siblingCount = record.annotations.filter((item) => item.anchor?.materialId === material.id).length
      target = {
        x: material.layout.x + material.layout.width + 48,
        y: material.layout.y + (siblingCount % 4) * 56,
      }
    } else if (material?.articleAnnotationId) {
      const article = record.annotations.find((item) => item.id === material.articleAnnotationId)
      if (article) target = { x: article.layout.x + ANNOTATION_CARD_WIDTH + 64, y: article.layout.y }
    }
  }

  if (!target) {
    const expanded = record.materials.filter((item) => item.presentation === 'expanded')
    if (expanded.length > 0) {
      const maxExpandedHeight = Math.max(...expanded.map((item) => item.layout.height))
      if (maxExpandedHeight > 1200) {
        const first = expanded[0]!
        target = { x: first.layout.x + first.layout.width + 48, y: first.layout.y }
      } else {
        target = {
          x: Math.min(...expanded.map((item) => item.layout.x)),
          y: Math.max(...expanded.map((item) => item.layout.y + item.layout.height)) + 48,
        }
      }
    } else {
      target = { x: 60, y: 60 }
    }
  }

  const spot = findFreeSpot(target, size, occupied)
  return { x: spot.x, y: spot.y, pinned: false }
}

export interface TidyLayoutPlan {
  readonly materials: readonly { readonly materialId: string; readonly x: number; readonly y: number; readonly pinned: boolean }[]
  readonly annotations: readonly { readonly id: string; readonly x: number; readonly y: number; readonly pinned: boolean }[]
}

function anchorOrderKey(anchor: Anchor | null): number {
  if (!anchor) return Number.MAX_SAFE_INTEGER
  if (anchor.kind === 'text') return anchor.start
  if (anchor.kind === 'pdf-text' || anchor.kind === 'region') return anchor.page * 1000 + Math.round(anchor.kind === 'region' ? anchor.rect.y * 100 : (anchor.rects[0]?.y ?? 0) * 100)
  return 0
}

export function computeTidyLayout(
  record: { readonly materials: readonly MaterialSummary[]; readonly annotations: readonly Annotation[] },
  measuredHeights?: ReadonlyMap<string, number>,
  materialHeights?: ReadonlyMap<string, number>,
): TidyLayoutPlan {
  const placedBoxes: Box[] = []
  const placedMat = new Map<string, Box>()
  const placedAnn = new Map<string, Box>()
  const matPlans: { readonly materialId: string; readonly x: number; readonly y: number; readonly pinned: boolean }[] = []
  const annPlans: { readonly id: string; readonly x: number; readonly y: number; readonly pinned: boolean }[] = []

  let nextMatX = 60
  let maxExpandedBottom = 60
  let hasExpanded = false
  for (const mat of record.materials) {
    if (mat.presentation !== 'expanded') continue
    hasExpanded = true
    const matHeight = materialHeights?.get(mat.id) ?? mat.layout.height
    const box: Box = { x: nextMatX, y: 60, width: mat.layout.width, height: matHeight }
    placedBoxes.push(box)
    placedMat.set(mat.id, box)
    matPlans.push({ materialId: mat.id, x: box.x, y: box.y, pinned: false })
    nextMatX += mat.layout.width + 420
    maxExpandedBottom = Math.max(maxExpandedBottom, box.y + box.height)
  }

  let collapsedY = 60
  const collapsedX = hasExpanded ? nextMatX : 60
  for (const mat of record.materials) {
    if (mat.presentation === 'expanded') continue
    const article = mat.articleAnnotationId
      ? record.annotations.find((item) => item.id === mat.articleAnnotationId)
      : undefined
    if (article) {
      const height = measuredHeights?.get(article.id) ?? estimateAnnotationHeight(article)
      const spot = findFreeSpot({ x: collapsedX, y: collapsedY }, { width: ANNOTATION_CARD_WIDTH, height }, placedBoxes)
      const box: Box = { x: spot.x, y: spot.y, width: ANNOTATION_CARD_WIDTH, height }
      placedBoxes.push(box)
      placedAnn.set(article.id, box)
      annPlans.push({ id: article.id, x: box.x, y: box.y, pinned: false })
      matPlans.push({ materialId: mat.id, x: box.x, y: box.y, pinned: false })
      collapsedY = box.y + box.height + 36
    } else {
      matPlans.push({ materialId: mat.id, x: mat.layout.x, y: mat.layout.y, pinned: false })
    }
  }

  const hiddenArticles = hiddenExpandedArticleAnnotationIds(record.materials)
  const remaining = record.annotations.filter((ann) => !placedAnn.has(ann.id) && !isInPlaceAnchorAnnotation(ann) && !hiddenArticles.has(ann.id))
  const remainingById = new Map(remaining.map((ann) => [ann.id, ann]))
  const depthMemo = new Map<string, number>()
  const visiting = new Set<string>()
  const depthOf = (id: string): number => {
    const cached = depthMemo.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return 0
    visiting.add(id)
    const ann = remainingById.get(id)
    let depth = 0
    if (ann) {
      for (const parentId of ann.replyTo) {
        if (remainingById.has(parentId)) depth = Math.max(depth, depthOf(parentId) + 1)
      }
    }
    visiting.delete(id)
    depthMemo.set(id, depth)
    return depth
  }

  const ordered = [...remaining].sort((a, b) => {
    const da = depthOf(a.id)
    const db = depthOf(b.id)
    if (da !== db) return da - db
    const oa = anchorOrderKey(a.anchor)
    const ob = anchorOrderKey(b.anchor)
    if (oa !== ob) return oa - ob
    return a.createdAt - b.createdAt
  })

  const siblingCountByMat = new Map<string, number>()
  let standaloneIdx = 0
  const standaloneBaseY = hasExpanded ? maxExpandedBottom + 56 : 60

  for (const ann of ordered) {
    const height = measuredHeights?.get(ann.id) ?? estimateAnnotationHeight(ann)
    const size = { width: ANNOTATION_CARD_WIDTH, height }
    const parents = ann.replyTo
      .map((pid) => {
        const placed = placedAnn.get(pid)
        if (placed) return placed
        if (!hiddenArticles.has(pid)) return undefined
        const parentAnn = record.annotations.find((item) => item.id === pid)
        return parentAnn?.anchor ? placedMat.get(parentAnn.anchor.materialId) : undefined
      })
      .filter((b): b is Box => b !== undefined)

    let preferred: { x: number; y: number }
    if (parents.length > 0) {
      const x = Math.max(...parents.map((p) => p.x + p.width)) + 64
      const y = parents.reduce((sum, p) => sum + p.y, 0) / parents.length
      preferred = { x, y }
    } else if (ann.anchor) {
      const matBox = placedMat.get(ann.anchor.materialId)
      if (matBox) {
        const count = siblingCountByMat.get(ann.anchor.materialId) ?? 0
        siblingCountByMat.set(ann.anchor.materialId, count + 1)
        preferred = { x: matBox.x + matBox.width + 48, y: matBox.y + count * 56 }
      } else {
        const mat = record.materials.find((m) => m.id === ann.anchor?.materialId)
        const articleBox = mat?.articleAnnotationId ? placedAnn.get(mat.articleAnnotationId) : undefined
        preferred = articleBox
          ? { x: articleBox.x + ANNOTATION_CARD_WIDTH + 64, y: articleBox.y }
          : { x: 60 + (standaloneIdx % 3) * (ANNOTATION_CARD_WIDTH + 32), y: standaloneBaseY + Math.floor(standaloneIdx++ / 3) * 200 }
      }
    } else {
      const col = standaloneIdx % 3
      const row = Math.floor(standaloneIdx / 3)
      standaloneIdx++
      preferred = { x: 60 + col * (ANNOTATION_CARD_WIDTH + 32), y: standaloneBaseY + row * 200 }
    }

    const spot = findFreeSpot(preferred, size, placedBoxes)
    const box: Box = { x: spot.x, y: spot.y, width: ANNOTATION_CARD_WIDTH, height }
    placedBoxes.push(box)
    placedAnn.set(ann.id, box)
    annPlans.push({ id: ann.id, x: box.x, y: box.y, pinned: false })
  }

  return { materials: matPlans, annotations: annPlans }
}
