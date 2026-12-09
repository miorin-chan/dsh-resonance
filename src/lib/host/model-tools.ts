import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import {
  activeAnnotationVersionOf, annotationVersionsOf, MAX_QUOTE, MAX_TEXT, sameAnchor,
  type Anchor, type Annotation, type AnnotationInput, type MaterialCode, type MaterialFormat,
} from '../core/contract.js'
import { classifyWorkbenchError, WorkbenchError } from '../core/errors.js'
import { filterAnnotations, findTextSearchMatches } from '../core/geometry.js'
import {
  addAnnotation, editAnnotation, markAnnotationDeletion, resolveAnnotation, resolveMaterial,
} from '../core/graph.js'
import { refId, refIds, type StoredMaterial, type WorkbenchRecord } from '../core/schema.js'
import { MATERIAL_SOURCE } from '../core/turn.js'
import { resolveTextQuoteSpan } from './anchor-resolve.js'
import { readOriginal } from './materials.js'
import type { PdfPageResult, PdfSearchResult } from './pdf-worker.js'
import type { WorkbenchHost } from './workbench-host.js'

const offset = z.number().int().min(0).default(0)
const revision = z.number().int().positive()
const pagination = { offset, limit: z.number().int().min(1).max(64).default(12) }
const nonBlankQuery = z.string().min(1).max(200)
  .refine((value) => value.trim().length > 0, 'Query must not be blank.')
const readInput = z.strictObject({
  materialId: refId,
  page: z.number().int().positive().default(1),
  offset: offset.describe('UTF-16 character offset for text/Markdown chunks (or long PDF page text), matching offsets from search_materials.'),
  visual: z.boolean().default(false),
  outline: z.boolean().default(false)
    .describe('Set true on a PDF to include its table-of-contents outline with 1-based page numbers.'),
})
const searchMaterialsInput = z.strictObject({
  query: nonBlankQuery.describe('Case-insensitive substring or phrase to find.'),
  materialId: refId.optional()
    .describe('Optional material code (M1) or ID to restrict the search to one original.'),
  limit: z.number().int().min(1).max(50).default(20)
    .describe('Maximum number of matches to return.'),
})
const empty = z.strictObject({})

const unit = z.number().min(0).max(1)
const rect = z.strictObject({ x: unit, y: unit, width: unit.gt(0), height: unit.gt(0) })
  .refine(({ x, y, width, height }) => x + width <= 1.000001 && y + height <= 1.000001, 'The rectangle must be inside the page.')
const quote = z.string().min(1).max(MAX_QUOTE)
const page = z.number().int().min(1)
const occurrence = z.number().int().min(1).optional()
  .describe('1-based match index when the quote appears more than once.')
const contextBefore = z.string().min(1).max(200).optional()
  .describe('Short snippet immediately preceding the quote to disambiguate duplicates.')
const contextAfter = z.string().min(1).max(200).optional()
  .describe('Short snippet immediately following the quote to disambiguate duplicates.')

const toolAnchor = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('article'),
    materialId: refId.describe('Material code (M1) or ID.'),
  }),
  z.strictObject({
    kind: z.literal('text'),
    materialId: refId.describe('Text or Markdown material code (M1) or ID.'),
    quote: quote.describe('Exact passage to highlight in the text/Markdown original.'),
    start: z.number().int().min(0).optional().describe('Optional UTF-16 start offset; omit to resolve by quote.'),
    end: z.number().int().positive().optional().describe('Optional UTF-16 end offset; must accompany start.'),
    occurrence,
    contextBefore,
    contextAfter,
  })
    .refine(
      ({ start, end }) => (start === undefined) === (end === undefined),
      'Provide both start and end, or omit both to resolve by quote.',
    )
    .refine(
      ({ start, end, quote }) => start === undefined || end === undefined || end - start === quote.length,
      'The text span must match the quote length.',
    ),
  z.strictObject({
    kind: z.literal('pdf-text'),
    materialId: refId.describe('PDF material code (M1) or ID.'),
    page: page.describe('1-based PDF page number.'),
    quote: quote.describe('Exact passage to highlight on that PDF page.'),
    rects: z.array(rect).min(1).max(200).optional()
      .describe('Optional normalized [0,1] page boxes; omit to compute automatically from quote.'),
    occurrence,
    contextBefore,
    contextAfter,
  }),
  z.strictObject({
    kind: z.literal('region'),
    materialId: refId.describe('PDF or image material code (M1) or ID.'),
    page: page.optional().describe('1-based page number (required for PDFs; defaults to 1 for images).'),
    rect: rect.describe('Normalized [0,1] top-left box {x, y, width, height} where (0,0) is top-left and (1,1) is bottom-right.'),
  }),
])

const toolAnnotationInput = z.strictObject({
  text: z.string().max(MAX_TEXT)
    .describe('Annotation text in Markdown (supports LaTeX math: `$...$` inline, `$$...$$` display; escape literal currency as `\\$`). Use "" for a standalone in-place highlight/region evidence mark.'),
  replyTo: refIds
    .describe('Annotation codes (A1) or IDs this entry replies to or cites as evidence. Use [] for standalone marks or top-level notes.'),
  anchor: toolAnchor.nullable()
    .describe('Optional original position anchor (text, pdf-text, region, or article), or null for an unanchored card.'),
})

