import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { MAX_QUOTE, MAX_TEXT, type AnnotationInput } from '../core/contract.js'
import { classifyWorkbenchError, WorkbenchError } from '../core/errors.js'
import {
  addAnnotation, editAnnotation, markAnnotationDeletion, resolveAnnotation, resolveMaterial,
} from '../core/graph.js'
import { refId, refIds, type SessionRecord, type StoredMaterial } from '../core/schema.js'
import { MATERIAL_SOURCE } from '../core/turn.js'
import { readOriginal } from './materials.js'
import type { PdfPageRequest, PdfPageResult } from './pdf-worker.js'
import type { WorkbenchHost } from './workbench-host.js'

const offset = z.number().int().min(0).default(0)
const revision = z.number().int().positive()
const pagination = { offset, limit: z.number().int().min(1).max(64).default(12) }
const readInput = z.strictObject({
  materialId: refId,
  page: z.number().int().positive().default(1),
  offset,
  visual: z.boolean().default(false),
})
const empty = z.strictObject({})

const unit = z.number().min(0).max(1)
const rect = z.strictObject({ x: unit, y: unit, width: unit.gt(0), height: unit.gt(0) })
  .refine(({ x, y, width, height }) => x + width <= 1.000001 && y + height <= 1.000001, 'The rectangle must be inside the page.')
const quote = z.string().min(1).max(MAX_QUOTE)
const page = z.number().int().min(1)
const toolAnchor = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('article'), materialId: refId }),
  z.strictObject({ kind: z.literal('text'), materialId: refId, start: z.number().int().min(0), end: z.number().int().positive(), quote })
    .refine(({ start, end, quote }) => end - start === quote.length, 'The text span must match the quote length.'),
  z.strictObject({ kind: z.literal('pdf-text'), materialId: refId, page, quote, rects: z.array(rect).min(1).max(200) }),
  z.strictObject({ kind: z.literal('region'), materialId: refId, page, rect }),
])
const toolAnnotationInput = z.strictObject({
  text: z.string().max(MAX_TEXT),
  replyTo: refIds,
  anchor: toolAnchor.nullable(),
})

