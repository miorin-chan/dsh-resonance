import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import * as React from 'react'
import {
  assertEightLocaleParity,
  createTestContext,
  installDomEnvironment,
  loadClientBundle,
} from '@miorin/dsh-plugin-test-kit'

const clientUrl = new URL('../client.js', import.meta.url)

const stubButton = ({ variant, size, icon, className, children, type, ...rest }: any) => (
  React.createElement(
    'button',
    { ...rest, type: type ?? 'button', 'data-variant': variant, 'data-size': size, 'data-resonance-primitive': 'Button', className },
    icon,
    children,
  )
)
const stubTooltip = ({ children, portal }: any) => (
  React.createElement('span', { 'data-resonance-primitive': 'Tooltip', 'data-portal': portal }, children)
)
const stubMarkdownText = ({ text, omitHtml }: any) => (
  React.createElement('div', { 'data-resonance-primitive': 'MarkdownText', 'data-omit-html': omitHtml }, text)
)

const bundle = loadClientBundle(clientUrl, {
  expectedId: '@miorin/dsh-resonance',
  allowExternal: ['zod'],
  primitiveOverrides: {
    Button: stubButton,
    Tooltip: stubTooltip,
    MarkdownText: stubMarkdownText,
    fileSizeText: (bytes: number) => `${bytes} B`,
  },
})

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function createResonanceTestContext(options?: Parameters<typeof createTestContext>[0]) {
  const ctx = createTestContext(options)
  const origEffect = ctx.effect
  const pendingEffects: Promise<unknown>[] = []
  // Real Cordis awaits Promise disposers returned by ctx.effect (e.g. remote.$mount).
  ctx.effect = (install, label) => origEffect(() => {
    const result = install()
    if (result !== null && typeof result === 'object' && typeof (result as PromiseLike<unknown>).then === 'function') {
      const settled = Promise.resolve(result)
      pendingEffects.push(settled)
      return async () => {
        const dispose = await settled
        if (typeof dispose === 'function') await dispose()
      }
    }
    return result
  }, label)
  return { ctx, pendingEffects }
}

function createSampleWatchStream(signal: AbortSignal) {
  return Object.assign(
    (async function* () {
      yield {
        kind: 'snapshot',
        snapshot: {
          materials: [{
            id: 'mat-1',
            code: 'M1',
            name: 'notes.md',
            format: 'markdown',
            mediaType: 'text/markdown',
            bytes: 7,
            presentation: 'expanded',
            articleAnnotationId: null,
            layout: { x: 400, y: 0, width: 600, height: 400, pinned: true },
          }],
          annotations: [{
            id: 'ann-1',
            code: 'A1',
            author: 'model',
            text: 'Annotated note',
            replyTo: [],
            anchor: null,
            revision: 1,
            pendingDeletion: false,
            createdAt: 1,
            updatedAt: 1,
            layout: { x: 0, y: 0, pinned: true },
          }],
          activity: {
            run: { kind: 'idle' },
            reasoning: '',
            focus: null,
            steps: [],
            turnCreatedIds: [],
            turnUpdatedIds: [],
          },
          inputError: { code: 'workbench-unavailable' },
        },
      }
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => resolve(), { once: true })
      })
    })(),
    { dispose() {} },
  )
}

/** Ends as a stream of DSH does when the Host refuses it. */
const refusedWatchStream = () => Object.assign(
  (async function* () { throw Object.assign(new Error('for the log'), { isDSHRemoteError: true, code: 'wrong-session', details: {} }) })(),
  { dispose() {} },
)

