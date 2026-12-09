import {
  ANNOTATION_BODY_SOFT_FOLD_HYSTERESIS, ANNOTATION_BODY_SOFT_MAX_HEIGHT, ANNOTATION_CARD_MIN_HEIGHT,
  ANNOTATION_CARD_WIDTH, ANNOTATION_CARD_WIDTH_READING, ANNOTATION_CARD_WIDTH_SNAP_TARGETS,
  ANNOTATION_CARD_WIDTH_SNAP_THRESHOLD, ANNOTATION_CARD_WIDTH_WIDE,
  ANNOTATION_INLINE_BODY_SOFT_FOLD_HYSTERESIS, ANNOTATION_INLINE_BODY_SOFT_MAX_HEIGHT,
  ANNOTATION_MAX_SIZE, ANNOTATION_MIN_SIZE,
  hiddenExpandedArticleAnnotationIds, isInPlaceAnchorAnnotation, READER_DEFAULT_SIZE,
  type Anchor, type Annotation, type AnnotationInput, type AnnotationLayout, type MaterialLayout,
  type MaterialSummary,
} from './contract.js'
import { anchorWorldRect, type MaterialAnchorGeometry } from './geometry.js'
import { resolveInlinePresentation, type InlinePresentationState } from './inline.js'
import type { WorkbenchRecord } from './schema.js'

export interface Box {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

const DEFAULT_GAP = 28
const CJK_OR_FULLWIDTH_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFFEF\u3000-\u303F]/
const MARKDOWN_TABLE_RE = /\|.+\|\r?\n\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?/
const DISPLAY_MATH_RE = /\$\$[\s\S]{36,}\$\$/
const BRACKET_DISPLAY_MATH_RE = /\\\[[\s\S]{36,}?\\\]/
const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})/
const DISPLAY_MATH_BLOCK_RE = /\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|```(?:math|latex|katex)\b[\s\S]*?```/gi
const TALL_MATH_OP_RE = /\\(?:frac|dfrac|tfrac|cfrac|sum|prod|int|iint|iiint|oint|lim|binom|sqrt|overset|underset)\b|\\begin\{(?:aligned|align\*?|cases|dcases|matrix|pmatrix|bmatrix|vmatrix|Bmatrix|Vmatrix|array|split|gather\*?)\}/g
const MATH_FENCE_LANGS = new Set(['math', 'latex', 'katex'])

/** Estimate extra vertical space needed by display math blocks beyond line wrapping. */
function estimateDisplayMathExtraHeight(text: string, basePadding: number): number {
  let extra = 0
  for (const match of text.matchAll(DISPLAY_MATH_BLOCK_RE)) {
    const block = match[0]
    const tallOps = block.match(TALL_MATH_OP_RE)?.length ?? 0
    extra += Math.min(140, basePadding + tallOps * 18)
  }
  return extra
}

/** Count visual column units where CJK and fullwidth glyphs occupy ~1.8× ASCII width. */
export function visualCharUnits(text: string): number {
  let units = 0
  for (const ch of text) {
    units += CJK_OR_FULLWIDTH_RE.test(ch) ? 1.8 : 1
  }
  return units
}

/** Detect wide Markdown structures (tables, substantial code blocks, long display math) that benefit from a 540px card. */
export function hasWideMarkdownStructure(text: string): boolean {
  if (MARKDOWN_TABLE_RE.test(text) || DISPLAY_MATH_RE.test(text) || BRACKET_DISPLAY_MATH_RE.test(text)) return true
  const lines = text.split(/\r?\n/)
  let fenceChar: string | null = null
  let fenceLen = 0
  let fenceIsMath = false
  let codeLines = 0
  let hasWideCodeLine = false
  for (const line of lines) {
    if (fenceChar === null) {
      const open = line.match(FENCE_OPEN_RE)
      if (open) {
        fenceChar = open[1]![0]!
        fenceLen = open[1]!.length
        const info = line.slice(open[0].length).trim().split(/\s+/, 1)[0]?.toLowerCase() ?? ''
        fenceIsMath = MATH_FENCE_LANGS.has(info)
        codeLines = 0
        hasWideCodeLine = false
      }
      continue
    }
    const trimmed = line.trim()
    const isClosing = trimmed.length >= fenceLen
      && [...trimmed].every((ch) => ch === fenceChar)
    if (isClosing) {
      if (hasWideCodeLine || codeLines >= (fenceIsMath ? 2 : 4)) return true
      fenceChar = null
      fenceLen = 0
      fenceIsMath = false
      continue
    }
    if (trimmed.length > 0) {
      codeLines++
      if (visualCharUnits(line) >= 36) hasWideCodeLine = true
    }
  }
  if (fenceChar !== null && (hasWideCodeLine || codeLines >= (fenceIsMath ? 2 : 4))) return true
  return false
}

/** Choose a 3-tier default card width (320 / 430 / 540) from annotation content when width is unpinned. */
export function defaultAnnotationWidth(
  input: Pick<AnnotationInput, 'text' | 'anchor'>,
  _options?: { readonly isMaterialProxy?: boolean },
): number {
  const trimmed = input.text.trim()
  if (!trimmed) return ANNOTATION_CARD_WIDTH
  if (hasWideMarkdownStructure(trimmed)) return ANNOTATION_CARD_WIDTH_WIDE
  const units = visualCharUnits(trimmed)
  const nonEmptyLines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0).length
  if (units >= 220 || (units >= 160 && nonEmptyLines >= 4)) return ANNOTATION_CARD_WIDTH_READING
  return ANNOTATION_CARD_WIDTH
}

/** Clamp an annotation width to valid domain bounds and optionally snap to standard reading tiers. */
export function snapAnnotationWidth(width: number, disableSnap = false): number {
  if (!Number.isFinite(width)) return ANNOTATION_CARD_WIDTH
  const clamped = Math.round(Math.min(ANNOTATION_MAX_SIZE.width, Math.max(ANNOTATION_MIN_SIZE.width, width)))
  if (disableSnap) return clamped
  for (const target of ANNOTATION_CARD_WIDTH_SNAP_TARGETS) {
    if (Math.abs(clamped - target) <= ANNOTATION_CARD_WIDTH_SNAP_THRESHOLD) return target
  }
  return clamped
}

function estimateInlineContextHeight(
  ctx: Pick<Annotation, 'text' | 'anchor' | 'replyTo'>,
  effectiveWidth: number,
  excludedReplyIds?: ReadonlySet<string>,
): number {
  const innerW = Math.max(160, effectiveWidth - 46)
  let height = 34

  if (ctx.anchor?.kind === 'text' || ctx.anchor?.kind === 'pdf-text') {
    const quoteUnitsPerLine = Math.max(12, Math.floor((innerW - 14) / 6.8))
    const quoteUnits = visualCharUnits(ctx.anchor.quote.trim())
    const quoteLines = Math.min(2, Math.max(1, Math.ceil(quoteUnits / quoteUnitsPerLine)))
    height += 5 + quoteLines * 17
  }

  const trimmed = ctx.text.trim()
  if (trimmed) {
    const unitsPerLine = Math.max(14, Math.floor(innerW / 7.2))
    let lines = 0
    for (const rawLine of trimmed.split(/\r?\n/)) {
      if (rawLine.trim().length === 0) lines += 0.6
      else lines += Math.max(1, Math.ceil(visualCharUnits(rawLine) / unitsPerLine))
    }
    const rawBodyHeight = Math.ceil(lines * 19) + estimateDisplayMathExtraHeight(trimmed, 12)
    if (rawBodyHeight > ANNOTATION_INLINE_BODY_SOFT_MAX_HEIGHT + ANNOTATION_INLINE_BODY_SOFT_FOLD_HYSTERESIS) {
      height += 5 + ANNOTATION_INLINE_BODY_SOFT_MAX_HEIGHT + 24
    } else {
      height += 5 + rawBodyHeight
    }
  }

  const visibleReplies = excludedReplyIds
    ? ctx.replyTo.filter((pid) => !excludedReplyIds.has(pid))
    : ctx.replyTo
  if (visibleReplies.length > 0) {
    const chipsPerRow = Math.max(2, Math.floor(innerW / 62))
    const rows = Math.ceil(visibleReplies.length / chipsPerRow)
    height += 5 + rows * 20 + (rows - 1) * 4
  }

  return height
}

