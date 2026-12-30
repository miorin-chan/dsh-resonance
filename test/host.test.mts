import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { apply, RESONANCE_PRESET_DEFINITION } from '../index.js'
import { applyWatchEvent, watchEvent, WorkbenchError, type WatchEvent, type WorkbenchSnapshot } from '../lib/resonance.js'
import { descriptors } from '../lib/rpc.js'
import { toolOnly } from '../lib/stream.js'

const { signal } = new AbortController()
const bytes = (text: string) => new TextEncoder().encode(text)
const text = (value: string) => ({ type: 'text', text: value })
/** As much of a picture as it takes to be known as one. */
const PNG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)
/** A message that a person sends with the input box of DSH. */
const sent = (...content: object[]) => ({ id: randomUUID(), role: 'user', source: { kind: 'user', rpcId: randomUUID() }, content })

// Goes away with the process, and not with a test: what a failed test has started could still write into its folder.
const root = mkdtempSync(join(realpathSync(tmpdir()), 'dsh-resonance-'))
process.once('exit', () => rmSync(root, { recursive: true, force: true }))
const folder = (): string => mkdtempSync(join(root, 'canvas-'))

/** What the plugin uses of DSH, with one session. The plugin is reached as DSH reaches it: by events, tools and remote calls. */
function open(t: TestContext, { preset = 'resonance', cwd = folder() }: { preset?: string, cwd?: string | null } = {}) {
  const handlers = new Map<string, (...args: any[]) => any>()
  const cleanups: (() => unknown)[] = []
  const stored = new Map<string, Uint8Array>()
  const uploads = new Map<string, object>()
  const prompts = new Map<string, readonly string[]>()
  const retired: string[] = []
  const events: object[] = []
  const cancelled: unknown[][] = []
  const session = { id: 'session', header: cwd === null ? {} : { cwd }, inheritedEventCount: 0 }
  let remote: any
  let registry: any
  let observed = 0

  const inbox = {
    nextStep: [] as any[],
    nextTurn: [] as any[],
    append(_target: 'next-turn', message: any) { this.nextTurn.push(message) },
    remove(id: string) {
      const index = this.nextTurn.findIndex((message) => message.id === id)
      const [message] = this.nextTurn.splice(index, 1)
      handlers.get('agent/inbox/discarded')!({ agent, message })
    },
  }
  const agent: any = {
    id: session.id, session, status: 'idle', inbox,
    model: { current: () => ({ provider: 'mock', model: 'mock' }) },
    followup(message: any) { inbox.append('next-turn', message) },
    cancel(...args: unknown[]) { cancelled.push(args) },
    runMaintenance: (job: () => unknown) => job(),
    whenIdle: () => Promise.resolve(),
  }
  const store = (data: Uint8Array) => {
    const attachmentId = `sha256:${createHash('sha256').update(data).digest('hex')}`
    stored.set(attachmentId, data)
    return attachmentId
  }
  /** DSH refuses references with anything in them that it did not put there. */
  const attachment = (ref: any, fields: readonly string[]) => {
    assert.deepEqual(Object.keys(ref).sort(), fields)
    const data = stored.get(ref.attachmentId)
    if (data === undefined) throw Object.assign(new Error('Attachment not found'), { code: 'ATTACHMENT_NOT_FOUND' })
    return data
  }
  const ctx: any = {
    invocation: { peer: { principal: { kind: 'owner' } } },
    on: (name: string, handler: (...args: any[]) => any) => { handlers.set(name, handler) },
    effect: (install: () => unknown) => { const end = install(); if (typeof end === 'function') cleanups.push(end as () => unknown) },
    provide: (_name: string, service: unknown) => { remote = service },
    typert: { register: () => () => {} },
    logger: { warn: (message: string) => assert.fail(message) },
    llm: { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) },
    tools: { get: (name: string, scope: unknown) => registry.get(name, scope), include: (tools: unknown) => { registry = tools } },
    agentPresets: { presetForSession: () => preset, register: async () => async () => {} },
    agents: { get: () => agent, turnBoundaryOf: () => ({ lastTurn: 6 }) },
    sessionController: { resolveAgent: async () => ({ agent }) },
    sessionQuery: {
      async observeSession(_id: string, { projectionMode }: { projectionMode: 'all' | 'none' }) {
        observed++
        return {
          header: session.header, events, inheritedEventCount: session.inheritedEventCount,
          ...(projectionMode === 'all' ? { projections: { values: { agentPreset: preset } } } : {}),
          [Symbol.dispose]() { observed-- },
        }
      },
    },
    fileUploads: {
      resolve: (_agent: unknown, receipt: string) => uploads.get(receipt),
      bindPrompt(_agent: unknown, receipts: readonly string[], prompt: string) {
        return { commit: () => prompts.set(prompt, receipts), [Symbol.dispose]() {} }
      },
      retirePrompt(_agent: unknown, prompt: string) {
        retired.push(prompt)
        for (const receipt of prompts.get(prompt) ?? []) uploads.delete(receipt)
      },
    },
    attachments: {
      async saveFileStream({ name, data }: { name: string, data: AsyncIterable<Uint8Array> }) {
        const attachmentId = store(Buffer.concat(await Array.fromAsync(data)))
        return { attachmentId, name, bytes: stored.get(attachmentId)!.byteLength }
      },
      async *readFileStream(ref: any) { yield attachment(ref, ['attachmentId', 'bytes', 'name']) },
      readImage: async (ref: any) => ({ ref, data: attachment(ref, ['attachmentId', 'bytes', 'height', 'mediaType', 'name', 'width']) }),
      saveImages: async (images: readonly object[]) => images.map((image) => ({ attachmentId: 'shown', ...image })),
      fileHostPath: () => undefined,
      imageHostPath: () => undefined,
    },
  }
  apply(ctx)
  const unload = async () => { for (const end of cleanups.splice(0).reverse()) await end() }
  t.after(async () => {
    await unload()
    assert.equal(observed, 0, 'every look at the session has ended')
  })

  const root = join(cwd ?? '', '.dsh', 'resonance')
  const attach = (name: string, content: string | Uint8Array) => {
    const data = typeof content === 'string' ? bytes(content) : content
    return { type: 'file', attachment: { attachmentId: store(data), name, bytes: data.byteLength } }
  }
  const dsh = {
    agent, cancelled, ctx, events, inbox, remote, retired, root, session, stored, unload, uploads,
    cwd: cwd!,
    attach,
    attachImage() {
      const { attachmentId, bytes } = attach('', PNG).attachment
      return { type: 'image', attachment: { attachmentId, mediaType: 'image/png', bytes, width: 220, height: 190, originalDimensions: { width: 440, height: 380 } } }
    },
    record: () => JSON.parse(readFileSync(join(root, 'workbench.json'), 'utf8')).record,
    create: (source: 'startup' | 'resume') => handlers.get('agent/created')!({ agent, source }),
    claim: (message: object) => handlers.get('agent/inbox/claimed')!({ agent, message }),
    idle: () => handlers.get('agent/status')!({ agent, status: 'idle' }),
    preStep: (messages: readonly object[], next: () => object = () => assert.fail('no step for the model'), step = 1) =>
      handlers.get('agent/pre-step')!({ agent, messages, turn: 7, step, signal }, next),
    send: (...content: object[]) => dsh.preStep([sent(...content)]),
    stream: (options: object, ...chunks: object[]) => handlers.get('llm/stream')!({ sessionId: 'session', signal, ...options }, () => from(chunks)),
    think: (thought: string) => handlers.get('agent/assistant-stream')!({ agent, frame: { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: thought } } }),
    endTurn: (reason: object, turn = 7) => handlers.get('session/event')!(session, { type: 'turn/end', data: { turn, reason } }),
    dispose: () => handlers.get('agent/disposed')!({ agent }),
    /** Asks the model about notes, and lets DSH begin the turn. */
    async summon(...selection: readonly string[]) {
      await remote.summon('session', selection, signal)
      const [message] = inbox.nextTurn.splice(0, 1)
      assert.deepEqual(await dsh.preStep([message], () => ({ kind: 'enter', messages: [message] })), { kind: 'enter', messages: [message] })
      return message
    },
    /** Calls a tool as the model does. */
    async call(name: string, input: object) {
      const context: any[] = []
      let concluded = false
      const answer = await registry.get(name, agent).execute(input, {
        agent, signal, callId: randomUUID(), deferContext: (message: unknown) => { context.push(message) }, concludeTurn: () => { concluded = true },
      })
      return { answer, context, concluded }
    },
    /** What the canvas of the session shows now, or once it is as expected. */
    async shown(expected: (shown: WorkbenchSnapshot) => boolean = () => true): Promise<WorkbenchSnapshot> {
      const stop = new AbortController()
      const late = setTimeout(() => stop.abort(new Error('the canvas never got there')), 2_000)
      let current: WorkbenchSnapshot | null = null
      try {
        for await (const event of remote.watch('session', stop.signal) as AsyncIterable<WatchEvent>) {
          current = applyWatchEvent(current, watchEvent.parse(JSON.parse(JSON.stringify(event))))
          if (expected(current!)) return current!
        }
      } finally {
        clearTimeout(late)
        stop.abort()
      }
      assert.fail('the canvas never got there')
    },
  }
  return dsh
}