const toolAnnotationEditInput = z.strictObject({
  text: z.string().max(MAX_TEXT)
    .describe('Revised annotation text in Markdown (supports LaTeX math: `$...$` inline, `$$...$$` display; escape literal currency as `\\$`). Appends a new immutable version while preserving earlier versions.'),
  replyTo: refIds.optional()
    .describe('Updated reply target codes (A1) or IDs. Omit to keep the current replyTo links.'),
  anchor: toolAnchor.nullable().optional()
    .describe('Updated original position anchor, or null to detach an anchor. Omit to keep the current anchor.'),
})

const TOOL_OUTPUT: ToolDefinition['output'] = {
  schema: { type: 'object' },
  render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

function reuseExistingAnchor(
  existing: Annotation | undefined,
  rawAnchor: z.output<typeof toolAnchor>,
  materialId: string,
): Anchor | null {
  const prev = existing?.anchor
  if (!prev || prev.materialId !== materialId || prev.kind !== rawAnchor.kind) return null
  switch (rawAnchor.kind) {
    case 'article':
      return prev
    case 'text':
      if (rawAnchor.start !== undefined && rawAnchor.end !== undefined) {
        const candidate: Anchor = { kind: 'text', materialId, start: rawAnchor.start, end: rawAnchor.end, quote: rawAnchor.quote }
        return sameAnchor(prev, candidate) ? prev : null
      }
      if (
        prev.kind === 'text'
        && prev.quote === rawAnchor.quote
        && rawAnchor.occurrence === undefined
        && rawAnchor.contextBefore === undefined
        && rawAnchor.contextAfter === undefined
      ) {
        return prev
      }
      return null
    case 'pdf-text':
      if (rawAnchor.rects !== undefined) {
        const candidate: Anchor = { kind: 'pdf-text', materialId, page: rawAnchor.page, quote: rawAnchor.quote, rects: rawAnchor.rects }
        return sameAnchor(prev, candidate) ? prev : null
      }
      if (
        prev.kind === 'pdf-text'
        && prev.page === rawAnchor.page
        && prev.quote === rawAnchor.quote
        && rawAnchor.occurrence === undefined
        && rawAnchor.contextBefore === undefined
        && rawAnchor.contextAfter === undefined
      ) {
        return prev
      }
      return null
    case 'region': {
      const candidate: Anchor = { kind: 'region', materialId, page: rawAnchor.page ?? 1, rect: rawAnchor.rect }
      return sameAnchor(prev, candidate) ? prev : null
    }
  }
}

async function resolveToolAnchorInput(
  host: WorkbenchHost,
  record: WorkbenchRecord,
  input: z.output<typeof toolAnnotationInput>,
  signal: AbortSignal,
  cwd: string,
  existing?: Annotation,
): Promise<AnnotationInput> {
  const replyTo = input.replyTo.map((ref) => resolveAnnotation(record, ref).id)
  if (new Set(replyTo).size !== replyTo.length) throw new WorkbenchError('duplicate-ids', 'replyTo targets must be distinct.')

  if (input.anchor === null) {
    if (!input.text.trim()) throw new WorkbenchError('insight-empty', 'An insight needs text or an original position.')
    return { text: input.text, replyTo, anchor: null }
  }

  const rawAnchor = input.anchor
  const material = resolveMaterial(record, rawAnchor.materialId)
  const reused = reuseExistingAnchor(existing, rawAnchor, material.id)
  if (reused) {
    return { text: input.text, replyTo, anchor: reused }
  }

  if (existing && record.materials.some((item) => item.articleAnnotationId === existing.id)) {
    throw new WorkbenchError('article-anchor-fixed', 'The article annotation stays linked to its original.')
  }

  if (rawAnchor.kind === 'article') {
    return { text: input.text, replyTo, anchor: { kind: 'article', materialId: material.id } }
  }

  if (rawAnchor.kind === 'text') {
    if (material.format !== 'text' && material.format !== 'markdown') {
      throw new WorkbenchError('anchor-format-mismatch', 'The position does not match the original format.')
    }
    const bytes = await readOriginal(host.ctx.attachments, material, signal, cwd)
    const source = new TextDecoder().decode(bytes)
    if (rawAnchor.start !== undefined && rawAnchor.end !== undefined) {
      if (source.slice(rawAnchor.start, rawAnchor.end) !== rawAnchor.quote) {
        throw new WorkbenchError('quote-mismatch', 'The quoted text does not match the original.')
      }
      return {
        text: input.text,
        replyTo,
        anchor: {
          kind: 'text',
          materialId: material.id,
          start: rawAnchor.start,
          end: rawAnchor.end,
          quote: rawAnchor.quote,
        },
      }
    }
    const resolved = resolveTextQuoteSpan(source, rawAnchor.quote, {
      occurrence: rawAnchor.occurrence,
      contextBefore: rawAnchor.contextBefore,
      contextAfter: rawAnchor.contextAfter,
    })
    if (!resolved) {
      throw new WorkbenchError('quote-mismatch', 'The quoted text does not match the original.')
    }
    return {
      text: input.text,
      replyTo,
      anchor: {
        kind: 'text',
        materialId: material.id,
        start: resolved.start,
        end: resolved.end,
        quote: resolved.quote,
      },
    }
  }

  if (rawAnchor.kind === 'pdf-text') {
    if (material.format !== 'pdf') {
      throw new WorkbenchError('anchor-format-mismatch', 'The position does not match the original format.')
    }
    const docKey = `${material.attachmentId}:${material.bytes}`
    const loadBytes = () => readOriginal(host.ctx.attachments, material, signal, cwd)
    if (rawAnchor.rects !== undefined) {
      const count = await host.pdfWorker.pageCount({ docKey, loadBytes }, signal)
      if (!count.ok) throw new Error(count.message)
      if (rawAnchor.page > count.pages) {
        throw new WorkbenchError('pdf-page-out-of-range', `This PDF has ${count.pages} pages.`, { pages: count.pages })
      }
      return {
        text: input.text,
        replyTo,
        anchor: {
          kind: 'pdf-text',
          materialId: material.id,
          page: rawAnchor.page,
          quote: rawAnchor.quote,
          rects: rawAnchor.rects,
        },
      }
    }
    const located = await host.pdfWorker.locateQuote({
      docKey,
      page: rawAnchor.page,
      quote: rawAnchor.quote,
      occurrence: rawAnchor.occurrence,
      contextBefore: rawAnchor.contextBefore,
      contextAfter: rawAnchor.contextAfter,
      loadBytes,
    }, signal)
    if (!located.ok) {
      if (located.errorCode === 'pdf-page-out-of-range' && located.pages !== undefined) {
        throw new WorkbenchError('pdf-page-out-of-range', located.message, { pages: located.pages })
      }
      if (located.errorCode === 'quote-mismatch') {
        throw new WorkbenchError('quote-mismatch', located.message)
      }
      throw new Error(located.message)
    }
    return {
      text: input.text,
      replyTo,
      anchor: {
        kind: 'pdf-text',
        materialId: material.id,
        page: rawAnchor.page,
        quote: located.quote,
        rects: located.rects,
      },
    }
  }

  // region anchor
  if (material.format === 'image') {
    const targetPage = rawAnchor.page ?? 1
    if (targetPage !== 1) {
      throw new WorkbenchError('anchor-format-mismatch', 'The position does not match the original format.')
    }
    return {
      text: input.text,
      replyTo,
      anchor: { kind: 'region', materialId: material.id, page: 1, rect: rawAnchor.rect },
    }
  }
  if (material.format === 'pdf') {
    if (rawAnchor.page === undefined) {
      throw new WorkbenchError('anchor-format-mismatch', 'The position does not match the original format.')
    }
    const count = await host.pdfWorker.pageCount({
      docKey: `${material.attachmentId}:${material.bytes}`,
      loadBytes: () => readOriginal(host.ctx.attachments, material, signal, cwd),
    }, signal)
    if (!count.ok) throw new Error(count.message)
    if (rawAnchor.page > count.pages) {
      throw new WorkbenchError('pdf-page-out-of-range', `This PDF has ${count.pages} pages.`, { pages: count.pages })
    }
    return {
      text: input.text,
      replyTo,
      anchor: { kind: 'region', materialId: material.id, page: rawAnchor.page, rect: rawAnchor.rect },
    }
  }
  throw new WorkbenchError('anchor-format-mismatch', 'The position does not match the original format.')
}

function stepError(error: unknown) {
  const classified = classifyWorkbenchError(error)
  return {
    error: classified
      ? { code: classified.code, ...(classified.params ? { params: classified.params } : {}) }
      : { message: error instanceof Error ? error.message : String(error) },
  }
}

function isAborted(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === 'AbortError')
}

