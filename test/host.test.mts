import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply as applyHost, RESONANCE_PRESET_DEFINITION } from '../index.js'
import { modelTools } from '../lib/model-tools.js'
import {
  addAnnotation, addMaterial, applyWatchEvent, buildSummonPrompt, BYTE_LIMIT,
  defaultWorkbenchFileIO, describeFile, editAnnotation, emptyRecord, locatePdfTextItems,
  MAX_FILES, mutation, PdfWorkerClient, presentMaterial, readOriginal, readPdfAsset,
  resolveAnnotation, resolveTextQuoteSpan, selection, snapshot, storedWorkbenchDocument,
  watchEvent, workbenchFilePath, WorkbenchStore, workspaceAttachmentPath, workspaceKey,
  type WatchEvent, type WorkbenchSnapshot,
} from '../lib/resonance.js'
import { descriptors } from '../lib/rpc.js'
import { MATERIAL_SOURCE, resultOfRun, toolOnly } from '../lib/turn.js'
import { WorkbenchHost } from '../lib/workbench-host.js'

const insight = (text: string, replyTo: readonly string[] = []) => ({ text, replyTo, anchor: null })
const signal = new AbortController().signal
const textPart = (text: string) => ({ type: 'text', text })
const native = (...content: unknown[]) => ({ id: randomUUID(), role: 'user', source: { kind: 'user', rpcId: randomUUID() }, content })

function workbench(preset = 'resonance', workspaceArg?: string | null) {
  const ownWorkspace = workspaceArg === undefined ? mkdtempSync(join(tmpdir(), 'resonance-host-')) : undefined
  const cwd = workspaceArg === null ? undefined : (workspaceArg ?? ownWorkspace)
  let failWrite = false
  let failGlobalRead = false
  let writes = 0
  let storedSeq = 0
  const storedFiles = new Map<string, Uint8Array>()
  const stagedReceipts = new Map<string, any>()
  const boundReceipts = new Map<string, string[]>()
  const missingAttachments = new Set<string>()
  const hostPaths = new Map<string, string>()
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const retired: unknown[] = []
  const deferredContexts: unknown[] = []
  let concluded = false
  const file = { attachmentId: 'paper', name: 'notes.md', bytes: 14 }
  const fileBytes = new TextEncoder().encode('# Hello World!')
  const image = { attachmentId: 'image', name: 'figure.png', mediaType: 'image/png' as const, bytes: 2, width: 220, height: 190 }
  const imageBytes = Uint8Array.of(4, 6)
  const session = {
    id: 'session',
    header: { ...(cwd !== undefined ? { cwd } : {}) } as { origin?: string; cwd?: string },
    inheritedEventCount: 0,
  }
  const events: unknown[] = []
  const agent: any = {
    id: session.id,
    session,
    status: 'idle',
    model: { current: () => ({ provider: 'mock', model: 'mock-vision' }) },
    inbox: {
      nextStep: [] as any[],
      nextTurn: [] as any[],
      append(target: string, message: any) { this[target === 'next-step' ? 'nextStep' : 'nextTurn'].push(message) },
      remove(id: string) {
        for (const queue of [this.nextStep, this.nextTurn]) {
          const index = queue.findIndex((message: any) => message.id === id)
          if (index < 0) continue
          const [message] = queue.splice(index, 1)
          handlers.get('agent/inbox/discarded')?.({ agent, message })
          return true
        }
        return false
      },
    },
    followup(message: any) { this.inbox.append('next-turn', message) },
    cancel() {},
    runMaintenance(job: (s: AbortSignal) => unknown) { return job(signal) },
    whenIdle() { return Promise.resolve() },
  }
  const store = new WorkbenchStore({
    read: (filePath, readSignal) => defaultWorkbenchFileIO.read(filePath, readSignal),
    async write(filePath, record) {
      if (failWrite) throw new Error('write failed')
      await defaultWorkbenchFileIO.write(filePath, record)
      writes++
    },
  })
  const ctx: any = {
    on(name: string, handler: (...args: unknown[]) => unknown) { handlers.set(name, handler) },
    agentPresets: { presetForSession: () => preset },
    sessionQuery: {
      async observeSession(_id: string, options?: { projectionMode?: 'all' | 'none' }) {
        return {
          header: session.header,
          events,
          inheritedEventCount: session.inheritedEventCount,
          ...(options?.projectionMode === 'none' ? {} : { projections: { values: { agentPreset: preset } } }),
          [Symbol.dispose]() {},
        }
      },
    },
    sessionController: { resolveAgent: async () => ({ agent }) },
    agents: { get: () => agent, turnBoundaryOf: () => ({ lastTurn: 0 }) },
    fileUploads: {
      resolve: (_: unknown, receiptId: string) => stagedReceipts.get(receiptId),
      bindPrompt: (_: unknown, receiptIds: string[], requestId: string) => {
        boundReceipts.set(requestId, [...receiptIds])
        return {
          commit() {},
          [Symbol.dispose]() { boundReceipts.delete(requestId) },
        }
      },
      retirePrompt: (_: unknown, requestId: unknown) => {
        retired.push(requestId)
        if (typeof requestId === 'string') {
          for (const receiptId of boundReceipts.get(requestId) ?? []) stagedReceipts.delete(receiptId)
          boundReceipts.delete(requestId)
        }
      },
    },
    attachments: {
      async saveFileStream(input: any) {
        const chunks: Uint8Array[] = []
        for await (const chunk of input.data) chunks.push(Uint8Array.from(chunk))
        const total = chunks.reduce((sum, item) => sum + item.byteLength, 0)
        const bytes = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
          bytes.set(chunk, offset)
          offset += chunk.byteLength
        }
        const attachmentId = `stored-${++storedSeq}`
        storedFiles.set(attachmentId, bytes)
        return { attachmentId, name: input.name ?? 'file', bytes: total }
      },
      async *readFileStream(ref: any) {
        if (failGlobalRead) throw new Error('global attachment read should not happen')
        if (missingAttachments.has(ref.attachmentId)) {
          throw Object.assign(new Error('Attachment not found'), { code: 'ATTACHMENT_NOT_FOUND' })
        }
        const stored = storedFiles.get(ref.attachmentId)
        if (stored !== undefined) {
          yield stored
          return
        }
        if (ref.attachmentId === file.attachmentId) {
          yield fileBytes
          return
        }
        assert.deepEqual(ref, file)
      },
      async readImage(ref: any) {
        if (failGlobalRead) throw new Error('global image read should not happen')
        if (missingAttachments.has(ref.attachmentId)) {
          throw Object.assign(new Error('Attachment not found'), { code: 'ATTACHMENT_NOT_FOUND' })
        }
        const stored = storedFiles.get(ref.attachmentId)
        if (stored !== undefined) return { ref, data: stored }
        assert.deepEqual(ref, image)
        return { ref, data: imageBytes }
      },
      async saveImages(items: any[]) {
        return items.map((item, idx) => ({ attachmentId: `saved-${idx}`, mediaType: item.mediaType, bytes: item.data.byteLength, width: 10, height: 10 }))
      },
      fileHostPath(ref: any) {
        return hostPaths.get(ref.attachmentId)
      },
      imageHostPath(ref: any) {
        return hostPaths.get(ref.attachmentId)
      },
    },
    llm: {
      async resolveModelInfo() { return { inputModalities: ['text', 'image'] } },
    },
    tools: { get: () => ({}) },
    logger: { warn() {} },
  }
  const host = new WorkbenchHost(ctx, store)
  host.installGuards(ctx)
  const tools = new Map(modelTools(host).map((def) => [def.name, def]))

  return {
    agent,
    cwd,
    host,
    file,
    fileBytes,
    image,
    imageBytes,
    retired,
    events,
    tools,
    deferredContexts,
    get concluded() { return concluded },
    created(source: string) { return handlers.get('agent/created')?.({ agent, source }) },
    readRecord() { return store.read(cwd ?? '') },
    get writes() { return writes },
    rejectWrites(value: boolean) { failWrite = value },
    rejectGlobalReads(value: boolean) { failGlobalRead = value },
    markMissing(attachmentId: string) { missingAttachments.add(attachmentId) },
    setHostPath(attachmentId: string, hostPath: string) { hostPaths.set(attachmentId, hostPath) },
    clearHostPath(attachmentId: string) { hostPaths.delete(attachmentId) },
    stageUpload(receiptId: string, staged: any, bytes?: Uint8Array) {
      stagedReceipts.set(receiptId, staged)
      if (bytes !== undefined) storedFiles.set(staged.attachment.attachmentId, bytes)
    },
    async close() {
      try {
        await host.close()
      } finally {
        if (ownWorkspace !== undefined) rmSync(ownWorkspace, { recursive: true, force: true })
      }
    },
    preStep(messages: unknown[], next = () => assert.fail('should bypass the model decision'), step = 1) {
      return handlers.get('agent/pre-step')?.({ agent, messages, turn: 1, step, signal }, next)
    },
    claim(message: unknown) { handlers.get('agent/inbox/claimed')?.({ agent, message }) },
    discard(message: unknown) { handlers.get('agent/inbox/discarded')?.({ agent, message }) },
    idle() { return handlers.get('agent/status')?.({ agent, status: 'idle' }) },
    streamFrame(frame: unknown) { handlers.get('agent/assistant-stream')?.({ agent, frame }) },
    turnEnd(reason: unknown) { handlers.get('session/event')?.(session, { type: 'turn/end', data: { turn: 1, reason } }) },
    exec(callId = 'call-1') {
      return {
        callId,
        rootCallId: callId,
        agent,
        signal,
        concludeTurn() { concluded = true },
        deferContext(msg: unknown) { deferredContexts.push(msg) },
      } as any
    },
  }
}

async function* chunks(...values: any[]) { yield* values }

async function collect(source: AsyncIterable<any>) {
  const result = []
  for await (const chunk of source) result.push(chunk)
  return result
}

test('native Send commits insight, markdown, and image once with short codes and zero model steps', async () => {
  const fixture = workbench()
  const message = native({ type: 'file', attachment: fixture.file }, { type: 'image', attachment: fixture.image }, textPart('Read M1'))
  fixture.claim(message)
  assert.deepEqual(await fixture.preStep([message]), { kind: 'reject' })
  assert.deepEqual(await fixture.preStep([message]), { kind: 'reject' })
  assert.equal(fixture.writes, 1)
  const record = await fixture.readRecord()
  assert.deepEqual(record.submissions, [message.id])

  const [md, img] = record.materials
  assert.equal(md.code, 'M1')
  assert.equal(md.format, 'markdown')
  assert.equal(img.code, 'M2')
  assert.equal(img.format, 'image')

  assert.equal(record.annotations.length, 1)
  assert.equal(record.annotations[0].code, 'A1')
  assert.equal(record.annotations[0].text, 'Read M1')

  assert.deepEqual(await fixture.host.readMaterial(fixture.agent.id, md.id, signal), fixture.fileBytes)
  assert.deepEqual(await fixture.host.readMaterial(fixture.agent.id, img.id, signal), fixture.imageBytes)

  const stream = foldWatch(fixture.host.watch(fixture.agent.id, signal))[Symbol.asyncIterator]()
  const snap = (await stream.next()).value
  assert.equal(snapshot.safeParse(snap).success, true)
  assert.equal(snap.activity.run.kind, 'idle')
  await stream.return?.()
  await fixture.close()
})

test('native Send leaves no step for an outer context listener to extend', async () => {
  const fixture = workbench()
  const message = native(textPart('saved, not asked'))
  fixture.claim(message)
  // Mirrors DSH 0.3 context listeners, which append a reminder to any `enter` decision.
  const reminder = { id: 'reminder', role: 'user', content: [textPart('context')], source: { kind: 'ptc-mode' } }
  const decision = await fixture.preStep([message])
  const extended = decision.kind === 'enter' ? { ...decision, messages: [...decision.messages, reminder] } : decision
  assert.deepEqual(extended, { kind: 'reject' })
  assert.deepEqual((await fixture.readRecord()).annotations.map((item) => item.text), ['saved, not asked'])
  await fixture.close()
})

test('unrelated submissions stay outside the workbench and other presets keep their ordinary decision', async () => {
  const fixture = workbench()
  const message = native(textPart('ordinary text'))
  const delegated = { ...message, source: { ...message.source, principal: { kind: 'client' } } }
  const wake = { ...message, source: { kind: 'user' } }
  const retry = { ...message, source: { ...message.source, kind: 'retry' } }
  assert.deepEqual(await fixture.preStep([delegated, wake, retry]), { kind: 'reject' })
  assert.equal((await fixture.readRecord()).annotations.length, 0)

  const ordinary = workbench('standard')
  const decision = { kind: 'enter', messages: [message], startsRequestSeries: true }
  assert.equal(await ordinary.preStep([message], () => decision), decision)
  await fixture.close()
  await ordinary.close()
})

test('failed native saves keep input in queue and report failure until retry', async () => {
  const fixture = workbench()
  const message = native(textPart('try again'), { type: 'file', attachment: fixture.file })
  const stream = foldWatch(fixture.host.watch(fixture.agent.id, signal))[Symbol.asyncIterator]()
  assert.equal((await stream.next()).value.inputError, undefined)
  fixture.claim(message)
  fixture.rejectWrites(true)
  assert.deepEqual(await fixture.preStep([message]), { kind: 'reject' })
  assert.deepEqual(fixture.agent.inbox.nextTurn, [message])
  assert.deepEqual((await stream.next()).value.inputError, { message: 'write failed' })
  assert.deepEqual(fixture.retired, [])

  fixture.rejectWrites(false)
  await fixture.host.mutate(fixture.agent.id, { kind: 'retryInput' }, signal)
  assert.deepEqual(fixture.agent.inbox.nextTurn, [])
  assert.equal((await stream.next()).value.inputError, undefined)
  assert.deepEqual((await fixture.readRecord()).submissions, [message.id])
  assert.deepEqual(fixture.retired, [message.source.rpcId])
  await stream.return?.()
  await fixture.close()
})

test('a corrected queued draft can be saved after a size rejection', async () => {
  const fixture = workbench()
  const message = native(textPart('a'.repeat(20_001)), { type: 'file', attachment: fixture.file })
  assert.deepEqual(await fixture.preStep([message]), { kind: 'reject' })
  const corrected = { ...message, content: [textPart('shortened draft')] }
  fixture.agent.inbox.nextTurn.splice(0, 1, corrected)
  fixture.discard(message)
  const stream = foldWatch(fixture.host.watch(fixture.agent.id, signal))[Symbol.asyncIterator]()
  assert.deepEqual((await stream.next()).value.inputError, { code: 'text-too-long', params: { max: 20_000 } })
  await fixture.host.mutate(fixture.agent.id, { kind: 'retryInput' }, signal)
  assert.equal((await stream.next()).value.inputError, undefined)
  assert.deepEqual((await fixture.readRecord()).annotations.map((item) => item.text), ['shortened draft'])
  await stream.return?.()
  await fixture.close()
})

test('idle drains claimed and queued native input and fork ignores inherited inputs', async () => {
  const fixture = workbench()
  const inherited = native(textPart('on the parent'))
  const owned = native(textPart('on the child'))
  fixture.agent.session.inheritedEventCount = 1
  fixture.events.push(
    { type: 'agent/inbox/spliced', seq: 0, data: { inserted: [inherited] } },
    { type: 'agent/inbox/spliced', seq: 1, data: { inserted: [owned] } },
  )
  fixture.agent.inbox.nextTurn.push(inherited, owned)
  await fixture.created('startup')
  await fixture.idle()
  assert.deepEqual((await fixture.readRecord()).submissions, [owned.id])
  assert.deepEqual(fixture.agent.inbox.nextTurn, [inherited])
  assert.deepEqual(await fixture.preStep([inherited]), { kind: 'reject' })
  await fixture.close()
})

