import assert from 'node:assert/strict'
import { test } from 'node:test'

let moduleEntry
const previousWindow = globalThis.window
globalThis.window = { __ModuleLoader__: { load(entry) { moduleEntry = entry } } }
try { await import('../client.js') } finally {
  if (previousWindow === undefined) delete globalThis.window
  else globalThis.window = previousWindow
}
assert.equal(moduleEntry.id, '@miorin/dsh-resonance')
const plugin = moduleEntry.factory(() => ({}))

test('registers the session workbench, entry points and localized labels with owned cleanup', async () => {
  const registrations = new Map()
  const labels = new Map()
  const effects = []
  let remoteMounted = false
  const ctx = {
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
      inject(slot, register) { ctx.effect(register) },
      register(options, component) {
        assert.equal(typeof component, 'function')
        registrations.set(options.name, options)
        return () => { registrations.delete(options.name) }
      },
    },
    layout: { panelInfo: { subscribe: () => () => {}, getSnapshot: () => ({ activePanelId: null }) } },
  }
  assert.ok(plugin.inject.includes('fileUpload'))
  plugin.apply(ctx)
  const disposers = await Promise.all(effects)
  assert.equal(registrations.get('main').key, 'resonance')
  assert.equal(registrations.get('sidebar.panellist').id, 'resonance')
  assert.ok(registrations.has('conversation.hero.options'))
  assert.ok(registrations.has('conversation.session.header.utilities'))
  const dictionaries = labels.get('dsh-resonance')
  assert.deepEqual(Object.keys(dictionaries).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
  const keys = Object.keys(dictionaries.en).sort()
  for (const dictionary of Object.values(dictionaries)) assert.deepEqual(Object.keys(dictionary).sort(), keys)
  assert.equal(remoteMounted, true)
  for (const dispose of disposers.reverse()) await dispose()
  assert.equal(registrations.size, 0)
  assert.equal(labels.size, 0)
  assert.equal(remoteMounted, false)
})