async function* from<T>(items: Iterable<T>): AsyncIterable<T> { yield* items }

test('a message goes to the canvas once, with its files, and no model sees it', async (t) => {
  const dsh = open(t)
  writeFileSync(join(dsh.cwd, 'more.md'), '# More')
  const message = sent(dsh.attach('notes.md', '# Notes'), dsh.attachImage(), text('Read M1'), text('and @more.md'))
  dsh.claim(message)
  assert.deepEqual(await dsh.preStep([message]), { kind: 'reject' })
  const written = statSync(join(dsh.root, 'workbench.json')).ino
  assert.deepEqual(await dsh.preStep([message]), { kind: 'reject' })
  assert.equal(statSync(join(dsh.root, 'workbench.json')).ino, written)

  const { annotations, materials, submissions } = dsh.record()
  assert.deepEqual(submissions, [message.id])
  assert.deepEqual(annotations.map(({ code, text }: any) => [code, text]), [['A1', 'Read M1\n\nand M3']])
  assert.deepEqual(materials.map(({ code, name, format }: any) => [code, name, format]), [
    ['M1', 'notes.md', 'markdown'], ['M2', 'image.png', 'image'], ['M3', 'more.md', 'markdown'],
  ])
  const moved = open(t)
  cpSync(dsh.root, moved.root, { recursive: true })
  const read = async ({ id }: any) => Buffer.from((await moved.remote.readMaterial('session', id, signal)).bytes)
  assert.deepEqual(await Promise.all(materials.map(read)), [Buffer.from('# Notes'), Buffer.from(PNG), Buffer.from('# More')])
  assert.equal(dsh.retired[0], message.source.rpcId)
  assert.equal(dsh.stored.size, 2, '@mentions stay in the workspace')
  assert.deepEqual(moved.record(), dsh.record())
  assert.equal(readdirSync(join(moved.root, 'attachments')).length, 3)
})