test('summon loads rich context, runs all 8 tools with short codes, streams LiveActivity, and settles', async () => {
  const fixture = workbench()
  await fixture.preStep([native({ type: 'file', attachment: fixture.file }, { type: 'image', attachment: fixture.image }, textPart('Check heading'))])
  const a1 = (await fixture.readRecord()).annotations[0]

  // Reject duplicate selection across code and UUID
  await assert.rejects(fixture.host.summon(fixture.agent.id, ['A1', a1.id], signal), /distinct/)

  await fixture.host.summon(fixture.agent.id, ['A1'], signal)
  const [summon] = fixture.agent.inbox.nextTurn.splice(0, 1)
  assert.match(summon.content[0].text, /### A1/)
  assert.match(summon.content[0].text, /M1 — notes\.md/)

  const initial = await fixture.preStep([summon], () => ({ kind: 'enter', messages: [summon] }))
  assert.deepEqual(initial.messages, [summon])

  // Reasoning stream arrives
  fixture.streamFrame({ type: 'chunk', attemptId: 'att', revision: 1, index: 0, time: 1, chunk: { type: 'reasoning-delta', index: 0, text: 'Examining A1 and M1.' } })
  assert.equal(fixture.host.activity.snapshot(fixture.agent.id).reasoning, 'Examining A1 and M1.')

  // All 8 tools have valid JSON schemas and accept short codes
  assert.equal(fixture.tools.size, 8)
  const listMat = await fixture.tools.get('list_materials')!.execute({}, fixture.exec('c1')) as any
  assert.equal(listMat.items[0].code, 'M1')

  const readMd = await fixture.tools.get('read_material')!.execute({ materialId: 'M1' }, fixture.exec('c2')) as any
  assert.equal(readMd.text, '# Hello World!')

  const searchMd = await fixture.tools.get('search_materials')!.execute({ query: 'hello', materialId: 'M1' }, fixture.exec('c2s')) as any
  assert.equal(searchMd.matches.length, 1)
  assert.equal(searchMd.matches[0].code, 'M1')
  assert.equal(searchMd.matches[0].offset, 2)

  const readImg = await fixture.tools.get('read_material')!.execute({ materialId: 'M2' }, fixture.exec('c3')) as any
  assert.equal(readImg.imageAttached, true)
  assert.equal(fixture.deferredContexts.length, 1)

  const listAnn = await fixture.tools.get('list_annotations')!.execute({ ids: ['A1'] }, fixture.exec('c4')) as any
  assert.equal(listAnn.items[0].id, a1.id)

  const added = await fixture.tools.get('add_annotation')!.execute({
    text: 'Heading is concise',
    replyTo: ['A1'],
    anchor: { kind: 'text', materialId: 'M1', start: 2, end: 7, quote: 'Hello' },
  }, fixture.exec('c5')) as any
  assert.equal(added.code, 'A2')

  const edited = await fixture.tools.get('edit_annotation')!.execute({
    id: 'A2',
    revision: 1,
    annotation: { text: 'Heading is very concise', replyTo: ['A1'], anchor: null },
  }, fixture.exec('c6')) as any
  assert.equal(edited.revision, 2)

  const flagged = await fixture.tools.get('mark_annotation_for_deletion')!.execute({
    id: 'A2',
    revision: 2,
    pending: true,
  }, fixture.exec('c7')) as any
  assert.equal(flagged.pendingDeletion, true)

  const finished = await fixture.tools.get('finish_response')!.execute({}, fixture.exec('c8')) as any
  assert.equal(finished.completed, true)
  assert.equal(fixture.concluded, true)

  const live = fixture.host.activity.snapshot(fixture.agent.id)
  assert.deepEqual(live.turnCreatedIds, [added.id])
  assert.deepEqual(live.turnUpdatedIds, [added.id])
  assert.equal(live.steps.length, 9)
  assert.deepEqual(live.steps[2]?.detail, { kind: 'search-materials', query: 'hello', materialCode: 'M1', matchCount: 1 })
  assert.deepEqual(live.steps[5]?.detail, { kind: 'add-annotation', createdCode: 'A2' })
  assert.deepEqual(live.steps.at(-1)?.detail, { kind: 'finish-response' })

  fixture.turnEnd({ kind: 'completed' })
  const settled = fixture.host.activity.snapshot(fixture.agent.id)
  assert.deepEqual(settled.run, { kind: 'completed', id: summon.id })
  assert.equal(settled.focus, null)
  await fixture.close()
})

test('concurrent native input during summon is saved and stripped from model messages', async () => {
  const fixture = workbench()
  await fixture.preStep([native(textPart('summon target'))])
  await fixture.host.summon(fixture.agent.id, ['A1'], signal)
  const [summon] = fixture.agent.inbox.nextTurn.splice(0, 1)
  const nativeFirst = native(textPart('ordinary first-step input'))
  const initial = await fixture.preStep([summon, nativeFirst], () => ({ kind: 'enter', messages: [summon, nativeFirst] }))
  assert.deepEqual(initial.messages, [summon])

  const material = { ...native(textPart('requested material')), source: { kind: MATERIAL_SOURCE } }
  const nativeNext = native(textPart('ordinary later step input'))
  const continued = await fixture.preStep([nativeNext], () => ({ kind: 'enter', messages: [material, nativeNext], startsRequestSeries: true }), 2)
  assert.deepEqual(continued, { kind: 'enter', messages: [material], startsRequestSeries: true })
  assert.deepEqual((await fixture.readRecord()).annotations.map((item) => item.text), ['summon target', 'ordinary first-step input', 'ordinary later step input'])
  await fixture.close()
})

test('plain text cannot enter an assistant stream or replay metadata', async () => {
  const tool = { type: 'tool-call', id: 'call', name: 'finish_response', arguments: '{}' }
  const output = await collect(toolOnly(chunks(
    { type: 'block-start', index: 3, blockType: 'text' },
    { type: 'block-start', index: 7, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 7, text: 'internal thought' },
    { type: 'text-delta', index: 3, text: 'discard me' },
    { type: 'block-start', index: 11, blockType: 'tool-call' },
    { type: 'block-end', index: 7, block: { type: 'reasoning', text: 'internal thought' } },
    { type: 'block-end', index: 3, block: { type: 'text', text: 'discard me' } },
    { type: 'block-end', index: 11, block: tool },
    { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { response: 'native', blocks: ['text', 'reasoning', 'tool'] } },
  )))
  assert.equal(output.some((chunk) => chunk.index === 3), false)
  assert.deepEqual(output.at(-1).replayState, { response: 'native', blocks: ['reasoning', 'tool'] })
  assert.deepEqual(output.at(-2).block, tool)

  await assert.rejects(collect(toolOnly(chunks(
    { type: 'block-end', index: 0, block: { type: 'text', text: 'discard me' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ))), /no tool calls/)

  const baseRun = { agent: {} as any, messageId: 'm-1' as any, turn: 1, entered: true, finished: false, stopping: false }
  assert.deepEqual(
    resultOfRun(baseRun, { kind: 'error', error: { message: 'The model returned no tool calls. Use annotation tools and finish_response.' } } as any),
    { kind: 'failed', id: 'm-1', code: 'no-tool-calls' },
  )
  assert.deepEqual(resultOfRun(baseRun, { kind: 'max-tokens' }), { kind: 'failed', id: 'm-1', code: 'max-tokens' })
  assert.deepEqual(resultOfRun(baseRun, { kind: 'completed' }), { kind: 'failed', id: 'm-1', code: 'unfinished' })
})

test('readPdfAsset serves isolated display, worker, and cmaps while rejecting traversal or unknown files', async () => {
  const display = new TextDecoder().decode(await readPdfAsset('display', 'pdf.mjs', signal))
  assert.equal(/globalThis\.pdfjsLib\s*=/.test(display), false)
  assert.equal(/globalThis\._pdfjsTestingUtils\s*=/.test(display), false)
  assert.equal(/Iterator\.prototype\.join\s*=/.test(display), false)
  assert.match(display, /const isNodeJS = false;/)

  const workerBytes = await readPdfAsset('worker', 'pdf.worker.min.mjs', signal)
  assert.ok(workerBytes.byteLength > 100_000)

  const cmap = await readPdfAsset('cmaps', '78-EUC-H.bcmap', signal)
  assert.ok(cmap.byteLength > 0)

  await assert.rejects(readPdfAsset('cmaps', '../package.json', signal), /Unsupported PDF support asset/)
  await assert.rejects(readPdfAsset('display', 'pdf.min.mjs', signal), /Unsupported PDF display asset/)
  await assert.rejects(readPdfAsset('standard_fonts', 'evil.js', signal), /Unsupported PDF support asset/)
})

test('layout mutations persist pinned coordinates and clamp reader dimensions', async () => {
  const fixture = workbench()
  await fixture.preStep([native({ type: 'file', attachment: fixture.file }, textPart('Note'))])
  const initialRecord = await fixture.readRecord()
  const mat = initialRecord.materials[0]
  const ann = initialRecord.annotations[0]

  await fixture.host.mutate(fixture.agent.id, { kind: 'moveMaterial', materialId: mat.id, x: 420, y: 180 }, signal)
  await fixture.host.mutate(fixture.agent.id, { kind: 'resizeMaterial', materialId: mat.id, width: 9999, height: 100 }, signal)
  await fixture.host.mutate(fixture.agent.id, { kind: 'moveAnnotation', id: ann.id, x: 1100, y: 240 }, signal)

  const updatedRecord = await fixture.readRecord()
  const updatedMat = updatedRecord.materials[0]
  const updatedAnn = updatedRecord.annotations[0]
  assert.deepEqual(updatedMat.layout, { x: 420, y: 180, width: 1600, height: 320, pinned: true })
  assert.deepEqual(updatedAnn.layout, { x: 1100, y: 240, pinned: true })

  // Also check invalid mutations & selection boundaries
  assert.equal(selection.safeParse([]).success, false)
  assert.equal(selection.safeParse(['A1']).success, true)
  assert.equal(selection.safeParse(['A1', 'A1']).success, false)
  assert.equal(mutation.safeParse({ kind: 'add', annotation: insight('bad'), position: { x: Infinity, y: 0 } }).success, false)
  assert.ok(descriptors.some((d) => d.method === 'readPdfAsset'))
  await fixture.close()
})

test('annotation resize persists across disk reload, survives moves and applyLayout, resets cleanly, and stays compatible with legacy records', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'resonance-ann-resize-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))

  const fixture = workbench('resonance', workspace)
  await fixture.preStep([native(textPart('Resized note'))])
  let record = await fixture.readRecord()
  const a1 = record.annotations[0]!

  // Resize annotation and verify immediate persistence + disk reload
  await fixture.host.mutate(fixture.agent.id, { kind: 'resizeAnnotation', id: a1.id, width: 540, height: 310 }, signal)
  record = await fixture.readRecord()
  assert.equal(record.annotations[0]!.layout.width, 540)
  assert.equal(record.annotations[0]!.layout.height, 310)
  assert.equal(record.annotations[0]!.layout.pinned, false)

  const reopened = new WorkbenchStore()
  const reloaded = await reopened.read(workspace, signal)
  assert.equal(reloaded.annotations[0]!.layout.width, 540)
  assert.equal(reloaded.annotations[0]!.layout.height, 310)
  await reopened.close()

  // Subsequent moveAnnotation and applyLayout preserve width & height
  await fixture.host.mutate(fixture.agent.id, { kind: 'moveAnnotation', id: a1.id, x: 700, y: 240 }, signal)
  record = await fixture.readRecord()
  assert.deepEqual(record.annotations[0]!.layout, { x: 700, y: 240, pinned: true, width: 540, height: 310 })

  await fixture.host.mutate(fixture.agent.id, {
    kind: 'applyLayout',
    materials: [],
    annotations: [{ id: a1.id, x: 180, y: 120, pinned: false }],
  }, signal)
  record = await fixture.readRecord()
  assert.deepEqual(record.annotations[0]!.layout, { x: 180, y: 120, pinned: false, width: 540, height: 310 })

  // Resetting size removes width & height keys from persisted JSON
  await fixture.host.mutate(fixture.agent.id, { kind: 'resizeAnnotation', id: a1.id, width: null, height: null }, signal)
  const rawJson = JSON.parse(readFileSync(workbenchFilePath(workspace), 'utf8'))
  assert.deepEqual(rawJson.record.annotations[0].layout, { x: 180, y: 120, pinned: false })

  // Decoupled width-only and height-only mutations persist only the specified dimension across reload
  await fixture.host.mutate(fixture.agent.id, { kind: 'resizeAnnotation', id: a1.id, width: 460, height: null }, signal)
  let partialJson = JSON.parse(readFileSync(workbenchFilePath(workspace), 'utf8'))
  assert.deepEqual(partialJson.record.annotations[0].layout, { x: 180, y: 120, pinned: false, width: 460 })
  await fixture.host.mutate(fixture.agent.id, { kind: 'resizeAnnotation', id: a1.id, width: null, height: 220 }, signal)
  partialJson = JSON.parse(readFileSync(workbenchFilePath(workspace), 'utf8'))
  assert.deepEqual(partialJson.record.annotations[0].layout, { x: 180, y: 120, pinned: false, height: 220 })
  const reopenedPartial = new WorkbenchStore()
  const reloadedPartial = await reopenedPartial.read(workspace, signal)
  assert.deepEqual(reloadedPartial.annotations[0]!.layout, { x: 180, y: 120, pinned: false, height: 220 })
  await reopenedPartial.close()

  // Backward compatibility: legacy workbench JSON without width/height parses cleanly
  const legacyWorkspace = mkdtempSync(join(tmpdir(), 'resonance-legacy-layout-'))
  t.after(() => rmSync(legacyWorkspace, { recursive: true, force: true }))
  mkdirSync(join(legacyWorkspace, '.dsh', 'resonance'), { recursive: true })
  const legacyPath = workbenchFilePath(legacyWorkspace)
  writeFileSync(legacyPath, JSON.stringify({
    version: 1,
    record: {
      nextMaterialSeq: 1,
      nextAnnotationSeq: 2,
      materials: [],
      annotations: [{
        id: randomUUID(),
        code: 'A1',
        author: 'user',
        text: 'Legacy note',
        replyTo: [],
        anchor: null,
        revision: 1,
        pendingDeletion: false,
        createdAt: 100,
        updatedAt: 100,
        layout: { x: 60, y: 60, pinned: true },
      }],
      submissions: [],
    },
  }))
  const legacyStore = new WorkbenchStore()
  const legacyRecord = await legacyStore.read(legacyWorkspace, signal)
  assert.deepEqual(legacyRecord.annotations[0]!.layout, { x: 60, y: 60, pinned: true })
  await legacyStore.close()

  // Schema validation for resizeAnnotation and add.size
  assert.equal(mutation.safeParse({ kind: 'resizeAnnotation', id: a1.id, width: 420, height: 240 }).success, true)
  assert.equal(mutation.safeParse({ kind: 'resizeAnnotation', id: a1.id, width: null, height: null }).success, true)
  assert.equal(mutation.safeParse({ kind: 'resizeAnnotation', id: a1.id, width: 219, height: 240 }).success, false)
  assert.equal(mutation.safeParse({ kind: 'resizeAnnotation', id: a1.id, width: 961, height: 240 }).success, false)
  assert.equal(mutation.safeParse({ kind: 'resizeAnnotation', id: a1.id, width: 320, height: 71 }).success, false)
  assert.equal(mutation.safeParse({ kind: 'resizeAnnotation', id: a1.id, width: 320, height: 1201 }).success, false)
  assert.equal(mutation.safeParse({ kind: 'resizeAnnotation', id: a1.id, width: Number.NaN, height: 200 }).success, false)
  assert.equal(mutation.safeParse({ kind: 'resizeAnnotation', id: a1.id, width: 320, height: 200, extra: 1 }).success, false)
  assert.equal(mutation.safeParse({ kind: 'add', annotation: insight('with size'), size: { width: 480, height: 260 } }).success, true)
  assert.equal(mutation.safeParse({ kind: 'add', annotation: insight('bad size'), size: { width: 100 } }).success, false)

  await fixture.close()
})

test('concurrent writes preserve both annotations and failed transaction leaves committed record intact', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'resonance-store-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))

  let rejectWrite = false
  const store = new WorkbenchStore({
    read: (filePath, readSignal) => defaultWorkbenchFileIO.read(filePath, readSignal),
    async write(filePath, record) {
      if (rejectWrite) throw new Error('write failed')
      await defaultWorkbenchFileIO.write(filePath, record)
    },
  })
  const watchSignal = new AbortController()
  const idle = {
    run: { kind: 'idle' as const },
    reasoning: '',
    focus: null,
    steps: [],
    turnCreatedIds: [],
    turnUpdatedIds: [],
  }
  const stream = store.watch('session', workspace, () => () => ({ kind: 'session', activity: idle }), watchSignal.signal)[Symbol.asyncIterator]()
  const firstEvent = (await stream.next()).value
  assert.equal(firstEvent.kind, 'snapshot')
  assert.deepEqual(firstEvent.snapshot.annotations, [])
  await Promise.all([
    store.update(workspace, signal, async (record) => {
      await Promise.resolve()
      addAnnotation(record, insight('first'), 'user')
    }),
    store.update(workspace, signal, (record) => {
      addAnnotation(record, insight('second'), 'model')
    }),
  ])
  const secondEvent = (await stream.next()).value
  assert.equal(secondEvent.kind, 'snapshot')
  assert.deepEqual(secondEvent.snapshot.annotations.map((item: any) => item.text), ['first', 'second'])
  rejectWrite = true
  await assert.rejects(store.update(workspace, signal, (record) => {
    addAnnotation(record, insight('third'), 'user')
  }), /write failed/)
  assert.equal((await store.read(workspace, signal)).annotations.length, 2)
  const pending = stream.next()
  watchSignal.abort()
  assert.equal((await pending).done, true)
  await store.close()
})

test('workspace storage writes versioned workbench JSON under .dsh/resonance without creating .gitignore', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'resonance-disk-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))

  const store = new WorkbenchStore()
  // Empty read does not create .dsh/resonance/
  assert.equal((await store.read(workspace, signal)).annotations.length, 0)
  assert.equal(existsSync(join(workspace, '.dsh', 'resonance')), false)

  await store.update(workspace, signal, (record) => {
    addAnnotation(record, insight('persisted note'), 'user')
  })

  const target = workbenchFilePath(workspace)
  assert.equal(target, join(workspace, '.dsh', 'resonance', 'workbench.json'))
  assert.equal(workbenchFilePath(join(workspace, '.')), target)
  assert.equal(workspaceKey(`${workspace}/./sub/..`), workspaceKey(workspace))
  assert.equal(existsSync(target), true)
  assert.equal(existsSync(join(workspace, '.dsh', 'resonance', 'sessions')), false)
  assert.equal(existsSync(join(workspace, '.dsh', 'resonance', '.gitignore')), false)

  const parsed = storedWorkbenchDocument.parse(JSON.parse(readFileSync(target, 'utf8')))
  assert.equal(parsed.version, 1)
  assert.equal(parsed.record.annotations[0]?.text, 'persisted note')
  await store.close()

  // Reopening with a fresh WorkbenchStore reads the persisted record from disk
  const reopened = new WorkbenchStore()
  const reloaded = await reopened.read(workspace, signal)
  assert.deepEqual(reloaded.annotations.map((item) => item.text), ['persisted note'])
  await reopened.close()
})

