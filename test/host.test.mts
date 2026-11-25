import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BYTE_LIMIT, MAX_FILES } from '../lib/core/contract.js'
import { addAnnotation, addMaterial, editAnnotation, presentMaterial, resolveAnnotation } from '../lib/core/graph.js'
import { mutation, selection, sessionRecord, snapshot } from '../lib/core/schema.js'
import { MATERIAL_SOURCE, resultOfRun, toolOnly } from '../lib/core/turn.js'
import { describeFile } from '../lib/host/materials.js'
import { modelTools } from '../lib/host/model-tools.js'
import { readPdfAsset } from '../lib/host/pdf-assets.js'
import { spec, WorkbenchStore } from '../lib/host/store.js'
import { WorkbenchHost } from '../lib/host/workbench-host.js'
import { descriptors } from '../lib/rpc.js'

const insight = (text: string, replyTo: readonly string[] = []) => ({ text, replyTo, anchor: null })
const signal = new AbortController().signal
const textPart = (text: string) => ({ type: 'text', text })
const native = (...content: unknown[]) => ({ id: randomUUID(), role: 'user', source: { kind: 'user', rpcId: randomUUID() }, content })

function workbench(preset = 'resonance', cwd?: string) {
  let saved: unknown
  let failWrite = false
  let writes = 0
  let storedSeq = 0
  const storedFiles = new Map<string, Uint8Array>()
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
    header: { ...(cwd ? { cwd } : {}) } as { origin?: string; cwd?: string },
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
    get: () => saved as any,
    async put(_, record) {
      if (failWrite) throw new Error('write failed')
      saved = sessionRecord.parse(record)
      writes++
    },
  } as any)
  const ctx: any = {
    on(name: string, handler: (...args: unknown[]) => unknown) { handlers.set(name, handler) },
    agentPresets: { presetForSession: () => preset },
    sessionQuery: {
      inspectSession: async (_: string, inspect: (s: unknown) => void) => inspect(session),
      async observeSession() {
        return { events, inheritedEventCount: session.inheritedEventCount, [Symbol.dispose]() {} }
      },
    },
    sessionController: { resolveAgent: async () => ({ agent }) },
    agents: { get: () => agent, turnBoundaryOf: () => ({ lastTurn: 0 }) },
    fileUploads: { retirePrompt: (_: unknown, requestId: unknown) => { retired.push(requestId) } },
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
      async readImage(ref: any) {
        assert.deepEqual(ref, image)
        return { ref, data: imageBytes }
      },
      async saveImages(items: any[]) {
        return items.map((item, idx) => ({ attachmentId: `saved-${idx}`, mediaType: item.mediaType, bytes: item.data.byteLength, width: 10, height: 10 }))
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
    get record() { return store.read(session.id) },
    get writes() { return writes },
    rejectWrites(value: boolean) { failWrite = value },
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
  assert.deepEqual(await fixture.preStep([message]), { kind: 'enter', messages: [] })
  assert.deepEqual(await fixture.preStep([message]), { kind: 'enter', messages: [] })
  assert.equal(fixture.writes, 1)
  assert.deepEqual(fixture.record.submissions, [message.id])

  const [md, img] = fixture.record.materials
  assert.equal(md.code, 'M1')
  assert.equal(md.format, 'markdown')
  assert.equal(img.code, 'M2')
  assert.equal(img.format, 'image')

  assert.equal(fixture.record.annotations.length, 1)
  assert.equal(fixture.record.annotations[0].code, 'A1')
  assert.equal(fixture.record.annotations[0].text, 'Read M1')

  assert.deepEqual(await fixture.host.readMaterial(fixture.agent.id, md.id, signal), fixture.fileBytes)
  assert.deepEqual(await fixture.host.readMaterial(fixture.agent.id, img.id, signal), fixture.imageBytes)

  const stream = fixture.host.watch(fixture.agent.id, signal)[Symbol.asyncIterator]()
  const snap = (await stream.next()).value
  assert.equal(snapshot.safeParse(snap).success, true)
  assert.equal(snap.activity.run.kind, 'idle')
  await stream.return?.()
  await fixture.host.close()
})

