import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { buildSync } from 'esbuild'
import * as zod from 'zod'
import { WORKBENCH_ERROR_CODES, WorkbenchError } from '../lib/core/errors.js'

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

function placeholdersOf(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
}

function makeTranslator(dict: Record<string, string>) {
  return (key: string, vars?: Record<string, string | number>) => {
    const template = dict[key] ?? key
    if (!vars) return template
    return template.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match))
  }
}

test('mounts thin spatial canvas adapter cleanly without CommandClaim or PDF bundle bloat', async () => {
  const clientPath = resolve(import.meta.dirname, '../client.js')
  const clientSize = statSync(clientPath).size
  assert.ok(clientSize < 300 * 1024, `client.js should stay lean (<300 KiB), got ${clientSize} bytes`)

  const clientSource = readFileSync(clientPath, 'utf8')
  for (const leaked of ['Resize reader', 'Listing materials', 'Writing annotation', 'Thinking…']) {
    const occurrences = clientSource.split(leaked).length - 1
    assert.ok(occurrences <= 1, `Unexpected extra occurrence of "${leaked}" in client.js (${occurrences})`)
  }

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
  for (const [locale, dictionary] of Object.entries(dictionaries) as [string, Record<string, string>][]) {
    assert.deepEqual(Object.keys(dictionary).sort(), keys)
    for (const key of keys) {
      assert.equal(typeof dictionary[key], 'string', `${locale}.${key} must be a string`)
      assert.deepEqual(
        placeholdersOf(dictionary[key]),
        placeholdersOf(dictionaries.en[key]),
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

test('client formatters localize every activity state, run failure, and domain error in Chinese', async () => {
  const bundle = buildSync({
    entryPoints: [resolve(import.meta.dirname, '../src/client/format.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
  })
  const formatMod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

  const labels: Record<string, any> = {}
  const captureCtx = {
    effect(fn: () => unknown) { fn() },
    locale: { register(ns: string, dict: unknown) { labels[ns] = dict } },
    remote: { $mount() { return async () => {} } },
    slots: { inject() { return () => {} }, register() { return () => {} } },
  }
  plugin.apply(captureCtx)
  const zh = makeTranslator(labels['dsh-resonance'].zh)

  assert.equal(formatMod.formatFocus({ kind: 'thinking', annotationIds: [] }, zh), '思考中…')
  assert.equal(formatMod.formatFocus({ kind: 'reading-material', materialId: 'm1', materialCode: 'M1', page: 3, annotationIds: [] }, zh), '正在阅读 M1 第 3 页')
  assert.equal(formatMod.formatFocus({ kind: 'reading-annotations', codes: ['A1', 'A2'], annotationIds: ['1', '2'] }, zh), '正在查看 A1, A2')
  assert.equal(formatMod.formatStep({ callId: '1', tool: 'add_annotation', status: 'done', detail: { kind: 'add-annotation', createdCode: 'A5' } }, zh), '已新增 A5')
  assert.equal(formatMod.formatStep({ callId: '2', tool: 'finish_response', status: 'done', detail: { kind: 'finish-response' } }, zh), '回应已完成')
  assert.equal(formatMod.formatRunFailure({ kind: 'failed', id: 'r1', code: 'no-tool-calls' }, zh), '模型未调用任何批注工具。')
  assert.equal(formatMod.formatRunFailure({ kind: 'failed', id: 'r2', code: 'max-tokens' }, zh), '模型输出达到长度上限，未完成收尾。')
  assert.equal(formatMod.formatInputError({ code: 'text-too-long', params: { max: 20000 }, recordedInHistory: true }, zh), '无法保存材料。 单条见解不能超过 20000 个字符。 原生发送记录已保留在会话历史中。')

  for (const code of WORKBENCH_ERROR_CODES) {
    const err = new WorkbenchError(code, 'raw', { max: 12, pages: 5 })
    const formatted = formatMod.formatWorkbenchError(err, 'annotationError', zh)
    assert.ok(!/^[A-Za-z0-9\s.,!?'"-]+$/.test(formatted), `Error code ${code} fell back to ASCII/English: ${formatted}`)
  }

  // Raw English messages classified back to localized Chinese
  assert.equal(
    formatMod.formatWorkbenchError(new Error('This annotation has changed. Review its latest revision.'), 'annotationError', zh),
    '该批注已被修改，请先查看最新版本。',
  )
  assert.equal(
    formatMod.formatWorkbenchError(new Error('This PDF has 4 pages.'), 'annotationError', zh),
    '该 PDF 共有 4 页。',
  )
})