test('messages of others, and those of other presets, go their usual way', async (t) => {
  const dsh = open(t)
  const { source, ...message } = sent(text('ordinary'))
  const others = [{ ...source, principal: { kind: 'client' } }, { kind: 'user' }, { ...source, kind: 'retry' }]
  assert.deepEqual(await dsh.preStep(others.map((source) => ({ ...message, source }))), { kind: 'reject' })
  Object.assign(dsh.session.header, { origin: 'subagent' })
  assert.deepEqual(await dsh.preStep([{ ...message, source }]), { kind: 'reject' })
  assert.equal(existsSync(dsh.root), false)

  const other = open(t, { preset: 'standard' })
  const decision = { kind: 'enter', messages: [message] }
  assert.equal(await other.preStep([{ ...message, source }], () => decision), decision)
  const answer = { type: 'text-delta', index: 0, text: 'ordinary' }
  assert.deepEqual(await Array.fromAsync(other.stream({}, answer)), [answer])
  assert.deepEqual(await Array.fromAsync(dsh.stream({ sessionId: undefined }, answer)), [answer])
  assert.equal(existsSync(other.root), false)
})

test('a message that cannot be saved waits in the queue until a retry saves it', async (t) => {
  const dsh = open(t)
  const [message, second] = [sent(text('again')), sent(text('and again'))]
  writeFileSync(join(dsh.cwd, '.dsh'), 'in the way')
  dsh.claim(message)
  assert.deepEqual(await dsh.preStep([message]), { kind: 'reject' })
  dsh.inbox.nextTurn.push(second)
  await dsh.idle()
  assert.deepEqual([dsh.inbox.nextTurn, dsh.retired], [[message, second], []])
  rmSync(join(dsh.cwd, '.dsh'))
  assert.match((await dsh.shown()).inputError!.message!, /ENOTDIR/)
  await dsh.idle()
  assert.deepEqual(dsh.inbox.nextTurn, [message, second], 'it is not tried again by itself')

  dsh.agent.status = 'running'
  await assert.rejects(dsh.remote.mutate('session', { kind: 'retryInput' }, signal), { code: 'retry-while-busy' })
  dsh.agent.status = 'idle'
  await dsh.remote.mutate('session', { kind: 'retryInput' }, signal)
  assert.deepEqual([dsh.inbox.nextTurn, dsh.record().submissions], [[], [message.id, second.id]])
  assert.deepEqual(dsh.retired, [message.source.rpcId, second.source.rpcId])
  assert.equal((await dsh.shown()).inputError, undefined)
})