export function modelTools(host: WorkbenchHost): ToolDefinition[] {
  function tool<S extends z.ZodType>(
    name: string,
    description: string,
    schema: S,
    execute: (args: z.output<S>, exec: ToolRunContext) => Promise<object> | object,
  ): ToolDefinition {
    const { $schema, ...parameters } = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' })
    return {
      name,
      description,
      parameters,
      output: TOOL_OUTPUT,
      async execute(input, exec) {
        return execute(schema.parse(input), exec)
      },
    }
  }

  return [
    tool(
      'list_annotations',
      'Read workbench annotations with their code (A1, ...), anchor, author, revision, version counts, and reply links. Supply short codes or IDs for exact lookup, or filter and page through annotations. Set includeHistory=true to inspect immutable prior versions.',
      z.strictObject({
        ids: refIds.optional()
          .describe('Exact annotation codes (A1) or IDs to read; overrides filters and pagination when set.'),
        query: nonBlankQuery.optional()
          .describe('Case-insensitive substring matching annotation text, quoted passages, codes, or material names.'),
        author: z.enum(['user', 'model']).optional()
          .describe('Filter by annotation author.'),
        materialId: refId.optional()
          .describe('Filter annotations anchored to a material code (M1) or ID.'),
        pendingDeletion: z.boolean().optional()
          .describe('Filter by pending-deletion flag.'),
        includeHistory: z.boolean().default(false)
          .describe('Set true to include the full immutable version history (`versions`) of each returned annotation.'),
        ...pagination,
      }),
      async ({ ids, query, author, materialId, pendingDeletion, includeHistory, offset, limit }, exec) => {
        const run = host.active(exec)
        const sessionId = run.agent.id
        const cwd = host.workspaceOf(run.agent.session)
        const record = await host.store.read(cwd, exec.signal)
        const exactRefs = ids && ids.length > 0 ? ids : undefined
        const preResolved = exactRefs
          ? exactRefs.flatMap((ref) => {
              const norm = ref.trim().toUpperCase()
              const found = record.annotations.find((item) => item.id === ref || item.code === norm)
              return found ? [found] : []
            })
          : undefined
        const preIds = preResolved?.map((item) => item.id) ?? []
        const preCodes = preResolved?.length ? preResolved.map((item) => item.code) : undefined
        const trimmedQuery = !exactRefs && query !== undefined ? query.trim() : undefined
        const preMaterial = !exactRefs && materialId !== undefined
          ? record.materials.find((item) => item.id === materialId || item.code === materialId.trim().toUpperCase())
          : undefined
        host.activity.toolStart(
          sessionId,
          {
            callId: exec.callId,
            tool: 'list_annotations',
            detail: { kind: 'list-annotations', ...(preCodes ? { codes: preCodes } : {}), ...(trimmedQuery ? { query: trimmedQuery } : {}) },
            ...(preMaterial ? { materialId: preMaterial.id } : {}),
            annotationIds: preIds,
          },
          preCodes
            ? { kind: 'reading-annotations', codes: preCodes, annotationIds: preIds }
            : { kind: 'listing-annotations', ...(trimmedQuery ? { query: trimmedQuery } : {}), annotationIds: [] },
        )
        try {
          let result: { readonly items: readonly Annotation[]; readonly nextOffset: number | null }
          let resolvedCodes = preCodes
          if (exactRefs) {
            const resolved = exactRefs.map((ref) => resolveAnnotation(record, ref))
            resolvedCodes = resolved.map((item) => item.code)
            result = { items: resolved, nextOffset: null }
          } else {
            const targetMaterial = materialId !== undefined ? resolveMaterial(record, materialId) : undefined
            const materialsById = new Map(record.materials.map((item) => [item.id, item]))
            const filtered = filterAnnotations(record.annotations, {
              query: trimmedQuery,
              filter: author ?? 'all',
              materialId: targetMaterial?.id,
              pendingDeletion,
              materialsById,
            })
            result = paginate(filtered, offset, limit)
          }
          const items = result.items.map((item) => {
            const versions = annotationVersionsOf(item)
            const activeVersion = activeAnnotationVersionOf(item)
            const { versions: _omitted, ...rest } = item
            return includeHistory
              ? { ...rest, activeVersion, totalVersions: versions.length, versions }
              : { ...rest, activeVersion, totalVersions: versions.length }
          })
          host.activity.toolEnd(sessionId, exec.callId, 'done', {
            detail: { kind: 'list-annotations', ...(resolvedCodes ? { codes: resolvedCodes } : {}), ...(trimmedQuery ? { query: trimmedQuery } : {}), count: items.length },
            annotationIds: result.items.map((item) => item.id),
          })
          return { items, nextOffset: result.nextOffset }
        } catch (error) {
          host.activity.toolEnd(sessionId, exec.callId, 'error', stepError(error))
          throw error
        }
      },
    ),
    tool(
      'list_materials',
      'List the codes (M1, ...), names, formats, and IDs of originals in this workbench. Set outline=true to include PDF page counts and table-of-contents outlines, or use search_materials / read_material to inspect content.',
      z.strictObject({
        ...pagination,
        outline: z.boolean().default(false)
          .describe('Set true to include PDF page counts and table-of-contents outlines.'),
      }),
      async ({ offset, limit, outline }, exec) => {
        const run = host.active(exec)
        const sessionId = run.agent.id
        const cwd = host.workspaceOf(run.agent.session)
        host.activity.toolStart(
          sessionId,
          { callId: exec.callId, tool: 'list_materials', detail: { kind: 'list-materials' } },
          { kind: 'listing-materials', annotationIds: [] },
        )
        try {
          const { materials } = await host.store.read(cwd, exec.signal)
          const page = paginate(materials, offset, limit)
          const items = await Promise.all(page.items.map(async (raw) => {
            const { attachmentId, image, layout, ...item } = raw
            if (!outline || raw.format !== 'pdf') return item
            try {
              const info = await host.pdfWorker.pageCount({
                docKey: `${attachmentId}:${raw.bytes}`,
                outline: true,
                loadBytes: () => readOriginal(host.ctx.attachments, raw, exec.signal, cwd),
              }, exec.signal)
              if (!info.ok) return { ...item, outlineUnavailable: info.message }
              return {
                ...item,
                pages: info.pages,
                outline: info.outline ?? [],
                ...(info.outlineTruncated ? { outlineTruncated: true } : {}),
              }
            } catch (error) {
              if (isAborted(error, exec.signal)) throw error
              if (classifyWorkbenchError(error)?.code === 'material-source-missing') {
                return { ...item, missing: true }
              }
              return { ...item, outlineUnavailable: error instanceof Error ? error.message : String(error) }
            }
          }))
          host.activity.toolEnd(sessionId, exec.callId, 'done', { detail: { kind: 'list-materials', count: items.length } })
          return { ...page, items }
        } catch (error) {
          host.activity.toolEnd(sessionId, exec.callId, 'error', stepError(error))
          throw error
        }
      },
    ),
    tool(
      'read_material',
      'Read a saved original by material code (M1) or ID. PDFs have 1-based pages. With an image-capable model set visual=true for a PDF page image (returning imageSize for normalized [0,1] region coordinates). Raster originals are presented as images when available.',
      readInput,
      async (args, exec) => {
        const run = host.active(exec)
        const sessionId = run.agent.id
        const cwd = host.workspaceOf(run.agent.session)
        const record = await host.store.read(cwd, exec.signal)
        const preMaterial = record.materials.find(
          (item) => item.id === args.materialId || item.code === args.materialId.trim().toUpperCase(),
        )
        const materialCode = preMaterial?.code ?? (args.materialId.trim() || args.materialId)
        const pageNum = preMaterial?.format === 'pdf' ? args.page : undefined
        const startDetail = { kind: 'read-material' as const, materialCode, ...(pageNum !== undefined ? { page: pageNum } : {}) }
        host.activity.toolStart(
          sessionId,
          {
            callId: exec.callId,
            tool: 'read_material',
            detail: startDetail,
            ...(preMaterial ? { materialId: preMaterial.id, page: pageNum } : {}),
          },
          {
            kind: 'reading-material',
            ...(preMaterial ? { materialId: preMaterial.id } : {}),
            materialCode,
            ...(pageNum !== undefined ? { page: pageNum } : {}),
            annotationIds: [],
          },
        )
        try {
          const material = resolveMaterial(record, args.materialId)
          const donePage = material.format === 'pdf' ? args.page : undefined
          const result = await readForModel(host, material, args, exec, cwd)
          host.activity.toolEnd(sessionId, exec.callId, 'done', {
            detail: { kind: 'read-material', materialCode: material.code, ...(donePage !== undefined ? { page: donePage } : {}) },
            materialId: material.id,
            ...(donePage !== undefined ? { page: donePage } : {}),
          })
          return result
        } catch (error) {
          host.activity.toolEnd(sessionId, exec.callId, 'error', stepError(error))
          throw error
        }
      },
    ),
    tool(
      'search_materials',
      'Search text across saved originals (PDF, Markdown, or plain text) for a case-insensitive phrase. Omit materialId to search all searchable originals in the workbench. Returns matching snippets with PDF page numbers or text character offsets.',
      searchMaterialsInput,
      async (args, exec) => {
        const run = host.active(exec)
        const sessionId = run.agent.id
        const cwd = host.workspaceOf(run.agent.session)
        const record = await host.store.read(cwd, exec.signal)
        const q = args.query.trim()
        const preMaterial = args.materialId !== undefined
          ? record.materials.find((item) => item.id === args.materialId || item.code === args.materialId!.trim().toUpperCase())
          : undefined
        const baseDetail = {
          kind: 'search-materials' as const,
          query: q,
          ...(preMaterial ? { materialCode: preMaterial.code } : {}),
        }
        host.activity.toolStart(
          sessionId,
          { callId: exec.callId, tool: 'search_materials', detail: baseDetail, ...(preMaterial ? { materialId: preMaterial.id } : {}) },
          {
            kind: 'searching-materials',
            query: q,
            ...(preMaterial ? { materialId: preMaterial.id, materialCode: preMaterial.code } : {}),
            annotationIds: [],
          },
        )
        try {
          const target = args.materialId !== undefined ? resolveMaterial(record, args.materialId) : undefined
          const skipped: {
            readonly materialId: string
            readonly code: MaterialCode
            readonly reason: 'missing-source' | 'unsearchable-format' | 'unreadable-source'
            readonly message?: string
          }[] = []
          const matches: (
            | { readonly materialId: string; readonly code: MaterialCode; readonly name: string; readonly format: 'pdf'; readonly page: number; readonly snippet: string }
            | { readonly materialId: string; readonly code: MaterialCode; readonly name: string; readonly format: Extract<MaterialFormat, 'text' | 'markdown'>; readonly offset: number; readonly line: number; readonly snippet: string }
          )[] = []

          if (target && target.format !== 'pdf' && target.format !== 'markdown' && target.format !== 'text') {
            skipped.push({ materialId: target.id, code: target.code, reason: 'unsearchable-format' })
            host.activity.toolEnd(sessionId, exec.callId, 'done', {
              detail: { ...baseDetail, matchCount: 0 },
              materialId: target.id,
            })
            return { query: q, matches, truncated: false, skipped }
          }

          const candidates = target
            ? [target]
            : record.materials.filter((item) => item.format === 'pdf' || item.format === 'markdown' || item.format === 'text')

          let truncated = false
          for (const material of candidates) {
            if (truncated) break
            const needProbeOnly = matches.length >= args.limit
            const remaining = needProbeOnly ? 1 : args.limit - matches.length
            if (material.format === 'pdf') {
              let res: PdfSearchResult
              try {
                res = await host.pdfWorker.search({
                  docKey: `${material.attachmentId}:${material.bytes}`,
                  query: q,
                  limit: remaining,
                  loadBytes: () => readOriginal(host.ctx.attachments, material, exec.signal, cwd),
                }, exec.signal)
              } catch (error) {
                if (isAborted(error, exec.signal)) throw error
                if (classifyWorkbenchError(error)?.code === 'material-source-missing') {
                  skipped.push({ materialId: material.id, code: material.code, reason: 'missing-source' })
                  continue
                }
                if (!target) {
                  skipped.push({
                    materialId: material.id,
                    code: material.code,
                    reason: 'unreadable-source',
                    message: error instanceof Error ? error.message : String(error),
                  })
                  continue
                }
                throw error
              }
              if (!res.ok) {
                if (!target) {
                  skipped.push({
                    materialId: material.id,
                    code: material.code,
                    reason: 'unreadable-source',
                    message: res.message,
                  })
                  continue
                }
                throw new Error(res.message)
              }
              if (needProbeOnly) {
                if (res.matches.length > 0) truncated = true
              } else {
                for (const m of res.matches) {
                  matches.push({
                    materialId: material.id,
                    code: material.code,
                    name: material.name,
                    format: 'pdf',
                    page: m.page,
                    snippet: m.snippet,
                  })
                }
                if (res.truncated) truncated = true
              }
            } else if (material.format === 'text' || material.format === 'markdown') {
              let bytes: Uint8Array<ArrayBuffer>
              try {
                bytes = await readOriginal(host.ctx.attachments, material, exec.signal, cwd)
              } catch (error) {
                if (isAborted(error, exec.signal)) throw error
                if (classifyWorkbenchError(error)?.code === 'material-source-missing') {
                  skipped.push({ materialId: material.id, code: material.code, reason: 'missing-source' })
                  continue
                }
                if (!target) {
                  skipped.push({
                    materialId: material.id,
                    code: material.code,
                    reason: 'unreadable-source',
                    message: error instanceof Error ? error.message : String(error),
                  })
                  continue
                }
                throw error
              }
              const source = new TextDecoder().decode(bytes)
              const found = findTextSearchMatches(source, q, needProbeOnly ? 1 : remaining + 1, 60)
              if (needProbeOnly) {
                if (found.length > 0) truncated = true
              } else {
                const hasMore = found.length > remaining
                const slice = hasMore ? found.slice(0, remaining) : found
                for (const m of slice) {
                  matches.push({
                    materialId: material.id,
                    code: material.code,
                    name: material.name,
                    format: material.format,
                    offset: m.offset,
                    line: m.line,
                    snippet: m.snippet,
                  })
                }
                if (hasMore) truncated = true
              }
            }
          }

          const firstMatch = matches[0]
          const jumpMaterialId = target?.id ?? firstMatch?.materialId
          const jumpPage = target
            ? matches.find((m) => 'page' in m)?.page
            : (firstMatch && 'page' in firstMatch ? firstMatch.page : undefined)

          host.activity.toolEnd(sessionId, exec.callId, 'done', {
            detail: { ...baseDetail, matchCount: matches.length },
            ...(jumpMaterialId ? { materialId: jumpMaterialId } : {}),
            ...(jumpPage !== undefined ? { page: jumpPage } : {}),
          })
          return {
            query: q,
            matches,
            truncated,
            ...(skipped.length > 0 ? { skipped } : {}),
          }
        } catch (error) {
          host.activity.toolEnd(sessionId, exec.callId, 'error', stepError(error))
          throw error
        }
      },
    ),
    tool(
      'add_annotation',
      'Write one annotation or in-place evidence highlight/region mark in the discussion language. For text or pdf-text anchors, provide quote (omit start/end and rects — host resolves exact positions). For region anchors, provide normalized [0,1] top-left rect {x,y,width,height}. Create standalone in-place evidence marks (text: "", replyTo: [], anchor) and cite their codes in replyTo of your commentary card. Returns id, code, and revision.',
      toolAnnotationInput,
      async (args, exec) => {
        const run = host.active(exec)
        const sessionId = run.agent.id
        const cwd = host.workspaceOf(run.agent.session)
        host.activity.toolStart(
          sessionId,
          { callId: exec.callId, tool: 'add_annotation', detail: { kind: 'add-annotation' } },
          { kind: 'writing-annotation', annotationIds: [] },
        )
        try {
          const created = await host.store.update(cwd, exec.signal, async (record) => {
            const canonical = await resolveToolAnchorInput(host, record, args, exec.signal, cwd)
            return addAnnotation(record, canonical, 'model', { turn: run.turn })
          })
          host.activity.toolEnd(
            sessionId,
            exec.callId,
            'done',
            { detail: { kind: 'add-annotation', createdCode: created.code } },
            { createdId: created.id },
          )
          return {
            id: created.id,
            code: created.code,
            revision: created.revision,
            version: activeAnnotationVersionOf(created),
            totalVersions: annotationVersionsOf(created).length,
          }
        } catch (error) {
          host.activity.toolEnd(sessionId, exec.callId, 'error', stepError(error))
          throw error
        }
      },
    ),
    tool(
      'edit_annotation',
      'Append a new immutable version to any annotation by code (A1) or ID using its current revision (earlier versions remain switchable on the card). Omit replyTo or anchor when unchanged; pass anchor: null only to detach an anchor.',
      z.strictObject({ id: refId, revision, annotation: toolAnnotationEditInput }),
      async (args, exec) => {
        const run = host.active(exec)
        const sessionId = run.agent.id
        const cwd = host.workspaceOf(run.agent.session)
        const preTarget = (await host.store.read(cwd, exec.signal)).annotations.find(
          (item) => item.id === args.id || item.code === args.id.trim().toUpperCase(),
        )
        const targetCode = preTarget?.code ?? args.id
        host.activity.toolStart(
          sessionId,
          { callId: exec.callId, tool: 'edit_annotation', detail: { kind: 'edit-annotation', targetCode }, ...(preTarget ? { annotationIds: [preTarget.id] } : {}) },
          { kind: 'editing-annotation', targetCode, annotationIds: preTarget ? [preTarget.id] : [] },
        )
        try {
          const updated = await host.store.update(cwd, exec.signal, async (record) => {
            const target = resolveAnnotation(record, args.id, args.revision)
            let canonical: AnnotationInput
            if (args.annotation.anchor === undefined) {
              const replyTo = args.annotation.replyTo !== undefined
                ? args.annotation.replyTo.map((ref) => resolveAnnotation(record, ref).id)
                : [...target.replyTo]
              if (new Set(replyTo).size !== replyTo.length) {
                throw new WorkbenchError('duplicate-ids', 'replyTo targets must be distinct.')
              }
              if (target.anchor === null && !args.annotation.text.trim()) {
                throw new WorkbenchError('insight-empty', 'An insight needs text or an original position.')
              }
              canonical = { text: args.annotation.text, replyTo, anchor: target.anchor }
            } else {
              canonical = await resolveToolAnchorInput(
                host,
                record,
                {
                  text: args.annotation.text,
                  replyTo: args.annotation.replyTo ?? [...target.replyTo],
                  anchor: args.annotation.anchor,
                },
                exec.signal,
                cwd,
                target,
              )
            }
            return editAnnotation(record, target.id, args.revision, canonical, { author: 'model', turn: run.turn })
          })
          host.activity.toolEnd(
            sessionId,
            exec.callId,
            'done',
            { detail: { kind: 'edit-annotation', targetCode: updated.code } },
            { updatedId: updated.id },
          )
          return {
            id: updated.id,
            code: updated.code,
            revision: updated.revision,
            version: activeAnnotationVersionOf(updated),
            totalVersions: annotationVersionsOf(updated).length,
          }
        } catch (error) {
          host.activity.toolEnd(sessionId, exec.callId, 'error', stepError(error))
          throw error
        }
      },
    ),
    tool(
      'mark_annotation_for_deletion',
      'Mark an annotation (by code or ID) for user review, or clear that mark with pending=false. Only the user can delete annotations.',
      z.strictObject({ id: refId, revision, pending: z.boolean().default(true) }),
      async ({ id, revision, pending }, exec) => {
        const run = host.active(exec)
        const sessionId = run.agent.id
        const cwd = host.workspaceOf(run.agent.session)
        const preTarget = (await host.store.read(cwd, exec.signal)).annotations.find(
          (item) => item.id === id || item.code === id.trim().toUpperCase(),
        )
        const targetCode = preTarget?.code ?? id
        host.activity.toolStart(
          sessionId,
          { callId: exec.callId, tool: 'mark_annotation_for_deletion', detail: { kind: 'mark-deletion', targetCode, pending }, ...(preTarget ? { annotationIds: [preTarget.id] } : {}) },
          { kind: 'flagging-deletion', targetCode, pending, annotationIds: preTarget ? [preTarget.id] : [] },
        )
        try {
          const item = await host.store.update(cwd, exec.signal, (record) => markAnnotationDeletion(record, id, revision, pending))
          host.activity.toolEnd(
            sessionId,
            exec.callId,
            'done',
            { detail: { kind: 'mark-deletion', targetCode: item.code, pending } },
            { updatedId: item.id },
          )
          return { id: item.id, code: item.code, revision: item.revision, pendingDeletion: item.pendingDeletion }
        } catch (error) {
          host.activity.toolEnd(sessionId, exec.callId, 'error', stepError(error))
          throw error
        }
      },
    ),
    tool(
      'finish_response',
      'Conclude the response when done. Call this alone after any annotation tools have returned. It is fine to conclude without adding an annotation.',
      empty,
      (_, exec) => {
        const run = host.active(exec)
        const sessionId = run.agent.id
        host.activity.toolStart(
          sessionId,
          { callId: exec.callId, tool: 'finish_response', detail: { kind: 'finish-response' } },
          { kind: 'finishing', annotationIds: [] },
        )
        exec.concludeTurn()
        run.finished = true
        host.activity.toolEnd(sessionId, exec.callId, 'done', { detail: { kind: 'finish-response' } })
        return { completed: true }
      },
    ),
  ]
}

