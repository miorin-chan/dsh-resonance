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

test('uses the native Chat view and composer for the Resonance session', async () => {
  const registrations = new Map()
  const components = new Map()
  const labels = new Map()
  const effects = []
  let remoteMounted = false
  let source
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
    inputTriggers: {
      registerSource(value) {
        source = value
        return () => { source = undefined }
      },
    },
    slots: {
      inject(_slot, register) { return register() },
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
  }
  plugin.apply(ctx)
  const disposers = await Promise.all(effects)
  assert.deepEqual([...registrations.keys()].sort(), [
    'conversation.hero.frame', 'conversation.input.dock', 'conversation.resonance.workbench', 'plugins.detail.section',
  ])
  assert.deepEqual(registrations.get('conversation.hero.frame').children, {
    'conversation.resonance.workbench': { kind: 'single', scope: 'session-maybe' },
  })
  const renderWorkbench = components.get('conversation.resonance.workbench')
  const props = {
    sessionId: 'test-session',
    useSession: select => select({ subagent: null, removed: false }),
    useInput: select => select({ phase: 'plain' }),
    useProjection: () => 'resonance',
    useRemoteAccess: () => true,
  }
  assert.equal(renderWorkbench({ ...props, useProjection: () => 'standard' }), null)
  assert.equal(renderWorkbench({ ...props, useRemoteAccess: () => false }), null)
  assert.equal(renderWorkbench({ ...props, useSession: select => select({ subagent: {} }) }), null)
  assert.equal(registrations.has('conversation.view'), false)

  assert.equal(await source.matchClaim(props, '/goal'), undefined)
  const staleDraft = await source.matchClaim(props, '/resonance-annotation')
  assert.deepEqual(await staleDraft.submit('Keep this text'), { kind: 'error', text: 'composerEditExpired' })
  assert.equal(await source.matchEnter(props, 'Ordinary text'), undefined)

  const dictionaries = labels.get('dsh-resonance')
  assert.equal(dictionaries.zh.summary, '共振模式')
  assert.deepEqual(Object.keys(dictionaries).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
  const keys = Object.keys(dictionaries.en).sort()
  for (const dictionary of Object.values(dictionaries)) assert.deepEqual(Object.keys(dictionary).sort(), keys)
  assert.equal(remoteMounted, true)
  for (const dispose of disposers.reverse()) await dispose()
  assert.equal(registrations.size, 0)
  assert.equal(labels.size, 0)
  assert.equal(remoteMounted, false)
  assert.equal(source, undefined)
})