test('unrelated submissions stay outside the workbench and other presets keep their ordinary decision', async () => {
  const fixture = workbench()
  const message = native(textPart('ordinary text'))
  const delegated = { ...message, source: { ...message.source, principal: { kind: 'client' } } }
  const wake = { ...message, source: { kind: 'user' } }
  const retry = { ...message, source: { ...message.source, kind: 'retry' } }
  assert.deepEqual(await fixture.preStep([delegated, wake, retry]), { kind: 'reject' })
  assert.equal(fixture.record.annotations.length, 0)

  const ordinary = workbench('standard')
  const decision = { kind: 'enter', messages: [message], startsRequestSeries: true }
  assert.equal(await ordinary.preStep([message], () => decision), decision)
  await fixture.host.close()
  await ordinary.host.close()
})

test('failed native saves keep input in queue and report failure until retry', async () => {
  const fixture = workbench()
  const message = native(textPart('try again'), { type: 'file', attachment: fixture.file })
  const stream = fixture.host.watch(fixture.agent.id, signal)[Symbol.asyncIterator]()
  assert.equal((await stream.next()).value.inputError, undefined)
  fixture.claim(message)
  fixture.rejectWrites(true)
  assert.deepEqual(await fixture.preStep([message]), { kind: 'enter', messages: [] })
  assert.deepEqual(fixture.agent.inbox.nextTurn, [message])
  assert.deepEqual((await stream.next()).value.inputError, { message: 'write failed' })
  assert.deepEqual(fixture.retired, [])

  fixture.rejectWrites(false)
  await fixture.host.mutate(fixture.agent.id, { kind: 'retryInput' }, signal)
  assert.deepEqual(fixture.agent.inbox.nextTurn, [])
  assert.equal((await stream.next()).value.inputError, undefined)
  assert.deepEqual(fixture.record.submissions, [message.id])
  assert.deepEqual(fixture.retired, [message.source.rpcId])
  await stream.return?.()
  await fixture.host.close()
})

test('a corrected queued draft can be saved after a size rejection', async () => {
  const fixture = workbench()
  const message = native(textPart('a'.repeat(20_001)), { type: 'file', attachment: fixture.file })
  assert.deepEqual(await fixture.preStep([message]), { kind: 'enter', messages: [] })
  const corrected = { ...message, content: [textPart('shortened draft')] }
  fixture.agent.inbox.nextTurn.splice(0, 1, corrected)
  fixture.discard(message)
  const stream = fixture.host.watch(fixture.agent.id, signal)[Symbol.asyncIterator]()
  assert.deepEqual((await stream.next()).value.inputError, { code: 'text-too-long', params: { max: 20_000 } })
  await fixture.host.mutate(fixture.agent.id, { kind: 'retryInput' }, signal)
  assert.equal((await stream.next()).value.inputError, undefined)
  assert.deepEqual(fixture.record.annotations.map((item) => item.text), ['shortened draft'])
  await stream.return?.()
  await fixture.host.close()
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
  assert.deepEqual(fixture.record.submissions, [owned.id])
  assert.deepEqual(fixture.agent.inbox.nextTurn, [inherited])
  assert.deepEqual(await fixture.preStep([inherited]), { kind: 'reject' })
  await fixture.host.close()
})