const TOOL_OUTPUT: ToolDefinition['output'] = {
  schema: { type: 'object' },
  render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

function resolveToolInput(record: SessionRecord, input: z.output<typeof toolAnnotationInput>): AnnotationInput {
  const replyTo = input.replyTo.map((ref) => resolveAnnotation(record, ref).id)
  if (new Set(replyTo).size !== replyTo.length) throw new WorkbenchError('duplicate-ids', 'replyTo targets must be distinct.')
  const anchor = input.anchor
    ? { ...input.anchor, materialId: resolveMaterial(record, input.anchor.materialId).id }
    : null
  return { text: input.text, replyTo, anchor }
}

function stepError(error: unknown) {
  const classified = classifyWorkbenchError(error)
  return {
    error: classified
      ? { code: classified.code, ...(classified.params ? { params: classified.params } : {}) }
      : { message: error instanceof Error ? error.message : String(error) },
  }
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
      'Read workbench annotations with their code (A1, ...), anchor, author, revision, and reply links. Supply short codes or IDs for an exact lookup, or page through all annotations.',
      z.strictObject({ ids: refIds.optional(), ...pagination }),
      async ({ ids, offset, limit }, exec) => {
        const run = host.active(exec)
        const sessionId = run.agent.id
        const cwd = host.workspaceOf(run.agent.session)
        const record = await host.store.read(sessionId, cwd, exec.signal)
        const resolved = ids?.map((ref) => resolveAnnotation(record, ref))
        const targetIds = resolved?.map((item) => item.id) ?? []
        const codes = resolved?.length ? resolved.map((item) => item.code) : undefined
        host.activity.toolStart(
          sessionId,
          { callId: exec.callId, tool: 'list_annotations', detail: { kind: 'list-annotations', ...(codes ? { codes } : {}) }, annotationIds: targetIds },
          codes
            ? { kind: 'reading-annotations', codes, annotationIds: targetIds }
            : { kind: 'listing-annotations', annotationIds: [] },
        )
        try {
          const result = resolved
            ? { items: resolved, nextOffset: null }
            : paginate(record.annotations, offset, limit)
          host.activity.toolEnd(sessionId, exec.callId, 'done', {
            detail: { kind: 'list-annotations', ...(codes ? { codes } : {}), count: result.items.length },
          })
          return result
        } catch (error) {
          host.activity.toolEnd(sessionId, exec.callId, 'error', stepError(error))
          throw error
        }
      },
    ),
    tool(
      'list_materials',
      'List the codes (M1, ...), names, formats, and IDs of originals in this workbench. Use read_material to read one.',
      z.strictObject(pagination),
      async ({ offset, limit }, exec) => {
        const run = host.active(exec)
        const sessionId = run.agent.id
        const cwd = host.workspaceOf(run.agent.session)
        host.activity.toolStart(
          sessionId,
          { callId: exec.callId, tool: 'list_materials', detail: { kind: 'list-materials' } },
          { kind: 'listing-materials', annotationIds: [] },
        )
        try {
          const { materials } = await host.store.read(sessionId, cwd, exec.signal)
          const page = paginate(materials, offset, limit)
          const items = page.items.map(({ attachmentId, image, layout, ...item }) => item)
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
      'Read a saved original by material code (M1) or ID. PDFs have 1-based pages. With an image-capable model set visual=true for a PDF page image. Raster originals are presented as images when available.',
      readInput,
      async (args, exec) => {
        const run = host.active(exec)
        const sessionId = run.agent.id
        const cwd = host.workspaceOf(run.agent.session)
        const material = resolveMaterial(await host.store.read(sessionId, cwd, exec.signal), args.materialId)
        const pageNum = material.format === 'pdf' ? args.page : undefined
        const detail = { kind: 'read-material' as const, materialCode: material.code, ...(pageNum !== undefined ? { page: pageNum } : {}) }
        host.activity.toolStart(
          sessionId,
          { callId: exec.callId, tool: 'read_material', detail, materialId: material.id, page: pageNum },
          { kind: 'reading-material', materialId: material.id, materialCode: material.code, ...(pageNum !== undefined ? { page: pageNum } : {}), annotationIds: [] },
        )
        try {
          const result = await readForModel(host, material, args, exec, cwd)
          host.activity.toolEnd(sessionId, exec.callId, 'done', { detail })
          return result
        } catch (error) {
          host.activity.toolEnd(sessionId, exec.callId, 'error', stepError(error))
          throw error
        }
      },
    ),
    tool(
      'add_annotation',
      'Write one short annotation in the language of the discussion. replyTo accepts annotation codes (A1) or IDs. anchor.materialId accepts material codes (M1) or IDs. Returns the new id, code, and revision.',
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
          const created = await host.store.update(sessionId, cwd, exec.signal, async (record) => {
            const canonical = resolveToolInput(record, args)
            await host.validateAnchor(record, canonical, exec.signal, cwd)
            return addAnnotation(record, canonical, 'model', { turn: run.turn })
          })
          host.activity.toolEnd(
            sessionId,
            exec.callId,
            'done',
            { detail: { kind: 'add-annotation', createdCode: created.code } },
            { createdId: created.id },
          )
          return { id: created.id, code: created.code, revision: created.revision }
        } catch (error) {
          host.activity.toolEnd(sessionId, exec.callId, 'error', stepError(error))
          throw error
        }
      },
    ),
    tool(
      'edit_annotation',
      'Edit any annotation by code (A1) or ID using its current revision. Pass its full new text, replyTo, and anchor. Preserve the anchor unless deliberately moving the annotation.',
      z.strictObject({ id: refId, revision, annotation: toolAnnotationInput }),
      async (args, exec) => {
        const run = host.active(exec)
        const sessionId = run.agent.id
        const cwd = host.workspaceOf(run.agent.session)
        const preTarget = (await host.store.read(sessionId, cwd, exec.signal)).annotations.find(
          (item) => item.id === args.id || item.code === args.id.trim().toUpperCase(),
        )
        const targetCode = preTarget?.code ?? args.id
        host.activity.toolStart(
          sessionId,
          { callId: exec.callId, tool: 'edit_annotation', detail: { kind: 'edit-annotation', targetCode }, ...(preTarget ? { annotationIds: [preTarget.id] } : {}) },
          { kind: 'editing-annotation', targetCode, annotationIds: preTarget ? [preTarget.id] : [] },
        )
        try {
          const updated = await host.store.update(sessionId, cwd, exec.signal, async (record) => {
            const target = resolveAnnotation(record, args.id, args.revision)
            const canonical = resolveToolInput(record, args.annotation)
            await host.validateAnchor(record, canonical, exec.signal, cwd, { existing: target })
            return editAnnotation(record, target.id, args.revision, canonical)
          })
          host.activity.toolEnd(
            sessionId,
            exec.callId,
            'done',
            { detail: { kind: 'edit-annotation', targetCode: updated.code } },
            { updatedId: updated.id },
          )
          return { id: updated.id, code: updated.code, revision: updated.revision }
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
        const preTarget = (await host.store.read(sessionId, cwd, exec.signal)).annotations.find(
          (item) => item.id === id || item.code === id.trim().toUpperCase(),
        )
        const targetCode = preTarget?.code ?? id
        host.activity.toolStart(
          sessionId,
          { callId: exec.callId, tool: 'mark_annotation_for_deletion', detail: { kind: 'mark-deletion', targetCode, pending }, ...(preTarget ? { annotationIds: [preTarget.id] } : {}) },
          { kind: 'flagging-deletion', targetCode, pending, annotationIds: preTarget ? [preTarget.id] : [] },
        )
        try {
          const item = await host.store.update(sessionId, cwd, exec.signal, (record) => markAnnotationDeletion(record, id, revision, pending))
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
  const [attachment] = await host.ctx.attachments.saveImages([{ data, mediaType, name }])
  exec.signal.throwIfAborted()
  exec.deferContext({
    id: randomUUID() as MessageId,
    role: 'user',
    source: { kind: MATERIAL_SOURCE },
    content: [{ type: 'text', text: `Original material ${material.code} (${material.id}): ${name}` }, { type: 'image', attachment }],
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
  if (material.format === 'pdf') {
    const visual = args.visual && await supportsImages(host, exec)
    const page = await readPdfPage({ bytes, page: args.page, visual }, exec.signal)
    if (!page.ok) throw new Error(page.message)
    if (page.image) await attachImage(host, material, page.image, 'image/png', exec, args.page)
    return {
      ...head,
      page: args.page,
      pages: page.pages,
      ...textChunk(page.text, args.offset),
      imageAttached: page.image !== undefined,
      ...(page.visualError ? { imageUnavailable: page.visualError } : {}),
      ...(args.visual && !visual ? { imageUnavailable: 'The active model does not advertise image input.' } : {}),
    }
  }
  if (material.format === 'image' && await supportsImages(host, exec)) {
    await attachImage(host, material, bytes, material.mediaType as ImageMediaType, exec)
    return { ...head, imageAttached: true }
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

async function readPdfPage(request: PdfPageRequest, signal: AbortSignal): Promise<PdfPageResult> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(25_000)])
  deadline.throwIfAborted()
  const worker = new Worker(new URL('./pdf-worker.js', import.meta.url), { workerData: request })
  try {
    return await new Promise<PdfPageResult>((resolve, reject) => {
      const cancel = () => reject(deadline.reason)
      deadline.addEventListener('abort', cancel, { once: true })
      worker.once('message', resolve)
      worker.once('error', reject)
      worker.once('exit', (code) => {
        deadline.removeEventListener('abort', cancel)
        reject(new Error(`PDF worker closed before returning a page (${code}).`))
      })
    })
  } finally {
    await worker.terminate()
  }
}