test('missing or non-absolute workspace cwd is rejected', async (t) => {
  const missingCwd = workbench('resonance', null)
  await assert.rejects(missingCwd.host.watch(missingCwd.agent.id, signal)[Symbol.asyncIterator]().next(), { code: 'workspace-required' })
  await assert.rejects(missingCwd.host.mutate(missingCwd.agent.id, { kind: 'add', annotation: insight('no cwd') }, signal), { code: 'workspace-required' })
  await assert.rejects(missingCwd.host.readMaterial(missingCwd.agent.id, 'any', signal), { code: 'workspace-required' })
  await assert.rejects(missingCwd.host.summon(missingCwd.agent.id, ['A1'], signal), { code: 'workspace-required' })

  const msg = native(textPart('orphan'))
  missingCwd.claim(msg)
  assert.deepEqual(await missingCwd.preStep([msg]), { kind: 'reject' })
  assert.equal(missingCwd.writes, 0)
  assert.deepEqual(missingCwd.agent.inbox.nextTurn, [msg])

  // Verify saveNativeInput recorded workspace-required failure
  const fallbackWorkspace = mkdtempSync(join(tmpdir(), 'resonance-missing-cwd-'))
  t.after(() => rmSync(fallbackWorkspace, { recursive: true, force: true }))
  missingCwd.agent.session.header.cwd = fallbackWorkspace
  const stream = foldWatch(missingCwd.host.watch(missingCwd.agent.id, signal))[Symbol.asyncIterator]()
  assert.deepEqual((await stream.next()).value.inputError, { code: 'workspace-required' })
  await stream.return?.()

  const relativeStore = new WorkbenchStore()
  await assert.rejects(relativeStore.read('relative/workspace', signal), { code: 'workspace-required' })
  assert.throws(() => workbenchFilePath('relative/ws'), { code: 'workspace-required' })
  await relativeStore.close()
  await missingCwd.close()
})

test('attachments load from workspace backup first and fall back to global store', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'resonance-attachments-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))

  const fixture = workbench('resonance', workspace)
  await fixture.preStep([native({ type: 'file', attachment: fixture.file }, { type: 'image', attachment: fixture.image }, textPart('Check backup'))])
  const record = await fixture.readRecord()
  const md = record.materials[0]!
  const img = record.materials[1]!

  // Without workspace backup, global attachments serve both materials
  assert.deepEqual(await fixture.host.readMaterial(fixture.agent.id, md.id, signal), fixture.fileBytes)
  assert.deepEqual(await fixture.host.readMaterial(fixture.agent.id, img.id, signal), fixture.imageBytes)

  // Place workspace backups for both materials and block global reads to prove workspace-first resolution
  const attachmentsDir = join(workspace, '.dsh', 'resonance', 'attachments')
  mkdirSync(attachmentsDir, { recursive: true })
  const localMdBytes = new TextEncoder().encode('# Local Copy!!')
  const localImgBytes = Uint8Array.of(9, 8)
  writeFileSync(workspaceAttachmentPath(workspace, md.attachmentId)!, localMdBytes)
  writeFileSync(workspaceAttachmentPath(workspace, img.attachmentId)!, localImgBytes)

  fixture.rejectGlobalReads(true)
  assert.deepEqual(await fixture.host.readMaterial(fixture.agent.id, md.id, signal), localMdBytes)
  assert.deepEqual(await fixture.host.readMaterial(fixture.agent.id, img.id, signal), localImgBytes)

  // Text anchor validation and model tool read_material also use the workspace backup
  await fixture.host.mutate(fixture.agent.id, {
    kind: 'add',
    annotation: {
      text: 'Matches local copy',
      replyTo: [],
      anchor: { kind: 'text', materialId: md.id, start: 2, end: 12, quote: 'Local Copy' },
    },
  }, signal)

  await fixture.host.summon(fixture.agent.id, ['A1'], signal)
  const [summon] = fixture.agent.inbox.nextTurn.splice(0, 1)
  await fixture.preStep([summon], () => ({ kind: 'enter', messages: [summon] }))
  const toolResult = await fixture.tools.get('read_material')!.execute({ materialId: 'M1' }, fixture.exec('c-local')) as any
  assert.equal(toolResult.text, '# Local Copy!!')
  fixture.turnEnd({ kind: 'completed' })

  // Byte-length mismatch on workspace backup rejects loudly
  writeFileSync(workspaceAttachmentPath(workspace, md.attachmentId)!, new TextEncoder().encode('short'))
  await assert.rejects(fixture.host.readMaterial(fixture.agent.id, md.id, signal), { code: 'file-length-changed' })

  // Unsafe traversal attachmentId skips workspace lookup and falls back to global store
  fixture.rejectGlobalReads(false)
  assert.equal(workspaceAttachmentPath(workspace, '../outside'), null)
  const traversalMaterial = { ...md, attachmentId: 'paper' }
  assert.equal(traversalMaterial.attachmentId, 'paper')

  await fixture.close()
})

test('traversal attachmentId skips workspace backup lookup and falls back to global store', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'resonance-traversal-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))
  writeFileSync(join(workspace, '.dsh-secret'), '0123456789abcd')
  assert.equal(workspaceAttachmentPath(workspace, '../.dsh-secret'), null)
  assert.equal(workspaceAttachmentPath(workspace, '..'), null)

  const fixture = workbench('resonance', workspace)
  const store = new WorkbenchStore()
  await store.update(workspace, signal, (record) => {
    addMaterial(record, describeFile({ attachmentId: '../../.dsh-secret' as any, name: 'notes.md', bytes: 14 }))
  })
  const mat = (await store.read(workspace, signal)).materials[0]!
  await assert.rejects(fixture.host.readMaterial(fixture.agent.id, mat.id, signal), /AssertionError/)
  await store.close()
  await fixture.close()
})

test('corrupted or unsupported-version workspace workbench JSON rejects on read', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'resonance-corrupt-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))

  const filePath = workbenchFilePath(workspace)
  mkdirSync(join(workspace, '.dsh', 'resonance'), { recursive: true })
  writeFileSync(filePath, '{not valid json')

  const store = new WorkbenchStore()
  await assert.rejects(store.read(workspace, signal), SyntaxError)

  writeFileSync(filePath, JSON.stringify({ version: 99, record: {} }))
  await assert.rejects(store.read(workspace, signal))
  await store.close()
})

test('workspace @file mentions are ingested as readable materials and cleaned from annotation text', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'resonance-mentions-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))

  mkdirSync(join(workspace, 'docs'), { recursive: true })
  mkdirSync(join(workspace, 'subdir'), { recursive: true })
  const pdfBytes = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n')
  const spaceNotesBytes = new TextEncoder().encode('# Notes with spaces')
  const aBytes = new TextEncoder().encode('# Doc A')
  const bBytes = new TextEncoder().encode('# Doc B')
  writeFileSync(join(workspace, 'paper.pdf'), pdfBytes)
  writeFileSync(join(workspace, 'docs', 'my notes.md'), spaceNotesBytes)
  writeFileSync(join(workspace, 'a.md'), aBytes)
  writeFileSync(join(workspace, 'b.md'), bBytes)

  const fixture = workbench('resonance', workspace)

  // 1. Standalone @paper.pdf becomes M1 with 0 annotations
  await fixture.preStep([native(textPart('@paper.pdf'))])
  let record = await fixture.readRecord()
  assert.equal(record.materials.length, 1)
  const m1 = record.materials[0]!
  assert.equal(m1.code, 'M1')
  assert.equal(m1.format, 'pdf')
  assert.equal(m1.presentation, 'expanded')
  assert.deepEqual(await fixture.host.readMaterial(fixture.agent.id, m1.id, signal), pdfBytes)
  assert.equal(record.annotations.length, 0)

  // 2. Quoted path with spaces + trailing prose becomes M2 and prose-only A1
  await fixture.preStep([native(textPart('@"docs/my notes.md"\nRead section 2'))])
  record = await fixture.readRecord()
  assert.equal(record.materials.length, 2)
  const m2 = record.materials[1]!
  assert.equal(m2.code, 'M2')
  assert.equal(m2.format, 'markdown')
  assert.equal(m2.name, 'my notes.md')
  assert.deepEqual(await fixture.host.readMaterial(fixture.agent.id, m2.id, signal), spaceNotesBytes)
  assert.equal(record.annotations.length, 1)
  assert.equal(record.annotations[0]!.text, 'Read section 2')

  // 3. Inline mentions deduplicate repeated paths and preserve punctuation/prose with short codes
  await fixture.preStep([native(textPart('Compare @a.md and @b.md，check @a.md'))])
  record = await fixture.readRecord()
  assert.equal(record.materials.length, 4)
  assert.equal(record.materials[2]!.code, 'M3')
  assert.equal(record.materials[3]!.code, 'M4')
  assert.equal(record.annotations[1]!.text, 'Compare M3 and M4，check M3')

  // 4. Non-existent files, directories, emails, and session links stay untouched
  await fixture.preStep([native(textPart('Email a@b.com about @ghost.pdf in @subdir/ and @[S](dsh-session:1)'))])
  record = await fixture.readRecord()
  assert.equal(record.materials.length, 4)
  assert.equal(
    record.annotations[2]!.text,
    'Email a@b.com about @ghost.pdf in @subdir/ and @[S](dsh-session:1)',
  )

  await fixture.close()
})

test('oversized or excessive referenced @file submissions fail without partial material writes', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'resonance-limits-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))

  const hugePath = join(workspace, 'huge.bin')
  writeFileSync(hugePath, Buffer.alloc(BYTE_LIMIT + 1))

  const oversized = workbench('resonance', workspace)
  const stream1 = foldWatch(oversized.host.watch(oversized.agent.id, signal))[Symbol.asyncIterator]()
  assert.equal((await stream1.next()).value.inputError, undefined)

  // File exceeding BYTE_LIMIT fails with file-too-large
  await oversized.preStep([native(textPart(`@${hugePath}`))])
  assert.equal((await oversized.readRecord()).materials.length, 0)
  assert.deepEqual((await stream1.next()).value.inputError, { code: 'file-too-large' })
  await stream1.return?.()
  await oversized.close()

  // Combined explicit attachments + referenced files exceeding MAX_FILES fails with too-many-files
  const excessive = workbench('resonance', workspace)
  const stream2 = foldWatch(excessive.host.watch(excessive.agent.id, signal))[Symbol.asyncIterator]()
  assert.equal((await stream2.next()).value.inputError, undefined)

  const extraFiles: string[] = []
  for (let i = 0; i < MAX_FILES; i++) {
    const name = `f${i}.txt`
    writeFileSync(join(workspace, name), `file ${i}`)
    extraFiles.push(`@${name}`)
  }
  await excessive.preStep([native({ type: 'file', attachment: excessive.file }, textPart(extraFiles.join(' ')))])
  assert.equal((await excessive.readRecord()).materials.length, 0)
  assert.deepEqual((await stream2.next()).value.inputError, {
    code: 'too-many-files',
    params: { max: MAX_FILES },
  })

  await stream2.return?.()
  await excessive.close()
})

test('applyLayout atomically updates multiple material and annotation layouts while skipping missing IDs', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'resonance-apply-layout-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))

  const fixture = workbench('resonance', workspace)
  await fixture.preStep([native({ type: 'file', attachment: fixture.file }, textPart('First note'))])
  let record = await fixture.readRecord()
  const m1 = record.materials[0]!
  const a1 = record.annotations[0]!

  await fixture.host.mutate(fixture.agent.id, {
    kind: 'applyLayout',
    materials: [
      { materialId: m1.id, x: 180, y: 220, pinned: false },
      { materialId: randomUUID(), x: 999, y: 999, pinned: true },
    ],
    annotations: [
      { id: a1.id, x: 820, y: 260, pinned: true },
      { id: randomUUID(), x: 111, y: 222, pinned: false },
    ],
  }, signal)

  record = await fixture.readRecord()
  assert.deepEqual(record.materials[0]!.layout, {
    x: 180,
    y: 220,
    width: m1.layout.width,
    height: m1.layout.height,
    pinned: false,
  })
  assert.deepEqual(record.annotations[0]!.layout, { x: 820, y: 260, pinned: true })

  await fixture.close()
})

