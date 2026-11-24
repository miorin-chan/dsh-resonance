import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { addAnnotation, deleteAnnotation, editAnnotation, presentMaterial } from '../lib/annotations.js'
import { WorkbenchHost } from '../lib/host.js'
import { describeFile } from '../lib/materials.js'
import { descriptors } from '../lib/rpc.js'
import { mutation, selection, sessionRecord, snapshot } from '../lib/schema.js'
import { WorkbenchStore } from '../lib/store.js'
import { MATERIAL_SOURCE, toolOnly } from '../lib/turn.js'

const blank = () => ({ materials: [], annotations: [], submissions: [] })
const insight = (text, replyTo = []) => ({ text, replyTo, anchor: null })
const signal = new AbortController().signal
const text = text => ({ type: 'text', text })
const native = (...content) => ({ id: randomUUID(), role: 'user', source: { kind: 'user', rpcId: randomUUID() }, content })

function workbench(preset = 'resonance') {
  let saved
  let failWrite = false
  let writes = 0
  const handlers = new Map()
  const retired = []
  const file = { attachmentId: 'paper', name: 'paper.pdf', bytes: 3 }
  const fileBytes = Uint8Array.of(17, 1, 3)
  const image = { attachmentId: 'image', name: 'figure.jpg', mediaType: 'image/png', bytes: 2, width: 220, height: 190 }
  const imageBytes = Uint8Array.of(4, 6)
  const session = { id: 'session', header: {}, inheritedEventCount: 0 }
  const events = []
  const agent = {
    id: session.id, session, status: 'idle',
    inbox: {
      nextStep: [], nextTurn: [],
      append(target, message) { this[target === 'next-step' ? 'nextStep' : 'nextTurn'].push(message) },
      remove(id) {
        for (const queue of [this.nextStep, this.nextTurn]) {
          const index = queue.findIndex(message => message.id === id)
          if (index < 0) continue
          const [message] = queue.splice(index, 1)
          handlers.get('agent/inbox/discarded')({ agent, message })
          return true
        }
        return false
      },
    },
    followup(message) { this.inbox.append('next-turn', message) },
    runMaintenance(job) { return job(signal) },
    whenIdle() { return Promise.resolve() },
  }
  const store = new WorkbenchStore({ get: () => saved, async put(_, record) {
    if (failWrite) throw new Error('write failed')
    saved = sessionRecord.parse(record)
    writes++
  } })
  const ctx = {
    on(name, handler) { handlers.set(name, handler) },
    agentPresets: { presetForSession: () => preset },
    sessionQuery: {
      inspectSession: async (_, inspect) => inspect(session),
      async observeSession() { return { events, inheritedEventCount: session.inheritedEventCount, [Symbol.dispose]() {} } },
    },
    sessionController: { resolveAgent: async () => ({ agent }) },
    agents: { get: () => agent, turnBoundaryOf: () => ({ lastTurn: 0 }) },
    fileUploads: { retirePrompt: (_, requestId) => { retired.push(requestId) } },
    attachments: {
      async *readFileStream(ref) { assert.deepEqual(ref, file); yield fileBytes },
      async readImage(ref) { assert.deepEqual(ref, image); return { ref, data: imageBytes } },
    },
    tools: { get: () => ({}) },
  }
  const host = new WorkbenchHost(ctx, store)
  host.installGuards(ctx)
  return {
    agent, host, file, fileBytes, image, imageBytes, retired, events,
    created(source) { return handlers.get('agent/created')({ agent, source }) },
    get record() { return store.read(session.id) },
    get writes() { return writes },
    rejectWrites(value) { failWrite = value },
    preStep(messages, next = () => assert.fail('should bypass the model decision'), step = 1) {
      return handlers.get('agent/pre-step')({ agent, messages, turn: 1, step, signal }, next)
    },
    claim(message) { handlers.get('agent/inbox/claimed')({ agent, message }) },
    discard(message) { handlers.get('agent/inbox/discarded')({ agent, message }) },
    idle() { return handlers.get('agent/status')({ agent, status: 'idle' }) },
  }
}

