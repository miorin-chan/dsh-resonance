import { MAX_QUOTE, type Rect } from '../core/contract.js'
import { findTextAnchorMatch } from '../core/geometry.js'

export interface QuoteMatchOptions {
  readonly occurrence?: number
  readonly contextBefore?: string
  readonly contextAfter?: string
}

export interface PdfRawTextItem {
  readonly str: string
  readonly transform: readonly number[]
  readonly width: number
  readonly height: number
  readonly hasEOL: boolean
}

export interface PdfViewportInfo {
  readonly width: number
  readonly height: number
  readonly transform: readonly number[]
}

interface NormalizedSpan {
  readonly start: number
  readonly end: number
}

interface NormalizedText {
  readonly norm: string
  readonly spans: readonly NormalizedSpan[]
}

function collectMatches(haystack: string, needle: string): number[] {
  const matches: number[] = []
  if (!needle || needle.length > haystack.length) return matches
  let cursor = 0
  while (cursor <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, cursor)
    if (idx < 0) break
    matches.push(idx)
    cursor = idx + 1
  }
  return matches
}

function buildWhitespaceNormalized(text: string): NormalizedText {
  let norm = ''
  const spans: NormalizedSpan[] = []
  let i = 0
  while (i < text.length) {
    if (/\s/.test(text[i]!)) {
      const start = i
      while (i < text.length && /\s/.test(text[i]!)) i++
      if (norm.length > 0 && i < text.length) {
        norm += ' '
        spans.push({ start, end: i })
      }
      continue
    }
    norm += text[i]
    spans.push({ start: i, end: i + 1 })
    i++
  }
  return { norm, spans }
}

function selectMatchIndex(
  haystack: string,
  needle: string,
  matches: readonly number[],
  options?: QuoteMatchOptions,
): number | null {
  if (matches.length === 0) return null
  if (options?.occurrence !== undefined) {
    if (options.occurrence < 1 || options.occurrence > matches.length) return null
    return matches[options.occurrence - 1]!
  }
  if (matches.length === 1) return matches[0]!
  return findTextAnchorMatch(haystack, needle, {
    contextBefore: options?.contextBefore,
    contextAfter: options?.contextAfter,
  })
}

/** Resolve a quote inside UTF-16 text/Markdown source, falling back to whitespace-normalized matching. */
export function resolveTextQuoteSpan(
  source: string,
  quote: string,
  options?: QuoteMatchOptions,
): { readonly start: number; readonly end: number; readonly quote: string } | null {
  if (!quote.trim()) return null

  const exactMatches = collectMatches(source, quote)
  const exactSatisfied = exactMatches.length > 0
    && (options?.occurrence === undefined || options.occurrence <= exactMatches.length)
  if (exactSatisfied) {
    const start = selectMatchIndex(source, quote, exactMatches, options)
    if (start === null) return null
    const end = start + quote.length
    if (end > source.length || quote.length > MAX_QUOTE) return null
    return { start, end, quote }
  }

  const normQuote = quote.trim().replace(/\s+/g, ' ')
  if (!normQuote) return null
  const { norm, spans } = buildWhitespaceNormalized(source)
  const normMatches = collectMatches(norm, normQuote)
  const normIdx = selectMatchIndex(norm, normQuote, normMatches, {
    occurrence: options?.occurrence,
    contextBefore: options?.contextBefore?.trim().replace(/\s+/g, ' '),
    contextAfter: options?.contextAfter?.trim().replace(/\s+/g, ' '),
  })
  if (normIdx === null) return null

  const start = spans[normIdx]?.start
  const end = spans[normIdx + normQuote.length - 1]?.end
  if (start === undefined || end === undefined || end <= start) return null
  const resolved = source.slice(start, end)
  if (!resolved.trim() || resolved.length > MAX_QUOTE) return null
  return { start, end, quote: resolved }
}

interface CharLocation {
  readonly itemIdx: number
  readonly charIdx: number
}

function buildCompactText(
  text: string,
): { readonly compact: string; readonly indices: readonly number[] } {
  let compact = ''
  const indices: number[] = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]!
    // Strip soft line-break hyphens ("word-\nbreak" -> "wordbreak") during compact PDF matching.
    if (ch === '-' && i > 0 && !/\s/.test(text[i - 1]!)) {
      const next = text[i + 1]
      const next2 = text[i + 2]
      if (next === '\n' || (next === '\r' && next2 === '\n')) {
        i += next === '\r' ? 3 : 2
        while (i < text.length && /[ \t]/.test(text[i]!)) i++
        continue
      }
    }
    if (/\s/.test(ch)) {
      i++
      continue
    }
    compact += ch
    indices.push(i)
    i++
  }
  return { compact, indices }
}