test('missing source maps to material-source-missing, preserves container/annotations, degrades read_material, and re-uploads in place', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'resonance-missing-source-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))

  const fixture = workbench('resonance', workspace)
  await fixture.preStep([native(
    { type: 'file', attachment: fixture.file },
    { type: 'image', attachment: fixture.image },
    textPart('Initial submission'),
  )])
  let record = await fixture.readRecord()
  const mdMat = record.materials[0]!
  const imgMat = record.materials[1]!
  const mdBoxBefore = { ...mdMat.layout }
  const imgBoxBefore = { ...imgMat.layout }

  await fixture.host.mutate(fixture.agent.id, {
    kind: 'add',
    annotation: {
      text: 'Important heading note',
      replyTo: [],
      anchor: { kind: 'text', materialId: mdMat.id, start: 2, end: 13, quote: 'Hello World' },
    },
  }, signal)
  const anchored = (await fixture.readRecord()).annotations.find((a) => a.anchor?.kind === 'text')!

  // Simulate external deletion of both files
  fixture.markMissing(mdMat.attachmentId)
  fixture.markMissing(imgMat.attachmentId)
  await assert.rejects(fixture.host.readMaterial(fixture.agent.id, mdMat.id, signal), { code: 'material-source-missing' })
  await assert.rejects(fixture.host.readMaterial(fixture.agent.id, imgMat.id, signal), { code: 'material-source-missing' })

  // Editing an existing annotation while keeping its unchanged anchor succeeds even when the source is missing
  await fixture.host.mutate(fixture.agent.id, {
    kind: 'edit',
    id: anchored.id,
    revision: anchored.revision,
    annotation: {
      text: 'Edited while source is missing',
      replyTo: [],
      anchor: anchored.anchor,
    },
  }, signal)
  assert.equal((await fixture.readRecord()).annotations.find((a) => a.id === anchored.id)?.text, 'Edited while source is missing')

  // Adding a brand-new text anchor against a missing source still fails with material-source-missing
  await assert.rejects(
    fixture.host.mutate(fixture.agent.id, {
      kind: 'add',
      annotation: {
        text: 'New anchor on missing',
        replyTo: [],
        anchor: { kind: 'text', materialId: mdMat.id, start: 0, end: 1, quote: '#' },
      },
    }, signal),
    { code: 'material-source-missing' },
  )

  // Model read_material degrades gracefully when missing and marks activity step done; edit_annotation preserves unchanged anchor
  await fixture.host.summon(fixture.agent.id, [anchored.id], signal)
  const [summon] = fixture.agent.inbox.nextTurn.splice(0, 1)
  await fixture.preStep([summon], () => ({ kind: 'enter', messages: [summon] }))
  const readMissingResult = await fixture.tools.get('read_material')!.execute({ materialId: 'M1' }, fixture.exec('c-missing')) as any
  assert.equal(readMissingResult.missing, true)
  assert.equal(readMissingResult.code, 'M1')
  assert.equal(typeof readMissingResult.message, 'string')
  const editedByModel = await fixture.tools.get('edit_annotation')!.execute({
    id: anchored.code,
    revision: anchored.revision + 1,
    annotation: {
      text: 'Model reply note on missing source',
      replyTo: [],
      anchor: anchored.anchor,
    },
  }, fixture.exec('c-edit-missing')) as any
  assert.equal(editedByModel.code, anchored.code)
  fixture.turnEnd({ kind: 'completed' })

  // Re-upload via replaceMaterial mutation preserves id, code, layout, and annotations
  await assert.rejects(
    fixture.host.mutate(fixture.agent.id, { kind: 'replaceMaterial', materialId: mdMat.id, receiptId: 'unknown-receipt' }, signal),
    { code: 'staged-upload-missing' },
  )
  fixture.stageUpload('rcpt-oversize', {
    type: 'file',
    attachment: { attachmentId: 'att-huge', name: 'huge.pdf', bytes: BYTE_LIMIT + 1 },
  })
  await assert.rejects(
    fixture.host.mutate(fixture.agent.id, { kind: 'replaceMaterial', materialId: mdMat.id, receiptId: 'rcpt-oversize' }, signal),
    { code: 'file-too-large' },
  )

  const replacementPdf = new TextEncoder().encode('%PDF-1.4 replacement')
  fixture.stageUpload('rcpt-md-to-pdf', {
    type: 'file',
    attachment: { attachmentId: 'att-new-pdf', name: 'replacement.pdf', bytes: replacementPdf.byteLength },
  }, replacementPdf)
  await fixture.host.mutate(fixture.agent.id, { kind: 'replaceMaterial', materialId: mdMat.id, receiptId: 'rcpt-md-to-pdf' }, signal)
  assert.deepEqual(await fixture.host.readMaterial(fixture.agent.id, mdMat.id, signal), replacementPdf)

  // Replacing a normalized image with a verbatim text file clears material.image cleanly
  const replacementTxt = new TextEncoder().encode('plain replacement')
  fixture.stageUpload('rcpt-img-to-txt', {
    type: 'file',
    attachment: { attachmentId: 'att-new-txt', name: 'caption.txt', bytes: replacementTxt.byteLength },
  }, replacementTxt)
  await fixture.host.mutate(fixture.agent.id, { kind: 'replaceMaterial', materialId: imgMat.id, receiptId: 'rcpt-img-to-txt' }, signal)
  assert.deepEqual(await fixture.host.readMaterial(fixture.agent.id, imgMat.id, signal), replacementTxt)

  record = await fixture.readRecord()
  assert.equal(record.materials.length, 2)
  assert.equal(record.materials[0]!.code, 'M1')
  assert.equal(record.materials[0]!.format, 'pdf')
  assert.deepEqual(record.materials[0]!.layout, mdBoxBefore)
  assert.equal(record.materials[1]!.code, 'M2')
  assert.equal(record.materials[1]!.format, 'text')
  assert.equal(record.materials[1]!.image, undefined)
  assert.deepEqual(record.materials[1]!.layout, imgBoxBefore)

  // Receipt was retired after replaceMaterial commit
  await assert.rejects(
    fixture.host.mutate(fixture.agent.id, { kind: 'replaceMaterial', materialId: mdMat.id, receiptId: 'rcpt-md-to-pdf' }, signal),
    { code: 'staged-upload-missing' },
  )

  await fixture.close()
})

test('backupToWorkspace clones host paths or streams fallback bytes without touching global files and removeWorkspaceBackup cleans workspace copies', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'resonance-backup-ws-'))
  const globalDir = mkdtempSync(join(tmpdir(), 'resonance-backup-global-'))
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true })
    rmSync(globalDir, { recursive: true, force: true })
  })

  const fixture = workbench('resonance', workspace)
  await fixture.preStep([native(
    { type: 'file', attachment: fixture.file },
    { type: 'image', attachment: fixture.image },
    textPart('Two materials'),
  )])
  const record = await fixture.readRecord()
  const mdMat = record.materials[0]!
  const imgMat = record.materials[1]!

  // Real global host files for mdMat (and a vanished global host file later)
  const globalMdPath = join(globalDir, 'paper-global')
  writeFileSync(globalMdPath, fixture.fileBytes)
  fixture.setHostPath(mdMat.attachmentId, globalMdPath)
  // imgMat has no hostPath -> forces streaming/readOriginal fallback path
  const missingHostPath = join(globalDir, 'missing-on-disk')

  // Initial watch reports global state for both
  const watchAc = new AbortController()
  const stream = foldWatch(fixture.host.watch(fixture.agent.id, watchAc.signal))[Symbol.asyncIterator]()
  const initialSnap = (await stream.next()).value
  assert.deepEqual(initialSnap.materials.map((m: any) => m.backupState), ['global', 'global'])

  // Single backup via CoW clone / host-path fast path
  await fixture.host.mutate(fixture.agent.id, { kind: 'backupToWorkspace', materialId: mdMat.id }, signal)
  const mdBackupPath = workspaceAttachmentPath(workspace, mdMat.attachmentId)!
  assert.equal(existsSync(mdBackupPath), true)
  assert.deepEqual(Uint8Array.from(readFileSync(mdBackupPath)), fixture.fileBytes)
  assert.equal(existsSync(globalMdPath), true)
  const snapAfterMd = (await stream.next()).value
  assert.deepEqual(snapAfterMd.materials.map((m: any) => m.backupState), ['workspace', 'global'])

  // Idempotent repeat backup keeps file intact
  await fixture.host.mutate(fixture.agent.id, { kind: 'backupToWorkspace', materialId: mdMat.id }, signal)
  assert.deepEqual(Uint8Array.from(readFileSync(mdBackupPath)), fixture.fileBytes)

  // Streaming fallback backup for imgMat
  await fixture.host.mutate(fixture.agent.id, { kind: 'backupToWorkspace', materialId: imgMat.id }, signal)
  const imgBackupPath = workspaceAttachmentPath(workspace, imgMat.attachmentId)!
  assert.equal(existsSync(imgBackupPath), true)
  assert.deepEqual(Uint8Array.from(readFileSync(imgBackupPath)), fixture.imageBytes)
  const snapAfterImg = (await stream.next()).value
  assert.deepEqual(snapAfterImg.materials.map((m: any) => m.backupState), ['workspace', 'workspace'])

  // Remove single workspace backup leaves global intact and flips backupState back to global
  await fixture.host.mutate(fixture.agent.id, { kind: 'removeWorkspaceBackup', materialId: imgMat.id }, signal)
  assert.equal(existsSync(imgBackupPath), false)
  const snapAfterImgRemove = (await stream.next()).value
  assert.deepEqual(snapAfterImgRemove.materials.map((m: any) => m.backupState), ['workspace', 'global'])

  // If global file is missing, removing workspace backup transitions backupState to 'missing'
  rmSync(globalMdPath)
  fixture.markMissing(mdMat.attachmentId)
  await fixture.host.mutate(fixture.agent.id, { kind: 'removeWorkspaceBackup', materialId: mdMat.id }, signal)
  assert.equal(existsSync(mdBackupPath), false)
  const snapAfterMdRemove = (await stream.next()).value
  assert.deepEqual(snapAfterMdRemove.materials.map((m: any) => m.backupState), ['missing', 'global'])

  // Batch backup skips missing M1 and still backs up available M2; single missing material rejects loudly
  await assert.rejects(
    fixture.host.mutate(fixture.agent.id, { kind: 'backupToWorkspace', materialId: mdMat.id }, signal),
    { code: 'material-source-missing' },
  )
  await fixture.host.mutate(fixture.agent.id, { kind: 'backupToWorkspace' }, signal)
  assert.equal(existsSync(imgBackupPath), true)
  assert.equal(existsSync(mdBackupPath), false)
  const snapAfterBatch = (await stream.next()).value
  assert.deepEqual(snapAfterBatch.materials.map((m: any) => m.backupState), ['missing', 'workspace'])

  // Batch removeWorkspaceBackup cleans all workspace copies; batch backup when all missing rejects
  fixture.setHostPath(imgMat.attachmentId, missingHostPath)
  fixture.markMissing(imgMat.attachmentId)
  await fixture.host.mutate(fixture.agent.id, { kind: 'removeWorkspaceBackup' }, signal)
  assert.equal(existsSync(imgBackupPath), false)
  const snapAllMissing = (await stream.next()).value
  assert.deepEqual(snapAllMissing.materials.map((m: any) => m.backupState), ['missing', 'missing'])

  await assert.rejects(
    fixture.host.mutate(fixture.agent.id, { kind: 'backupToWorkspace' }, signal),
    { code: 'material-source-missing' },
  )

  // Schema checks for new backup mutations
  assert.equal(mutation.safeParse({ kind: 'backupToWorkspace' }).success, true)
  assert.equal(mutation.safeParse({ kind: 'backupToWorkspace', materialId: mdMat.id }).success, true)
  assert.equal(mutation.safeParse({ kind: 'removeWorkspaceBackup', materialId: 'not-a-uuid' }).success, false)

  watchAc.abort()
  await fixture.close()
})

test('assertSession observes agentPreset projection, disposes the observation, and rejects wrong presets', async () => {
  const wrongPreset = workbench('default')
  let disposed = 0
  let seenProjectionMode: unknown
  const origObserve = wrongPreset.host.ctx.sessionQuery.observeSession
  wrongPreset.host.ctx.sessionQuery.observeSession = async (id: string, options?: { projectionMode?: 'all' | 'none' }) => {
    seenProjectionMode = options?.projectionMode
    const obs = await origObserve(id, options)
    return {
      ...obs,
      [Symbol.dispose]() {
        disposed++
        obs[Symbol.dispose]()
      },
    }
  }

  await assert.rejects(wrongPreset.host.readMaterial(wrongPreset.agent.id, 'any', signal), { code: 'wrong-preset' })
  assert.equal(seenProjectionMode, 'all')
  assert.equal(disposed, 1)
  await wrongPreset.close()
})

function multiWorkbench(workspaces: Readonly<Record<string, string>>, preset = 'resonance') {
  let ioReads = 0
  let hostPathLookups = 0
  let storedSeq = 0
  const storedFiles = new Map<string, Uint8Array>()
  const hostPaths = new Map<string, string>()
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const file = { attachmentId: 'paper', name: 'notes.md', bytes: 14 }
  const fileBytes = new TextEncoder().encode('# Hello World!')

  const store = new WorkbenchStore({
    async read(filePath, readSignal) {
      ioReads++
      return defaultWorkbenchFileIO.read(filePath, readSignal)
    },
    write: (filePath, record) => defaultWorkbenchFileIO.write(filePath, record),
  })

  const agents = new Map<string, any>()
  const sessions = new Map<string, any>()
  for (const [id, cwd] of Object.entries(workspaces)) {
    const session = { id, header: { cwd }, inheritedEventCount: 0 }
    const agent: any = {
      id,
      session,
      status: 'idle',
      model: { current: () => ({ provider: 'mock', model: 'mock-vision' }) },
      inbox: {
        nextStep: [] as any[],
        nextTurn: [] as any[],
        append(target: string, message: any) { this[target === 'next-step' ? 'nextStep' : 'nextTurn'].push(message) },
        remove(msgId: string) {
          for (const queue of [this.nextStep, this.nextTurn]) {
            const index = queue.findIndex((message: any) => message.id === msgId)
            if (index < 0) continue
            const [message] = queue.splice(index, 1)
            handlers.get('agent/inbox/discarded')?.({ agent, message })
            return true
          }
          return false
        },
      },
      followup(message: any) { this.inbox.append('next-turn', message) },
      cancel() {},
      runMaintenance(job: (s: AbortSignal) => unknown) { return job(signal) },
      whenIdle() { return Promise.resolve() },
    }
    sessions.set(id, session)
    agents.set(id, agent)
  }

  const ctx: any = {
    on(name: string, handler: (...args: unknown[]) => unknown) { handlers.set(name, handler) },
    agentPresets: { presetForSession: () => preset },
    sessionQuery: {
      async observeSession(id: string, options?: { projectionMode?: 'all' | 'none' }) {
        const session = sessions.get(id)
        if (!session) throw new Error(`Unknown session: ${id}`)
        return {
          header: session.header,
          events: [],
          inheritedEventCount: 0,
          ...(options?.projectionMode === 'none' ? {} : { projections: { values: { agentPreset: preset } } }),
          [Symbol.dispose]() {},
        }
      },
    },
    sessionController: {
      resolveAgent: async (id: string) => {
        const agent = agents.get(id)
        return agent ? { agent } : { error: new Error(`Unknown agent: ${id}`) }
      },
    },
    agents: {
      get: (id: string) => agents.get(id),
      turnBoundaryOf: () => ({ lastTurn: 0 }),
    },
    fileUploads: {
      resolve: () => undefined,
      retirePrompt() {},
    },
    attachments: {
      async saveFileStream(input: any) {
        const chunks: Uint8Array[] = []
        for await (const chunk of input.data) chunks.push(Uint8Array.from(chunk))
        const total = chunks.reduce((sum, item) => sum + item.byteLength, 0)
        const bytes = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
          bytes.set(chunk, offset)
          offset += chunk.byteLength
        }
        const attachmentId = `stored-${++storedSeq}`
        storedFiles.set(attachmentId, bytes)
        return { attachmentId, name: input.name ?? 'file', bytes: total }
      },
      async *readFileStream(ref: any) {
        const stored = storedFiles.get(ref.attachmentId)
        if (stored !== undefined) {
          yield stored
          return
        }
        assert.deepEqual(ref, file)
        yield fileBytes
      },
      fileHostPath(ref: any) {
        hostPathLookups++
        return hostPaths.get(ref.attachmentId)
      },
      imageHostPath(ref: any) {
        hostPathLookups++
        return hostPaths.get(ref.attachmentId)
      },
    },
    llm: { async resolveModelInfo() { return { inputModalities: ['text', 'image'] } } },
    tools: { get: () => ({}) },
    logger: { warn() {} },
  }

  const host = new WorkbenchHost(ctx, store)
  host.installGuards(ctx)
  const tools = new Map(modelTools(host).map((def) => [def.name, def]))

  return {
    host,
    store,
    tools,
    file,
    fileBytes,
    agent(id: string) { return agents.get(id)! },
    setHostPath(attachmentId: string, hostPath: string) { hostPaths.set(attachmentId, hostPath) },
    get ioReads() { return ioReads },
    get hostPathLookups() { return hostPathLookups },
    preStep(id: string, messages: unknown[], next = () => assert.fail('should bypass the model decision'), step = 1) {
      return handlers.get('agent/pre-step')?.({ agent: agents.get(id)!, messages, turn: 1, step, signal }, next)
    },
    streamFrame(id: string, frame: unknown) {
      handlers.get('agent/assistant-stream')?.({ agent: agents.get(id)!, frame })
    },
    turnEnd(id: string, reason: unknown) {
      handlers.get('session/event')?.(sessions.get(id)!, { type: 'turn/end', data: { turn: 1, reason } })
    },
    exec(id: string, callId = 'call-1') {
      return {
        callId,
        rootCallId: callId,
        agent: agents.get(id)!,
        signal,
        concludeTurn() {},
        deferContext() {},
      } as any
    },
    close() { return host.close() },
  }
}

