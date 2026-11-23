import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { addAnnotation, deleteAnnotation, editAnnotation, presentMaterial } from '../lib/annotations.js'
import { describeFile } from '../lib/materials.js'
import { descriptors } from '../lib/rpc.js'
import { mutation, selection } from '../lib/schema.js'
import { WorkbenchStore } from '../lib/store.js'
import { toolOnly } from '../lib/turn.js'

const blank = () => ({ materials: [], annotations: [], submissions: [] })
const insight = (text, replyTo = []) => ({ text, replyTo, anchor: null })
const signal = new AbortController().signal

async function* chunks(...values) { yield* values }

async function collect(source) {
  const result = []
  for await (const chunk of source) result.push(chunk)
  return result
}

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
  const stream = store.watch('session', () => ({ kind: 'idle' }), watchSignal.signal)[Symbol.asyncIterator]()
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