test('summon loads rich context, runs all 7 tools with short codes, streams LiveActivity, and settles', async () => {
  const fixture = workbench()
  await fixture.preStep([native({ type: 'file', attachment: fixture.file }, { type: 'image', attachment: fixture.image }, textPart('Check heading'))])
  const a1 = fixture.record.annotations[0]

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

  // All 7 tools have valid JSON schemas and accept short codes
  assert.equal(fixture.tools.size, 7)
  const listMat = await fixture.tools.get('list_materials')!.execute({}, fixture.exec('c1')) as any
  assert.equal(listMat.items[0].code, 'M1')

  const readMd = await fixture.tools.get('read_material')!.execute({ materialId: 'M1' }, fixture.exec('c2')) as any
  assert.equal(readMd.text, '# Hello World!')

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
  assert.equal(live.steps.length, 8)
  assert.deepEqual(live.steps[4]?.detail, { kind: 'add-annotation', createdCode: 'A2' })
  assert.deepEqual(live.steps.at(-1)?.detail, { kind: 'finish-response' })

  fixture.turnEnd({ kind: 'completed' })
  const settled = fixture.host.activity.snapshot(fixture.agent.id)
  assert.deepEqual(settled.run, { kind: 'completed', id: summon.id })
  assert.equal(settled.focus, null)
  await fixture.host.close()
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
  assert.deepEqual(fixture.record.annotations.map((item) => item.text), ['summon target', 'ordinary first-step input', 'ordinary later step input'])
  await fixture.host.close()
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
  const mat = fixture.record.materials[0]
  const ann = fixture.record.annotations[0]

  await fixture.host.mutate(fixture.agent.id, { kind: 'moveMaterial', materialId: mat.id, x: 420, y: 180 }, signal)
  await fixture.host.mutate(fixture.agent.id, { kind: 'resizeMaterial', materialId: mat.id, width: 9999, height: 100 }, signal)
  await fixture.host.mutate(fixture.agent.id, { kind: 'moveAnnotation', id: ann.id, x: 1100, y: 240 }, signal)

  const updatedMat = fixture.record.materials[0]
  const updatedAnn = fixture.record.annotations[0]
  assert.deepEqual(updatedMat.layout, { x: 420, y: 180, width: 1200, height: 320, pinned: true })
  assert.deepEqual(updatedAnn.layout, { x: 1100, y: 240, pinned: true })

  // Also check invalid mutations & selection boundaries
  assert.equal(selection.safeParse([]).success, false)
  assert.equal(selection.safeParse(['A1']).success, true)
  assert.equal(selection.safeParse(['A1', 'A1']).success, false)
  assert.equal(mutation.safeParse({ kind: 'add', annotation: insight('bad'), position: { x: Infinity, y: 0 } }).success, false)
  assert.ok(descriptors.some((d) => d.method === 'readPdfAsset'))
  await fixture.host.close()
})

test('concurrent writes preserve both annotations and failed transaction leaves committed record intact', async () => {
  const data = new Map()
  let rejectWrite = false
  const store = new WorkbenchStore({
    get: (id: string) => data.get(id),
    async put(id: string, record: unknown) {
      if (rejectWrite) throw new Error('write failed')
      data.set(id, record)
    },
  } as any)
  const watchSignal = new AbortController()
  const idle = {
    run: { kind: 'idle' as const },
    reasoning: '',
    focus: null,
    steps: [],
    turnCreatedIds: [],
    turnUpdatedIds: [],
  }
  const stream = store.watch('session', () => ({ activity: idle }), watchSignal.signal)[Symbol.asyncIterator]()
  assert.deepEqual((await stream.next()).value.annotations, [])
  await Promise.all([
    store.update('session', signal, async (record) => {
      await Promise.resolve()
      addAnnotation(record, insight('first'), 'user')
    }),
    store.update('session', signal, (record) => {
      addAnnotation(record, insight('second'), 'model')
    }),
  ])
  assert.deepEqual((await stream.next()).value.annotations.map((item) => item.text), ['first', 'second'])
  rejectWrite = true
  await assert.rejects(store.update('session', signal, (record) => {
    addAnnotation(record, insight('third'), 'user')
  }), /write failed/)
  assert.equal(store.read('session').annotations.length, 2)
  const pending = stream.next()
  watchSignal.abort()
  assert.equal((await pending).done, true)
  await store.close()
})

