import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import * as zod from 'zod'

let activeEffectSink: (() => void)[] | null = null

const stubPrimitive = (name: string) => Object.assign((props: unknown) => ({ type: name, props }), { displayName: name })
const stubDshPrimitives = {
  Button: stubPrimitive('Button'),
  Tooltip: stubPrimitive('Tooltip'),
  MarkdownText: stubPrimitive('MarkdownText'),
  ImageLightbox: stubPrimitive('ImageLightbox'),
  FileTypeIcon: stubPrimitive('FileTypeIcon'),
  fileSizeText: (bytes: number) => `${bytes} B`,
  StateDot: stubPrimitive('StateDot'),
  TextShimmer: stubPrimitive('TextShimmer'),
  IconBranchOutlineRegular: stubPrimitive('IconBranchOutlineRegular'),
  IconCheckOutlineRegular: stubPrimitive('IconCheckOutlineRegular'),
  IconChevronDownOutlineRegular: stubPrimitive('IconChevronDownOutlineRegular'),
  IconChevronUpOutlineRegular: stubPrimitive('IconChevronUpOutlineRegular'),
  IconCloseOutlineRegular: stubPrimitive('IconCloseOutlineRegular'),
  IconDeliverDocRegular: stubPrimitive('IconDeliverDocRegular'),
  IconDownloadOutlineRegular: stubPrimitive('IconDownloadOutlineRegular'),
  IconDragHandleOutlineRegular: stubPrimitive('IconDragHandleOutlineRegular'),
  IconEditOutlineRegular: stubPrimitive('IconEditOutlineRegular'),
  IconFlatListOutlineRegular: stubPrimitive('IconFlatListOutlineRegular'),
  IconFullscreenOutlineRegular: stubPrimitive('IconFullscreenOutlineRegular'),
  IconGoalOutlineRegular: stubPrimitive('IconGoalOutlineRegular'),
  IconLayersOutlineRegular: stubPrimitive('IconLayersOutlineRegular'),
  IconListPenOutlineRegular: stubPrimitive('IconListPenOutlineRegular'),
  IconSearchOutlineRegular: stubPrimitive('IconSearchOutlineRegular'),
  IconSparkleRegular: stubPrimitive('IconSparkleRegular'),
  IconStopFillRegular: stubPrimitive('IconStopFillRegular'),
  IconThinkOutlineRegular: stubPrimitive('IconThinkOutlineRegular'),
  IconTrashOutlineRegular: stubPrimitive('IconTrashOutlineRegular'),
}

let moduleEntry: any
const previousWindow = (globalThis as any).window
;(globalThis as any).window = { __ModuleLoader__: { load(entry: unknown) { moduleEntry = entry } } }
try {
  await import('../client.js' as string)
} finally {
  if (previousWindow === undefined) delete (globalThis as any).window
  else (globalThis as any).window = previousWindow
}

assert.equal(moduleEntry.id, '@miorin/dsh-resonance')
const plugin = moduleEntry.factory((id: string) => {
  if (id === 'zod') return zod
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return stubDshPrimitives
  if (id === 'react') {
    return {
      cloneElement: (el: any, extra: any) => ({ ...el, props: { ...(el?.props ?? {}), ...extra } }),
      createContext: <T,>(defaultValue: T) => ({ Provider: 'Provider', _currentValue: defaultValue }),
      memo: <T,>(fn: T): T => fn,
      startTransition: (fn: () => void) => fn(),
      useCallback: <T,>(fn: T): T => fn,
      useContext: <T,>(ctx: { _currentValue: T }): T => ctx._currentValue,
      useEffect: () => {},
      useLayoutEffect(fn: () => void | (() => void)) {
        const cleanup = fn()
        if (typeof cleanup === 'function' && activeEffectSink) activeEffectSink.push(cleanup)
      },
      useMemo<T>(fn: () => T): T { return fn() },
      useRef: <T,>(init: T) => ({ current: init }),
      useState: <T,>(init: T | (() => T)) => [typeof init === 'function' ? (init as () => T)() : init, () => {}],
      useSyncExternalStore: <T,>(_sub: unknown, getSnapshot: () => T): T => getSnapshot(),
    }
  }
  if (id === 'react/jsx-runtime') {
    const create = (type: unknown, props: unknown) => ({ type, props })
    return { jsx: create, jsxs: create, Fragment: 'Fragment' }
  }
  return {}
})

function mount(component: (props: any) => any, props: any) {
  const cleanups: (() => void)[] = []
  activeEffectSink = cleanups
  try {
    component(props)
  } finally {
    activeEffectSink = null
  }
  return () => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function placeholdersOf(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort()
}

function makeTranslator(dict: Record<string, string>) {
  return (key: string, vars?: Record<string, string | number>) => {
    const template = dict[key] ?? key
    if (!vars) return template
    return template.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match))
  }
}