async function* chunks(...values) { yield* values }

async function collect(source) {
  const result = []
  for await (const chunk of source) result.push(chunk)
  return result
}

test('native Send commits an insight and ordered attachments once without a model step', async () => {
  const fixture = workbench()
  const message = native({ type: 'file', attachment: fixture.file }, { type: 'image', attachment: fixture.image }, text('Read @paper'))
  fixture.claim(message)
  assert.deepEqual(await fixture.preStep([message]), { kind: 'enter', messages: [] })
  assert.deepEqual(await fixture.preStep([message]), { kind: 'enter', messages: [] })
  assert.equal(fixture.writes, 1)
  assert.deepEqual(fixture.record.submissions, [message.id])
  assert.deepEqual(fixture.record.annotations.map(({ text, anchor, replyTo, author }) => ({ text, anchor, replyTo, author })), [
    { text: 'Read @paper', anchor: null, replyTo: [], author: 'user' },
  ])
  const [file, image] = fixture.record.materials
  assert.deepEqual([file.attachmentId, image.attachmentId], [fixture.file.attachmentId, fixture.image.attachmentId])
  assert.equal(image.mediaType, 'image/png')
  assert.deepEqual(await fixture.host.readMaterial(fixture.agent.id, file.id, signal), fixture.fileBytes)
  assert.deepEqual(await fixture.host.readMaterial(fixture.agent.id, image.id, signal), fixture.imageBytes)
  const stream = fixture.host.watch(fixture.agent.id, signal)[Symbol.asyncIterator]()
  assert.equal(snapshot.safeParse((await stream.next()).value).success, true)
  await stream.return()
  await fixture.host.close()
})

test('unrelated submissions stay outside the workbench and other presets keep their ordinary decision', async () => {
  const fixture = workbench()
  const message = native(text('ordinary text'))
  const delegated = { ...message, source: { ...message.source, principal: { kind: 'client' } } }
  const wake = { ...message, source: { kind: 'user' } }
  const retry = { ...message, source: { ...message.source, kind: 'retry' } }
  assert.deepEqual(await fixture.preStep([delegated, wake, retry]), { kind: 'reject' })
  assert.deepEqual(fixture.record, blank())
  const ordinary = workbench('standard')
  const decision = { kind: 'enter', messages: [message], startsRequestSeries: true }
  assert.equal(await ordinary.preStep([message], () => decision), decision)
  assert.deepEqual(ordinary.record, blank())
  await fixture.host.close()
  await ordinary.host.close()
})

test('failed native saves keep their input in the queue and report the failure until retry', async () => {
  const fixture = workbench()
  const message = native(text('try again'), { type: 'file', attachment: fixture.file })
  const stream = fixture.host.watch(fixture.agent.id, signal)[Symbol.asyncIterator]()
  assert.equal((await stream.next()).value.inputError, undefined)
  fixture.claim(message)
  fixture.rejectWrites(true)
  assert.deepEqual(await fixture.preStep([message]), { kind: 'enter', messages: [] })
  assert.deepEqual(fixture.record, blank())
  assert.deepEqual(fixture.agent.inbox.nextTurn, [message])
  assert.equal((await stream.next()).value.inputError, 'write failed')
  assert.deepEqual(fixture.retired, [])
  fixture.rejectWrites(false)
  await fixture.host.mutate(fixture.agent.id, { kind: 'retryInput' }, signal)
  assert.deepEqual(fixture.agent.inbox.nextTurn, [])
  assert.equal((await stream.next()).value.inputError, undefined)
  assert.deepEqual(fixture.record.submissions, [message.id])
  assert.deepEqual(fixture.retired, [message.source.rpcId])
  await stream.return()
  await fixture.host.close()
})