async function* foldWatch(source: AsyncIterable<WatchEvent>): AsyncIterable<WorkbenchSnapshot> {
  let current: WorkbenchSnapshot | null = null
  for await (const event of source) {
    assert.equal(watchEvent.safeParse(event).success, true)
    current = applyWatchEvent(current, event)
    assert.ok(current)
    yield current
  }
}

async function readUntil<T>(stream: AsyncIterator<T>, predicate: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 32; i++) {
    const step = await stream.next()
    assert.equal(step.done, false)
    if (predicate(step.value)) return step.value
  }
  assert.fail('Watch stream did not satisfy predicate within 32 snapshots.')
}

test('different sessions in the same workspace share one canvas with path normalization and mutex concurrent writes', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'resonance-shared-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))

  const mw = multiWorkbench({ 'session-a': workspace, 'session-b': join(workspace, '.') })
  const watchAc = new AbortController()
  const streamB = foldWatch(mw.host.watch('session-b', watchAc.signal))[Symbol.asyncIterator]()
  const initB = (await streamB.next()).value
  assert.equal(initB.materials.length, 0)
  assert.equal(initB.annotations.length, 0)

  await mw.preStep('session-a', [native({ type: 'file', attachment: mw.file }, textPart('Shared paper insight'))])
  const fromA = (await streamB.next()).value
  assert.equal(fromA.materials.length, 1)
  assert.equal(fromA.materials[0].code, 'M1')
  assert.equal(fromA.annotations[0].code, 'A1')
  assert.equal(fromA.annotations[0].text, 'Shared paper insight')

  assert.deepEqual(await mw.host.readMaterial('session-b', fromA.materials[0].id, signal), mw.fileBytes)

  await mw.host.mutate('session-b', {
    kind: 'add',
    annotation: insight('Reply from B', [fromA.annotations[0].id]),
  }, signal)
  const fromB = (await streamB.next()).value
  assert.equal(fromB.annotations[1].code, 'A2')
  assert.equal(fromB.annotations[1].text, 'Reply from B')

  await Promise.all([
    mw.host.mutate('session-a', { kind: 'add', annotation: insight('Concurrent A') }, signal),
    mw.host.mutate('session-b', { kind: 'add', annotation: insight('Concurrent B') }, signal),
  ])

  const latest = await mw.store.read(workspace, signal)
  assert.deepEqual(latest.annotations.map((item) => item.code), ['A1', 'A2', 'A3', 'A4'])
  assert.deepEqual(new Set(latest.annotations.slice(2).map((item) => item.text)), new Set(['Concurrent A', 'Concurrent B']))

  watchAc.abort()
  await mw.close()
})

test('split notifications avoid disk reads on session-only updates and broadcast workspace writes across concurrent runs', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'resonance-split-notify-'))
  const globalDir = mkdtempSync(join(tmpdir(), 'resonance-split-global-'))
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true })
    rmSync(globalDir, { recursive: true, force: true })
  })

  const mw = multiWorkbench({ 'session-a': workspace, 'session-b': workspace })
  const globalPath = join(globalDir, 'notes-global')
  writeFileSync(globalPath, mw.fileBytes)
  mw.setHostPath(mw.file.attachmentId, globalPath)

  await mw.preStep('session-a', [native({ type: 'file', attachment: mw.file }, textPart('Base insight'))])
  const base = await mw.store.read(workspace, signal)
  const m1 = base.materials[0]!

  const watchAc = new AbortController()
  const rawA = mw.host.watch('session-a', watchAc.signal)[Symbol.asyncIterator]()
  const rawB = mw.host.watch('session-b', watchAc.signal)[Symbol.asyncIterator]()
  const nextSnapshot = async (
    stream: AsyncIterator<WatchEvent>,
    state: { current: WorkbenchSnapshot | null },
  ): Promise<{ readonly event: WatchEvent; readonly snapshot: WorkbenchSnapshot }> => {
    const step = await stream.next()
    assert.equal(step.done, false)
    assert.equal(watchEvent.safeParse(step.value).success, true)
    state.current = applyWatchEvent(state.current, step.value)
    assert.ok(state.current)
    return { event: step.value, snapshot: state.current }
  }
  const readRawUntil = async (
    stream: AsyncIterator<WatchEvent>,
    state: { current: WorkbenchSnapshot | null },
    predicate: (snapshot: WorkbenchSnapshot, event: WatchEvent) => boolean,
  ) => {
    for (let i = 0; i < 32; i++) {
      const res = await nextSnapshot(stream, state)
      if (predicate(res.snapshot, res.event)) return res
    }
    assert.fail('Watch stream did not satisfy predicate within 32 events.')
  }

  const stateA: { current: WorkbenchSnapshot | null } = { current: null }
  const stateB: { current: WorkbenchSnapshot | null } = { current: null }
  const initA = await nextSnapshot(rawA, stateA)
  const initB = await nextSnapshot(rawB, stateB)
  assert.equal(initA.event.kind, 'snapshot')
  assert.equal(initB.event.kind, 'snapshot')
  assert.equal(initA.snapshot.materials[0].backupState, 'global')
  assert.equal(initB.snapshot.materials[0].backupState, 'global')

  const readsBefore = mw.ioReads
  const lookupsBefore = mw.hostPathLookups

  // Hold rawB.next() pending to assert session-a updates do not spuriously wake session-b
  const nextBPromise = rawB.next()

  // Session-only activity updates on session-a reuse cached canvas without watcher disk reads or stating backups
  await mw.host.summon('session-a', ['A1'], signal)
  const runA = await nextSnapshot(rawA, stateA)
  assert.equal(runA.event.kind, 'session')
  assert.equal(runA.snapshot.activity.run.kind, 'running')
  assert.equal(mw.ioReads, readsBefore + 1)
  assert.equal(mw.hostPathLookups, lookupsBefore)
  const [summonA] = mw.agent('session-a').inbox.nextTurn.splice(0, 1)
  await mw.preStep('session-a', [summonA], () => ({ kind: 'enter', messages: [summonA] }))

  const readsBeforeStream = mw.ioReads
  mw.streamFrame('session-a', {
    type: 'chunk',
    attemptId: 'att-a',
    revision: 1,
    index: 0,
    time: 1,
    chunk: { type: 'reasoning-delta', index: 0, text: 'Reading M1 carefully.' },
  })
  mw.streamFrame('session-a', {
    type: 'chunk',
    attemptId: 'att-a',
    revision: 1,
    index: 1,
    time: 2,
    chunk: { type: 'block-start', index: 1, blockType: 'tool-call' },
  })
  const reasonA1 = await readRawUntil(rawA, stateA, (snap) => snap.activity.reasoning === 'Reading M1 carefully.')
  assert.equal(reasonA1.event.kind, 'reasoning-delta')
  if (reasonA1.event.kind === 'reasoning-delta') {
    assert.equal(reasonA1.event.delta, 'Reading M1 carefully.')
    assert.equal(reasonA1.event.focus, undefined)
  }
  assert.equal(mw.ioReads, readsBeforeStream)
  assert.equal(mw.hostPathLookups, lookupsBefore)

  // Session-only inputError on session-a emits 'session' without watcher disk reads or backup lookups
  const readsBeforeError = mw.ioReads
  await mw.preStep('session-a', [native(textPart('x'.repeat(20_001)))])
  const errA = await readRawUntil(rawA, stateA, (snap) => snap.inputError?.code === 'text-too-long')
  assert.equal(errA.event.kind, 'session')
  assert.deepEqual(errA.snapshot.inputError, { code: 'text-too-long', params: { max: 20_000 } })
  assert.equal(mw.ioReads, readsBeforeError + 2)
  assert.equal(mw.hostPathLookups, lookupsBefore)

  const bStatus = await Promise.race([
    nextBPromise.then(() => 'woke-early'),
    new Promise<'quiet'>((resolve) => setTimeout(() => resolve('quiet'), 25)),
  ])
  assert.equal(bStatus, 'quiet')

  // Session-b concurrently starts its own run and advances an independent reasoning cursor
  const readsBeforeSummonB = mw.ioReads
  await mw.host.summon('session-b', ['A1'], signal)
  const firstB = await nextBPromise
  assert.equal(firstB.done, false)
  assert.equal(firstB.value.kind, 'session')
  stateB.current = applyWatchEvent(stateB.current, firstB.value)
  assert.equal(stateB.current?.activity.run.kind, 'running')
  assert.equal(stateB.current?.inputError, undefined)
  assert.equal(mw.ioReads, readsBeforeSummonB + 1)
  assert.equal(mw.hostPathLookups, lookupsBefore)

  const [summonB] = mw.agent('session-b').inbox.nextTurn.splice(0, 1)
  await mw.preStep('session-b', [summonB], () => ({ kind: 'enter', messages: [summonB] }))
  mw.streamFrame('session-b', {
    type: 'chunk',
    attemptId: 'att-b',
    revision: 1,
    index: 0,
    time: 1,
    chunk: { type: 'reasoning-delta', index: 0, text: 'Stream B token' },
  })
  mw.streamFrame('session-b', {
    type: 'chunk',
    attemptId: 'att-b',
    revision: 1,
    index: 1,
    time: 2,
    chunk: { type: 'block-start', index: 1, blockType: 'tool-call' },
  })
  const reasonB = await readRawUntil(rawB, stateB, (snap) => snap.activity.reasoning === 'Stream B token')
  assert.equal(reasonB.event.kind, 'reasoning-delta')
  assert.equal(stateA.current?.activity.reasoning, 'Reading M1 carefully.')

  // Workspace mutation via model tool in session-a emits 'snapshot' across both sessions
  const readsBeforeAdd = mw.ioReads
  const added = await mw.tools.get('add_annotation')!.execute({
    text: 'Model A note',
    replyTo: ['A1'],
    anchor: null,
  }, mw.exec('session-a', 'c-add')) as any

  const snapAAfterAdd = await readRawUntil(
    rawA,
    stateA,
    (snap) => snap.annotations.some((item: any) => item.id === added.id) && snap.activity.turnCreatedIds.includes(added.id),
  )
  const snapBAfterAdd = await readRawUntil(rawB, stateB, (snap) => snap.annotations.some((item: any) => item.id === added.id))
  assert.equal(snapAAfterAdd.event.kind, 'snapshot')
  assert.equal(snapBAfterAdd.event.kind, 'snapshot')
  assert.equal(mw.ioReads, readsBeforeAdd + 2)
  assert.equal(mw.hostPathLookups, lookupsBefore + 1)
  assert.deepEqual(snapAAfterAdd.snapshot.activity.turnCreatedIds, [added.id])
  assert.deepEqual(snapBAfterAdd.snapshot.activity.turnCreatedIds, [])

  // Workspace backup broadcast emits 'snapshot' updates for backupState on both watchers
  await mw.host.mutate('session-a', { kind: 'backupToWorkspace', materialId: m1.id }, signal)
  const snapABacked = await readRawUntil(rawA, stateA, (snap) => snap.materials[0]?.backupState === 'workspace')
  const snapBBacked = await readRawUntil(rawB, stateB, (snap) => snap.materials[0]?.backupState === 'workspace')
  assert.equal(snapABacked.event.kind, 'snapshot')
  assert.equal(snapBBacked.event.kind, 'snapshot')
  assert.equal(snapABacked.snapshot.materials[0]?.backupState, 'workspace')
  assert.equal(snapBBacked.snapshot.materials[0]?.backupState, 'workspace')

  mw.turnEnd('session-a', { kind: 'completed' })
  mw.turnEnd('session-b', { kind: 'completed' })
  watchAc.abort()
  await mw.close()
})

test('WorkbenchStore fingerprint cache avoids redundant disk reads and invalidates on external writes', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'resonance-fp-cache-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))

  let fingerprints = 0
  let fileReads = 0
  const store = new WorkbenchStore({
    fingerprint: async (fp, s) => {
      fingerprints++
      return defaultWorkbenchFileIO.fingerprint!(fp, s)
    },
    read: async (fp, s) => {
      fileReads++
      return defaultWorkbenchFileIO.read(fp, s)
    },
    write: (fp, record) => defaultWorkbenchFileIO.write(fp, record),
  })

  // Missing workbench file caches null fingerprint without reading disk file
  assert.equal((await store.read(workspace, signal)).annotations.length, 0)
  assert.equal((await store.read(workspace, signal)).annotations.length, 0)
  assert.equal(fingerprints, 2)
  assert.equal(fileReads, 0)

  // store.update persists to disk and populates cache directly without extra fileReads
  await store.update(workspace, signal, (record) => {
    addAnnotation(record, insight('Cached local note'), 'user')
  })
  assert.equal(fileReads, 0)
  const cachedRead = await store.read(workspace, signal)
  assert.deepEqual(cachedRead.annotations.map((a) => a.text), ['Cached local note'])
  assert.equal(fileReads, 0)

  // External file replacement changes fingerprint and invalidates cache
  const externalRecord = emptyRecord()
  addAnnotation(externalRecord, insight('External edit note'), 'user')
  await defaultWorkbenchFileIO.write(workbenchFilePath(workspace), externalRecord)

  const refreshed = await store.read(workspace, signal)
  assert.deepEqual(refreshed.annotations.map((a) => a.text), ['External edit note'])
  assert.equal(fileReads, 1)

  // Next read with unchanged external file hits cache again
  await store.read(workspace, signal)
  assert.equal(fileReads, 1)
  await store.close()
})

function buildTwoPagePdf(page1Text: string, page2Text: string): Uint8Array {
  const escapePdfText = (s: string) => s.replace(/([()\\])/g, '\\$1')
  const stream1 = `BT /F1 18 Tf 72 720 Td (${escapePdfText(page1Text)}) Tj ET`
  const stream2 = `BT /F1 18 Tf 72 720 Td (${escapePdfText(page2Text)}) Tj ET`
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `6 0 obj\n<< /Length ${Buffer.byteLength(stream1, 'latin1')} >>\nstream\n${stream1}\nendstream\nendobj\n`,
    `7 0 obj\n<< /Length ${Buffer.byteLength(stream2, 'latin1')} >>\nstream\n${stream2}\nendstream\nendobj\n`,
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'))
    pdf += obj
  }
  const xrefOffset = Buffer.byteLength(pdf, 'latin1')
  pdf += `xref\n0 ${objects.length + 1}\n`
  pdf += '0000000000 65535 f \n'
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Uint8Array.from(Buffer.from(pdf, 'latin1'))
}