test('the Resonance tab shows in sessions of its preset, and brings the canvas when it is opened', async (t) => {
  const clientPath = resolve(import.meta.dirname, '../client.js')
  const panelPath = resolve(import.meta.dirname, '../client.panel.js')
  const clientSize = statSync(clientPath).size
  assert.ok(clientSize < 48 * 1024, `client.js should hold only the entry (<48 KiB), got ${clientSize} bytes`)
  const panelSize = statSync(panelPath).size
  assert.ok(panelSize < 768 * 1024, `client.panel.js should stay lean (<768 KiB), got ${panelSize} bytes`)

  // The minified bundle does not keep the paths of its modules, but its source map does.
  const { sources } = JSON.parse(readFileSync(`${panelPath}.map`, 'utf8')) as { sources: string[] }
  assert.deepEqual(sources.filter((path) => /\/(pdfjs-dist|unpdf)\//.test(path)), [], 'PDF.js comes from the Host when a PDF is opened')
  assert.equal(readFileSync(panelPath, 'utf8').split('Resize reader').length - 1, 1, 'every text is there once')

  assert.deepEqual(bundle.plugin.inject, ['locale', 'slots', 'remote', 'fileUpload'])

  const dom = installDomEnvironment({ fromUrl: import.meta.url })
  t.after(() => dom.restore())
  // jsdom has no sheets that a script can hand to a page.
  const sheets: { text?: string }[] = []
  Object.defineProperty(dom.document, 'adoptedStyleSheets', { value: sheets, writable: true })
  Object.assign(dom.document.defaultView!.CSSStyleSheet.prototype, { replaceSync(this: { text?: string }, text: string) { this.text = text } })

  let remoteMounted = false
  let binary: any
  const asked: unknown[] = []
  let answer: object = { ok: true }
  const { ctx, pendingEffects } = createResonanceTestContext({
    activeLocale: 'zh',
    services: {
      remote: {
        async $mount({ descriptors }: { descriptors: readonly { method: string, result: object }[] }) {
          assert.deepEqual(
            descriptors.map((descriptor) => descriptor.method),
            ['watch', 'mutate', 'readMaterial', 'readPdfAsset', 'summon', 'stop'],
          )
          binary = descriptors.find(({ method }) => method === 'readMaterial')!.result
          remoteMounted = true
          return async () => { remoteMounted = false }
        },
      },
      'remote.resonanceWorkbench': {
        watch: (sessionId: string, signal: AbortSignal) => sessionId === 'elsewhere' ? refusedWatchStream() : createSampleWatchStream(signal),
        async mutate(_sessionId: string, operation: object) { asked.push(operation); return answer },
        // DSH carries bytes beside the JSON of an answer, and a page gets them as a `Blob`.
        async readMaterial() {
          const parts: Uint8Array<ArrayBuffer>[] = []
          const json = binary.encode({ bytes: new TextEncoder().encode('# Notes') }, (part: Uint8Array<ArrayBuffer>) => { parts.push(part); return null })
          return { ok: true, value: binary.decode({ ...json, bytes: new Blob(parts) }) }
        },
        async summon(_sessionId: string, selection: readonly string[]) { asked.push(selection); return answer },
      },
    },
  })
  const roots = bundle.createRootManager()
  t.after(async () => {
    await roots.unmountAllAsync()
    await ctx.dispose()
  })

  bundle.plugin.apply(ctx)
  await Promise.all(pendingEffects)
  assert.equal(ctx.slots.has('conversation.session.header.utilities'), true)
  assert.equal(ctx.slots.has('conversation.view'), false)

  const gateEntry = ctx.slots.require('conversation.session.header.utilities')
  const props = {
    sessionId: 'test-session',
    useSession: (select: (s: any) => unknown) => select({ subagent: null, removed: false }),
    useProjection: () => 'resonance',
    useRemoteAccess: () => true,
    t: (key: string) => key,
  }

  // Non-Resonance preset keeps conversation.view unregistered
  const standardGate = roots.mountSlot(gateEntry, { ownerProps: { ...props, useProjection: () => 'standard' } })
  await tick()
  assert.equal(ctx.slots.has('conversation.view'), false)
  standardGate.unmount()

  // Active Resonance session registers conversation.view right after chat (order: 5)
  const gateSessionA = roots.mountSlot(gateEntry, { ownerProps: props })
  await tick()
  assert.equal(ctx.slots.has('conversation.view'), true)
  const viewEntry = ctx.slots.require('conversation.view')
  const viewVersionAfterA = ctx.slots.getVersion('conversation.view')
  const viewLabel = viewEntry.options.label as () => string
  assert.equal(viewEntry.options.id, 'resonance')
  assert.equal(viewEntry.options.order, 5)
  assert.equal(viewEntry.options.locale, 'dsh-resonance.panel')
  assert.equal(viewLabel(), '共鸣')
  await roots.act(async () => {
    ctx.locale.setLocale('en')
  })
  assert.equal(viewLabel(), 'Resonance')

  const { t: _unusedT, ...workbenchProps } = props
  const blockedViews = [
    roots.mountSlot(viewEntry, { locale: ctx.locale, ownerProps: { ...workbenchProps, useProjection: () => 'standard' } }),
    roots.mountSlot(viewEntry, { locale: ctx.locale, ownerProps: { ...workbenchProps, useRemoteAccess: () => false } }),
    roots.mountSlot(viewEntry, { locale: ctx.locale, ownerProps: { ...workbenchProps, useSession: (select: any) => select({ subagent: {} }) } }),
  ]
  for (const blocked of blockedViews) {
    assert.equal(blocked.container.innerHTML, '')
    blocked.unmount()
  }

  assert.deepEqual(bundle.loadedChunks, [], 'The workbench must load only when a Session shows it')
  const workbench = await roots.mountSlotAsync(viewEntry, { locale: ctx.locale, ownerProps: workbenchProps })
  await roots.act(async () => { await tick() })
  assert.deepEqual(bundle.loadedChunks, ['client.panel.js'])
  const canvas = workbench.container.querySelector<HTMLElement>('.resonance-canvas')!
  assert.ok(canvas.querySelector('[data-resonance-primitive="Button"]'))
  assert.ok(canvas.querySelector('[data-resonance-primitive="Tooltip"][data-portal="true"]'), 'the canvas would cut a tooltip off')
  assert.ok(canvas.querySelector('[data-resonance-primitive="MarkdownText"][data-omit-html="true"]'), 'a note must not bring HTML')
  assert.equal(canvas.querySelector('.rc-reader-frame [data-resonance-primitive="MarkdownText"]')?.textContent, '# Notes')
  const style = canvas.getAttribute('style')!
  assert.match(style, /--resonance-background: var\(--dsw-alias-bg-base\);/)
  assert.match(style, /--resonance-inset-bottom: var\(--dsh-composer-height, 0px\);/)
  // What DSH asks of a view that goes on under its input box.
  assert.match(style, /z-index: 1; flex: 1 1 0px; block-size: auto; min-height: 0; margin-block: 1px calc\(-1 \* var\(--dsh-composer-height, 152px\)\); overflow: hidden;/)
  assert.deepEqual([sheets.length, dom.document.adoptedStyleSheets.length], [0, 1])

  // What the input box of DSH could not save is tried again there.
  const press = (label: string) => roots.act(async () => {
    [...canvas.querySelectorAll('button')].find((button) => (button.ariaLabel ?? button.textContent) === label)!.click()
    await tick()
  })
  await press('Retry')
  await press('Summon model')
  assert.deepEqual(asked, [{ kind: 'retryInput' }, ['ann-1']])

  // The Host refuses with a code, and people read the sentence for it. DSH hands a refusal over as an answer.
  for (const [label, max] of [['Retry', 8], ['Summon model', 9]] as const) {
    answer = { ok: false, error: Object.assign(new Error('for the log'), { isDSHRemoteError: true, code: 'too-many-files', details: { max } }) }
    await press(label)
    assert.match(canvas.textContent!, new RegExp(`at most ${max} attachments`))
  }
  workbench.unmount()

  // Only a stream throws it.
  const elsewhere = await roots.mountSlotAsync(viewEntry, { locale: ctx.locale, ownerProps: { ...workbenchProps, sessionId: 'elsewhere' } })
  await roots.act(async () => { await tick() })
  assert.match(elsewhere.container.textContent!, /Open a session with the Resonance preset\./)
  elsewhere.unmount()

  // Switching directly to another Resonance session keeps conversation.view mounted without flicker
  const gateSessionB = roots.mountSlot(gateEntry, { ownerProps: { ...props, sessionId: 'test-session-2' } })
  gateSessionA.unmount()
  await tick()
  assert.equal(ctx.slots.get('conversation.view'), viewEntry)
  assert.equal(ctx.slots.getVersion('conversation.view'), viewVersionAfterA)

  // Leaving Resonance sessions unregisters conversation.view
  gateSessionB.unmount()
  await tick()
  assert.equal(ctx.slots.has('conversation.view'), false)
  assert.equal(ctx.slots.getVersion('conversation.view'), viewVersionAfterA + 1)

  for (const namespace of ['dsh-resonance', 'dsh-resonance.panel']) assertEightLocaleParity(ctx.locale.getNamespace(namespace)!)

  assert.equal(remoteMounted, true)
  await roots.unmountAllAsync()
  await ctx.dispose()
  ctx.assertClean()
  assert.equal(remoteMounted, false)
  assert.equal(dom.document.adoptedStyleSheets.length, 0, 'the styles go with the plugin')
})