function round5(value: number): number {
  return Math.round(value * 100_000) / 100_000
}

function clampRect(rawX1: number, rawY1: number, rawX2: number, rawY2: number): Rect | null {
  const minX = Math.max(0, Math.min(1, rawX1))
  const minY = Math.max(0, Math.min(1, rawY1))
  const maxX = Math.max(0, Math.min(1, rawX2))
  const maxY = Math.max(0, Math.min(1, rawY2))
  if (maxX <= minX || maxY <= minY) return null

  const x = Math.min(0.99999, Math.max(0, round5(minX)))
  const y = Math.min(0.99999, Math.max(0, round5(minY)))
  let width = Math.max(0.00001, round5(maxX - x))
  let height = Math.max(0.00001, round5(maxY - y))
  if (x + width > 1) width = Math.max(0.00001, Math.floor((1 - x) * 100_000) / 100_000)
  if (y + height > 1) height = Math.max(0.00001, Math.floor((1 - y) * 100_000) / 100_000)
  if (x + width > 1 || y + height > 1 || width <= 0 || height <= 0) return null
  return { x, y, width, height }
}

function projectPdfItemSpanRect(
  item: PdfRawTextItem,
  charStart: number,
  charEnd: number,
  viewport: PdfViewportInfo,
): Rect | null {
  const len = item.str.length
  if (len <= 0 || charEnd <= charStart || viewport.width <= 0 || viewport.height <= 0) return null
  const [ta = 1, tb = 0, tc = 0, td = 1, tx = 0, ty = 0] = item.transform
  const baseLen = Math.hypot(ta, tb)
  const upLen = Math.hypot(tc, td)
  const ux = baseLen > 1e-6 ? ta / baseLen : 1
  const uy = baseLen > 1e-6 ? tb / baseLen : 0
  const vx = upLen > 1e-6 ? tc / upLen : -uy
  const vy = upLen > 1e-6 ? td / upLen : ux

  const h = item.height > 0 ? item.height : (upLen || baseLen || 10)
  const itemW = item.width > 0 ? item.width : Math.max(h * 0.5 * len, 4)
  const s0 = (charStart / len) * itemW
  const s1 = (charEnd / len) * itemW
  const v0 = -0.2 * h
  const v1 = 0.9 * h

  const [t0 = 1, t1 = 0, t2 = 0, t3 = -1, t4 = 0, t5 = viewport.height] = viewport.transform
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity

  for (const s of [s0, s1]) {
    for (const v of [v0, v1]) {
      const px = tx + ux * s + vx * v
      const py = ty + uy * s + vy * v
      const vxCoord = t0 * px + t2 * py + t4
      const vyCoord = t1 * px + t3 * py + t5
      const nx = vxCoord / viewport.width
      const ny = vyCoord / viewport.height
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null
      minX = Math.min(minX, nx)
      minY = Math.min(minY, ny)
      maxX = Math.max(maxX, nx)
      maxY = Math.max(maxY, ny)
    }
  }

  return clampRect(minX, minY, maxX, maxY)
}

function mergeLineRects(rects: readonly Rect[]): Rect[] {
  if (rects.length === 0) return []
  const merged: Rect[] = [{ ...rects[0]! }]
  for (let i = 1; i < rects.length; i++) {
    const prev = merged[merged.length - 1]!
    const curr = rects[i]!
    const overlapY = Math.max(0, Math.min(prev.y + prev.height, curr.y + curr.height) - Math.max(prev.y, curr.y))
    const minH = Math.min(prev.height, curr.height)
    const maxH = Math.max(prev.height, curr.height)
    const sameLine = minH > 0
      && overlapY >= minH * 0.4
      && Math.abs(curr.y - prev.y) <= maxH * 0.5
      && curr.x >= prev.x - 0.01
      && curr.x - (prev.x + prev.width) <= maxH * 1.6
    if (sameLine) {
      const combined = clampRect(
        Math.min(prev.x, curr.x),
        Math.min(prev.y, curr.y),
        Math.max(prev.x + prev.width, curr.x + curr.width),
        Math.max(prev.y + prev.height, curr.y + curr.height),
      )
      if (combined) {
        merged[merged.length - 1] = combined
        continue
      }
    }
    merged.push({ ...curr })
  }
  return merged.slice(0, 200)
}