test('a corrected queued draft can be saved after a size rejection', async () => {
  const fixture = workbench()
  const message = native(text('a'.repeat(20_001)), { type: 'file', attachment: fixture.file })
  assert.deepEqual(await fixture.preStep([message]), { kind: 'enter', messages: [] })
  assert.deepEqual(fixture.record, blank())
  const corrected = { ...message, content: [text('shortened draft')] }
  fixture.agent.inbox.nextTurn.splice(0, 1, corrected)
  fixture.discard(message)
  const stream = fixture.host.watch(fixture.agent.id, signal)[Symbol.asyncIterator]()
  assert.match((await stream.next()).value.inputError, /20[0-9]{3} characters/)
  await fixture.host.mutate(fixture.agent.id, { kind: 'retryInput' }, signal)
  assert.equal((await stream.next()).value.inputError, undefined)
  assert.deepEqual(fixture.record.annotations.map(item => item.text), ['shortened draft'])
  assert.deepEqual(fixture.agent.inbox.nextTurn, [])
  await stream.return()
  await fixture.host.close()
})

test('idle drains claimed and queued native input left by the driver', async () => {
  const fixture = workbench()
  const claimed = native(text('claimed before step preparation'))
  const queued = native(text('queued during the no-step turn'))
  fixture.claim(claimed)
  fixture.agent.inbox.nextTurn.push(queued)
  await fixture.idle()
  assert.deepEqual(fixture.record.annotations.map(item => item.text), ['claimed before step preparation', 'queued during the no-step turn'])
  assert.deepEqual(fixture.agent.inbox.nextTurn, [])
  await fixture.host.close()
})