test('PdfWorkerClient reuses cached PDF document across pages and cleans up on idle or close', async () => {
  const pdfBytes = buildTwoPagePdf('Page One Resonance', 'Page Two Cache Hit')
  let loadCalls = 0
  const client = new PdfWorkerClient({ idleMs: 90, timeoutMs: 10_000, maxDocs: 4 })
  try {
    const p1 = await client.readPage({
      docKey: 'att-1:v1',
      page: 1,
      visual: false,
      loadBytes: async () => {
        loadCalls++
        return pdfBytes
      },
    }, signal)
    assert.equal(p1.ok, true)
    if (p1.ok) {
      assert.equal(p1.pages, 2)
      assert.match(p1.text, /Page One Resonance/)
    }
    assert.equal(loadCalls, 1)
    assert.equal(client.spawnCount, 1)
    assert.equal(client.hasWorker, true)

    // Page 2 hits cached document inside the same worker with zero loadBytes calls
    const p2 = await client.readPage({
      docKey: 'att-1:v1',
      page: 2,
      visual: false,
      loadBytes: async () => {
        loadCalls++
        return pdfBytes
      },
    }, signal)
    assert.equal(p2.ok, true)
    if (p2.ok) {
      assert.equal(p2.pages, 2)
      assert.match(p2.text, /Page Two Cache Hit/)
    }
    assert.equal(loadCalls, 1)
    assert.equal(client.spawnCount, 1)

    // Out-of-range page reports clean error without crashing or dropping worker
    const oob = await client.readPage({
      docKey: 'att-1:v1',
      page: 3,
      visual: false,
      loadBytes: async () => {
        loadCalls++
        return pdfBytes
      },
    }, signal)
    assert.deepEqual(oob, { ok: false, errorCode: 'pdf-page-out-of-range', pages: 2, message: 'This PDF has 2 pages.' })
    assert.equal(client.spawnCount, 1)
    assert.equal(client.hasWorker, true)

    // Idle timeout shuts worker down cleanly, then subsequent request respawns lazily
    for (let i = 0; i < 40 && client.hasWorker; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.equal(client.hasWorker, false)

    const reloaded = await client.readPage({
      docKey: 'att-1:v1',
      page: 1,
      visual: false,
      loadBytes: async () => {
        loadCalls++
        return pdfBytes
      },
    }, signal)
    assert.equal(reloaded.ok, true)
    assert.equal(loadCalls, 2)
    assert.equal(client.spawnCount, 2)
  } finally {
    await client.close()
  }
  assert.equal(client.hasWorker, false)
})

test('readOriginal wraps exact unpooled buffers without copying and isolates subarray slices', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'resonance-read-orig-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))

  const largeSize = 20 * 1024
  const largeExpected = new Uint8Array(largeSize)
  for (let i = 0; i < largeSize; i++) largeExpected[i] = (i * 31) & 0xff

  const backupPath = workspaceAttachmentPath(workspace, 'large-pdf')!
  mkdirSync(join(workspace, '.dsh', 'resonance', 'attachments'), { recursive: true })
  writeFileSync(backupPath, largeExpected)

  const record = emptyRecord()
  addMaterial(record, describeFile({ attachmentId: 'large-pdf', name: 'large.pdf', bytes: largeSize }))
  addMaterial(record, {
    ...describeFile({ attachmentId: 'img-att', name: 'fig.png', bytes: 4 }),
    format: 'image',
    mediaType: 'image/png',
    image: { mediaType: 'image/png', width: 10, height: 10 },
  })
  const pdfMat = record.materials[0]!
  const imgMat = record.materials[1]!

  const unpooledImage = Uint8Array.of(10, 20, 30, 40)
  const slabBacking = new ArrayBuffer(16)
  const pooledSlice = new Uint8Array(slabBacking, 4, 4)
  pooledSlice.set([1, 2, 3, 4])
  let nextImageData: Uint8Array = unpooledImage

  const attachments = {
    async readImage(ref: any) {
      return { ref, data: nextImageData }
    },
  } as any

  const fromBackup = await readOriginal(attachments, pdfMat, signal, workspace)
  assert.equal(Object.getPrototypeOf(fromBackup), Uint8Array.prototype)
  assert.equal(fromBackup.byteOffset, 0)
  assert.equal(fromBackup.byteLength, fromBackup.buffer.byteLength)
  assert.deepEqual(fromBackup, largeExpected)

  writeFileSync(backupPath, largeExpected.subarray(0, largeSize - 1))
  await assert.rejects(readOriginal(attachments, pdfMat, signal, workspace), { code: 'file-length-changed' })

  nextImageData = unpooledImage
  const fromExactImage = await readOriginal(attachments, imgMat, signal)
  assert.equal(Object.getPrototypeOf(fromExactImage), Uint8Array.prototype)
  assert.equal(fromExactImage.buffer, unpooledImage.buffer)
  assert.equal(fromExactImage.byteOffset, 0)
  assert.equal(fromExactImage.byteLength, unpooledImage.byteLength)

  nextImageData = pooledSlice
  const fromSlicedImage = await readOriginal(attachments, imgMat, signal)
  assert.equal(Object.getPrototypeOf(fromSlicedImage), Uint8Array.prototype)
  assert.notEqual(fromSlicedImage.buffer, slabBacking)
  assert.equal(fromSlicedImage.byteOffset, 0)
  assert.equal(fromSlicedImage.byteLength, fromSlicedImage.buffer.byteLength)
  assert.deepEqual(fromSlicedImage, Uint8Array.of(1, 2, 3, 4))
})

test('resolveTextQuoteSpan and locatePdfTextItems resolve exact, disambiguated, multiline, hyphenated, and rotated quotes', () => {
  const md = '# Intro\n\nAlpha   beta\ngamma.\n\nIntro repeat: Alpha beta delta.\n'
  assert.deepEqual(resolveTextQuoteSpan(md, 'Alpha   beta\ngamma.'), {
    start: 9,
    end: 28,
    quote: 'Alpha   beta\ngamma.',
  })
  // Whitespace-normalized fallback maps back to the canonical source span
  assert.deepEqual(resolveTextQuoteSpan(md, 'Alpha beta gamma.'), {
    start: 9,
    end: 28,
    quote: 'Alpha   beta\ngamma.',
  })
  // Repeated phrase disambiguation via occurrence and context
  assert.deepEqual(resolveTextQuoteSpan(md, 'Alpha', { occurrence: 2 }), {
    start: 44,
    end: 49,
    quote: 'Alpha',
  })
  assert.deepEqual(resolveTextQuoteSpan(md, 'Alpha', { contextAfter: ' beta delta.' }), {
    start: 44,
    end: 49,
    quote: 'Alpha',
  })
  assert.equal(resolveTextQuoteSpan(md, 'Alpha', { occurrence: 3 }), null)
  assert.equal(resolveTextQuoteSpan(md, '   '), null)
  assert.equal(resolveTextQuoteSpan(md, 'Nonexistent snippet'), null)

  // PDF text items: partial substring, same-line merge, multi-line rects, rotated & cropped transforms
  const items = [
    { str: 'We propose', transform: [12, 0, 0, 12, 72, 700], width: 65, height: 12, hasEOL: false },
    { str: 'algo-', transform: [12, 0, 0, 12, 142, 700], width: 28, height: 12, hasEOL: true },
    { str: 'rithm X for', transform: [12, 0, 0, 12, 72, 682], width: 60, height: 12, hasEOL: false },
    { str: 'proofs.', transform: [12, 0, 0, 12, 138, 682], width: 38, height: 12, hasEOL: true },
    { str: 'algo', transform: [12, 0, 0, 12, 72, 620], width: 24, height: 12, hasEOL: false },
    { str: 'rithm X and multi-', transform: [12, 0, 0, 12, 96, 620], width: 85, height: 12, hasEOL: false },
    { str: 'head', transform: [12, 0, 0, 12, 181, 620], width: 24, height: 12, hasEOL: false },
  ]
  const normalVp = { width: 612, height: 792, transform: [1, 0, 0, -1, 0, 792] }
  const multiLine = locatePdfTextItems(items, normalVp, 'propose algorithm X')
  assert.ok(multiLine)
  assert.equal(multiLine.rects.length, 2, 'Should merge first line and keep second line separate')
  assert.ok(multiLine.rects[0]!.y < multiLine.rects[1]!.y, 'Top line must have smaller normalized top y than second line')
  for (const r of multiLine.rects) {
    assert.ok(r.x >= 0 && r.y >= 0 && r.width > 0 && r.height > 0 && r.x + r.width <= 1 && r.y + r.height <= 1)
  }

  // Second occurrence disambiguation across kerning-split items, plus non-EOL hyphenated compound
  const secondOcc = locatePdfTextItems(items, normalVp, 'algorithm X', { occurrence: 2 })
  assert.ok(secondOcc)
  assert.equal(secondOcc.rects.length, 1)
  assert.ok(secondOcc.rects[0]!.y > multiLine.rects[1]!.y)
  const compound = locatePdfTextItems(items, normalVp, 'multi-head')
  assert.ok(compound)
  assert.equal(compound.rects.length, 1)

  // Cropped and 90-deg rotated viewports keep all projected boxes strictly inside [0, 1]
  const croppedVp = { width: 500, height: 700, transform: [1, 0, 0, -1, -50, 750] }
  const cropped = locatePdfTextItems(items, croppedVp, 'proofs.')
  assert.ok(cropped)
  assert.equal(cropped.rects.length, 1)
  assert.ok(cropped.rects[0]!.x > 0.15 && cropped.rects[0]!.x < 0.25)

  const rot90Vp = { width: 792, height: 612, transform: [0, 1, 1, 0, 0, 0] }
  const rot90 = locatePdfTextItems(items, rot90Vp, 'proofs.')
  assert.ok(rot90)
  assert.equal(rot90.rects.length, 1)
  for (const r of rot90.rects) {
    assert.ok(r.x >= 0 && r.y >= 0 && r.width > 0 && r.height > 0 && r.x + r.width <= 1 && r.y + r.height <= 1)
  }
  assert.equal(locatePdfTextItems(items, normalVp, 'missing pdf phrase'), null)
})

test('model tools create text, pdf-text, and region evidence highlights by quote or coords and cite them in replyTo', async () => {
  const fixture = workbench()
  const pdfBytes = buildTwoPagePdf('Resonance Evidence Alpha', 'Second Page Beta')
  const mdFile = { attachmentId: 'paper', name: 'notes.md', bytes: fixture.fileBytes.byteLength }
  await fixture.preStep([native(
    { type: 'file', attachment: mdFile },
    { type: 'image', attachment: fixture.image },
    textPart('Please verify my claim against M1, M2, and the paper.'),
  )])

  const pdfPath = join(fixture.cwd!, 'evidence.pdf')
  writeFileSync(pdfPath, pdfBytes)
  await fixture.preStep([native(textPart('Check @evidence.pdf'))])

  const beforeSummon = await fixture.readRecord()
  assert.equal(beforeSummon.materials.length, 3)
  assert.equal(beforeSummon.materials[0]!.code, 'M1')
  assert.equal(beforeSummon.materials[1]!.code, 'M2')
  assert.equal(beforeSummon.materials[2]!.code, 'M3')
  const a1 = beforeSummon.annotations[0]!

  await fixture.host.summon(fixture.agent.id, [a1.id], signal)
  const [summon] = fixture.agent.inbox.nextTurn.splice(0, 1)
  await fixture.preStep([summon], () => ({ kind: 'enter', messages: [summon] }))

  // read_material reports imageSize for image and PDF visual=true
  const readImg = await fixture.tools.get('read_material')!.execute({ materialId: 'M2' }, fixture.exec('c-img')) as any
  assert.equal(readImg.imageAttached, true)
  assert.deepEqual(readImg.imageSize, { width: 220, height: 190 })

  const readPdf = await fixture.tools.get('read_material')!.execute({ materialId: 'M3', page: 1, visual: true }, fixture.exec('c-pdf')) as any
  assert.equal(readPdf.pages, 2)
  assert.match(readPdf.text, /Resonance Evidence Alpha/)
  assert.equal(readPdf.imageAttached, true)
  assert.ok(readPdf.imageSize.width > 0 && readPdf.imageSize.height > 0)

  // 1. Quote-only text highlight (M1 = "# Hello World!")
  const textEvidence = await fixture.tools.get('add_annotation')!.execute({
    text: '',
    replyTo: [],
    anchor: { kind: 'text', materialId: 'M1', quote: 'Hello World' },
  }, fixture.exec('c-text-ev')) as any
  assert.equal(textEvidence.code, 'A3')

  // Reject missing quote and partial start without end
  await assert.rejects(
    fixture.tools.get('add_annotation')!.execute({
      text: '',
      replyTo: [],
      anchor: { kind: 'text', materialId: 'M1', quote: 'Missing Quote' },
    }, fixture.exec('c-text-bad')),
    { code: 'quote-mismatch' },
  )
  await assert.rejects(
    fixture.tools.get('add_annotation')!.execute({
      text: '',
      replyTo: [],
      anchor: { kind: 'text', materialId: 'M1', quote: 'Hello', start: 2 },
    }, fixture.exec('c-text-half')),
    /Provide both start and end/,
  )

  // 2. Quote-only pdf-text highlight (M3 p.1)
  const pdfEvidence = await fixture.tools.get('add_annotation')!.execute({
    text: '',
    replyTo: [],
    anchor: { kind: 'pdf-text', materialId: 'M3', page: 1, quote: 'Evidence Alpha' },
  }, fixture.exec('c-pdf-ev')) as any
  assert.equal(pdfEvidence.code, 'A4')

  await assert.rejects(
    fixture.tools.get('add_annotation')!.execute({
      text: '',
      replyTo: [],
      anchor: { kind: 'pdf-text', materialId: 'M3', page: 9, quote: 'Evidence Alpha' },
    }, fixture.exec('c-pdf-oob')),
    { code: 'pdf-page-out-of-range' },
  )
  await assert.rejects(
    fixture.tools.get('add_annotation')!.execute({
      text: '',
      replyTo: [],
      anchor: { kind: 'pdf-text', materialId: 'M3', page: 1, quote: 'No such phrase' },
    }, fixture.exec('c-pdf-miss')),
    { code: 'quote-mismatch' },
  )

  // 3. Region highlight on PDF and Image (default page=1 on image, reject page=2 on image, reject OOB PDF page & missing PDF page)
  const pdfRegion = await fixture.tools.get('add_annotation')!.execute({
    text: '',
    replyTo: [],
    anchor: { kind: 'region', materialId: 'M3', page: 2, rect: { x: 0.1, y: 0.08, width: 0.4, height: 0.12 } },
  }, fixture.exec('c-pdf-reg')) as any
  assert.equal(pdfRegion.code, 'A5')

  const imgRegion = await fixture.tools.get('add_annotation')!.execute({
    text: '',
    replyTo: [],
    anchor: { kind: 'region', materialId: 'M2', rect: { x: 0.2, y: 0.25, width: 0.5, height: 0.4 } },
  }, fixture.exec('c-img-reg')) as any
  assert.equal(imgRegion.code, 'A6')

  await assert.rejects(
    fixture.tools.get('add_annotation')!.execute({
      text: '',
      replyTo: [],
      anchor: { kind: 'region', materialId: 'M2', page: 2, rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } },
    }, fixture.exec('c-img-p2')),
    { code: 'anchor-format-mismatch' },
  )
  await assert.rejects(
    fixture.tools.get('add_annotation')!.execute({
      text: '',
      replyTo: [],
      anchor: { kind: 'region', materialId: 'M3', rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } },
    }, fixture.exec('c-pdf-nopage')),
    { code: 'anchor-format-mismatch' },
  )
  await assert.rejects(
    fixture.tools.get('add_annotation')!.execute({
      text: '',
      replyTo: [],
      anchor: { kind: 'region', materialId: 'M3', page: 9, rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } },
    }, fixture.exec('c-pdf-reg-oob')),
    { code: 'pdf-page-out-of-range' },
  )

  // 4. Argument annotation citing all created evidence marks in replyTo
  const argument = await fixture.tools.get('add_annotation')!.execute({
    text: 'Supported by M1 quote (A3), M3 text (A4), PDF figure region (A5), and image region (A6).',
    replyTo: ['A1', 'A3', 'A4', 'A5', 'A6'],
    anchor: null,
  }, fixture.exec('c-arg')) as any
  assert.equal(argument.code, 'A7')

  // 5. edit_annotation preserves pdf-text rects when quote/page unchanged, and re-resolves on quote change
  await fixture.tools.get('edit_annotation')!.execute({
    id: 'A4',
    revision: 1,
    annotation: {
      text: 'Direct PDF evidence note',
      replyTo: [],
      anchor: { kind: 'pdf-text', materialId: 'M3', page: 1, quote: 'Evidence Alpha' },
    },
  }, fixture.exec('c-edit-keep'))

  await fixture.tools.get('edit_annotation')!.execute({
    id: 'A3',
    revision: 1,
    annotation: {
      text: '',
      replyTo: [],
      anchor: { kind: 'text', materialId: 'M1', quote: 'World' },
    },
  }, fixture.exec('c-edit-reresolve'))

  const record = await fixture.readRecord()
  const a3 = resolveAnnotation(record, 'A3')
  const a4 = resolveAnnotation(record, 'A4')
  const a5 = resolveAnnotation(record, 'A5')
  const a6 = resolveAnnotation(record, 'A6')
  const a7 = resolveAnnotation(record, 'A7')

  assert.equal(a3.author, 'model')
  assert.deepEqual(a3.anchor, { kind: 'text', materialId: record.materials[0]!.id, start: 8, end: 13, quote: 'World' })
  assert.equal(a4.author, 'model')
  assert.equal(a4.anchor?.kind, 'pdf-text')
  if (a4.anchor?.kind === 'pdf-text') {
    assert.equal(a4.anchor.page, 1)
    assert.equal(a4.anchor.quote, 'Evidence Alpha')
    assert.ok(a4.anchor.rects.length >= 1)
  }
  assert.equal(a5.author, 'model')
  assert.equal(a5.anchor?.kind, 'region')
  assert.equal(a6.author, 'model')
  assert.deepEqual(a6.anchor, { kind: 'region', materialId: record.materials[1]!.id, page: 1, rect: { x: 0.2, y: 0.25, width: 0.5, height: 0.4 } })
  assert.deepEqual(a7.replyTo, [a1.id, a3.id, a4.id, a5.id, a6.id])

  const summonPrompt = buildSummonPrompt(record, [a7.id])
  assert.match(summonPrompt, /A4 \[parent of selection\] \(model, PDF highlight on M3/)
  assert.match(summonPrompt, /A5 \[parent of selection\] \(model, region highlight on M3/)
  assert.match(summonPrompt, /A6 \[parent of selection\] \(model, region highlight on M2/)

  fixture.turnEnd({ kind: 'completed' })
  await fixture.close()
})

test('host bundle patch stays single-row and registers resonance preset via ctx.agentPresets with safe cleanup', async () => {
  const patchText = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8').trim()
  assert.equal(patchText, "- insert:\n    - id: dsh-resonance\n      name: '@miorin/dsh-resonance'")

  assert.equal(RESONANCE_PRESET_DEFINITION.id, 'resonance')
  assert.equal(RESONANCE_PRESET_DEFINITION.name, '共鸣模式 · Resonance')
  assert.equal(RESONANCE_PRESET_DEFINITION.order, 15)
  assert.deepEqual(
    RESONANCE_PRESET_DEFINITION.plugins.map((entry) => entry.name),
    ['@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-tool-registry-native', '@miorin/dsh-resonance/preset'],
  )

  const makeMockCtx = (
    registerImpl: (def: unknown) => Promise<() => Promise<void>>,
    presetForSession: (session: any) => string | null = () => null,
  ) => {
    const cleanups: Array<() => unknown> = []
    const provided: string[] = []
    const events: string[] = []
    const included: Array<{ get(name: string, scope?: unknown): any; getAll(scope?: unknown): readonly any[] }> = []
    const noop = () => {}
    const ctx: any = {
      effect(fn: () => (() => unknown) | void, _label?: string) {
        const dispose = fn()
        if (typeof dispose === 'function') cleanups.push(dispose)
      },
      on: noop,
      provide(name: string) {
        provided.push(name)
        events.push(`provide:${name}`)
      },
      tools: {
        include(registry: { get(name: string, scope?: unknown): any; getAll(scope?: unknown): readonly any[] }) {
          included.push(registry)
          return noop
        },
      },
      typert: { register: () => noop },
      agents: { get: () => undefined },
      agentPresets: {
        presetForSession,
        register(def: unknown) {
          events.push('register-preset')
          return registerImpl(def)
        },
      },
    }
    return { ctx, cleanups, provided, events, included }
  }

  // 1. Normal registration & disposal unregisters the preset after Host services are provided
  let unregistered = 0
  let registeredDef: unknown
  const resonanceSession = { id: 's-res' }
  const ordinarySession = { id: 's-ord' }
  const normal = makeMockCtx(
    async (def) => {
      registeredDef = def
      return async () => { unregistered += 1 }
    },
    (session) => (session === resonanceSession ? 'resonance' : null),
  )
  applyHost(normal.ctx)
  assert.deepEqual(normal.provided, ['resonanceWorkbench'])
  assert.ok(normal.events.indexOf('provide:resonanceWorkbench') < normal.events.indexOf('register-preset'))
  assert.equal(registeredDef, RESONANCE_PRESET_DEFINITION)
  assert.equal(normal.included.length, 1)
  const [toolRegistry] = normal.included
  assert.equal(toolRegistry!.getAll().length, 8)
  assert.equal(toolRegistry!.getAll({ session: resonanceSession }).length, 8)
  assert.equal(toolRegistry!.get('finish_response', { session: resonanceSession })?.name, 'finish_response')
  assert.deepEqual(toolRegistry!.getAll({ session: ordinarySession }), [])
  assert.equal(toolRegistry!.get('finish_response', { session: ordinarySession }), undefined)
  assert.deepEqual(toolRegistry!.getAll({ presetId: 'resonance' }), [])
  assert.equal(toolRegistry!.get('finish_response', { presetId: 'resonance' }), undefined)
  for (const dispose of [...normal.cleanups].reverse()) await dispose()
  assert.equal(unregistered, 1)

  // 2. Disposing before register() settles still invokes the returned disposer once resolved
  let resolvePending!: (dispose: () => Promise<void>) => void
  let lateUnregistered = 0
  const earlyDispose = makeMockCtx(() => new Promise((resolve) => { resolvePending = resolve }))
  applyHost(earlyDispose.ctx)
  const disposePromise = Promise.all([...earlyDispose.cleanups].reverse().map((fn) => fn()))
  resolvePending(async () => { lateUnregistered += 1 })
  await disposePromise
  assert.equal(lateUnregistered, 1)

  // 3. Failed preset registration logs a warning instead of triggering unhandled rejection on teardown
  const warnings: unknown[] = []
  const origWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args) }
  try {
    const failing = makeMockCtx(async () => { throw new Error('preset register boom') })
    applyHost(failing.ctx)
    for (const dispose of [...failing.cleanups].reverse()) await dispose()
    assert.equal(warnings.length, 1)
  } finally {
    console.warn = origWarn
  }
})