export function estimateAnnotationHeight(
  input: {
    readonly text: string
    readonly anchor: Anchor | null
    readonly replyTo: readonly string[]
  },
  options?: {
    readonly isMaterialProxy?: boolean
    readonly width?: number
    readonly uncapped?: boolean
    readonly inlinedContexts?: readonly Pick<Annotation, 'text' | 'anchor' | 'replyTo'>[]
    readonly excludedReplyIds?: ReadonlySet<string>
  },
): number {
  const isMaterialProxy = options?.isMaterialProxy ?? true
  const effectiveWidth = options?.width ?? defaultAnnotationWidth(input, { isMaterialProxy: options?.isMaterialProxy })
  let height = 48

  if (input.anchor?.kind === 'article' && isMaterialProxy) height += 46
  if (input.anchor?.kind === 'text' || input.anchor?.kind === 'pdf-text') {
    const quoteUnitsPerLine = Math.max(12, Math.floor((effectiveWidth - 36) / 6.8))
    const quoteUnits = visualCharUnits(input.anchor.quote.trim())
    const quoteLines = Math.min(3, Math.max(1, Math.ceil(quoteUnits / quoteUnitsPerLine)))
    height += 8 + quoteLines * 18
  }

  const inlinedContexts = options?.inlinedContexts
  if (inlinedContexts && inlinedContexts.length > 0) {
    height += 8
    for (let i = 0; i < inlinedContexts.length; i++) {
      height += estimateInlineContextHeight(inlinedContexts[i]!, effectiveWidth, options?.excludedReplyIds)
      if (i > 0) height += 6
    }
  }

  const trimmed = input.text.trim()
  if (trimmed) {
    const unitsPerLine = Math.max(16, Math.floor((effectiveWidth - 26) / 7.2))
    let lines = 0
    for (const rawLine of trimmed.split(/\r?\n/)) {
      if (rawLine.trim().length === 0) lines += 0.6
      else lines += Math.max(1, Math.ceil(visualCharUnits(rawLine) / unitsPerLine))
    }
    const rawBodyHeight = Math.ceil(lines * 20) + estimateDisplayMathExtraHeight(trimmed, 18)
    if (!options?.uncapped && rawBodyHeight > ANNOTATION_BODY_SOFT_MAX_HEIGHT + ANNOTATION_BODY_SOFT_FOLD_HYSTERESIS) {
      height += 8 + ANNOTATION_BODY_SOFT_MAX_HEIGHT + 28
    } else {
      height += 8 + rawBodyHeight
    }
  }

  const visibleReplyCount = options?.excludedReplyIds
    ? input.replyTo.filter((pid) => !options.excludedReplyIds!.has(pid)).length
    : input.replyTo.length
  if (visibleReplyCount > 0) {
    const chipsPerRow = Math.max(2, Math.floor((effectiveWidth - 24) / 62))
    const rows = Math.ceil(visibleReplyCount / chipsPerRow)
    height += 8 + rows * 22 + (rows - 1) * 5
  }

  return Math.max(ANNOTATION_CARD_MIN_HEIGHT, Math.round(height))
}

export function overlaps(a: Box, b: Box, gap = DEFAULT_GAP): boolean {
  return (
    a.x < b.x + b.width + gap &&
    a.x + a.width + gap > b.x &&
    a.y < b.y + b.height + gap &&
    a.y + a.height + gap > b.y
  )
}

export function annotationWidthOf(
  annotation: Pick<Annotation, 'text' | 'anchor' | 'layout'>,
  options?: { readonly isMaterialProxy?: boolean },
): number {
  return annotation.layout.width ?? defaultAnnotationWidth(annotation, options)
}