function paginate<T>(items: readonly T[], offset: number, limit: number) {
  const page = items.slice(offset, offset + limit)
  return { items: page, nextOffset: offset + page.length < items.length ? offset + page.length : null }
}

function textChunk(text: string, offset: number) {
  const end = offset + 8000
  return { text: text.slice(offset, end), offset, nextOffset: end < text.length ? end : null }
}

async function supportsImages(host: WorkbenchHost, exec: ToolRunContext): Promise<boolean> {
  const selection = host.active(exec).agent.model.current()
  if (!selection) return false
  const info = await host.ctx.llm.resolveModelInfo(selection.provider, selection.model, exec.signal)
  return info.inputModalities?.includes('image') === true
}

async function attachImage(
  host: WorkbenchHost,
  material: StoredMaterial,
  data: Uint8Array,
  mediaType: ImageMediaType,
  exec: ToolRunContext,
  page?: number,
): Promise<void> {
  exec.signal.throwIfAborted()
  const name = page === undefined ? material.name : `${material.name} · page ${page}.png`
  const coordNote = `Normalized region coords [0,1] from top-left (0,0) to bottom-right (1,1), page=${page ?? 1}.`
  const [attachment] = await host.ctx.attachments.saveImages([{ data, mediaType, name }])
  exec.signal.throwIfAborted()
  exec.deferContext({
    id: randomUUID() as MessageId,
    role: 'user',
    source: { kind: MATERIAL_SOURCE },
    content: [
      { type: 'text', text: `Original material ${material.code} (${material.id}): ${name}. ${coordNote}` },
      { type: 'image', attachment },
    ],
  })
}

