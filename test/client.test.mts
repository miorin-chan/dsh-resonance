import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import * as zod from 'zod'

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
  if (id === 'react/jsx-runtime') {
    const create = (type: unknown, props: unknown) => ({ type, props })
    return { jsx: create, jsxs: create, Fragment: 'Fragment' }
  }
  return {}
})

test('mounts thin spatial canvas adapter cleanly without CommandClaim or PDF bundle bloat', async () => {
  const clientSize = statSync(resolve(import.meta.dirname, '../client.js')).size
  assert.ok(clientSize < 300 * 1024, `client.js should stay lean (<300 KiB), got ${clientSize} bytes`)

  assert.equal(plugin.inject.includes('inputTriggers'), false)
  assert.equal(plugin.inject.includes('conversation'), false)

  const registrations = new Map<string, any>()
  const components = new Map<string, (...args: any[]) => any>()
  const labels = new Map<string, any>()
  const effects: Promise<any>[] = []
  let remoteMounted = false

  const ctx = {
    effect(install: () => unknown) {
      effects.push(Promise.resolve(install()))
    },
    locale: {
      register(namespace: string, dictionaries: unknown) {
        labels.set(namespace, dictionaries)
        return () => { labels.delete(namespace) }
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
      inject(_slot: string, register: () => unknown) { return register() },
      register(options: { name: string }, component: (...args: any[]) => any) {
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
    'conversation.hero.frame',
    'conversation.input.dock',
    'conversation.resonance.workbench',
    'plugins.detail.section',
  ])
  assert.deepEqual(registrations.get('conversation.hero.frame').children, {
    'conversation.resonance.workbench': { kind: 'single', scope: 'session-maybe' },
  })

  const renderWorkbench = components.get('conversation.resonance.workbench')!
  const renderHint = components.get('conversation.input.dock')!
  const props = {
    sessionId: 'test-session',
    useSession: (select: (s: any) => unknown) => select({ subagent: null, removed: false }),
    useProjection: () => 'resonance',
    useRemoteAccess: () => true,
    t: (key: string) => key,
  }

  assert.equal(renderWorkbench({ ...props, useProjection: () => 'standard' }), null)
  assert.equal(renderWorkbench({ ...props, useRemoteAccess: () => false }), null)
  assert.equal(renderWorkbench({ ...props, useSession: (select: any) => select({ subagent: {} }) }), null)
  assert.notEqual(renderWorkbench(props), null)
  assert.equal(renderHint({ ...props, useProjection: () => 'standard' }), null)
  assert.notEqual(renderHint(props), null)
  assert.equal(registrations.has('conversation.view'), false)

  const dictionaries = labels.get('dsh-resonance')
  assert.equal(dictionaries.zh.summary, '共振模式')
  assert.deepEqual(Object.keys(dictionaries).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
  const keys = Object.keys(dictionaries.en).sort()
  for (const dictionary of Object.values(dictionaries) as Record<string, string>[]) {
    assert.deepEqual(Object.keys(dictionary).sort(), keys)
  }

  assert.equal(remoteMounted, true)
  for (const dispose of disposers.reverse()) await dispose()
  assert.equal(registrations.size, 0)
  assert.equal(labels.size, 0)
  assert.equal(remoteMounted, false)
})
