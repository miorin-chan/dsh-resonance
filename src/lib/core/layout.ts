import {
  ANNOTATION_CARD_MIN_HEIGHT, ANNOTATION_CARD_WIDTH, READER_DEFAULT_SIZE,
  type Anchor, type AnnotationInput, type CanvasPoint, type MaterialLayout,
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
): Box[] {
  const boxes: Box[] = []
  for (const material of record.materials) {
    if (material.presentation !== 'expanded' || material.id === exclude?.materialId) continue
    boxes.push({
      x: material.layout.x,
      y: material.layout.y,
      width: material.layout.width,
      height: material.layout.height,
    })
  }
  for (const annotation of record.annotations) {
    if (annotation.id === exclude?.annotationId) continue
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
    const parents = input.replyTo
      .map((targetId) => record.annotations.find((item) => item.id === targetId))
      .filter((item): item is SessionRecord['annotations'][number] => item !== undefined)
    if (parents.length > 0) {
      const x = Math.max(...parents.map((parent) => parent.layout.x)) + ANNOTATION_CARD_WIDTH + 64
      const y = parents.reduce((sum, parent) => sum + parent.layout.y, 0) / parents.length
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
      target = {
        x: Math.min(...expanded.map((item) => item.layout.x)),
        y: Math.max(...expanded.map((item) => item.layout.y + item.layout.height)) + 48,
      }
    } else {
      target = { x: 60, y: 60 }
    }
  }

  const spot = findFreeSpot(target, size, occupied)
  return { x: spot.x, y: spot.y, pinned: false }
}