test('mounts Resonance tab in conversation.view only after leaving blank new session and injects DSH primitives', async () => {
  const clientPath = resolve(import.meta.dirname, '../client.js')
  const clientSize = statSync(clientPath).size
  assert.ok(clientSize < 768 * 1024, `client.js should stay lean (<768 KiB), got ${clientSize} bytes`)

  const clientSource = readFileSync(clientPath, 'utf8')
  assert.equal(clientSource.includes('GlobalWorkerOptions'), false, 'PDF.js runtime must not be bundled in client.js')
  assert.equal(clientSource.includes('pdfjsVersion'), false, 'PDF.js runtime must not be bundled in client.js')
  assert.equal(clientSource.includes('data-reader-scroll'), false, 'Readers must be fully unrolled without internal scroll containers')
  assert.equal(clientSource.includes('rc-collapse-popover'), false, 'Collapsing a paper must be immediate without an excerpt popover')
  assert.ok(clientSource.includes('rc-reader-toolbar'), 'Contextual floating reader toolbar must be present')
  assert.equal(
    /onToolbarState:\s*\(\w+\)\s*=>\s*onToolbarState\(/.test(clientSource),
    false,
    'Sub-viewers must receive a memoized onToolbarState callback to avoid effect loops',
  )
  assert.ok(clientSource.includes('grid-template-columns: minmax(0, 1fr)'), 'Grid cards must constrain column width to prevent long-title overflow')
  assert.ok(clientSource.includes('rc-hud-bar'), 'Top HUD must use responsive flex bar layout')
  assert.equal(clientSource.includes('calc(100% - 320px)'), false, 'Fixed 320px HUD cap must not return')
  for (const leaked of ['Resize reader', 'Listing materials', 'Writing annotation', 'Thinking…']) {
    const occurrences = clientSource.split(leaked).length - 1
    assert.ok(occurrences <= 1, `Unexpected extra occurrence of "${leaked}" in client.js (${occurrences})`)
  }

  assert.deepEqual(plugin.inject, ['locale', 'slots', 'remote', 'fileUpload'])

  const registrations = new Map<string, any>()
  const components = new Map<string, (...args: any[]) => any>()
  const labels = new Map<string, any>()
  const effects: Promise<any>[] = []
  let activeLocale: 'zh' | 'en' = 'zh'
  let remoteMounted = false
  let viewUnregisterCount = 0

  const ctx = {
    effect(install: () => unknown) {
      effects.push(Promise.resolve(install()))
    },
    locale: {
      register(namespace: string, dictionaries: unknown) {
        labels.set(namespace, dictionaries)
        return () => { labels.delete(namespace) }
      },
      bind(namespace: string) {
        return (key: string, vars?: Record<string, string | number>) => {
          const dict = labels.get(namespace)?.[activeLocale] ?? {}
          return makeTranslator(dict)(key, vars)
        }
      },
    },
    remote: {
      async $mount({ descriptors }: { descriptors: readonly { method: string }[] }) {
        assert.deepEqual(
          descriptors.map((descriptor) => descriptor.method),
          ['watch', 'mutate', 'readMaterial', 'readPdfAsset', 'summon', 'stop'],
        )
        remoteMounted = true
        return async () => { remoteMounted = false }
      },
    },
    slots: {
      inject(_slot: string, register: () => unknown) {
        const dispose = register()
        ctx.effect(() => dispose)
        return dispose
      },
      register(options: { name: string }, component: (...args: any[]) => any) {
        assert.equal(typeof component, 'function')
        registrations.set(options.name, options)
        components.set(options.name, component)
        let active = true
        return () => {
          if (!active) return
          active = false
          if (options.name === 'conversation.view') viewUnregisterCount++
          if (components.get(options.name) === component) {
            registrations.delete(options.name)
            components.delete(options.name)
          }
        }
      },
    },
  }

  plugin.apply(ctx)
  const disposers = await Promise.all(effects)
  assert.deepEqual([...registrations.keys()], ['conversation.session.header.utilities'])

  const renderGate = components.get('conversation.session.header.utilities')!
  const props = {
    sessionId: 'test-session',
    useSession: (select: (s: any) => unknown) => select({ subagent: null, removed: false }),
    useProjection: () => 'resonance',
    useRemoteAccess: () => true,
    t: (key: string) => key,
  }

  // Non-Resonance preset keeps conversation.view unregistered
  const unmountStandard = mount(renderGate, { ...props, useProjection: () => 'standard' })
  await tick()
  assert.equal(registrations.has('conversation.view'), false)
  unmountStandard()

  // Active Resonance session registers conversation.view right after chat (order: 5)
  const unmountSessionA = mount(renderGate, props)
  await tick()
  assert.equal(registrations.has('conversation.view'), true)
  const viewOptions = registrations.get('conversation.view')
  assert.equal(viewOptions.id, 'resonance')
  assert.equal(viewOptions.order, 5)
  assert.equal(viewOptions.locale, 'dsh-resonance')
  assert.equal(viewOptions.label(), '共鸣')
  activeLocale = 'en'
  assert.equal(viewOptions.label(), 'Resonance')

  const renderWorkbench = components.get('conversation.view')!
  assert.equal(renderWorkbench({ ...props, useProjection: () => 'standard' }), null)
  assert.equal(renderWorkbench({ ...props, useRemoteAccess: () => false }), null)
  assert.equal(renderWorkbench({ ...props, useSession: (select: any) => select({ subagent: {} }) }), null)
  const canvasElement = renderWorkbench(props)
  assert.notEqual(canvasElement, null)
  assert.equal(canvasElement.props.primitives.Button, stubDshPrimitives.Button)
  assert.equal(canvasElement.props.primitives.MarkdownText, stubDshPrimitives.MarkdownText)
  assert.equal(canvasElement.props.primitives.Tooltip, stubDshPrimitives.Tooltip)

  // Switching directly to another Resonance session keeps conversation.view mounted without flicker
  const unmountSessionB = mount(renderGate, { ...props, sessionId: 'test-session-2' })
  unmountSessionA()
  await tick()
  assert.equal(registrations.has('conversation.view'), true)
  assert.equal(viewUnregisterCount, 0)

  // Leaving Resonance sessions unregisters conversation.view
  unmountSessionB()
  await tick()
  assert.equal(registrations.has('conversation.view'), false)
  assert.equal(viewUnregisterCount, 1)

  const dictionaries = labels.get('dsh-resonance')
  assert.equal(dictionaries.zh.summary, '共鸣模式')
  assert.equal(dictionaries.zh.tab, '共鸣')
  assert.equal(dictionaries.en.tab, 'Resonance')
  assert.deepEqual(Object.keys(dictionaries).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
  const keys = Object.keys(dictionaries.en).sort()
  for (const [locale, dictionary] of Object.entries(dictionaries) as [string, Record<string, string>][]) {
    assert.deepEqual(Object.keys(dictionary).sort(), keys)
    for (const key of keys) {
      assert.equal(typeof dictionary[key], 'string', `${locale}.${key} must be a string`)
      assert.deepEqual(
        placeholdersOf(dictionary[key]!),
        placeholdersOf(dictionaries.en[key]!),
        `Placeholder mismatch for ${locale}.${key}`,
      )
    }
  }

  assert.equal(remoteMounted, true)
  for (const dispose of disposers.reverse()) await dispose()
  assert.equal(registrations.size, 0)
  assert.equal(labels.size, 0)
  assert.equal(remoteMounted, false)
})

test('plugin ctx.effect teardown removes injected canvas stylesheet from document.head', async () => {
  const STYLE_ATTR = 'data-dsh-resonance-styles'
  const elements: Array<{ tagName: string; attrs: Map<string, string>; textContent: string | null; remove(): void }> = []
  const styleEl = {
    tagName: 'style',
    attrs: new Map([[STYLE_ATTR, '1']]),
    textContent: '/* resonance */',
    remove() {
      const idx = elements.indexOf(styleEl)
      if (idx >= 0) elements.splice(idx, 1)
    },
  }
  elements.push(styleEl)
  const fakeDoc = {
    querySelector(selector: string) {
      return selector === `style[${STYLE_ATTR}]` ? elements[0] ?? null : null
    },
  }
  const prevDocument = (globalThis as { document?: unknown }).document
  ;(globalThis as { document?: unknown }).document = fakeDoc
  try {
    const effects: Array<Promise<unknown> | unknown> = []
    const teardownCtx = {
      effect(fn: () => unknown) { effects.push(fn()) },
      locale: { register() { return () => {} }, bind() { return (key: string) => key } },
      remote: { $mount() { return async () => {} } },
      slots: { inject() { return () => {} }, register() { return () => {} } },
    }
    plugin.apply(teardownCtx)
    const disposers = await Promise.all(effects)
    assert.equal(elements.length, 1)
    for (const dispose of disposers.reverse()) {
      if (typeof dispose === 'function') await dispose()
    }
    assert.equal(elements.length, 0)
  } finally {
    if (prevDocument === undefined) delete (globalThis as { document?: unknown }).document
    else (globalThis as { document?: unknown }).document = prevDocument
  }
})