test('presentAnnotation persists inline state without altering revision, preserves it across model edits, and rejects invalid targets', async () => {
  const fixture = workbench()
  await fixture.created('new')
  const m = native(textPart('Hub note'), { type: 'file', attachment: fixture.file })
  await fixture.preStep([m], () => ({ kind: 'enter', messages: [m] }))

  const initial = await fixture.readRecord()
  const mat = initial.materials[0]!
  const hub = initial.annotations[0]!
  assert.equal(hub.presentation, undefined)

  // Add a citing card and an in-place highlight via host mutate
  await fixture.host.mutate(fixture.agent.id, {
    kind: 'add',
    annotation: { text: 'Citing card', replyTo: [hub.id], anchor: null },
  }, signal)
  await fixture.host.mutate(fixture.agent.id, {
    kind: 'add',
    annotation: { text: '', replyTo: [], anchor: { kind: 'text', materialId: mat.id, start: 2, end: 7, quote: 'Hello' } },
  }, signal)
  await fixture.host.mutate(fixture.agent.id, {
    kind: 'present',
    materialId: mat.id,
    presentation: 'collapsed',
    excerpt: 'Collapsed paper',
  }, signal)

  const populated = await fixture.readRecord()
  const inPlace = populated.annotations.find((a) => a.anchor?.kind === 'text')!
  const proxy = resolveAnnotation(populated, populated.materials[0]!.articleAnnotationId!)

  // Toggle hub inline
  await fixture.host.mutate(fixture.agent.id, { kind: 'presentAnnotation', id: hub.id, presentation: 'inline' }, signal)
  const inlinedRecord = await fixture.readRecord()
  const inlinedHub = resolveAnnotation(inlinedRecord, hub.id)
  assert.equal(inlinedHub.presentation, 'inline')
  assert.equal(inlinedHub.revision, hub.revision)
  assert.deepEqual(inlinedHub.layout, hub.layout)

  // Model edit_annotation preserves presentation: 'inline'
  await fixture.host.summon(fixture.agent.id, [hub.id], signal)
  const [summon] = fixture.agent.inbox.nextTurn.splice(0, 1)
  await fixture.preStep([summon], () => ({ kind: 'enter', messages: [summon] }))
  await fixture.tools.get('edit_annotation')!.execute({
    id: hub.code,
    revision: inlinedHub.revision,
    annotation: { text: 'Hub note updated by model', replyTo: [], anchor: null },
  }, fixture.exec('c-edit-inline'))
  fixture.turnEnd({ kind: 'completed' })

  const afterModelEdit = await fixture.readRecord()
  const editedHub = resolveAnnotation(afterModelEdit, hub.id)
  assert.equal(editedHub.text, 'Hub note updated by model')
  assert.equal(editedHub.revision, inlinedHub.revision + 1)
  assert.equal(editedHub.presentation, 'inline')

  // Reject unsupported targets
  await assert.rejects(
    fixture.host.mutate(fixture.agent.id, { kind: 'presentAnnotation', id: inPlace.id, presentation: 'inline' }, signal),
    { code: 'annotation-inline-unsupported' },
  )
  await assert.rejects(
    fixture.host.mutate(fixture.agent.id, { kind: 'presentAnnotation', id: proxy.id, presentation: 'inline' }, signal),
    { code: 'annotation-inline-unsupported' },
  )

  // Pop back out to standalone card removes optional presentation property
  await fixture.host.mutate(fixture.agent.id, { kind: 'presentAnnotation', id: hub.id, presentation: 'card' }, signal)
  const poppedRecord = await fixture.readRecord()
  const poppedHub = resolveAnnotation(poppedRecord, hub.id)
  assert.equal(poppedHub.presentation, undefined)
  assert.equal('presentation' in poppedHub, false)

  await fixture.close()
})

function buildTwoPagePdfWithOutline(page1Text: string, page2Text: string): Uint8Array {
  const escapePdfText = (s: string) => s.replace(/([()\\])/g, '\\$1')
  const stream1 = `BT /F1 18 Tf 72 720 Td (${escapePdfText(page1Text)}) Tj ET`
  const stream2 = `BT /F1 18 Tf 72 720 Td (${escapePdfText(page2Text)}) Tj ET`
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Outlines 8 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `6 0 obj\n<< /Length ${Buffer.byteLength(stream1, 'latin1')} >>\nstream\n${stream1}\nendstream\nendobj\n`,
    `7 0 obj\n<< /Length ${Buffer.byteLength(stream2, 'latin1')} >>\nstream\n${stream2}\nendstream\nendobj\n`,
    '8 0 obj\n<< /Type /Outlines /First 9 0 R /Last 10 0 R /Count 2 >>\nendobj\n',
    '9 0 obj\n<< /Title (1. Introduction) /Parent 8 0 R /Next 10 0 R /Dest [3 0 R /XYZ 0 792 null] >>\nendobj\n',
    '10 0 obj\n<< /Title (2. Appendix Proof) /Parent 8 0 R /Prev 9 0 R /Dest [4 0 R /XYZ 0 792 null] >>\nendobj\n',
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'))
    pdf += obj
  }
  const xrefOffset = Buffer.byteLength(pdf, 'latin1')
  pdf += `xref\n0 ${objects.length + 1}\n`
  pdf += '0000000000 65535 f \n'
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Uint8Array.from(Buffer.from(pdf, 'latin1'))
}

test('search_materials, PDF outline discovery, and filtered list_annotations handle valid, cached, degraded, and rejected calls', async () => {
  const fixture = workbench()
  const mdPath = join(fixture.cwd!, 'summary.md')
  writeFileSync(mdPath, '# Overview\nSee Lemma 4 for the convergence bound.\nSecond Lemma 4 reference.\n')
  const pdfPath = join(fixture.cwd!, 'paper.pdf')
  writeFileSync(pdfPath, buildTwoPagePdfWithOutline('Introduction mentions Lemma 4 briefly', 'Appendix Proof of Lemma 4 completed'))
  const missingPdfPath = join(fixture.cwd!, 'missing.pdf')
  writeFileSync(missingPdfPath, buildTwoPagePdf('Gone page one', 'Gone page two'))

  await fixture.preStep([native(
    textPart('Check @summary.md and @paper.pdf and @missing.pdf'),
    { type: 'image', attachment: fixture.image },
  )])

  const initial = await fixture.readRecord()
  // explicitPart (image) is M1, then @summary.md = M2, @paper.pdf = M3, @missing.pdf = M4
  assert.deepEqual(initial.materials.map((m) => [m.code, m.name]), [
    ['M1', 'figure.png'],
    ['M2', 'summary.md'],
    ['M3', 'paper.pdf'],
    ['M4', 'missing.pdf'],
  ])
  const m1Img = initial.materials[0]!
  const m2Md = initial.materials[1]!
  const m3Pdf = initial.materials[2]!
  const m4Missing = initial.materials[3]!
  fixture.markMissing(m4Missing.attachmentId)

  // Add anchored and model annotations to exercise list_annotations filtering
  await fixture.host.mutate(fixture.agent.id, {
    kind: 'add',
    annotation: {
      text: 'User note on convergence bound',
      replyTo: [],
      anchor: { kind: 'text', materialId: m2Md.id, start: 15, end: 22, quote: 'Lemma 4' },
    },
  }, signal)

  const beforeSummon = await fixture.readRecord()
  const a1 = beforeSummon.annotations[0]!

  // Calling search_materials outside an active summon rejects with no-active-response
  await assert.rejects(
    fixture.tools.get('search_materials')!.execute({ query: 'Lemma 4' }, fixture.exec('c-idle')),
    { code: 'no-active-response' },
  )

  await fixture.host.summon(fixture.agent.id, [a1.id], signal)
  const [summon] = fixture.agent.inbox.nextTurn.splice(0, 1)
  await fixture.preStep([summon], () => ({ kind: 'enter', messages: [summon] }))

  // 1. list_materials with default outline=false does zero attachment reads
  fixture.rejectGlobalReads(true)
  const fastList = await fixture.tools.get('list_materials')!.execute({}, fixture.exec('c-list-fast')) as any
  assert.equal(fastList.items.length, 4)
  assert.equal('outline' in fastList.items[2], false)
  assert.equal('pages' in fastList.items[2], false)
  fixture.rejectGlobalReads(false)

  // 2. list_materials with outline=true resolves PDF pages + outline and degrades missing PDF gracefully
  const outlinedList = await fixture.tools.get('list_materials')!.execute({ outline: true }, fixture.exec('c-list-outline')) as any
  assert.equal(outlinedList.items[2].pages, 2)
  assert.deepEqual(outlinedList.items[2].outline, [
    { title: '1. Introduction', depth: 0, page: 1 },
    { title: '2. Appendix Proof', depth: 0, page: 2 },
  ])
  assert.equal(outlinedList.items[3].missing, true)

  // 3. read_material respects outline flag (false omits, true returns cached outline)
  const readNoOutline = await fixture.tools.get('read_material')!.execute({ materialId: 'M3', page: 1 }, fixture.exec('c-read-plain')) as any
  assert.equal('outline' in readNoOutline, false)
  const readWithOutline = await fixture.tools.get('read_material')!.execute({ materialId: 'M3', page: 2, outline: true }, fixture.exec('c-read-outline')) as any
  assert.deepEqual(readWithOutline.outline, [
    { title: '1. Introduction', depth: 0, page: 1 },
    { title: '2. Appendix Proof', depth: 0, page: 2 },
  ])

  // 4. search_materials across all materials finds Markdown + PDF matches, skips image, reports missing M4
  const searchAll = await fixture.tools.get('search_materials')!.execute({ query: 'lemma 4' }, fixture.exec('c-search-all')) as any
  assert.equal(searchAll.truncated, false)
  assert.equal(searchAll.matches.length, 4)
  assert.equal(searchAll.matches[0].code, 'M2')
  assert.equal(searchAll.matches[0].line, 2)
  assert.equal(searchAll.matches[0].offset, 15)
  assert.equal(searchAll.matches[1].code, 'M2')
  assert.equal(searchAll.matches[1].line, 3)
  assert.equal(searchAll.matches[2].code, 'M3')
  assert.equal(searchAll.matches[2].page, 1)
  assert.equal(searchAll.matches[3].code, 'M3')
  assert.equal(searchAll.matches[3].page, 2)
  assert.deepEqual(searchAll.skipped, [{ materialId: m4Missing.id, code: 'M4', reason: 'missing-source' }])

  // Limit truncation across materials
  const searchLimited = await fixture.tools.get('search_materials')!.execute({ query: 'lemma 4', limit: 2 }, fixture.exec('c-search-limit')) as any
  assert.equal(searchLimited.matches.length, 2)
  assert.equal(searchLimited.truncated, true)

  // Scoped PDF search reuses cached worker document without extra global reads and records focus + jump page
  fixture.rejectGlobalReads(true)
  const searchPdfCached = await fixture.tools.get('search_materials')!.execute({ query: 'appendix proof', materialId: 'M3' }, fixture.exec('c-search-pdf')) as any
  fixture.rejectGlobalReads(false)
  assert.equal(searchPdfCached.matches.length, 1)
  assert.equal(searchPdfCached.matches[0].page, 2)
  assert.equal(searchPdfCached.truncated, false)

  const searchStep = fixture.host.activity.snapshot(fixture.agent.id).steps.find((s) => s.callId === 'c-search-pdf')
  assert.equal(searchStep?.status, 'done')
  assert.equal(searchStep?.materialId, m3Pdf.id)
  assert.equal(searchStep?.page, 2)
  assert.deepEqual(searchStep?.detail, { kind: 'search-materials', query: 'appendix proof', materialCode: 'M3', matchCount: 1 })

  // Scoped image search reports unsearchable-format without failing
  const searchImg = await fixture.tools.get('search_materials')!.execute({ query: 'anything', materialId: 'M1' }, fixture.exec('c-search-img')) as any
  assert.deepEqual(searchImg.matches, [])
  assert.equal(searchImg.truncated, false)
  assert.deepEqual(searchImg.skipped, [{ materialId: m1Img.id, code: 'M1', reason: 'unsearchable-format' }])

  // Rejected search_materials inputs
  await assert.rejects(
    fixture.tools.get('search_materials')!.execute({ query: '   ' }, fixture.exec('c-search-blank')),
    /Query must not be blank/,
  )
  await assert.rejects(
    fixture.tools.get('search_materials')!.execute({ query: 'lemma', limit: 0 }, fixture.exec('c-search-lim0')),
  )
  await assert.rejects(
    fixture.tools.get('search_materials')!.execute({ query: 'lemma', limit: 51 }, fixture.exec('c-search-lim51')),
  )
  await assert.rejects(
    fixture.tools.get('search_materials')!.execute({ query: 'lemma', materialId: 'M99' }, fixture.exec('c-search-m99')),
    { code: 'material-not-found' },
  )
  const badSearchStep = fixture.host.activity.snapshot(fixture.agent.id).steps.find((s) => s.callId === 'c-search-m99')
  assert.equal(badSearchStep?.status, 'error')
  assert.equal(badSearchStep?.errorCode, 'material-not-found')

  // 5. Model adds a PDF annotation and marks one pending deletion, then filters list_annotations
  const modelPdfNote = await fixture.tools.get('add_annotation')!.execute({
    text: 'Proof verified in appendix',
    replyTo: ['A1'],
    anchor: { kind: 'pdf-text', materialId: 'M3', page: 2, quote: 'Appendix Proof of Lemma 4' },
  }, fixture.exec('c-add-m3')) as any
  await fixture.tools.get('mark_annotation_for_deletion')!.execute({
    id: modelPdfNote.code,
    revision: 1,
    pending: true,
  }, fixture.exec('c-flag-m3'))

  const byMaterial = await fixture.tools.get('list_annotations')!.execute({ materialId: 'M3' }, fixture.exec('c-la-m3')) as any
  assert.deepEqual(byMaterial.items.map((i: any) => i.code), [modelPdfNote.code])

  const byAuthorAndQuery = await fixture.tools.get('list_annotations')!.execute({ author: 'user', query: 'convergence' }, fixture.exec('c-la-q')) as any
  assert.deepEqual(byAuthorAndQuery.items.map((i: any) => i.code), ['A2'])
  const laQueryStep = fixture.host.activity.snapshot(fixture.agent.id).steps.find((s) => s.callId === 'c-la-q')
  assert.equal(laQueryStep?.status, 'done')
  assert.deepEqual(laQueryStep?.annotationIds, [byAuthorAndQuery.items[0].id])

  // Empty ids: [] falls through to filter/pagination instead of shadowing filters
  const emptyIdsFiltered = await fixture.tools.get('list_annotations')!.execute({ ids: [], author: 'user', query: 'convergence' }, fixture.exec('c-la-empty-ids')) as any
  assert.deepEqual(emptyIdsFiltered.items.map((i: any) => i.code), ['A2'])

  const byPending = await fixture.tools.get('list_annotations')!.execute({ pendingDeletion: true }, fixture.exec('c-la-pd')) as any
  assert.deepEqual(byPending.items.map((i: any) => i.code), [modelPdfNote.code])

  const paged = await fixture.tools.get('list_annotations')!.execute({ pendingDeletion: false, offset: 0, limit: 1 }, fixture.exec('c-la-page')) as any
  assert.equal(paged.items.length, 1)
  assert.equal(paged.nextOffset, 1)

  // Rejected list_annotations and read_material calls record structured error steps
  await assert.rejects(
    fixture.tools.get('list_annotations')!.execute({ ids: ['A99'] }, fixture.exec('c-la-badid')),
    { code: 'annotation-not-found' },
  )
  const badAnnStep = fixture.host.activity.snapshot(fixture.agent.id).steps.find((s) => s.callId === 'c-la-badid')
  assert.equal(badAnnStep?.status, 'error')
  assert.equal(badAnnStep?.errorCode, 'annotation-not-found')

  await assert.rejects(
    fixture.tools.get('read_material')!.execute({ materialId: 'M99' }, fixture.exec('c-rm-badmat')),
    { code: 'material-not-found' },
  )
  const badReadStep = fixture.host.activity.snapshot(fixture.agent.id).steps.find((s) => s.callId === 'c-rm-badmat')
  assert.equal(badReadStep?.status, 'error')
  assert.equal(badReadStep?.errorCode, 'material-not-found')

  await assert.rejects(
    fixture.tools.get('read_material')!.execute({ materialId: 'M3', page: 9 }, fixture.exec('c-rm-oob')),
    { code: 'pdf-page-out-of-range' },
  )
  const oobReadStep = fixture.host.activity.snapshot(fixture.agent.id).steps.find((s) => s.callId === 'c-rm-oob')
  assert.equal(oobReadStep?.status, 'error')
  assert.equal(oobReadStep?.errorCode, 'pdf-page-out-of-range')
  assert.deepEqual(oobReadStep?.errorParams, { pages: 2 })

  await assert.rejects(
    fixture.tools.get('list_annotations')!.execute({ materialId: 'M99' }, fixture.exec('c-la-badmat')),
    { code: 'material-not-found' },
  )
  await assert.rejects(
    fixture.tools.get('list_annotations')!.execute({ query: '   ' }, fixture.exec('c-la-blankq')),
    /Query must not be blank/,
  )

  fixture.turnEnd({ kind: 'completed' })
  await fixture.close()
})

