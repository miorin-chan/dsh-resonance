import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as nextTask } from 'node:timers/promises'

let moduleEntry
const previousWindow = globalThis.window
globalThis.window = { __ModuleLoader__: { load(entry) { moduleEntry = entry } } }
try { await import('../client.js') } finally {
  if (previousWindow === undefined) delete globalThis.window
  else globalThis.window = previousWindow
}
assert.equal(moduleEntry.id, '@miorin/dsh-resonance')
let disposeTab
let disposeHint
const plugin = moduleEntry.factory(id => id === 'react' ? {
  useLayoutEffect(effect) { disposeTab = effect() },
  useEffect(effect) { disposeHint = effect() },
} : {})

test('registers the session workbench, entry points and localized labels with owned cleanup', async () => {
  const registrations = new Map()
  const components = new Map()
  const labels = new Map()
  const effects = []
  let remoteMounted = false
  let block
  const blockListeners = new Set()
  const blocks = {
    storeFor() {
      return {
        getSnapshot: () => block,
        subscribe(listener) { blockListeners.add(listener); return () => blockListeners.delete(listener) },
      }
    },
    set(_sessionId, next) {
      block = next
      for (const listener of blockListeners) listener()
    },
  }
  const ctx = {
    conversation: { blocks },
    effect(install) { effects.push(Promise.resolve(install())) },
    locale: {
      bind: () => key => key,
      register(namespace, dictionaries) {
        labels.set(namespace, dictionaries)
        return () => { labels.delete(namespace) }
      },
    },
    remote: {
      async $mount({ descriptors }) {
        assert.deepEqual(descriptors.map(descriptor => descriptor.method), ['watch', 'mutate', 'readMaterial', 'summon', 'stop'])
        remoteMounted = true
        return async () => { remoteMounted = false }
      },
    },
    slots: {
      inject(slot, register) { return register() },
      register(options, component) {
        assert.equal(typeof component, 'function')
        registrations.set(options.name, options)
        components.set(options.name, component)
        const dispose = () => {
          registrations.delete(options.name)
          components.delete(options.name)
        }
        ctx.effect(() => dispose)
        return dispose
      },
    },
    layout: { panelInfo: { subscribe: () => () => {}, getSnapshot: () => ({ activePanelId: null }) } },
  }
  assert.ok(plugin.inject.includes('fileUpload'))
  plugin.apply(ctx)
  const disposers = await Promise.all(effects)
  assert.equal(registrations.get('main').key, 'resonance')
  assert.deepEqual([...registrations.keys()].sort(), [
    'conversation.hero.options', 'conversation.session.header.utilities', 'main', 'plugins.detail.section',
  ])
  const registerSessionTab = components.get('conversation.session.header.utilities')
  const session = { subagent: null, removed: false }
  const props = {
    sessionId: 'test-session',
    t: key => key,
    useSession: select => select(session),
    useProjection: () => 'resonance',
    useRemoteAccess: () => true,
  }
  registerSessionTab({ ...props, useProjection: () => 'standard' })
  assert.equal(registrations.has('conversation.view'), false)
  registerSessionTab({ ...props, useRemoteAccess: () => false })
  assert.equal(registrations.has('conversation.view'), false)
  const modelBlock = { reason: 'Choose a model' }
  blocks.set(props.sessionId, modelBlock)
  registerSessionTab(props)
  assert.equal(block, modelBlock)
  blocks.set(props.sessionId, undefined)
  assert.equal(block?.reason, 'composerHint')
  assert.equal(registrations.has('conversation.view'), false)
  await nextTask(0)
  const tab = registrations.get('conversation.view')
  assert.equal(tab.id, 'resonance')
  assert.equal(tab.order, 5)
  assert.equal(tab.label(), 'tab')
  disposeTab()
  blocks.set(props.sessionId, modelBlock)
  disposeHint()
  assert.equal(block, modelBlock)
  assert.equal(blockListeners.size, 0)
  await nextTask(0)
  assert.equal(registrations.has('conversation.view'), false)

  const dictionaries = labels.get('dsh-resonance')
  assert.equal(dictionaries.zh.tab, '共振')
  assert.deepEqual(Object.keys(dictionaries).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
  const keys = Object.keys(dictionaries.en).sort()
  for (const dictionary of Object.values(dictionaries)) assert.deepEqual(Object.keys(dictionary).sort(), keys)
  assert.equal(remoteMounted, true)
  for (const dispose of disposers.reverse()) await dispose()
  assert.equal(registrations.size, 0)
  assert.equal(labels.size, 0)
  assert.equal(remoteMounted, false)
})