test('storage domain spec matches DSH UNIT_NAME_RE naming contract', () => {
  const unitNameRe = /^[a-z][a-z0-9_]*$/
  assert.match(spec.name, unitNameRe)
  for (const table of Object.keys(spec.tables)) {
    assert.match(table, unitNameRe)
  }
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
  assert.equal(fixture.record.materials.length, 1)
  const m1 = fixture.record.materials[0]!
  assert.equal(m1.code, 'M1')
  assert.equal(m1.format, 'pdf')
  assert.equal(m1.presentation, 'expanded')
  assert.deepEqual(await fixture.host.readMaterial(fixture.agent.id, m1.id, signal), pdfBytes)
  assert.equal(fixture.record.annotations.length, 0)

  // 2. Quoted path with spaces + trailing prose becomes M2 and prose-only A1
  await fixture.preStep([native(textPart('@"docs/my notes.md"\nRead section 2'))])
  assert.equal(fixture.record.materials.length, 2)
  const m2 = fixture.record.materials[1]!
  assert.equal(m2.code, 'M2')
  assert.equal(m2.format, 'markdown')
  assert.equal(m2.name, 'my notes.md')
  assert.deepEqual(await fixture.host.readMaterial(fixture.agent.id, m2.id, signal), spaceNotesBytes)
  assert.equal(fixture.record.annotations.length, 1)
  assert.equal(fixture.record.annotations[0]!.text, 'Read section 2')

  // 3. Inline mentions deduplicate repeated paths and preserve punctuation/prose with short codes
  await fixture.preStep([native(textPart('Compare @a.md and @b.md，check @a.md'))])
  assert.equal(fixture.record.materials.length, 4)
  assert.equal(fixture.record.materials[2]!.code, 'M3')
  assert.equal(fixture.record.materials[3]!.code, 'M4')
  assert.equal(fixture.record.annotations[1]!.text, 'Compare M3 and M4，check M3')

  // 4. Non-existent files, directories, emails, and session links stay untouched
  await fixture.preStep([native(textPart('Email a@b.com about @ghost.pdf in @subdir/ and @[S](dsh-session:1)'))])
  assert.equal(fixture.record.materials.length, 4)
  assert.equal(
    fixture.record.annotations[2]!.text,
    'Email a@b.com about @ghost.pdf in @subdir/ and @[S](dsh-session:1)',
  )

  await fixture.host.close()
})

test('oversized or excessive referenced @file submissions fail without partial material writes', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'resonance-limits-'))
  t.after(() => rmSync(workspace, { recursive: true, force: true }))

  const hugePath = join(workspace, 'huge.bin')
  writeFileSync(hugePath, Buffer.alloc(BYTE_LIMIT + 1))

  const oversized = workbench('resonance', workspace)
  const stream1 = oversized.host.watch(oversized.agent.id, signal)[Symbol.asyncIterator]()
  assert.equal((await stream1.next()).value.inputError, undefined)

  // File exceeding BYTE_LIMIT fails with file-too-large
  await oversized.preStep([native(textPart(`@${hugePath}`))])
  assert.equal(oversized.record.materials.length, 0)
  assert.deepEqual((await stream1.next()).value.inputError, { code: 'file-too-large' })
  await stream1.return?.()
  await oversized.host.close()

  // Combined explicit attachments + referenced files exceeding MAX_FILES fails with too-many-files
  const excessive = workbench('resonance', workspace)
  const stream2 = excessive.host.watch(excessive.agent.id, signal)[Symbol.asyncIterator]()
  assert.equal((await stream2.next()).value.inputError, undefined)

  const extraFiles: string[] = []
  for (let i = 0; i < MAX_FILES; i++) {
    const name = `f${i}.txt`
    writeFileSync(join(workspace, name), `file ${i}`)
    extraFiles.push(`@${name}`)
  }
  await excessive.preStep([native({ type: 'file', attachment: excessive.file }, textPart(extraFiles.join(' ')))])
  assert.equal(excessive.record.materials.length, 0)
  assert.deepEqual((await stream2.next()).value.inputError, {
    code: 'too-many-files',
    params: { max: MAX_FILES },
  })

  await stream2.return?.()
  await excessive.host.close()
})