async function readForModel(
  host: WorkbenchHost,
  material: StoredMaterial,
  args: z.output<typeof readInput>,
  exec: ToolRunContext,
  cwd: string,
) {
  const head = { materialId: material.id, code: material.code, name: material.name, format: material.format }
  if (material.format === 'pdf') {
    const visual = args.visual && await supportsImages(host, exec)
    let page: PdfPageResult
    try {
      page = await host.pdfWorker.readPage({
        docKey: `${material.attachmentId}:${material.bytes}`,
        page: args.page,
        visual,
        outline: args.outline,
        loadBytes: () => readOriginal(host.ctx.attachments, material, exec.signal, cwd),
      }, exec.signal)
    } catch (error) {
      if (classifyWorkbenchError(error)?.code === 'material-source-missing') {
        return {
          ...head,
          missing: true,
          message: 'The original file for this material is missing on disk. The user can re-upload it on the canvas. Existing annotations and quotes remain available.',
        }
      }
      throw error
    }
    if (!page.ok) {
      if (page.errorCode === 'pdf-page-out-of-range' && page.pages !== undefined) {
        throw new WorkbenchError('pdf-page-out-of-range', page.message, { pages: page.pages })
      }
      throw new Error(page.message)
    }
    if (page.image) await attachImage(host, material, page.image, 'image/png', exec, args.page)
    return {
      ...head,
      page: args.page,
      pages: page.pages,
      ...textChunk(page.text, args.offset),
      imageAttached: page.image !== undefined,
      ...(page.image && page.imageWidth !== undefined && page.imageHeight !== undefined
        ? { imageSize: { width: page.imageWidth, height: page.imageHeight } }
        : {}),
      ...(page.visualError ? { imageUnavailable: page.visualError } : {}),
      ...(args.visual && !visual ? { imageUnavailable: 'The active model does not advertise image input.' } : {}),
      ...(page.outline !== undefined ? { outline: page.outline } : {}),
      ...(page.outlineTruncated ? { outlineTruncated: true } : {}),
    }
  }
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = await readOriginal(host.ctx.attachments, material, exec.signal, cwd)
  } catch (error) {
    if (classifyWorkbenchError(error)?.code === 'material-source-missing') {
      return {
        ...head,
        missing: true,
        message: 'The original file for this material is missing on disk. The user can re-upload it on the canvas. Existing annotations and quotes remain available.',
      }
    }
    throw error
  }
  if (material.format === 'text' || material.format === 'markdown') {
    return { ...head, ...textChunk(new TextDecoder().decode(bytes), args.offset) }
  }
  if (material.format === 'image' && await supportsImages(host, exec)) {
    await attachImage(host, material, bytes, material.mediaType as ImageMediaType, exec)
    return {
      ...head,
      imageAttached: true,
      ...(material.image ? { imageSize: { width: material.image.width, height: material.image.height } } : {}),
    }
  }
  const end = args.offset + 3072
  return {
    ...head,
    encoding: 'base64',
    bytes: bytes.byteLength,
    offset: args.offset,
    data: Buffer.from(bytes.subarray(args.offset, end)).toString('base64'),
    nextOffset: end < bytes.byteLength ? end : null,
    ...(material.format === 'image' ? { imageUnavailable: 'The active model does not advertise image input.' } : {}),
  }
}