/** Locate a quote across a PDF page's text items and return canonical quote text plus normalized [0,1] rects. */
export function locatePdfTextItems(
  items: readonly PdfRawTextItem[],
  viewport: PdfViewportInfo,
  quote: string,
  options?: QuoteMatchOptions,
): { readonly quote: string; readonly rects: readonly Rect[] } | null {
  if (!quote.trim() || items.length === 0) return null

  let rawFull = ''
  const rawCharMap: (CharLocation | null)[] = []
  for (let itemIdx = 0; itemIdx < items.length; itemIdx++) {
    const item = items[itemIdx]!
    for (let charIdx = 0; charIdx < item.str.length; charIdx++) {
      rawFull += item.str[charIdx]
      rawCharMap.push({ itemIdx, charIdx })
    }
    rawFull += item.hasEOL ? '\n' : ' '
    rawCharMap.push(null)
  }

  const fullText = rawFull.trimEnd()
  const charMap = rawCharMap.slice(0, fullText.length)
  if (!fullText) return null

  let matchStart = -1
  let matchEnd = -1

  // Pass 1: exact match
  const exactMatches = collectMatches(fullText, quote)
  const exactSatisfied = exactMatches.length > 0
    && (options?.occurrence === undefined || options.occurrence <= exactMatches.length)
  if (exactSatisfied) {
    const idx = selectMatchIndex(fullText, quote, exactMatches, options)
    if (idx !== null) {
      matchStart = idx
      matchEnd = idx + quote.length
    }
  }

  // Pass 2: whitespace-normalized match
  if (matchStart < 0) {
    const normQuote = quote.trim().replace(/\s+/g, ' ')
    if (normQuote) {
      const { norm, spans } = buildWhitespaceNormalized(fullText)
      const normMatches = collectMatches(norm, normQuote)
      const normSatisfied = normMatches.length > 0
        && (options?.occurrence === undefined || options.occurrence <= normMatches.length)
      if (normSatisfied) {
        const idx = selectMatchIndex(norm, normQuote, normMatches, {
          occurrence: options?.occurrence,
          contextBefore: options?.contextBefore?.trim().replace(/\s+/g, ' '),
          contextAfter: options?.contextAfter?.trim().replace(/\s+/g, ' '),
        })
        if (idx !== null) {
          const first = spans[idx]
          const last = spans[idx + normQuote.length - 1]
          if (first && last) {
            matchStart = first.start
            matchEnd = last.end
          }
        }
      }
    }
  }

  // Pass 3: compact match without whitespace or line-break hyphens
  if (matchStart < 0) {
    const compactQuote = buildCompactText(quote).compact
    if (compactQuote.length >= 2) {
      const { compact, indices } = buildCompactText(fullText)
      const compactMatches = collectMatches(compact, compactQuote)
      if (compactMatches.length > 0) {
        const idx = selectMatchIndex(compact, compactQuote, compactMatches, {
          occurrence: options?.occurrence,
          contextBefore: options?.contextBefore ? buildCompactText(options.contextBefore).compact : undefined,
          contextAfter: options?.contextAfter ? buildCompactText(options.contextAfter).compact : undefined,
        })
        if (idx !== null) {
          const start = indices[idx]
          const last = indices[idx + compactQuote.length - 1]
          if (start !== undefined && last !== undefined) {
            matchStart = start
            matchEnd = last + 1
          }
        }
      }
    }
  }

  if (matchStart < 0 || matchEnd <= matchStart) return null

  const itemRanges = new Map<number, { start: number; end: number }>()
  for (let i = matchStart; i < matchEnd; i++) {
    const loc = charMap[i]
    if (!loc) continue
    const existing = itemRanges.get(loc.itemIdx)
    if (!existing) {
      itemRanges.set(loc.itemIdx, { start: loc.charIdx, end: loc.charIdx + 1 })
    } else {
      existing.start = Math.min(existing.start, loc.charIdx)
      existing.end = Math.max(existing.end, loc.charIdx + 1)
    }
  }

  const rawRects: Rect[] = []
  for (const [itemIdx, span] of itemRanges) {
    const item = items[itemIdx]!
    if (!item.str.slice(span.start, span.end).trim()) continue
    const rect = projectPdfItemSpanRect(item, span.start, span.end, viewport)
    if (rect) rawRects.push(rect)
  }

  const rects = mergeLineRects(rawRects)
  if (rects.length === 0) return null

  const rawResolved = fullText.slice(matchStart, matchEnd).trim()
  const resolvedQuote = (rawResolved || quote.trim()).slice(0, MAX_QUOTE)
  if (!resolvedQuote) return null
  return { quote: resolvedQuote, rects }
}