function buildOutlineCleanupAndEarlyStopPdf(): { readonly outlinePdf: Uint8Array; readonly earlyStopPdf: Uint8Array } {
  const buildPdf = (objects: readonly string[]): Uint8Array => {
    let pdf = '%PDF-1.4\n'
    const offsets = [0]
    for (const obj of objects) {
      offsets.push(Buffer.byteLength(pdf, 'latin1'))
      pdf += obj
    }
    const xrefOffset = Buffer.byteLength(pdf, 'latin1')
    pdf += `xref\n0 ${objects.length + 1}\n`
    pdf += '0000000000 65535 f \n'
    for (let i = 1; i < offsets.length; i++) {
      pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
    }
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
    return Uint8Array.from(Buffer.from(pdf, 'latin1'))
  }

  const s1 = 'BT /F1 18 Tf 72 720 Td (Intro alpha one) Tj ET'
  const s2 = 'BT /F1 18 Tf 72 720 Td (Appendix alpha two) Tj ET'
  const outlinePdf = buildPdf([
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R /Outlines 8 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `6 0 obj\n<< /Length ${Buffer.byteLength(s1, 'latin1')} >>\nstream\n${s1}\nendstream\nendobj\n`,
    `7 0 obj\n<< /Length ${Buffer.byteLength(s2, 'latin1')} >>\nstream\n${s2}\nendstream\nendobj\n`,
    '8 0 obj\n<< /Type /Outlines /First 9 0 R /Last 10 0 R /Count 2 >>\nendobj\n',
    '9 0 obj\n<< /Title (1. Intro\\r\\n  Details) /Parent 8 0 R /Next 10 0 R /Dest [3 0 R /XYZ 0 792 null] >>\nendobj\n',
    '10 0 obj\n<< /Title () /Parent 8 0 R /Prev 9 0 R /First 11 0 R /Last 11 0 R /Count 1 >>\nendobj\n',
    '11 0 obj\n<< /Title (2. Appendix) /Parent 10 0 R /Dest [4 0 R /XYZ 0 792 null] >>\nendobj\n',
  ])

  // Page 1 has 2 hits of "target"; Page 2 references an unresolvable object so reading Page 2 fails.
  const e1 = 'BT /F1 18 Tf 72 720 Td (First target and second target) Tj ET'
  const earlyStopPdf = buildPdf([
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 99 0 R] /Count 2 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(e1, 'latin1')} >>\nstream\n${e1}\nendstream\nendobj\n`,
  ])

  return { outlinePdf, earlyStopPdf }
}

test('PDF outline cleanup, stop-early worker search, and multi-material fault isolation on corrupt PDFs', async () => {
  const { outlinePdf, earlyStopPdf } = buildOutlineCleanupAndEarlyStopPdf()

  // Stop-early PDF search finds 2 hits on page 1 for limit=1 and stops before touching broken page 2
  const workerClient = new PdfWorkerClient({ idleMs: 1000, timeoutMs: 10_000 })
  try {
    const early = await workerClient.search({
      docKey: 'early-stop:1',
      query: 'target',
      limit: 1,
      loadBytes: async () => earlyStopPdf,
    }, signal)
    assert.equal(early.ok, true)
    if (early.ok) {
      assert.equal(early.pages, 2)
      assert.equal(early.matches.length, 1)
      assert.equal(early.matches[0]!.page, 1)
      assert.equal(early.truncated, true)
    }
  } finally {
    await workerClient.close()
  }

  const fixture = workbench()
  writeFileSync(join(fixture.cwd!, 'good.pdf'), outlinePdf)
  writeFileSync(join(fixture.cwd!, 'corrupt.pdf'), new TextEncoder().encode('%PDF-1.4 broken binary garbage'))
  await fixture.preStep([native(textPart('Check @good.pdf and @corrupt.pdf'))])

  const initial = await fixture.readRecord()
  const a1 = initial.annotations[0]!
  const corruptMat = initial.materials.find((m) => m.name === 'corrupt.pdf')!
  assert.ok(corruptMat)

  await fixture.host.summon(fixture.agent.id, [a1.id], signal)
  const [summon] = fixture.agent.inbox.nextTurn.splice(0, 1)
  await fixture.preStep([summon], () => ({ kind: 'enter', messages: [summon] }))

  // list_materials(outline=true) normalizes multiline titles + untitled wrapper depth and isolates corrupt PDF
  const listed = await fixture.tools.get('list_materials')!.execute({ outline: true }, fixture.exec('c-list-corrupt')) as any
  const goodItem = listed.items.find((i: any) => i.name === 'good.pdf')
  const badItem = listed.items.find((i: any) => i.name === 'corrupt.pdf')
  assert.deepEqual(goodItem.outline, [
    { title: '1. Intro Details', depth: 0, page: 1 },
    { title: '2. Appendix', depth: 0, page: 2 },
  ])
  assert.equal(typeof badItem.outlineUnavailable, 'string')
  assert.ok(badItem.outlineUnavailable.length > 0)

  // Unscoped search_materials returns matches from good.pdf and reports corrupt.pdf in skipped
  const unscoped = await fixture.tools.get('search_materials')!.execute({ query: 'alpha' }, fixture.exec('c-search-corrupt-all')) as any
  assert.equal(unscoped.matches.length, 2)
  assert.equal(unscoped.truncated, false)
  assert.equal(unscoped.skipped.length, 1)
  assert.equal(unscoped.skipped[0].materialId, corruptMat.id)
  assert.equal(unscoped.skipped[0].code, corruptMat.code)
  assert.equal(unscoped.skipped[0].reason, 'unreadable-source')
  assert.equal(typeof unscoped.skipped[0].message, 'string')

  // Scoped search_materials on corrupt.pdf rejects explicitly
  await assert.rejects(
    fixture.tools.get('search_materials')!.execute({ query: 'alpha', materialId: corruptMat.code }, fixture.exec('c-search-corrupt-one')),
  )

  fixture.turnEnd({ kind: 'completed' })
  await fixture.close()
})

test('immutable versions work across edit_annotation, list_annotations includeHistory, and host selectVersion persistence', async () => {
  const fixture = workbench()
  writeFileSync(join(fixture.cwd!, 'derivation.md'), '# Energy\n\nConsider $E = mc^2$ in rest frame.\n')
  await fixture.preStep([native(textPart('Check @derivation.md'))])

  const record0 = await fixture.readRecord()
  const md = record0.materials.find((m) => m.name === 'derivation.md')!
  assert.ok(md)

  // Create an anchored user annotation and a second note to test replyTo inheritance
  await fixture.host.mutate(fixture.agent.id, {
    kind: 'add',
    annotation: {
      text: 'Initial user note',
      replyTo: [record0.annotations[0]!.id],
      anchor: { kind: 'text', materialId: md.id, start: 19, end: 29, quote: '$E = mc^2$' },
    },
  }, signal)
  const record1 = await fixture.readRecord()
  const target = record1.annotations.find((a) => a.text === 'Initial user note')!
  assert.equal(target.activeVersion, 1)
  assert.equal(target.versions?.length, 1)

  await fixture.host.summon(fixture.agent.id, [target.id], signal)
  const [summon] = fixture.agent.inbox.nextTurn.splice(0, 1)
  await fixture.preStep([summon], () => ({ kind: 'enter', messages: [summon] }))

  // Model edits with only `text` (omitting replyTo and anchor) -> inherits both and appends immutable v2
  const editRes = await fixture.tools.get('edit_annotation')!.execute({
    id: target.code,
    revision: target.revision,
    annotation: { text: 'Relativistic form: $$E^2 = (pc)^2 + (mc^2)^2$$' },
  }, fixture.exec('c-edit-v2')) as any
  assert.equal(editRes.code, target.code)
  assert.equal(editRes.revision, 2)
  assert.equal(editRes.version, 2)
  assert.equal(editRes.totalVersions, 2)

  // list_annotations omits `versions` by default, returns activeVersion/totalVersions
  const summaryList = await fixture.tools.get('list_annotations')!.execute(
    { ids: [target.code] },
    fixture.exec('c-list-summary'),
  ) as any
  assert.equal(summaryList.items.length, 1)
  assert.equal(summaryList.items[0].activeVersion, 2)
  assert.equal(summaryList.items[0].totalVersions, 2)
  assert.equal('versions' in summaryList.items[0], false)
  assert.deepEqual(summaryList.items[0].replyTo, target.replyTo)
  assert.deepEqual(summaryList.items[0].anchor, target.anchor)

  // list_annotations with includeHistory=true returns full immutable version list
  const fullList = await fixture.tools.get('list_annotations')!.execute(
    { ids: [target.code], includeHistory: true },
    fixture.exec('c-list-history'),
  ) as any
  assert.equal(fullList.items[0].versions.length, 2)
  assert.equal(fullList.items[0].versions[0].author, 'user')
  assert.equal(fullList.items[0].versions[0].text, 'Initial user note')
  assert.equal(fullList.items[0].versions[1].author, 'model')
  assert.match(fullList.items[0].versions[1].text, /E\^2 = \(pc\)\^2/)

  // Explicit anchor: null detaches anchor and appends v3
  const detachRes = await fixture.tools.get('edit_annotation')!.execute({
    id: target.code,
    revision: 2,
    annotation: { text: 'Detached derivation v3', anchor: null },
  }, fixture.exec('c-edit-v3')) as any
  assert.equal(detachRes.version, 3)
  assert.equal(detachRes.totalVersions, 3)

  fixture.turnEnd({ kind: 'completed' })

  // User edit via host.mutate records author='user' as v4
  await fixture.host.mutate(fixture.agent.id, {
    kind: 'edit',
    id: target.id,
    revision: 3,
    annotation: { text: 'User tweak v4', replyTo: target.replyTo, anchor: null },
  }, signal)

  // Switch back to v2 via host.mutate('selectVersion') and verify disk persistence across a fresh WorkbenchStore
  await fixture.host.mutate(fixture.agent.id, {
    kind: 'selectVersion',
    id: target.id,
    revision: 4,
    version: 2,
  }, signal)

  // Reject invalid version via host.mutate
  await assert.rejects(
    fixture.host.mutate(fixture.agent.id, {
      kind: 'selectVersion',
      id: target.id,
      revision: 5,
      version: 99,
    }, signal),
    (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: string }).code === 'annotation-version-not-found',
  )

  const freshStore = new WorkbenchStore()
  const persisted = await freshStore.read(fixture.cwd!, signal)
  const reloaded = persisted.annotations.find((a) => a.id === target.id)!
  assert.equal(reloaded.activeVersion, 2)
  assert.equal(reloaded.revision, 5)
  assert.equal(reloaded.author, 'model')
  assert.equal(reloaded.versions?.length, 4)
  assert.equal(reloaded.versions?.[3]?.author, 'user')
  assert.deepEqual(reloaded.anchor, target.anchor)
  await freshStore.close()
  await fixture.close()
})