test('a message that is corrected in the queue can be saved', async (t) => {
  const dsh = open(t)
  const message = sent(text('a'.repeat(20_001)))
  await dsh.preStep([message])
  dsh.inbox.nextTurn.splice(0, 1, { ...message, content: [text('shorter')] })
  assert.deepEqual((await dsh.shown()).inputError, { code: 'text-too-long', params: { max: 20_000 } })
  await dsh.remote.mutate('session', { kind: 'retryInput' }, signal)
  assert.deepEqual(dsh.record().annotations.map(({ text }: any) => text), ['shorter'])

  // One that is taken out of the queue takes its error along, and so does one that the next turn saves.
  const second = sent(text('a'.repeat(20_001)))
  await dsh.preStep([second])
  dsh.inbox.remove(second.id)
  assert.equal((await dsh.shown()).inputError, undefined)
  await dsh.preStep([second])
  dsh.inbox.nextTurn.length = 0
  await dsh.preStep([{ ...second, content: [text('shorter, too')] }])
  assert.equal((await dsh.shown()).inputError, undefined)

  // One that cannot go back into the queue is only in the history of the session.
  dsh.inbox.append = () => { throw new Error('closed') }
  await dsh.preStep([sent(text('a'.repeat(20_001)))])
  assert.deepEqual((await dsh.shown()).inputError, { code: 'text-too-long', params: { max: 20_000 }, recordedInHistory: true })
})

test('an idle session saves what is waiting, but not what a fork has inherited', async (t) => {
  const reopened = open(t)
  const taken = sent(text('for a turn that never began'))
  reopened.inbox.nextTurn.push(sent(text('before the restart')))
  await reopened.create('resume')
  await reopened.shown(({ annotations }) => annotations.length === 1)
  reopened.claim(taken)
  await reopened.idle()
  assert.deepEqual(reopened.record().annotations.map(({ text }: any) => text), ['before the restart', 'for a turn that never began'])

  const dsh = open(t)
  const [inherited, own] = [sent(text('on the parent')), sent(text('on the child'))]
  dsh.session.inheritedEventCount = 1
  dsh.events.push(
    { type: 'agent/inbox/spliced', seq: 0, data: { inserted: [inherited] } },
    { type: 'agent/inbox/spliced', seq: 1, data: { inserted: [own] } },
  )
  dsh.inbox.nextTurn.push(inherited, own)
  await dsh.create('startup')
  await dsh.idle()
  assert.deepEqual([dsh.record().submissions, dsh.inbox.nextTurn], [[own.id], [inherited]])
  assert.deepEqual(await dsh.preStep([inherited]), { kind: 'reject' })
  assert.deepEqual(dsh.record().submissions, [own.id])
})