export function occupiedBoxes(
  record: WorkbenchRecord,
  exclude?: { readonly materialId?: string; readonly annotationId?: string },
  options?: { readonly materialHeights?: ReadonlyMap<string, number> },
): Box[] {
  const hiddenArticles = hiddenExpandedArticleAnnotationIds(record.materials)
  const inlineState = resolveInlinePresentation(record.materials, record.annotations)
  const collapsedArticleIds = new Set(
    record.materials
      .filter((m) => m.presentation !== 'expanded' && m.articleAnnotationId !== null)
      .map((m) => m.articleAnnotationId!),
  )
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
    if (
      annotation.id === exclude?.annotationId
      || isInPlaceAnchorAnnotation(annotation)
      || hiddenArticles.has(annotation.id)
      || inlineState.effectivelyInlinedIds.has(annotation.id)
    ) continue
    const isMaterialProxy = collapsedArticleIds.has(annotation.id)
    const width = annotationWidthOf(annotation, { isMaterialProxy })
    const inlinedContexts = inlineState.inlinedEntriesByHostId.get(annotation.id)?.map((entry) => entry.annotation)
    boxes.push({
      x: annotation.layout.x,
      y: annotation.layout.y,
      width,
      height: annotation.layout.height ?? estimateAnnotationHeight(annotation, {
        isMaterialProxy,
        width,
        inlinedContexts,
        excludedReplyIds: inlineState.effectivelyInlinedIds,
      }),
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

export function placeNewMaterial(record: WorkbenchRecord): MaterialLayout {
  const expanded = record.materials.filter((item) => item.presentation === 'expanded')
  const preferred = expanded.length === 0
    ? { x: 60, y: 60 }
    : { x: Math.max(...expanded.map((item) => item.layout.x + item.layout.width)) + 420, y: 60 }
  const spot = findFreeSpot(preferred, READER_DEFAULT_SIZE, occupiedBoxes(record))
  return { x: spot.x, y: spot.y, ...READER_DEFAULT_SIZE, pinned: false }
}

export function placeNewAnnotation(
  record: WorkbenchRecord,
  input: AnnotationInput,
  preferred?: { readonly x: number; readonly y: number },
  sizeOverride?: { readonly width?: number; readonly height?: number },
): AnnotationLayout {
  const inlineState = resolveInlinePresentation(record.materials, record.annotations)
  const annById = new Map(record.annotations.map((item) => [item.id, item]))
  const inlinedContexts: Annotation[] = []
  if (input.replyTo.length > 0) {
    const collected = new Set<string>()
    const queue = input.replyTo.filter((id) => inlineState.effectivelyInlinedIds.has(id))
    while (queue.length > 0) {
      const pid = queue.shift()!
      if (collected.has(pid)) continue
      collected.add(pid)
      const parent = annById.get(pid)
      if (!parent) continue
      inlinedContexts.push(parent)
      for (const gp of parent.replyTo) {
        if (inlineState.effectivelyInlinedIds.has(gp) && !collected.has(gp)) queue.push(gp)
      }
    }
  }
  const defaultW = defaultAnnotationWidth(input, { isMaterialProxy: false })
  const width = sizeOverride?.width ?? defaultW
  const size = {
    width,
    height: sizeOverride?.height ?? estimateAnnotationHeight(input, {
      isMaterialProxy: false,
      width,
      inlinedContexts: inlinedContexts.length > 0 ? inlinedContexts : undefined,
      excludedReplyIds: inlineState.effectivelyInlinedIds,
    }),
  }
  const occupied = occupiedBoxes(record)

  let target: { x: number; y: number } | undefined = preferred ? { ...preferred } : undefined

  if (!target && input.replyTo.length > 0) {
    const hiddenArticles = hiddenExpandedArticleAnnotationIds(record.materials)
    const collapsedArticleIds = new Set(
      record.materials
        .filter((m) => m.presentation !== 'expanded' && m.articleAnnotationId !== null)
        .map((m) => m.articleAnnotationId!),
    )
    const parents = input.replyTo
      .map((targetId) => annById.get(targetId))
      .filter((item): item is WorkbenchRecord['annotations'][number] => item !== undefined)
    if (parents.length > 0) {
      const nonInlinedParents = parents.filter((parent) => !inlineState.effectivelyInlinedIds.has(parent.id))
      const anchorParents = nonInlinedParents.length > 0 ? nonInlinedParents : parents
      const parentEdges = anchorParents.map((parent) => {
        if ((hiddenArticles.has(parent.id) || isInPlaceAnchorAnnotation(parent)) && parent.anchor) {
          const material = record.materials.find((item) => item.id === parent.anchor?.materialId)
          if (material?.presentation === 'expanded') {
            return { rightX: material.layout.x + material.layout.width + 52, y: material.layout.y }
          }
          if (material?.articleAnnotationId) {
            const article = record.annotations.find((item) => item.id === material.articleAnnotationId)
            if (article) {
              return { rightX: article.layout.x + annotationWidthOf(article, { isMaterialProxy: true }) + 64, y: article.layout.y }
            }
          }
        }
        return {
          rightX: parent.layout.x + annotationWidthOf(parent, { isMaterialProxy: collapsedArticleIds.has(parent.id) }) + 64,
          y: parent.layout.y,
        }
      })
      const x = Math.max(...parentEdges.map((edge) => edge.rightX))
      const y = parentEdges.reduce((sum, edge) => sum + edge.y, 0) / parentEdges.length
      target = { x, y }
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
  return {
    x: spot.x,
    y: spot.y,
    pinned: false,
    ...(sizeOverride?.width !== undefined ? { width: sizeOverride.width } : {}),
    ...(sizeOverride?.height !== undefined ? { height: sizeOverride.height } : {}),
  }
}

export interface TidyLayoutPlan {
  readonly materials: readonly { readonly materialId: string; readonly x: number; readonly y: number; readonly pinned: boolean }[]
  readonly annotations: readonly { readonly id: string; readonly x: number; readonly y: number; readonly pinned: boolean }[]
}

const ORIGIN_X = 60
const ORIGIN_Y = 60
const READER_MARGIN_X = 52
const COL_GAP_X = 64
const CARD_GAP_Y = 24
const ZONE_GAP_X = 96
const CLUSTER_GAP_Y = 48
const SINGLETON_GAP_X = 28
const SINGLETON_MAX_COLS = 3
const SYNTHESIS_GAP_X = 84
const COORD_LIMIT = 100_000

function clampCoord(value: number): number {
  return Math.max(-COORD_LIMIT, Math.min(COORD_LIMIT, Math.round(value)))
}

function compareAnnotations(a: Annotation | undefined, b: Annotation | undefined): number {
  if (!a || !b) return 0
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  return a.code.localeCompare(b.code)
}

interface PavaItem {
  readonly id: string
  readonly height: number
  readonly targetCenter: number
  readonly weight: number
}

interface PavaBlock {
  sumWeightedA: number
  sumWeight: number
  count: number
  mean: number
}

/** Exact 1D weighted isotonic (PAVA) solver preserving item order and minimum gap. */
function solveColumnPava(items: readonly PavaItem[], gap: number, minTop: number): Map<string, number> {
  const result = new Map<string, number>()
  if (items.length === 0) return result

  const shifts: number[] = [0]
  for (let i = 1; i < items.length; i++) {
    shifts.push(shifts[i - 1]! + (items[i - 1]!.height + items[i]!.height) / 2 + gap)
  }

  const blocks: PavaBlock[] = []
  for (let i = 0; i < items.length; i++) {
    const w = Math.max(0.01, items[i]!.weight)
    const a = items[i]!.targetCenter - shifts[i]!
    blocks.push({ sumWeightedA: w * a, sumWeight: w, count: 1, mean: a })
    while (blocks.length >= 2) {
      const top = blocks[blocks.length - 1]!
      const prev = blocks[blocks.length - 2]!
      if (prev.mean <= top.mean) break
      blocks.pop()
      prev.sumWeightedA += top.sumWeightedA
      prev.sumWeight += top.sumWeight
      prev.count += top.count
      prev.mean = prev.sumWeightedA / prev.sumWeight
    }
  }

  const zMin = minTop + items[0]!.height / 2
  const rawTops: number[] = []
  let idx = 0
  for (const block of blocks) {
    const z = Math.max(zMin, block.mean)
    for (let k = 0; k < block.count; k++) {
      const item = items[idx]!
      rawTops.push(Math.round(z + shifts[idx]! - item.height / 2))
      idx++
    }
  }

  let prevBottom = -Infinity
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    let top = rawTops[i]!
    if (i === 0) top = Math.max(minTop, top)
    else if (top < prevBottom + gap) top = prevBottom + gap
    result.set(item.id, top)
    prevBottom = top + item.height
  }
  return result
}

interface ExpandedAnchorRef {
  readonly materialId: string
  readonly anchor: Anchor
  readonly annotationId: string
}

interface EffectiveGraph {
  readonly visibleAnns: readonly Annotation[]
  readonly annById: ReadonlyMap<string, Annotation>
  readonly parentsById: ReadonlyMap<string, readonly string[]>
  readonly childrenById: ReadonlyMap<string, readonly string[]>
  readonly topoOrder: readonly string[]
  readonly expandedAnchorsById: ReadonlyMap<string, readonly ExpandedAnchorRef[]>
  readonly directCollapsedById: ReadonlyMap<string, ReadonlySet<string>>
  readonly collapsedArticleAnnByMat: ReadonlyMap<string, string>
  readonly inlineState: InlinePresentationState
}

function resolveEffectiveGraph(
  materials: readonly MaterialSummary[],
  annotations: readonly Annotation[],
): EffectiveGraph {
  const matById = new Map(materials.map((m) => [m.id, m]))
  const annById = new Map(annotations.map((a) => [a.id, a]))
  const hiddenArticles = hiddenExpandedArticleAnnotationIds(materials)
  const inlineState = resolveInlinePresentation(materials, annotations)

  const hiddenArticleMatById = new Map<string, string>()
  const collapsedArticleMatById = new Map<string, string>()
  const collapsedArticleAnnByMat = new Map<string, string>()
  for (const mat of materials) {
    if (!mat.articleAnnotationId) continue
    if (mat.presentation === 'expanded') {
      hiddenArticleMatById.set(mat.articleAnnotationId, mat.id)
    } else {
      collapsedArticleMatById.set(mat.articleAnnotationId, mat.id)
      collapsedArticleAnnByMat.set(mat.id, mat.articleAnnotationId)
    }
  }

  const inPlaceIds = new Set<string>()
  for (const ann of annotations) {
    if (isInPlaceAnchorAnnotation(ann)) inPlaceIds.add(ann.id)
  }

  const visibleAnns = annotations.filter(
    (ann) => !hiddenArticles.has(ann.id) && !inPlaceIds.has(ann.id) && !inlineState.effectivelyInlinedIds.has(ann.id),
  )
  const visibleSet = new Set(visibleAnns.map((ann) => ann.id))

  const rawParentsById = new Map<string, string[]>()
  const expandedAnchorsById = new Map<string, ExpandedAnchorRef[]>()
  const directCollapsedById = new Map<string, Set<string>>()

  for (const ann of visibleAnns) {
    const parentSet = new Set<string>()
    const expAnchors: ExpandedAnchorRef[] = []
    const expSeen = new Set<string>()
    const collapsedSet = new Set<string>()

    const addExpandedAnchor = (materialId: string, anchor: Anchor, annotationId: string) => {
      const key = `${materialId}:${annotationId}:${anchor.kind}`
      if (expSeen.has(key)) return
      expSeen.add(key)
      expAnchors.push({ materialId, anchor, annotationId })
    }

    const articleOwnerMatId = collapsedArticleMatById.get(ann.id)
    if (articleOwnerMatId) {
      collapsedSet.add(articleOwnerMatId)
    }

    const queue = [...ann.replyTo]
    const visited = new Set<string>([ann.id])
    while (queue.length > 0) {
      const pid = queue.shift()!
      if (visited.has(pid)) continue
      visited.add(pid)
      if (inlineState.effectivelyInlinedIds.has(pid)) continue
      const target = annById.get(pid)
      if (!target) continue

      if (visibleSet.has(pid)) {
        parentSet.add(pid)
        continue
      }

      const hiddenMatId = hiddenArticleMatById.get(pid)
      if (hiddenMatId) {
        addExpandedAnchor(hiddenMatId, { kind: 'article', materialId: hiddenMatId }, pid)
        for (const gp of target.replyTo) {
          if (!visited.has(gp)) queue.push(gp)
        }
        continue
      }

      if (inPlaceIds.has(pid)) {
        if (target.anchor) {
          const mat = matById.get(target.anchor.materialId)
          if (mat?.presentation === 'expanded') {
            addExpandedAnchor(mat.id, target.anchor, target.id)
          } else if (mat?.presentation === 'collapsed') {
            collapsedSet.add(mat.id)
            if (mat.articleAnnotationId && visibleSet.has(mat.articleAnnotationId) && mat.articleAnnotationId !== ann.id) {
              parentSet.add(mat.articleAnnotationId)
            }
          }
        }
        for (const gp of target.replyTo) {
          if (!visited.has(gp)) queue.push(gp)
        }
      }
    }

    rawParentsById.set(ann.id, [...parentSet])
    if (expAnchors.length > 0) expandedAnchorsById.set(ann.id, expAnchors)
    if (collapsedSet.size > 0) directCollapsedById.set(ann.id, collapsedSet)
  }

  // Break any synthetic cycles via DFS 3-color traversal while building children and topological order.
  const rawChildrenById = new Map<string, string[]>()
  for (const ann of visibleAnns) rawChildrenById.set(ann.id, [])
  for (const ann of visibleAnns) {
    for (const pid of rawParentsById.get(ann.id) ?? []) {
      rawChildrenById.get(pid)?.push(ann.id)
    }
  }

  const color = new Map<string, 0 | 1 | 2>()
  const parentsById = new Map<string, string[]>()
  const childrenById = new Map<string, string[]>()
  for (const ann of visibleAnns) {
    color.set(ann.id, 0)
    parentsById.set(ann.id, [])
    childrenById.set(ann.id, [])
  }

  const reversePost: string[] = []
  const dfs = (id: string) => {
    color.set(id, 1)
    for (const cid of rawChildrenById.get(id) ?? []) {
      const cState = color.get(cid) ?? 0
      if (cState === 1) continue
      childrenById.get(id)!.push(cid)
      parentsById.get(cid)!.push(id)
      if (cState === 0) dfs(cid)
    }
    color.set(id, 2)
    reversePost.push(id)
  }
  for (const ann of visibleAnns) {
    if (color.get(ann.id) === 0) dfs(ann.id)
  }

  return {
    visibleAnns,
    annById,
    parentsById,
    childrenById,
    topoOrder: reversePost.reverse(),
    expandedAnchorsById,
    directCollapsedById,
    collapsedArticleAnnByMat,
    inlineState,
  }
}

interface MaterialAnchorStats {
  maxPage: number
  maxTextEnd: number
}

function collectMaterialAnchorStats(annotations: readonly Annotation[]): Map<string, MaterialAnchorStats> {
  const stats = new Map<string, MaterialAnchorStats>()
  for (const ann of annotations) {
    const anchor = ann.anchor
    if (!anchor) continue
    let entry = stats.get(anchor.materialId)
    if (!entry) {
      entry = { maxPage: 1, maxTextEnd: 1 }
      stats.set(anchor.materialId, entry)
    }
    if (anchor.kind === 'pdf-text' || anchor.kind === 'region') {
      entry.maxPage = Math.max(entry.maxPage, anchor.page)
    } else if (anchor.kind === 'text') {
      entry.maxTextEnd = Math.max(entry.maxTextEnd, anchor.end)
    }
  }
  return stats
}

function estimateAnchorLocalCenterY(
  ref: ExpandedAnchorRef,
  mat: MaterialSummary,
  matHeight: number,
  geometry: MaterialAnchorGeometry | undefined,
  stats: MaterialAnchorStats | undefined,
): number {
  const { anchor } = ref
  if (anchor.kind === 'article') {
    return Math.min(matHeight / 2, 100)
  }
  if (geometry) {
    const rect = anchorWorldRect(
      anchor,
      { x: 0, y: 0, width: mat.layout.width, height: matHeight },
      geometry,
      ref.annotationId,
    )
    const upper = Math.max(matHeight, rect.y + rect.height)
    return Math.max(24, Math.min(upper, rect.y + rect.height / 2))
  }
  const usableMin = 44
  const usableMax = Math.max(244, matHeight - 44)
  if (anchor.kind === 'pdf-text') {
    const maxPage = Math.max(1, stats?.maxPage ?? anchor.page)
    const ratio = ((anchor.page - 1) + (anchor.rects[0]?.y ?? 0.5)) / maxPage
    return usableMin + Math.max(0, Math.min(1, ratio)) * (usableMax - usableMin)
  }
  if (anchor.kind === 'region') {
    const maxPage = Math.max(1, stats?.maxPage ?? anchor.page)
    const ratio = ((anchor.page - 1) + (anchor.rect.y + anchor.rect.height / 2)) / maxPage
    return usableMin + Math.max(0, Math.min(1, ratio)) * (usableMax - usableMin)
  }
  const maxTextEnd = Math.max(1, stats?.maxTextEnd ?? anchor.end)
  const ratio = ((anchor.start + anchor.end) / 2) / maxTextEnd
  return usableMin + Math.max(0, Math.min(1, ratio)) * (usableMax - usableMin)
}

interface DagLayoutResult {
  readonly positions: ReadonlyMap<string, { readonly x: number; readonly y: number }>
  readonly width: number
  readonly height: number
}

/** Count pairwise edge crossings between adjacent layers using a Fenwick tree. */
function countAdjacentCrossings(
  upper: readonly string[],
  lower: readonly string[],
  succs: ReadonlyMap<string, readonly string[]>,
): number {
  if (upper.length <= 1 || lower.length <= 1) return 0
  const lowerPos = new Map<string, number>()
  for (let i = 0; i < lower.length; i++) lowerPos.set(lower[i]!, i)

  const tree = new Int32Array(lower.length + 1)
  let seen = 0
  let crossings = 0

  for (const u of upper) {
    const targets: number[] = []
    for (const v of succs.get(u) ?? []) {
      const pos = lowerPos.get(v)
      if (pos !== undefined) targets.push(pos)
    }
    if (targets.length === 0) continue
    if (targets.length > 1) targets.sort((a, b) => a - b)

    for (const p of targets) {
      let le = 0
      for (let idx = p + 1; idx > 0; idx -= idx & -idx) le += tree[idx]!
      crossings += seen - le
      seen++
      for (let idx = p + 1; idx < tree.length; idx += idx & -idx) tree[idx]! += 1
    }
  }
  return crossings
}

function layoutLayeredDag(options: {
  readonly nodeIds: readonly string[]
  readonly parentsById: ReadonlyMap<string, readonly string[]>
  readonly childrenById: ReadonlyMap<string, readonly string[]>
  readonly widthsById: ReadonlyMap<string, number>
  readonly heightsById: ReadonlyMap<string, number>
  readonly annById: ReadonlyMap<string, Annotation>
  readonly anchorCenterY: ReadonlyMap<string, number>
  readonly pinnedL0Ids?: ReadonlySet<string>
  readonly lockAnchoredL0Order: boolean
  readonly anchorWeight: number
  readonly minTop: number
  readonly normalizeTopToZero: boolean
}): DagLayoutResult {
  const {
    nodeIds, parentsById, childrenById, widthsById, heightsById, annById,
    anchorCenterY, pinnedL0Ids, lockAnchoredL0Order, anchorWeight, minTop, normalizeTopToZero,
  } = options

  const positions = new Map<string, { readonly x: number; readonly y: number }>()
  if (nodeIds.length === 0) return { positions, width: 0, height: 0 }

  const nodeSet = new Set(nodeIds)
  const internalParents = new Map<string, string[]>()
  const internalChildren = new Map<string, string[]>()
  for (const id of nodeIds) {
    internalParents.set(id, (parentsById.get(id) ?? []).filter((pid) => nodeSet.has(pid)))
    internalChildren.set(id, (childrenById.get(id) ?? []).filter((cid) => nodeSet.has(cid)))
  }

  // Local topological order
  const visited = new Set<string>()
  const postOrder: string[] = []
  const visit = (id: string) => {
    if (visited.has(id)) return
    visited.add(id)
    for (const cid of internalChildren.get(id) ?? []) visit(cid)
    postOrder.push(id)
  }
  const sortedSeeds = [...nodeIds].sort((a, b) => compareAnnotations(annById.get(a), annById.get(b)))
  for (const id of sortedSeeds) visit(id)
  const localTopo = postOrder.reverse()

  // Longest-path layer assignment + right-shift for unanchored roots
  const layerOf = new Map<string, number>()
  for (const id of localTopo) {
    const ps = internalParents.get(id) ?? []
    let layer = 0
    for (const p of ps) layer = Math.max(layer, (layerOf.get(p) ?? 0) + 1)
    layerOf.set(id, layer)
  }
  for (let i = localTopo.length - 1; i >= 0; i--) {
    const id = localTopo[i]!
    const ps = internalParents.get(id) ?? []
    const cs = internalChildren.get(id) ?? []
    if (ps.length === 0 && cs.length > 0 && !anchorCenterY.has(id) && !pinnedL0Ids?.has(id)) {
      const minChildLayer = Math.min(...cs.map((c) => layerOf.get(c) ?? 0))
      if (minChildLayer > 1) layerOf.set(id, minChildLayer - 1)
    }
  }

  const maxLayer = Math.max(0, ...layerOf.values())
  const realLayers: string[][] = Array.from({ length: maxLayer + 1 }, () => [])
  for (const id of localTopo) {
    realLayers[layerOf.get(id) ?? 0]!.push(id)
  }

  // Compute reachable anchor key for L0 tie-breaking
  const descendantMinAnchor = new Map<string, number>()
  for (let i = localTopo.length - 1; i >= 0; i--) {
    const id = localTopo[i]!
    const direct = anchorCenterY.get(id)
    if (direct !== undefined) {
      descendantMinAnchor.set(id, direct)
      continue
    }
    let best = Infinity
    for (const cid of internalChildren.get(id) ?? []) {
      const childVal = descendantMinAnchor.get(cid)
      if (childVal !== undefined && childVal < best) best = childVal
    }
    if (best < Infinity) descendantMinAnchor.set(id, best)
  }

  realLayers[0]!.sort((a, b) => {
    const pa = pinnedL0Ids?.has(a) ? 0 : 1
    const pb = pinnedL0Ids?.has(b) ? 0 : 1
    if (pa !== pb) return pa - pb
    const ya = descendantMinAnchor.get(a) ?? Infinity
    const yb = descendantMinAnchor.get(b) ?? Infinity
    if (ya !== yb) return ya - yb
    return compareAnnotations(annById.get(a), annById.get(b))
  })

  for (let l = 1; l <= maxLayer; l++) {
    const prevIdx = new Map<string, number>()
    for (let k = 0; k < l; k++) {
      realLayers[k]!.forEach((nid, idx) => prevIdx.set(nid, idx))
    }
    realLayers[l]!.sort((a, b) => {
      const ya = anchorCenterY.get(a)
      const yb = anchorCenterY.get(b)
      if (ya !== undefined && yb !== undefined && ya !== yb) return ya - yb
      const pa = internalParents.get(a) ?? []
      const pb = internalParents.get(b) ?? []
      const ba = pa.length > 0 ? pa.reduce((s, p) => s + (prevIdx.get(p) ?? 0), 0) / pa.length : Infinity
      const bb = pb.length > 0 ? pb.reduce((s, p) => s + (prevIdx.get(p) ?? 0), 0) / pb.length : Infinity
      if (ba !== bb) return ba - bb
      return compareAnnotations(annById.get(a), annById.get(b))
    })
  }

  // Virtual dummy nodes for long-span crossing minimization
  const sweepLayers: string[][] = realLayers.map((arr) => [...arr])
  const sweepPreds = new Map<string, string[]>()
  const sweepSuccs = new Map<string, string[]>()
  const isDummy = new Set<string>()
  for (const id of nodeIds) {
    sweepPreds.set(id, [])
    sweepSuccs.set(id, [])
  }

  let dummySeq = 0
  for (const u of nodeIds) {
    const lu = layerOf.get(u) ?? 0
    for (const v of internalChildren.get(u) ?? []) {
      const lv = layerOf.get(v) ?? 0
      if (lv <= lu) continue
      if (lv === lu + 1) {
        sweepSuccs.get(u)!.push(v)
        sweepPreds.get(v)!.push(u)
      } else {
        let prev = u
        for (let l = lu + 1; l < lv; l++) {
          const dId = `__dummy_${dummySeq++}`
          isDummy.add(dId)
          sweepPreds.set(dId, [prev])
          sweepSuccs.set(dId, [])
          sweepSuccs.get(prev)!.push(dId)
          sweepLayers[l]!.push(dId)
          prev = dId
        }
        sweepSuccs.get(prev)!.push(v)
        sweepPreds.get(v)!.push(prev)
      }
    }
  }

  const orderSweepLayer = (
    layerIdx: number,
    neighborIdx: ReadonlyMap<string, number>,
    neighborsOf: (id: string) => readonly string[],
    preserveAnchoredL0: boolean,
  ) => {
    const arr = sweepLayers[layerIdx]!
    if (arr.length <= 1) return

    const barycenterOf = (id: string): number | null => {
      const ns = neighborsOf(id)
      let sum = 0
      let cnt = 0
      for (const n of ns) {
        const pos = neighborIdx.get(n)
        if (pos !== undefined) {
          sum += pos
          cnt++
        }
      }
      return cnt > 0 ? sum / cnt : null
    }

    const currentIdx = new Map(arr.map((id, idx) => [id, idx]))

    if (preserveAnchoredL0) {
      const isAnchored = (id: string) => !isDummy.has(id) && (anchorCenterY.has(id) || (pinnedL0Ids?.has(id) ?? false))
      const anchored = arr.filter(isAnchored)
      if (anchored.length === arr.length) return

      const rawBary = new Map<string, number | null>(arr.map((id) => [id, barycenterOf(id)]))
      const activeSlots: number[] = []
      const activeIds: string[] = []
      for (let i = 0; i < arr.length; i++) {
        const id = arr[i]!
        if (isAnchored(id) || rawBary.get(id) !== null) {
          activeSlots.push(i)
          activeIds.push(id)
        }
      }
      if (activeIds.length <= 1) return

      const childedIndices: number[] = []
      for (let i = 0; i < anchored.length; i++) {
        if (rawBary.get(anchored[i]!) !== null) childedIndices.push(i)
      }

      if (childedIndices.length === 0) {
        const movableSlots: number[] = []
        const movableIds: string[] = []
        for (let i = 0; i < arr.length; i++) {
          const id = arr[i]!
          if (!isAnchored(id) && rawBary.get(id) !== null) {
            movableSlots.push(i)
            movableIds.push(id)
          }
        }
        if (movableIds.length <= 1) return
        movableIds.sort((a, b) => (rawBary.get(a)! - rawBary.get(b)!) || (currentIdx.get(a)! - currentIdx.get(b)!))
        for (let k = 0; k < movableSlots.length; k++) arr[movableSlots[k]!] = movableIds[k]!
        return
      }

      const monBary = new Map<number, number>()
      let runningMax = -Infinity
      for (const i of childedIndices) {
        const b = rawBary.get(anchored[i]!)!
        runningMax = Math.max(runningMax, b)
        monBary.set(i, runningMax)
      }

      const effectiveBary = new Map<string, number>()
      let cursor = 0
      for (let i = 0; i < anchored.length; i++) {
        while (cursor < childedIndices.length && childedIndices[cursor]! < i) cursor++
        const id = anchored[i]!
        if (monBary.has(i)) {
          effectiveBary.set(id, monBary.get(i)!)
        } else if (i < childedIndices[0]!) {
          const firstIdx = childedIndices[0]!
          effectiveBary.set(id, monBary.get(firstIdx)! - (firstIdx - i) * 1e-3)
        } else if (i > childedIndices[childedIndices.length - 1]!) {
          const lastIdx = childedIndices[childedIndices.length - 1]!
          effectiveBary.set(id, monBary.get(lastIdx)! + (i - lastIdx) * 1e-3)
        } else {
          const prev = childedIndices[cursor - 1]!
          const next = childedIndices[cursor]!
          const bPrev = monBary.get(prev)!
          const bNext = monBary.get(next)!
          effectiveBary.set(id, bPrev + (bNext - bPrev) * ((i - prev) / (next - prev)))
        }
      }

      for (const id of activeIds) {
        if (!isAnchored(id)) effectiveBary.set(id, rawBary.get(id)!)
      }

      const anchoredOrder = new Map(anchored.map((id, idx) => [id, idx]))
      activeIds.sort((a, b) => {
        const ba = effectiveBary.get(a)!
        const bb = effectiveBary.get(b)!
        if (ba !== bb) return ba - bb
        const aa = anchoredOrder.get(a)
        const ab = anchoredOrder.get(b)
        if (aa !== undefined && ab !== undefined) return aa - ab
        return currentIdx.get(a)! - currentIdx.get(b)!
      })
      for (let k = 0; k < activeSlots.length; k++) {
        arr[activeSlots[k]!] = activeIds[k]!
      }
      return
    }

    const movableSlots: number[] = []
    const movableIds: string[] = []
    const bary = new Map<string, number>()
    for (let i = 0; i < arr.length; i++) {
      const id = arr[i]!
      const b = barycenterOf(id)
      if (b !== null) {
        movableSlots.push(i)
        movableIds.push(id)
        bary.set(id, b)
      }
    }
    if (movableIds.length <= 1) return

    movableIds.sort((a, b) => (bary.get(a)! - bary.get(b)!) || (currentIdx.get(a)! - currentIdx.get(b)!))
    for (let k = 0; k < movableSlots.length; k++) {
      arr[movableSlots[k]!] = movableIds[k]!
    }
  }

  const countTotalCrossings = (layers: readonly (readonly string[])[]): number => {
    let total = 0
    for (let l = 0; l < layers.length - 1; l++) {
      total += countAdjacentCrossings(layers[l]!, layers[l + 1]!, sweepSuccs)
    }
    return total
  }

  let bestCrossings = Infinity
  let bestLayers: string[][] | null = null

  for (let iter = 0; iter < 6 && maxLayer > 0; iter++) {
    for (let l = 1; l <= maxLayer; l++) {
      const prevIdx = new Map(sweepLayers[l - 1]!.map((id, idx) => [id, idx]))
      orderSweepLayer(l, prevIdx, (id) => sweepPreds.get(id) ?? [], false)
    }
    const cf = countTotalCrossings(sweepLayers)
    if (cf < bestCrossings) {
      bestCrossings = cf
      bestLayers = sweepLayers.map((arr) => [...arr])
    }

    for (let l = maxLayer - 1; l >= 0; l--) {
      const nextIdx = new Map(sweepLayers[l + 1]!.map((id, idx) => [id, idx]))
      orderSweepLayer(l, nextIdx, (id) => sweepSuccs.get(id) ?? [], l === 0 && lockAnchoredL0Order)
    }
    const cb = countTotalCrossings(sweepLayers)
    if (cb < bestCrossings || (cb === 0 && bestCrossings === 0)) {
      bestCrossings = cb
      bestLayers = sweepLayers.map((arr) => [...arr])
    }
    if (bestCrossings === 0) break
  }

  const chosenLayers = bestLayers ?? sweepLayers
  for (let l = 0; l <= maxLayer; l++) {
    realLayers[l] = chosenLayers[l]!.filter((id) => !isDummy.has(id))
  }

  // Vertical coordinate assignment via iterative exact 1D PAVA
  const posY = new Map<string, number>()
  const heightOf = (id: string) => heightsById.get(id) ?? ANNOTATION_CARD_MIN_HEIGHT
  const centerOf = (id: string) => (posY.get(id) ?? minTop) + heightOf(id) / 2

  const solveLayer = (l: number, targets: (id: string, idx: number) => { targetCenter: number; weight: number }) => {
    const items: PavaItem[] = realLayers[l]!.map((id, idx) => {
      const { targetCenter, weight } = targets(id, idx)
      return { id, height: heightOf(id), targetCenter, weight }
    })
    for (const [id, y] of solveColumnPava(items, CARD_GAP_Y, minTop)) {
      posY.set(id, y)
    }
  }

  // Initialization pass (L0 -> Lmax)
  const l0HasAnyAnchor = realLayers[0]!.some((id) => anchorCenterY.has(id))
  let l0Cursor = minTop
  const l0InitTargets = new Map<string, { targetCenter: number; weight: number }>()
  for (const id of realLayers[0]!) {
    const h = heightOf(id)
    const ay = anchorCenterY.get(id)
    if (ay !== undefined) {
      l0InitTargets.set(id, { targetCenter: ay, weight: Math.max(1, anchorWeight) })
      l0Cursor = Math.max(l0Cursor, ay + h / 2 + CARD_GAP_Y)
    } else if (!l0HasAnyAnchor) {
      l0InitTargets.set(id, { targetCenter: l0Cursor + h / 2, weight: 1 })
      l0Cursor += h + CARD_GAP_Y
    } else {
      l0InitTargets.set(id, { targetCenter: l0Cursor + h / 2, weight: 0.5 })
      l0Cursor += h + CARD_GAP_Y
    }
  }
  solveLayer(0, (id) => l0InitTargets.get(id)!)

  for (let l = 1; l <= maxLayer; l++) {
    solveLayer(l, (id) => {
      const ps = internalParents.get(id) ?? []
      let sumW = 0
      let sumWT = 0
      const ay = anchorCenterY.get(id)
      if (ay !== undefined) {
        sumW += anchorWeight
        sumWT += anchorWeight * ay
      }
      for (const p of ps) {
        sumW += 1
        sumWT += centerOf(p)
      }
      return sumW > 0
        ? { targetCenter: sumWT / sumW, weight: sumW }
        : { targetCenter: minTop + heightOf(id) / 2, weight: 0.5 }
    })
  }

  // Backward + forward PAVA relaxation passes
  for (let iter = 0; iter < 4 && maxLayer > 0; iter++) {
    for (let l = maxLayer - 1; l >= 0; l--) {
      solveLayer(l, (id) => {
        let sumW = 0
        let sumWT = 0
        const ay = anchorCenterY.get(id)
        if (ay !== undefined) {
          sumW += anchorWeight
          sumWT += anchorWeight * ay
        }
        if (l > 0) {
          for (const p of internalParents.get(id) ?? []) {
            sumW += 1
            sumWT += centerOf(p)
          }
        }
        const childW = ay !== undefined ? 0.6 : 1
        for (const c of internalChildren.get(id) ?? []) {
          sumW += childW
          sumWT += childW * centerOf(c)
        }
        return sumW > 0
          ? { targetCenter: sumWT / sumW, weight: sumW }
          : { targetCenter: centerOf(id), weight: 0.5 }
      })
    }

    for (let l = 0; l <= maxLayer; l++) {
      solveLayer(l, (id) => {
        let sumW = 0
        let sumWT = 0
        const ay = anchorCenterY.get(id)
        if (ay !== undefined) {
          sumW += anchorWeight
          sumWT += anchorWeight * ay
        }
        for (const p of internalParents.get(id) ?? []) {
          sumW += 1
          sumWT += centerOf(p)
        }
        for (const c of internalChildren.get(id) ?? []) {
          sumW += 0.3
          sumWT += 0.3 * centerOf(c)
        }
        return sumW > 0
          ? { targetCenter: sumWT / sumW, weight: sumW }
          : { targetCenter: centerOf(id), weight: 0.5 }
      })
    }
  }

  let shiftY = 0
  if (normalizeTopToZero) {
    const minY = Math.min(...posY.values())
    if (Number.isFinite(minY)) shiftY = -minY
  }

  const widthOf = (id: string) => widthsById.get(id) ?? ANNOTATION_CARD_WIDTH
  const colWidths: number[] = []
  const colX: number[] = []
  let xCursor = 0
  for (let l = 0; l <= maxLayer; l++) {
    const layerIds = realLayers[l]!
    const colW = layerIds.length > 0
      ? layerIds.reduce((max, id) => Math.max(max, widthOf(id)), 0)
      : ANNOTATION_CARD_WIDTH
    colX.push(xCursor)
    colWidths.push(colW)
    xCursor += colW + COL_GAP_X
  }

  let maxBottom = 0
  for (let l = 0; l <= maxLayer; l++) {
    const x = colX[l]!
    for (const id of realLayers[l]!) {
      const y = (posY.get(id) ?? minTop) + shiftY
      positions.set(id, { x, y })
      maxBottom = Math.max(maxBottom, y + heightOf(id))
    }
  }

  const width = colX[maxLayer]! + colWidths[maxLayer]!
  return { positions, width, height: maxBottom }
}

function packSingletonShelf(
  ids: readonly string[],
  widthsById: ReadonlyMap<string, number>,
  heightsById: ReadonlyMap<string, number>,
  startX: number,
  startY: number,
): { readonly positions: ReadonlyMap<string, { readonly x: number; readonly y: number }>; readonly maxRight: number; readonly maxBottom: number } {
  const positions = new Map<string, { readonly x: number; readonly y: number }>()
  if (ids.length === 0) return { positions, maxRight: startX, maxBottom: startY }

  const cols = Math.min(SINGLETON_MAX_COLS, ids.length)
  const colBottoms = new Array<number>(cols).fill(startY)
  const colWidths = new Array<number>(cols).fill(0)
  const placements: { readonly id: string; readonly col: number; readonly y: number }[] = []
  for (const id of ids) {
    let bestCol = 0
    for (let c = 1; c < cols; c++) {
      if (colBottoms[c]! < colBottoms[bestCol]!) bestCol = c
    }
    const y = colBottoms[bestCol]!
    const w = widthsById.get(id) ?? ANNOTATION_CARD_WIDTH
    const h = heightsById.get(id) ?? ANNOTATION_CARD_MIN_HEIGHT
    placements.push({ id, col: bestCol, y })
    colWidths[bestCol] = Math.max(colWidths[bestCol]!, w)
    colBottoms[bestCol] = y + h + CARD_GAP_Y
  }

  const colX: number[] = []
  let xCursor = startX
  for (let c = 0; c < cols; c++) {
    colX.push(xCursor)
    xCursor += colWidths[c]! + SINGLETON_GAP_X
  }

  for (const item of placements) {
    positions.set(item.id, { x: colX[item.col]!, y: item.y })
  }

  const maxRight = colX[cols - 1]! + colWidths[cols - 1]!
  const maxBottom = Math.max(...colBottoms) - CARD_GAP_Y
  return { positions, maxRight, maxBottom }
}

export function computeTidyLayout(
  record: { readonly materials: readonly MaterialSummary[]; readonly annotations: readonly Annotation[] },
  measuredHeights?: ReadonlyMap<string, number>,
  materialHeights?: ReadonlyMap<string, number>,
  materialGeometries?: ReadonlyMap<string, MaterialAnchorGeometry>,
): TidyLayoutPlan {
  const matPlans: { readonly materialId: string; readonly x: number; readonly y: number; readonly pinned: boolean }[] = []
  const annPlans: { readonly id: string; readonly x: number; readonly y: number; readonly pinned: boolean }[] = []

  const expandedMaterials = record.materials.filter((m) => m.presentation === 'expanded')
  const collapsedMaterials = record.materials.filter((m) => m.presentation !== 'expanded')
  const collapsedArticleIds = new Set(
    collapsedMaterials
      .map((m) => m.articleAnnotationId)
      .filter((id): id is string => id !== null),
  )
  const matById = new Map(record.materials.map((m) => [m.id, m]))
  const anchorStats = collectMaterialAnchorStats(record.annotations)

  const graph = resolveEffectiveGraph(record.materials, record.annotations)
  const widthsById = new Map<string, number>()
  const heightsById = new Map<string, number>()
  for (const ann of graph.visibleAnns) {
    const isMaterialProxy = collapsedArticleIds.has(ann.id)
    const width = annotationWidthOf(ann, { isMaterialProxy })
    const inlinedContexts = graph.inlineState.inlinedEntriesByHostId.get(ann.id)?.map((entry) => entry.annotation)
    widthsById.set(ann.id, width)
    heightsById.set(
      ann.id,
      measuredHeights?.get(ann.id) ?? ann.layout.height ?? estimateAnnotationHeight(ann, {
        isMaterialProxy,
        width,
        inlinedContexts,
        excludedReplyIds: graph.inlineState.effectivelyInlinedIds,
      }),
    )
  }

  // Zone ranking: expanded materials -> collapsed materials -> synthesis
  const zoneRank = new Map<string, number>()
  let nextRank = 0
  for (const m of expandedMaterials) zoneRank.set(`expanded:${m.id}`, nextRank++)
  for (const m of collapsedMaterials) zoneRank.set(`collapsed:${m.id}`, nextRank++)
  zoneRank.set('synthesis', nextRank++)

  // Zone partitioning
  const ancExpanded = new Map<string, Set<string>>()
  const ancCollapsed = new Map<string, Set<string>>()
  for (const id of graph.topoOrder) {
    const exp = new Set<string>()
    const col = new Set<string>()
    for (const ref of graph.expandedAnchorsById.get(id) ?? []) exp.add(ref.materialId)
    for (const cid of graph.directCollapsedById.get(id) ?? []) col.add(cid)
    for (const pid of graph.parentsById.get(id) ?? []) {
      for (const mId of ancExpanded.get(pid) ?? []) exp.add(mId)
      for (const cId of ancCollapsed.get(pid) ?? []) col.add(cId)
    }
    ancExpanded.set(id, exp)
    ancCollapsed.set(id, col)
  }

  const collapsedArticleZoneById = new Map<string, string>()
  for (const [matId, annId] of graph.collapsedArticleAnnByMat) {
    collapsedArticleZoneById.set(annId, `collapsed:${matId}`)
  }

  const zoneOf = new Map<string, string | null>()
  for (const id of graph.topoOrder) {
    const fixedCollapsed = collapsedArticleZoneById.get(id)
    if (fixedCollapsed) {
      zoneOf.set(id, fixedCollapsed)
      continue
    }
    const exp = ancExpanded.get(id)!
    const col = ancCollapsed.get(id)!
    if (exp.size === 1 && col.size === 0) {
      const [onlyMat] = exp
      zoneOf.set(id, `expanded:${onlyMat}`)
    } else if (exp.size === 0 && col.size === 1) {
      const [onlyMat] = col
      zoneOf.set(id, `collapsed:${onlyMat}`)
    } else if (exp.size + col.size >= 2) {
      zoneOf.set(id, 'synthesis')
    } else {
      zoneOf.set(id, null)
    }
  }

  // Pass 2 (reverse topo): pull unassigned ancestors into their downstream material/synthesis zone
  for (let i = graph.topoOrder.length - 1; i >= 0; i--) {
    const id = graph.topoOrder[i]!
    if (zoneOf.get(id) !== null) continue
    const childZones = new Set<string>()
    for (const cid of graph.childrenById.get(id) ?? []) {
      const z = zoneOf.get(cid)
      if (z) childZones.add(z)
    }
    if (childZones.size === 1) {
      const [onlyZone] = childZones
      zoneOf.set(id, onlyZone!)
    } else if (childZones.size >= 2) {
      let bestZone: string | null = null
      let bestRank = Infinity
      for (const z of childZones) {
        const r = zoneRank.get(z) ?? Infinity
        if (r < bestRank) {
          bestRank = r
          bestZone = z
        }
      }
      if (bestZone) zoneOf.set(id, bestZone)
    }
  }

  // Pass 3 (forward topo): attach any remaining unassigned descendants of zoned nodes
  for (const id of graph.topoOrder) {
    if (zoneOf.get(id) !== null) continue
    const parentZones = new Set<string>()
    for (const pid of graph.parentsById.get(id) ?? []) {
      const z = zoneOf.get(pid)
      if (z) parentZones.add(z)
    }
    if (parentZones.size === 1) {
      const [onlyZone] = parentZones
      zoneOf.set(id, onlyZone!)
    } else if (parentZones.size >= 2) {
      zoneOf.set(id, 'synthesis')
    }
  }

  const zoneNodes = new Map<string, string[]>()
  const standaloneIds: string[] = []
  for (const ann of graph.visibleAnns) {
    const z = zoneOf.get(ann.id)
    if (!z) {
      standaloneIds.push(ann.id)
    } else {
      let list = zoneNodes.get(z)
      if (!list) zoneNodes.set(z, list = [])
      list.push(ann.id)
    }
  }

  const placedMat = new Map<string, Box>()
  const placedAnn = new Map<string, Box>()
  const recordAnnPlan = (id: string, x: number, y: number) => {
    const cx = clampCoord(x)
    const cy = clampCoord(y)
    const w = widthsById.get(id) ?? ANNOTATION_CARD_WIDTH
    const h = heightsById.get(id) ?? ANNOTATION_CARD_MIN_HEIGHT
    placedAnn.set(id, { x: cx, y: cy, width: w, height: h })
    annPlans.push({ id, x: cx, y: cy, pinned: false })
  }

  // 1. Expanded Material Zones (left-to-right)
  let cursorX = ORIGIN_X
  for (const mat of expandedMaterials) {
    const matHeight = materialHeights?.get(mat.id) ?? mat.layout.height
    const matX = clampCoord(cursorX)
    const matY = ORIGIN_Y
    const matBox: Box = { x: matX, y: matY, width: mat.layout.width, height: matHeight }
    placedMat.set(mat.id, matBox)
    matPlans.push({ materialId: mat.id, x: matX, y: matY, pinned: false })

    const nodes = zoneNodes.get(`expanded:${mat.id}`) ?? []
    const geom = materialGeometries?.get(mat.id)
    const stats = anchorStats.get(mat.id)
    const anchorCenterY = new Map<string, number>()
    for (const id of nodes) {
      const refs = (graph.expandedAnchorsById.get(id) ?? []).filter((r) => r.materialId === mat.id)
      if (refs.length === 0) continue
      const avgY = refs.reduce(
        (sum, ref) => sum + estimateAnchorLocalCenterY(ref, mat, matHeight, geom, stats),
        0,
      ) / refs.length
      anchorCenterY.set(id, avgY)
    }

    const dag = layoutLayeredDag({
      nodeIds: nodes,
      parentsById: graph.parentsById,
      childrenById: graph.childrenById,
      widthsById,
      heightsById,
      annById: graph.annById,
      anchorCenterY,
      lockAnchoredL0Order: true,
      anchorWeight: 2,
      minTop: 0,
      normalizeTopToZero: false,
    })

    const marginX = matX + mat.layout.width + READER_MARGIN_X
    for (const [id, pos] of dag.positions) {
      recordAnnPlan(id, marginX + pos.x, matY + pos.y)
    }

    cursorX = matX + mat.layout.width + (dag.width > 0 ? READER_MARGIN_X + dag.width : 0) + ZONE_GAP_X
  }

  // 2. Middle Workspace Area: Collapsed Material Clusters + Standalone Components
  const hasExpanded = expandedMaterials.length > 0
  const sideX = hasExpanded ? cursorX : ORIGIN_X
  let sideY = ORIGIN_Y
  let middleMaxRight = sideX
  let middleHasContent = false

  // Topologically order collapsed materials if replies link across collapsed clusters
  const collapsedDeps = new Map<string, Set<string>>()
  for (const m of collapsedMaterials) collapsedDeps.set(m.id, new Set())
  for (const m of collapsedMaterials) {
    for (const id of zoneNodes.get(`collapsed:${m.id}`) ?? []) {
      for (const pid of graph.parentsById.get(id) ?? []) {
        const pz = zoneOf.get(pid)
        if (pz && pz.startsWith('collapsed:')) {
          const pMatId = pz.slice('collapsed:'.length)
          if (pMatId !== m.id) collapsedDeps.get(m.id)!.add(pMatId)
        }
      }
    }
  }
  const orderedCollapsed: MaterialSummary[] = []
  const placedCollapsed = new Set<string>()
  while (orderedCollapsed.length < collapsedMaterials.length) {
    let picked: MaterialSummary | undefined
    for (const m of collapsedMaterials) {
      if (placedCollapsed.has(m.id)) continue
      const deps = collapsedDeps.get(m.id)!
      if ([...deps].every((d) => placedCollapsed.has(d))) {
        picked = m
        break
      }
    }
    if (!picked) {
      picked = collapsedMaterials.find((m) => !placedCollapsed.has(m.id))!
    }
    placedCollapsed.add(picked.id)
    orderedCollapsed.push(picked)
  }

  for (const mat of orderedCollapsed) {
    const nodes = zoneNodes.get(`collapsed:${mat.id}`) ?? []
    if (nodes.length === 0) {
      matPlans.push({ materialId: mat.id, x: clampCoord(sideX), y: clampCoord(sideY), pinned: false })
      continue
    }
    const pinnedL0 = mat.articleAnnotationId ? new Set([mat.articleAnnotationId]) : undefined
    const dag = layoutLayeredDag({
      nodeIds: nodes,
      parentsById: graph.parentsById,
      childrenById: graph.childrenById,
      widthsById,
      heightsById,
      annById: graph.annById,
      anchorCenterY: new Map(),
      pinnedL0Ids: pinnedL0,
      lockAnchoredL0Order: true,
      anchorWeight: 0,
      minTop: 0,
      normalizeTopToZero: true,
    })

    for (const [id, pos] of dag.positions) {
      recordAnnPlan(id, sideX + pos.x, sideY + pos.y)
    }
    const articlePos = mat.articleAnnotationId ? dag.positions.get(mat.articleAnnotationId) : undefined
    matPlans.push({
      materialId: mat.id,
      x: clampCoord(sideX + (articlePos?.x ?? 0)),
      y: clampCoord(sideY + (articlePos?.y ?? 0)),
      pinned: false,
    })
    middleHasContent = true
    middleMaxRight = Math.max(middleMaxRight, sideX + dag.width)
    sideY += dag.height + CLUSTER_GAP_Y
  }

  // Partition pure standalone annotations into Weakly Connected Components
  const standaloneSet = new Set(standaloneIds)
  const wccVisited = new Set<string>()
  const multiStandalone: { readonly ids: readonly string[]; readonly minCreatedAt: number }[] = []
  const singleStandalone: string[] = []

  for (const seed of standaloneIds) {
    if (wccVisited.has(seed)) continue
    const comp: string[] = []
    const queue = [seed]
    wccVisited.add(seed)
    while (queue.length > 0) {
      const cur = queue.shift()!
      comp.push(cur)
      for (const nxt of [...(graph.parentsById.get(cur) ?? []), ...(graph.childrenById.get(cur) ?? [])]) {
        if (standaloneSet.has(nxt) && !wccVisited.has(nxt)) {
          wccVisited.add(nxt)
          queue.push(nxt)
        }
      }
    }
    if (comp.length === 1) {
      singleStandalone.push(comp[0]!)
    } else {
      const minCreatedAt = Math.min(...comp.map((id) => graph.annById.get(id)?.createdAt ?? 0))
      multiStandalone.push({ ids: comp, minCreatedAt })
    }
  }

  multiStandalone.sort((a, b) => a.minCreatedAt - b.minCreatedAt)
  for (const wcc of multiStandalone) {
    const dag = layoutLayeredDag({
      nodeIds: wcc.ids,
      parentsById: graph.parentsById,
      childrenById: graph.childrenById,
      widthsById,
      heightsById,
      annById: graph.annById,
      anchorCenterY: new Map(),
      lockAnchoredL0Order: false,
      anchorWeight: 0,
      minTop: 0,
      normalizeTopToZero: true,
    })
    for (const [id, pos] of dag.positions) {
      recordAnnPlan(id, sideX + pos.x, sideY + pos.y)
    }
    middleHasContent = true
    middleMaxRight = Math.max(middleMaxRight, sideX + dag.width)
    sideY += dag.height + CLUSTER_GAP_Y
  }

  if (singleStandalone.length > 0) {
    singleStandalone.sort((a, b) => compareAnnotations(graph.annById.get(a), graph.annById.get(b)))
    const shelf = packSingletonShelf(singleStandalone, widthsById, heightsById, sideX, sideY)
    for (const [id, pos] of shelf.positions) {
      recordAnnPlan(id, pos.x, pos.y)
    }
    middleHasContent = true
    middleMaxRight = Math.max(middleMaxRight, shelf.maxRight)
  }

  // 3. Cross-Material Synthesis Zone
  const synthesisNodes = zoneNodes.get('synthesis') ?? []
  if (synthesisNodes.length > 0) {
    const synthesisSet = new Set(synthesisNodes)
    const synthX = middleHasContent
      ? middleMaxRight + SYNTHESIS_GAP_X
      : hasExpanded
        ? cursorX - ZONE_GAP_X + SYNTHESIS_GAP_X
        : ORIGIN_X

    const synthAnchorY = new Map<string, number>()
    for (const id of synthesisNodes) {
      const targets: number[] = []
      for (const pid of graph.parentsById.get(id) ?? []) {
        if (synthesisSet.has(pid)) continue
        const pBox = placedAnn.get(pid)
        if (pBox) targets.push(pBox.y + pBox.height / 2)
      }
      for (const ref of graph.expandedAnchorsById.get(id) ?? []) {
        const mat = matById.get(ref.materialId)
        const matBox = placedMat.get(ref.materialId)
        if (!mat || !matBox) continue
        const localY = estimateAnchorLocalCenterY(
          ref,
          mat,
          matBox.height,
          materialGeometries?.get(mat.id),
          anchorStats.get(mat.id),
        )
        targets.push(matBox.y + localY)
      }
      if (targets.length > 0) {
        synthAnchorY.set(id, targets.reduce((s, y) => s + y, 0) / targets.length)
      }
    }

    const dag = layoutLayeredDag({
      nodeIds: synthesisNodes,
      parentsById: graph.parentsById,
      childrenById: graph.childrenById,
      widthsById,
      heightsById,
      annById: graph.annById,
      anchorCenterY: synthAnchorY,
      lockAnchoredL0Order: false,
      anchorWeight: 1.5,
      minTop: ORIGIN_Y,
      normalizeTopToZero: false,
    })

    for (const [id, pos] of dag.positions) {
      recordAnnPlan(id, synthX + pos.x, pos.y)
    }
  }

  return { materials: matPlans, annotations: annPlans }
}
