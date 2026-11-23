import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import type { ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { addAnnotation, editAnnotation, findAnnotation, findMaterial } from './annotations.js'
import type { WorkbenchHost } from './host.js'
import { readOriginal } from './materials.js'
import type { PdfPageRequest, PdfPageResult } from './pdf-worker.js'
import { annotationInput, id, ids, type StoredMaterial } from './schema.js'
import { MATERIAL_SOURCE } from './turn.js'

const offset = z.number().int().min(0).default(0)
const revision = z.number().int().positive()
const pagination = { offset, limit: z.number().int().min(1).max(64).default(12) }
const readInput = z.strictObject({
  materialId: id, page: z.number().int().positive().default(1), offset, visual: z.boolean().default(false),
})
const empty = z.strictObject({})
const TOOL_OUTPUT: ToolDefinition['output'] = {
  schema: { type: 'object' },
  render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

export function modelTools(host: WorkbenchHost): ToolDefinition[] {
  function tool<S extends z.ZodType>(name: string, description: string, schema: S,
    execute: (args: z.output<S>, exec: ToolRunContext) => Promise<object> | object): ToolDefinition {
    const { $schema, ...parameters } = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' })
    return {
      name, description, parameters, output: TOOL_OUTPUT,
      async execute(input, exec) { return execute(schema.parse(input), exec) },
    }
  }
  return [
    tool('list_annotations', 'Read workbench annotations and their anchor, author, revision, and reply links. Supply IDs for an exact lookup, or page through all annotations with offset and limit.',
      z.strictObject({ ids: ids.optional(), ...pagination }), ({ ids, offset, limit }, exec) => {
        const record = host.store.read(host.active(exec).agent.id)
        return ids ? { items: ids.map(id => findAnnotation(record, id)), nextOffset: null } : paginate(record.annotations, offset, limit)
      }),
    tool('list_materials', 'List the names, formats, and IDs of originals in this workbench. Use read_material to read one.',
      z.strictObject(pagination), ({ offset, limit }, exec) => {
        const { materials } = host.store.read(host.active(exec).agent.id)
        const page = paginate(materials, offset, limit)
        return { ...page, items: page.items.map(({ attachmentId, ...item }) => item) }
      }),
    tool('read_material', 'Read the saved original by material ID. PDFs have 1-based pages. With an image-capable model set visual=true for a PDF page image. Raster originals are presented as images when available. Read long text or opaque original bytes with nextOffset.',
      readInput, async (args, exec) => {
        const run = host.active(exec)
        const material = findMaterial(host.store.read(run.agent.id), args.materialId)
        return readForModel(host, material, args, exec)
      }),
    tool('add_annotation', 'Write one short annotation in the language of the discussion. replyTo contains zero or more existing annotation IDs. Set anchor to null for an insight or supply a known original location. Returns the new ID, which later calls can use.',
      annotationInput, (args, exec) => {
        const { agent } = host.active(exec)
        return host.store.update(agent.id, exec.signal, async record => {
          await host.validateAnchor(record, args, exec.signal)
          const { id, revision } = addAnnotation(record, args, 'model')
          return { id, revision }
        })
      }),
    tool('edit_annotation', 'Edit any annotation using its current revision. Pass its full new text, replyTo, and anchor. Preserve the anchor unless deliberately moving the annotation.',
      z.strictObject({ id, revision, annotation: annotationInput }), (args, exec) => {
        const { agent } = host.active(exec)
        return host.store.update(agent.id, exec.signal, async record => {
          await host.validateAnchor(record, args.annotation, exec.signal)
          const { id, revision } = editAnnotation(record, args.id, args.revision, args.annotation)
          return { id, revision }
        })
      }),
    tool('mark_annotation_for_deletion', 'Mark an annotation for user review, or clear that mark with pending=false. Only the user can delete annotations.',
      z.strictObject({ id, revision, pending: z.boolean().default(true) }), ({ id, revision, pending }, exec) => {
        const { agent } = host.active(exec)
        return host.store.update(agent.id, exec.signal, record => {
          const item = findAnnotation(record, id, revision)
          if (item.pendingDeletion !== pending) {
            item.pendingDeletion = pending
            item.revision++
          }
          return { id, revision: item.revision, pendingDeletion: item.pendingDeletion }
        })
      }),
    tool('finish_response', 'Conclude the response when done. Call this alone after any annotation tools have returned. It is fine to conclude without adding an annotation.',
      empty, (_, exec) => {
        const run = host.active(exec)
        exec.concludeTurn()
        run.finished = true
        return { completed: true }
      }),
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

async function attachImage(host: WorkbenchHost, material: StoredMaterial, data: Uint8Array,
  mediaType: ImageMediaType, exec: ToolRunContext, page?: number): Promise<void> {
  exec.signal.throwIfAborted()
  const name = page === undefined ? material.name : `${material.name} · page ${page}.png`
  const [attachment] = await host.ctx.attachments.saveImages([{ data, mediaType, name }])
  exec.signal.throwIfAborted()
  exec.deferContext({
    id: randomUUID() as MessageId, role: 'user', source: { kind: MATERIAL_SOURCE },
    content: [{ type: 'text', text: `Original material ${material.id}: ${name}` }, { type: 'image', attachment }],
  })
}

async function readForModel(host: WorkbenchHost, material: StoredMaterial, args: z.output<typeof readInput>, exec: ToolRunContext) {
  const bytes = await readOriginal(host.ctx.attachments, material, exec.signal)
  const head = { materialId: material.id, name: material.name, format: material.format }
  if (material.format === 'text') return { ...head, ...textChunk(new TextDecoder().decode(bytes), args.offset) }
  if (material.format === 'pdf') {
    const visual = args.visual && await supportsImages(host, exec)
    const page = await readPdfPage({ bytes, page: args.page, visual }, exec.signal)
    if (!page.ok) throw new Error(page.message)
    if (page.image) await attachImage(host, material, page.image, 'image/png', exec, args.page)
    return {
      ...head, page: args.page, pages: page.pages, ...textChunk(page.text, args.offset),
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
    ...head, encoding: 'base64', bytes: bytes.byteLength, offset: args.offset,
    data: Buffer.from(bytes.subarray(args.offset, end)).toString('base64'), nextOffset: end < bytes.byteLength ? end : null,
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
      worker.once('exit', code => {
        deadline.removeEventListener('abort', cancel)
        reject(new Error(`PDF worker closed before returning a page (${code}).`))
      })
    })
  } finally {
    await worker.terminate()
  }
}