test('selected notes go to the model with the tools of the canvas, and nothing else does', async (t) => {
  const dsh = open(t)
  await dsh.send(dsh.attach('notes.md', '# Notes'), dsh.attachImage(), text('Is this so?'))
  await assert.rejects(dsh.call('list_materials', {}), { code: 'no-active-response' })
  assert.throws(() => dsh.stream({}), { code: 'no-active-response', message: 'A Resonance session only calls a model for its requested response.' })

  // What people send meanwhile is saved, and kept from the model.
  await dsh.remote.summon('session', ['A1'], signal)
  const [request] = dsh.inbox.nextTurn.splice(0, 1)
  assert.match(request.content[0].text, /### A1[^]*M1 — notes\.md/)
  await assert.rejects(dsh.call('list_materials', {}), { code: 'no-active-response' })
  assert.deepEqual(await dsh.send(text('a turn of its own')), { kind: 'reject' })
  const meanwhile = sent(text('first step'))
  assert.deepEqual(await dsh.preStep([request, meanwhile], () => ({ kind: 'enter', messages: [request, meanwhile] })), { kind: 'enter', messages: [request] })
  await assert.rejects(dsh.remote.summon('session', ['A1'], signal), { code: 'response-busy' })

  dsh.think('Looking at M1.')
  const running = await dsh.shown(({ activity }) => activity.reasoning !== '')
  assert.deepEqual([running.activity.run, running.activity.reasoning], [{ kind: 'running', id: request.id }, 'Looking at M1.'])

  // A picture reaches the model as a message of its own.
  const { answer, context: [picture] } = await dsh.call('read_material', { materialId: 'M2' })
  assert.deepEqual([answer.imageAttached, answer.imageSize], [true, { width: 220, height: 190 }])
  assert.match(picture.content[0].text, /^Original material M2 \([0-9a-f-]{36}\): image\.png\. Normalized region coords/)
  assert.deepEqual(picture.content[1], { type: 'image', attachment: { attachmentId: 'shown', data: PNG, mediaType: 'image/png', name: 'image.png' } })
  const later = sent(text('later step'))
  assert.deepEqual(
    await dsh.preStep([later], () => ({ kind: 'enter', messages: [picture, later], startsRequestSeries: true }), 2),
    { kind: 'enter', messages: [picture], startsRequestSeries: true },
  )
  dsh.ctx.llm.resolveModelInfo = async () => ({ inputModalities: ['text'] })
  assert.notEqual((await dsh.call('read_material', { materialId: 'M2' })).answer.imageAttached, true)

  await dsh.call('add_annotation', { text: 'It is.', replyTo: ['A1'], anchor: null })
  const reply = dsh.record().annotations.at(-1)
  assert.deepEqual([reply.text, reply.author, reply.turn], ['It is.', 'model', 7])

  assert.equal((await dsh.call('finish_response', {})).concluded, true)
  await assert.rejects(dsh.call('list_materials', {}), { code: 'no-active-response' })
  assert.deepEqual(await dsh.preStep([], () => ({ kind: 'enter', messages: [picture] }), 3), { kind: 'enter', messages: [] })
  dsh.endTurn({ kind: 'completed' }, 6)
  assert.equal((await dsh.shown()).activity.run.kind, 'running')
  dsh.endTurn({ kind: 'completed' })
  assert.deepEqual((await dsh.shown()).activity.run, { kind: 'completed', id: request.id })
  assert.deepEqual(dsh.record().annotations.map(({ text }: any) => text), ['Is this so?', 'a turn of its own', 'first step', 'later step', 'It is.'])
})

test('a response needs a free session', async (t) => {
  const dsh = open(t)
  await dsh.send(text('Is this so?'))
  const { summon } = dsh.remote
  const refused = (code: string) => assert.rejects(summon.call(dsh.remote, 'session', ['A1'], signal), { code })
  dsh.agent.status = 'running'
  await refused('response-busy')
  dsh.agent.status = 'idle'
  dsh.inbox.nextTurn.push(sent(text('waiting')))
  await refused('pending-messages')
  // A request that was never answered makes room for the next one.
  dsh.inbox.nextTurn.splice(0, 1, { ...sent(text('old')), source: { kind: 'resonance-summon' } })
  await dsh.summon('A1')
  dsh.endTurn({ kind: 'completed' })
  dsh.ctx.tools.get = () => undefined
  await refused('tools-unavailable')
})

test('a response ends with its turn, and the canvas says how', async (t) => {
  const dsh = open(t)
  await dsh.send(text('Is this so?'))
  const end = async (finish: () => void) => {
    const { id } = await dsh.summon('A1')
    finish()
    const { run } = (await dsh.shown()).activity
    assert.equal('id' in run && run.id, id)
    return Object.fromEntries(Object.entries(run).filter(([key]) => key !== 'id'))
  }
  const failure = (message: string) => () => dsh.endTurn({ kind: 'error', error: { message, code: 'UNKNOWN' } })
  assert.deepEqual(await end(() => dsh.endTurn({ kind: 'completed' })), { kind: 'failed', code: 'unfinished' })
  assert.deepEqual(await end(() => dsh.endTurn({ kind: 'max-tokens' })), { kind: 'failed', code: 'max-tokens' })
  assert.deepEqual(await end(failure('overloaded')), { kind: 'failed', code: 'error', message: 'overloaded' })
  assert.deepEqual(await end(() => dsh.endTurn({ kind: 'aborted', reason: { kind: 'user' } })), { kind: 'stopped' })
  assert.deepEqual(await end(() => dsh.dispose()), { kind: 'failed', code: 'session-closed' })

  // DSH knows an error of ours only by its message.
  const { message } = await dsh.summon('A1').then(() => Array.fromAsync(dsh.stream({}, { type: 'finish', reason: { kind: 'stop' } }))).catch((error) => error)
  dsh.endTurn({ kind: 'aborted', reason: { kind: 'user' } })
  assert.deepEqual(await end(failure(message)), { kind: 'failed', code: 'no-tool-calls' })

  assert.deepEqual(await end(() => {
    dsh.remote.stop('session', signal)
    assert.throws(() => dsh.stream({}), { code: 'no-active-response' })
    dsh.endTurn({ kind: 'aborted', reason: { kind: 'hook' } })
  }), { kind: 'stopped' })
  assert.deepEqual(dsh.cancelled, [[{ kind: 'user' }, { keepInbox: true }]])

  await dsh.summon('A1')
  await dsh.unload()
  assert.deepEqual(dsh.cancelled[1], [{ kind: 'hook', reason: 'Resonance mode unloaded' }, { keepInbox: true }])
  await assert.rejects(dsh.remote.mutate('session', { kind: 'moveMaterial', materialId: randomUUID(), x: 0, y: 0 }, signal), { name: 'AbortError' })
})

test('only the request of a response reaches a model, without the text that it writes beside its tools', async (t) => {
  const dsh = open(t)
  await dsh.send(text('Is this so?'))
  await dsh.summon('A1')
  for (const other of [{ signal: new AbortController().signal }, { purpose: 'title' }]) {
    assert.throws(() => dsh.stream(other), { code: 'no-active-response' })
  }
  const call = { type: 'tool-call', id: 'call', name: 'finish_response', arguments: '{}' }
  const kept = [
    { type: 'block-start', index: 7, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 7, text: 'a thought' },
    { type: 'block-end', index: 11, block: call },
    { type: 'usage', usage: {} },
  ]
  const said = [
    { type: 'block-start', index: 3, blockType: 'text' }, { type: 'text-delta', index: 3, text: 'aloud' },
    { type: 'block-end', index: 3, block: { type: 'text', text: 'aloud' } },
  ]
  const finish = { type: 'finish', reason: { kind: 'tool-calls' }, requestId: 'r' }
  const through = (...chunks: object[]) => Array.fromAsync(toolOnly(from(chunks) as never))
  assert.deepEqual(
    await Array.fromAsync(dsh.stream({}, ...said, ...kept, { ...finish, replayState: { response: 'r', blocks: ['said', 'thought', 'called'] } })),
    [...kept, { ...finish, replayState: { response: 'r', blocks: ['thought', 'called'] } }],
  )
  // Replay data that does not match the blocks cannot lose the right one.
  assert.deepEqual((await through(...said, ...kept, { ...finish, replayState: { response: 'r', blocks: ['said'] } })).at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  assert.deepEqual((await through(...kept, { ...finish, replayState: { response: 'r', blocks: ['other'] } })).at(-1), { ...finish, replayState: { response: 'r', blocks: ['other'] } })
  for (const kind of ['stop', 'tool-calls']) await assert.rejects(through(...said, { type: 'finish', reason: { kind } }), { code: 'no-tool-calls' })
  assert.deepEqual(await through({ type: 'finish', reason: { kind: 'max-tokens' } }), [{ type: 'finish', reason: { kind: 'max-tokens' } }])
})

test('a failed import leaves no partial originals and preserves a prior copy', async (t) => {
  const dsh = open(t)
  const prior = dsh.attach('first.md', 'first')
  await dsh.send(prior)
  const before = dsh.record()
  const path = join(dsh.root, 'attachments')
  const original = readdirSync(path)
  const bad = dsh.attach('last.pdf', 'last')
  dsh.stored.set(bad.attachment.attachmentId, bytes('oops'))
  await dsh.send(prior, dsh.attach('new.md', 'new'), bad)
  assert.equal((await dsh.shown()).inputError?.code, 'material-source-missing')
  assert.deepEqual(dsh.record(), before)
  assert.deepEqual(readdirSync(path), original)
  assert.equal(dsh.inbox.nextTurn.length, 1)
  dsh.stored.set(bad.attachment.attachmentId, bytes('last'))
  await dsh.remote.mutate('session', { kind: 'retryInput' }, signal)
  assert.equal(readdirSync(path).length, 3)
  assert.equal(dsh.record().materials.length, 4)
})

test('a linked attachments directory cannot redirect writes outside the workspace', async (t) => {
  const dsh = open(t)
  await dsh.send(text('Keep this'))
  const elsewhere = folder()
  symlinkSync(elsewhere, join(dsh.root, 'attachments'), 'junction')
  await dsh.send(dsh.attach('notes.txt', 'private'))
  assert.deepEqual(readdirSync(elsewhere), [])
  assert.equal(dsh.record().materials.length, 0)
  assert.equal(dsh.inbox.nextTurn.length, 1)
})

test('opening an old canvas brings in available originals and keeps a missing one replaceable', async (t) => {
  const dsh = open(t)
  const notes = dsh.attach('notes.md', '# Notes')
  const picture = dsh.attachImage()
  const missing = dsh.attach('lost.txt', 'lost')
  await dsh.send(notes, missing, picture, text('Keep this note'))
  // A canvas of the previous version has the same record, but its originals live only in DSH.
  const before = dsh.record()
  const originals = join(dsh.root, 'attachments')
  rmSync(originals, { force: true, recursive: true })
  await dsh.unload()
  const old = open(t, { cwd: dsh.cwd })
  for (const [key, data] of dsh.stored) if (key !== missing.attachment.attachmentId) old.stored.set(key, data)
  assert.deepEqual((await old.shown()).materials.map(({ backupState }) => backupState), [undefined, 'missing', undefined])
  assert.deepEqual(old.record(), before)
  assert.equal(readdirSync(originals).length, 2)
  assert.equal(old.stored.size, 2)
  const [paper, lost, image] = before.materials
  const read = async ({ id }: any) => Buffer.from((await old.remote.readMaterial('session', id, signal)).bytes)
  const mutate = (operation: object) => old.remote.mutate('session', operation, signal)
  old.stored.clear()
  await assert.rejects(mutate({ kind: 'removeWorkspaceBackup' }))
  assert.equal((await read(paper)).toString(), '# Notes')
  assert.deepEqual(await read(image), Buffer.from(PNG))
  await assert.rejects(read(lost), { code: 'material-source-missing' })
  await mutate({ kind: 'moveMaterial', materialId: lost.id, x: 42, y: 84 })
  const replace = { kind: 'replaceMaterial', materialId: lost.id, receiptId: 'receipt' }
  await assert.rejects(mutate(replace), { code: 'staged-upload-missing' })
  old.uploads.set('receipt', old.attach('lost.txt', 'lost'))
  await mutate(replace)
  old.stored.clear()
  assert.equal((await read(lost)).toString(), 'lost')
  assert.equal(old.record().materials[1].code, 'M2')
  assert.equal(old.record().materials[1].layout.x, 42)
  assert.deepEqual(old.record().annotations, before.annotations)
  await assert.rejects(mutate(replace), { code: 'staged-upload-missing' }, 'an upload is used once')
})

test('a page of a PDF is read by the worker beside the plugin, and the canvas gets PDF.js from it', async (t) => {
  const content = 'BT /F1 18 Tf 72 720 Td (Read by a worker) Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ].map((body, index) => `${index + 1} 0 obj\n${body}\nendobj\n`)
  const offsets = objects.map((_, index) => String(9 + objects.slice(0, index).join('').length).padStart(10, '0'))
  const file = `%PDF-1.4\n${objects.join('')}xref\n0 6\n0000000000 65535 f \n${offsets.map((offset) => `${offset} 00000 n \n`).join('')}`
  const dsh = open(t)
  await dsh.send(dsh.attach('paper.pdf', `${file}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${file.indexOf('xref')}\n%%EOF\n`), text('What does it say?'))
  dsh.stored.clear()
  await dsh.summon('A1')
  assert.match((await dsh.call('read_material', { materialId: 'M1' })).answer.text, /Read by a worker/)
  assert.ok((await dsh.remote.readPdfAsset('session', 'worker', 'pdf.worker.min.mjs', signal)).bytes.byteLength > 100_000)
})

test('only the owner reaches a canvas, in a workspace and in a session of the preset', async (t) => {
  const calls = (remote: any) => [
    () => remote.watch('session', signal)[Symbol.asyncIterator]().next(),
    () => remote.mutate('session', { kind: 'removeWorkspaceBackup' }, signal),
    () => remote.readMaterial('session', randomUUID(), signal),
    () => remote.readPdfAsset('session', 'display', 'pdf.mjs', signal),
    () => remote.summon('session', ['A1'], signal),
  ]
  // Marked like this, an error takes its code through DSH to the canvas, which has a sentence for it.
  const refused = async (dsh: ReturnType<typeof open>, code: string, all = calls(dsh.remote)) => {
    for (const call of all) await assert.rejects(async () => call(), { isDSHRemoteError: true, code, details: {} })
  }
  const guest = open(t)
  guest.ctx.invocation = { peer: { principal: { kind: 'client' } } }
  await refused(guest, 'owner-only', [...calls(guest.remote), () => guest.remote.stop('session', signal)])
  await refused(open(t, { preset: 'standard' }), 'wrong-session')

  const homeless = open(t, { cwd: null })
  await refused(homeless, 'workspace-required')
  const message = sent(text('nowhere to go'))
  await homeless.preStep([message])
  assert.deepEqual(homeless.inbox.nextTurn, [message])
  Object.assign(homeless.session.header, { cwd: folder() })
  assert.deepEqual((await homeless.shown()).inputError, { code: 'workspace-required' })

  // What the sentence has a place for comes along.
  homeless.ctx.sessionQuery.observeSession = async () => { throw new WorkbenchError('too-many-files', { max: 8 }) }
  await assert.rejects(homeless.remote.summon('session', ['A1'], signal), { isDSHRemoteError: true, code: 'too-many-files', details: { max: 8 } })
  // Of any other error, DSH passes on the message alone.
  homeless.ctx.sessionQuery.observeSession = async () => { throw new Error('unknown session') }
  for (const call of calls(homeless.remote)) {
    await assert.rejects(async () => call(), (error: any) => error.message === 'unknown session' && !('isDSHRemoteError' in error))
  }
})

test('the client can ask for changes of the canvas, for a retry, and for an upload', () => {
  const { parameters } = descriptors.find(({ method }) => method === 'mutate')!
  const schema = (parameters.find(({ name }) => name === 'operation')!.codec as any).create()
  const materialId = randomUUID()
  for (const [operation, accepted] of [
    [{ kind: 'moveMaterial', materialId, x: 1, y: 2 }, true], [{ kind: 'moveMaterial', materialId, x: Infinity, y: 2 }, false],
    [{ kind: 'retryInput' }, true], [{ kind: 'retryInput', materialId }, false],
    [{ kind: 'replaceMaterial', materialId, receiptId: 'receipt' }, true], [{ kind: 'replaceMaterial', materialId, receiptId: '' }, false],
    [{ kind: 'somethingElse' }, false],
  ] as const) assert.equal(schema.safeParse(operation).success, accepted, JSON.stringify(operation))
})

test('the bundle adds one row to DSH, and the preset goes with the plugin', async () => {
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
  apply(normal.ctx)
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
  apply(earlyDispose.ctx)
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
    apply(failing.ctx)
    for (const dispose of [...failing.cleanups].reverse()) await dispose()
    assert.equal(warnings.length, 1)
  } finally {
    console.warn = origWarn
  }
})
