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
import { LABELS } from '@miorin/resonance/core'

const clientUrl = new URL('../client.js', import.meta.url)

const stubButton = ({ variant, size, icon, className, children, type, ...rest }: any) => (
  React.createElement(
    'button',
    { ...rest, type: type ?? 'button', 'data-variant': variant, 'data-size': size, 'data-resonance-primitive': 'Button', className },
    icon,
    children,
  )
)
const stubTooltip = ({ children }: any) => (
  React.createElement('span', { 'data-resonance-primitive': 'Tooltip' }, children)
)
const stubMarkdownText = ({ text }: any) => (
  React.createElement('div', { 'data-resonance-primitive': 'MarkdownText' }, text)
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
          inputError: { code: 'workbench-unavailable', message: 'test banner' },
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

test('mounts Resonance tab in conversation.view only after leaving blank new session and injects DSH primitives', async (t) => {
  const clientPath = resolve(import.meta.dirname, '../client.js')
  const panelPath = resolve(import.meta.dirname, '../client.panel.js')
  const clientSize = statSync(clientPath).size
  assert.ok(clientSize < 48 * 1024, `client.js should hold only the entry (<48 KiB), got ${clientSize} bytes`)
  const panelSize = statSync(panelPath).size
  assert.ok(panelSize < 768 * 1024, `client.panel.js should stay lean (<768 KiB), got ${panelSize} bytes`)

  const panelSource = readFileSync(panelPath, 'utf8')
  // The minified bundle keeps neither module paths nor local names; its source map keeps both.
  const { sources, sourcesContent } = JSON.parse(readFileSync(`${panelPath}.map`, 'utf8')) as { sources: string[], sourcesContent: string[] }
  assert.deepEqual(sources.filter(path => /\/(pdfjs-dist|unpdf)\//.test(path)), [], 'PDF.js runtime must not be bundled in client.panel.js')
  assert.equal(panelSource.includes('data-reader-scroll'), false, 'Readers must be fully unrolled without internal scroll containers')
  assert.equal(panelSource.includes('rc-collapse-popover'), false, 'Collapsing a paper must be immediate without an excerpt popover')
  assert.ok(panelSource.includes('rc-reader-toolbar'), 'Contextual floating reader toolbar must be present')
  assert.equal(
    /onToolbarState:\s*\(\w+\)\s*=>\s*onToolbarState\(/.test(sourcesContent.join('\n')),
    false,
    'Sub-viewers must receive a memoized onToolbarState callback to avoid effect loops',
  )
  assert.ok(panelSource.includes('grid-template-columns: minmax(0, 1fr)'), 'Grid cards must constrain column width to prevent long-title overflow')
  assert.ok(panelSource.includes('rc-hud-bar'), 'Top HUD must use responsive flex bar layout')
  assert.equal(panelSource.includes('calc(100% - 320px)'), false, 'Fixed 320px HUD cap must not return')
  for (const leaked of ['Resize reader', 'Listing materials', 'Writing annotation', 'Thinking…']) {
    const occurrences = panelSource.split(leaked).length - 1
    assert.ok(occurrences <= 1, `Unexpected extra occurrence of "${leaked}" in client.panel.js (${occurrences})`)
  }

  assert.deepEqual(bundle.plugin.inject, ['locale', 'slots', 'remote', 'fileUpload'])

  const dom = installDomEnvironment({ fromUrl: import.meta.url })
  t.after(() => dom.restore())

  let remoteMounted = false
  let binary: any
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
        watch: (_sessionId: string, signal: AbortSignal) => createSampleWatchStream(signal),
        // DSH carries bytes beside the JSON of an answer, and a page gets them as a `Blob`.
        async readMaterial() {
          const parts: Uint8Array<ArrayBuffer>[] = []
          const json = binary.encode({ bytes: new TextEncoder().encode('# Notes') }, (part: Uint8Array<ArrayBuffer>) => { parts.push(part); return null })
          return { ok: true, value: binary.decode({ ...json, bytes: new Blob(parts) }) }
        },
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
  assert.ok(workbench.container.querySelector('[data-resonance-primitive="Button"]'), 'Injected Button primitive should render')
  assert.ok(workbench.container.querySelector('[data-resonance-primitive="MarkdownText"]'), 'Injected MarkdownText primitive should render')
  assert.ok(workbench.container.querySelector('[data-resonance-primitive="Tooltip"]'), 'Injected Tooltip primitive should render')
  assert.equal(workbench.container.querySelector('.rc-reader-frame [data-resonance-primitive="MarkdownText"]')?.textContent, '# Notes')
  workbench.unmount()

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

  // The tab title shows before the workbench brings the package's dictionaries, so the entry repeats it.
  assert.deepEqual(
    ctx.locale.getNamespace('dsh-resonance'),
    Object.fromEntries(Object.entries(LABELS).map(([locale, { tab }]) => [locale, { tab }])),
  )
  assertEightLocaleParity(ctx.locale.getNamespace('dsh-resonance.panel')!)

  const canvasStyles = () => dom.document.head.querySelectorAll('style[data-dsh-resonance-styles]').length
  assert.equal(canvasStyles(), 1)
  assert.equal(remoteMounted, true)
  await roots.unmountAllAsync()
  await ctx.dispose()
  ctx.assertClean()
  assert.equal(remoteMounted, false)
  assert.equal(canvasStyles(), 0, 'Stopping the plugin must remove the canvas stylesheet')
})