test('a fork consumes only its own native submissions', async () => {
  const fixture = workbench()
  const inherited = native(text('on the parent'))
  const owned = native(text('on the child'))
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

test('an explicit summon permits its own context while saving and filtering concurrent native input', async () => {
  const fixture = workbench()
  await fixture.preStep([native(text('summon target'))])
  await fixture.host.summon(fixture.agent.id, [fixture.record.annotations[0].id], signal)
  const [summon] = fixture.agent.inbox.nextTurn.splice(0, 1)
  const nativeFirst = native(text('ordinary first-step input'))
  const initial = await fixture.preStep([summon, nativeFirst], () => ({ kind: 'enter', messages: [summon, nativeFirst] }))
  assert.deepEqual(initial.messages, [summon])
  const material = { ...native(text('requested material')), source: { kind: MATERIAL_SOURCE } }
  const nativeNext = native(text('ordinary later step input'))
  const continued = await fixture.preStep([nativeNext], () => ({ kind: 'enter', messages: [material, nativeNext], startsRequestSeries: true }), 2)
  assert.deepEqual(continued, { kind: 'enter', messages: [material], startsRequestSeries: true })
  assert.deepEqual(fixture.record.annotations.map(item => item.text), ['summon target', 'ordinary first-step input', 'ordinary later step input'])
  fixture.agent.cancel = () => {}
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
  assert.equal(output.some(chunk => chunk.index === 3), false)
  assert.deepEqual(output.at(-1).replayState, { response: 'native', blocks: ['reasoning', 'tool'] })
  assert.deepEqual(output.at(-2).block, tool)
  const capped = await collect(toolOnly(chunks(
    { type: 'block-end', index: 0, block: { type: 'text', text: 'discard me' } },
    { type: 'finish', reason: { kind: 'max-tokens' }, replayState: { response: 'native', blocks: ['text'] } },
  )))
  assert.deepEqual(capped, [{ type: 'finish', reason: { kind: 'max-tokens' }, replayState: { response: 'native', blocks: [] } }])
  const badReplay = await collect(toolOnly(chunks(
    { type: 'block-end', index: 0, block: { type: 'text', text: 'discard me' } },
    { type: 'block-end', index: 1, block: tool },
    { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { response: 'native', blocks: ['ambiguous'] } },
  )))
  assert.deepEqual(badReplay.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  await assert.rejects(collect(toolOnly(chunks(
    { type: 'block-end', index: 0, block: { type: 'text', text: 'discard me' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ))), /no tool calls/)
})

test('authors share revision and multi-reply validation and a delete clears live edges', () => {
  const record = blank()
  const first = addAnnotation(record, insight('first'), 'user')
  const second = addAnnotation(record, insight('second'), 'user')
  const response = addAnnotation(record, insight('response', [first.id, second.id]), 'model')
  const followup = addAnnotation(record, insight('follow-up', [response.id]), 'model')
  assert.throws(() => editAnnotation(record, response.id, 0, insight('stale')), /has changed/)
  assert.throws(() => editAnnotation(record, response.id, 1, insight('self', [response.id])), /cannot reply to itself/)
  assert.throws(() => addAnnotation(record, insight('foreign', [randomUUID()]), 'model'), /no longer in the workbench/)
  editAnnotation(record, response.id, 1, insight('edited', [second.id, first.id]))
  deleteAnnotation(record, first.id, 1)
  assert.deepEqual(response.replyTo, [second.id])
  assert.equal(response.revision, 3)
  assert.deepEqual(followup.replyTo, [response.id])
})

test('changing article presentation preserves its annotation, excerpt and immutable file reference', () => {
  const record = blank()
  const file = describeFile({ name: 'paper.pdf', bytes: 200, attachmentId: 'attachment-fixture' })
  record.materials.push(file)
  presentMaterial(record, file.id, 'annotation', 'Excerpt')
  const id = file.articleAnnotationId
  presentMaterial(record, file.id, 'expanded')
  presentMaterial(record, file.id, 'annotation')
  assert.equal(file.articleAnnotationId, id)
  assert.equal(record.annotations.length, 1)
  assert.equal(record.annotations[0].text, 'Excerpt')
  deleteAnnotation(record, id, 1)
  assert.equal(file.presentation, 'expanded')
  assert.equal(file.attachmentId, 'attachment-fixture')
})

test('invalid writes and empty selection fail at the boundary', () => {
  const id = randomUUID()
  const add = annotation => ({ kind: 'add', annotation })
  assert.equal(selection.safeParse([]).success, false)
  assert.equal(selection.safeParse([id]).success, true)
  assert.equal(selection.safeParse([id, id]).success, false)
  assert.equal(mutation.safeParse(add({ ...insight('one'), author: 'model' })).success, false)
  const region = rect => ({ ...insight(''), anchor: { kind: 'region', materialId: id, page: 1, rect } })
  assert.equal(mutation.safeParse(add(region({ x: .4, y: .4, width: .6, height: .6 }))).success, true)
  assert.equal(mutation.safeParse(add(region({ x: .4, y: .4, width: .7, height: .6 }))).success, false)
})

test('the original codec frames each byte under a named gateway field', () => {
  const { result } = descriptors.find(item => item.method === 'readMaterial')
  const bytes = Uint8Array.of(0, 127, 128, 255)
  const encoded = result.encode({ bytes }, (value, path) => {
    assert.deepEqual(path, ['bytes'])
    assert.deepEqual(value, bytes)
    return null
  })
  assert.deepEqual(encoded, { bytes: null })
  assert.deepEqual(result.decode({ bytes }), { bytes })
  assert.throws(() => result.decode({ bytes: [0, 127, 128, 255] }), /Uint8Array/)
})

test('concurrent writes preserve both annotations and a failed transaction leaves the committed record intact', async () => {
  const data = new Map()
  let rejectWrite = false
  const store = new WorkbenchStore({ get: id => data.get(id), async put(id, record) {
    if (rejectWrite) throw new Error('write failed')
    data.set(id, record)
  } })
  const watchSignal = new AbortController()
  const stream = store.watch('session', () => ({ run: { kind: 'idle' } }), watchSignal.signal)[Symbol.asyncIterator]()
  assert.deepEqual((await stream.next()).value.annotations, [])
  await Promise.all([
    store.update('session', signal, async record => { await Promise.resolve(); addAnnotation(record, insight('first'), 'user') }),
    store.update('session', signal, record => { addAnnotation(record, insight('second'), 'model') }),
  ])
  assert.deepEqual((await stream.next()).value.annotations.map(item => item.text), ['first', 'second'])
  rejectWrite = true
  await assert.rejects(store.update('session', signal, record => { addAnnotation(record, insight('third'), 'user') }), /write failed/)
  assert.equal(store.read('session').annotations.length, 2)
  const pending = stream.next()
  watchSignal.abort()
  assert.equal((await pending).done, true)
  await store.close()
})
