import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type { SessionListState, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-file-upload/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { MainPanelId, PanelInfo } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { BYTE_LIMIT, MAX_FILES, PACKAGE, PANEL, PRESET, type WorkbenchApi } from '../lib/contract.js'
import { descriptors, NAMESPACE, type WorkbenchRemote } from '../lib/rpc.js'
import { LABELS, NS, type WorkbenchKey } from './labels.js'
import { Workbench, type WorkbenchProps } from './Workbench.js'

export const inject = ['locale', 'slots', 'layout', 'uiWorkspace', 'conversation', 'fileUpload', 'remote']

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'dsh-resonance': WorkbenchKey
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteMap {
    'resonanceWorkbench/watch': WorkbenchRemote['watch']
    'resonanceWorkbench/mutate': WorkbenchRemote['mutate']
    'resonanceWorkbench/readMaterial': WorkbenchRemote['readMaterial']
    'resonanceWorkbench/summon': WorkbenchRemote['summon']
    'resonanceWorkbench/stop': WorkbenchRemote['stop']
  }
}

const panel = PANEL as MainPanelId
const action = `${NAMESPACE}/watch` as const

function value<T>(result: RemoteResult<T>): T {
  if (result.ok) return result.value
  throw new Error(result.error.message, { cause: result.error })
}

function apiFor(ctx: Context, sessionId: SessionId, lifetime: AbortSignal): WorkbenchApi {
  const getRemote = (): WorkbenchRemote => {
    lifetime.throwIfAborted()
    const remote = ctx.get(`remote.${NAMESPACE}`) as WorkbenchRemote | undefined
    if (!remote) throw new Error('The Resonance workbench is unavailable.')
    return remote
  }
  const upload = ctx.fileUpload
  const receipts = new WeakMap<File, string>()
  return {
    async *watch(signal) {
      const handle = getRemote().watch(sessionId, AbortSignal.any([lifetime, signal]))
      try { yield* handle } finally { handle.dispose() }
    },
    async mutate(operation) { value(await getRemote().mutate(sessionId, operation, lifetime)) },
    async save(submissionId, text, files) {
      if (files.length > MAX_FILES || files.some(file => file.size > BYTE_LIMIT)) {
        throw new Error('Save up to 12 files of at most 20 MiB each.')
      }
      const receiptIds = []
      for (const file of files) {
        let receipt = receipts.get(file)
        if (!receipt) {
          const { receiptId } = value(await upload.upload(sessionId, file, file.name, lifetime))
          receipts.set(file, receiptId)
          receipt = receiptId
        }
        receiptIds.push(receipt)
      }
      try {
        value(await getRemote().mutate(sessionId, { kind: 'save', submissionId, text, receiptIds }, lifetime))
      } finally {
        for (const file of files) receipts.delete(file)
      }
    },
    async readMaterial(materialId, signal) {
      return value(await getRemote().readMaterial(sessionId, materialId, AbortSignal.any([lifetime, signal]))).bytes
    },
    async summon(selection) { value(await getRemote().summon(sessionId, selection, lifetime)) },
    async stop() { value(await getRemote().stop(sessionId, lifetime)) },
  }
}

function BookIcon({ size = 18 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 6C8.8 4.3 5.5 4 2.5 5v13.5C5.8 17.4 9 17.8 12 20c3-2.2 6.2-2.6 9.5-1.5V5c-3-1-6.3-.7-9.5 1Zm0 0v14M5.5 9.5c1.3-.2 2.5 0 3.7.5m-3.7 3c1.3-.2 2.5 0 3.7.5m5.6-3 3.5-1.3m-3.5 4.5 3.5-1.3" />
  </svg>
}

const entryStyle = {
  display: 'inline-flex', alignItems: 'center', gap: 6, minHeight: 28, padding: '4px 8px',
  color: 'var(--dsw-alias-label-secondary)', background: 'transparent', border: 0, borderRadius: 6, cursor: 'pointer',
}

export function apply(ctx: Context): void {
  const locale = ctx.locale
  const layout = ctx.layout
  const slot = ctx.slots
  const translate = locale.bind(NS)
  let target: SessionId | null = null
  let dismissed: SessionId | null = null
  const subscriptions = new Set<() => void>()
  const getTarget = () => target
  const listen = (notify: () => void) => { subscriptions.add(notify); return () => { subscriptions.delete(notify) } }
  const setTarget = (sessionId: SessionId | null) => {
    if (target === sessionId) return
    target = sessionId
    for (const notify of subscriptions) notify()
  }
  const open = (sessionId: SessionId) => {
    dismissed = null
    setTarget(sessionId)
    layout.selectPanel(panel)
  }
  const close = () => {
    dismissed = target
    layout.selectPanel(null)
  }

  ctx.effect(() => locale.register(NS, LABELS), 'resonance: dictionaries')
  ctx.effect(async () => {
    const dispose = await ctx.remote.$mount({ package: PACKAGE, descriptors })
    return dispose
  }, 'resonance: client remote')
  ctx.effect(() => {
    const release = layout.panelInfo.subscribe(() => {
      if (layout.panelInfo.getSnapshot().activePanelId !== panel) setTarget(null)
    })
    return () => {
      if (layout.panelInfo.getSnapshot().activePanelId === panel) close()
      release()
    }
  }, 'resonance: panel selection')

  function BoundWorkbench({ sessionId, standalone, t }: Omit<WorkbenchProps, 'api'> & { sessionId: SessionId }) {
    const lifetime = useMemo(() => new AbortController(), [sessionId])
    useLayoutEffect(() => () => lifetime.abort(), [lifetime])
    const api = useMemo(() => apiFor(ctx, sessionId, lifetime.signal), [sessionId, lifetime])
    return <Workbench api={api} standalone={standalone} t={t} />
  }

  function FirstWorkbenchPanel({ useSessions, useRemoteAccess, t }: PropsRuntime<'main'> & PropsLocale<typeof NS>) {
    const sessionId = useSyncExternalStore(listen, getTarget)
    const title = useSessions((state: SessionListState) => sessionId === null ? undefined : state.byId[sessionId]?.displayTitle)
    const allowed = useRemoteAccess(action)
    if (!allowed || sessionId === null) return null
    return <BoundWorkbench key={sessionId} sessionId={sessionId} t={t} standalone={{ title: title || t('summary'), close }} />
  }

  function useWorkbenchAccess({ useProjection, useSession, useRemoteAccess }:
    Pick<PropsRuntime<'conversation.view'>, 'useProjection' | 'useSession' | 'useRemoteAccess'>) {
    const preset = useProjection('agentPreset')
    const available = useSession((state: SessionSnapshot) => state.subagent === null && !state.removed)
    const allowed = useRemoteAccess(action)
    return available && allowed && preset === PRESET
  }

  function SessionWorkbench(props: PropsRuntime<'conversation.view'> & PropsLocale<typeof NS>) {
    const available = useWorkbenchAccess(props)
    return available ? <BoundWorkbench key={props.sessionId} sessionId={props.sessionId} t={props.t} /> : null
  }

  function useComposerHint(sessionId: SessionId, available: boolean, reason: string) {
    useEffect(() => {
      if (!available) return
      const blocks = ctx.conversation.blocks
      const state = blocks.storeFor(sessionId)
      const block = { reason }
      const fill = () => {
        if (state.getSnapshot() === undefined) blocks.set(sessionId, block)
      }
      const unsubscribe = state.subscribe(fill)
      fill()
      return () => {
        unsubscribe()
        if (state.getSnapshot() === block) blocks.set(sessionId, undefined)
      }
    }, [sessionId, available, reason])
  }

  let unregisterView: (() => void) | undefined
  let viewUpdate: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  function scheduleViewRegistration(visible: boolean) {
    if (disposed) return
    clearTimeout(viewUpdate)
    // rc.5 refreshes every bound view when the roster changes. Allow Cordis to
    // finish releasing the previous Session scope before publishing the roster.
    viewUpdate = setTimeout(() => {
      viewUpdate = undefined
      if (visible) {
        unregisterView ??= slot.inject('conversation.view', () => slot.register({
          name: 'conversation.view', id: PANEL, order: 5, label: () => translate('tab'), locale: NS,
        }, SessionWorkbench))
      } else {
        unregisterView?.()
        unregisterView = undefined
      }
    }, 0)
  }
  ctx.effect(() => () => {
    disposed = true
    clearTimeout(viewUpdate)
    unregisterView?.()
  }, 'resonance: session view')

  function SessionTabRegistration(props: PropsRuntime<'conversation.session.header.utilities'> & PropsLocale<typeof NS>) {
    const available = useWorkbenchAccess(props)
    useComposerHint(props.sessionId, available, props.t('composerHint'))
    useLayoutEffect(() => {
      if (!available) return
      scheduleViewRegistration(true)
      return () => scheduleViewRegistration(false)
    }, [available])
    return null
  }

  function HeroEntry(props: PropsRuntime<'conversation.hero.options'> & PropsLocale<typeof NS>) {
    const { sessionId, t, usePanelInfo } = props
    const available = useWorkbenchAccess(props)
    const activePanel = usePanelInfo((state: PanelInfo) => state.activePanelId)
    useComposerHint(sessionId, available, t('composerHint'))
    useLayoutEffect(() => {
      if (dismissed !== sessionId) dismissed = null
      if (available && activePanel === null && dismissed !== sessionId) open(sessionId)
    }, [available, activePanel, sessionId])
    if (!available) return null
    return <button type="button" style={entryStyle} onClick={() => open(sessionId)}>
      <BookIcon /><span>{t('openWorkbench')}</span>
    </button>
  }

  function RecoveryCatalog({ subject, useSessions, useRemoteAccess, t }:
    PropsRuntime<'plugins.detail.section'> & PropsLocale<typeof NS>) {
    const list: SessionListState = useSessions((state: SessionListState) => state)
    const allowed = useRemoteAccess(action)
    if (!allowed || subject.kind !== 'bundle' || subject.pkg.name !== PACKAGE) return null
    const entries = list.ids.map(id => list.byId[id]).filter(row =>
      row?.blank && row.origin !== 'subagent' && row.projectionValues?.agentPreset === PRESET)
    if (entries.length === 0) return null
    return <section className="resonance-catalog" aria-label={t('unfinishedSessions')}>
      <style>{`
        .resonance-catalog h2 { margin: 0 0 8px; font-size: 1em; font-weight: 600; }
        .resonance-catalog ul { margin: 0; padding: 0; list-style: none; }
        .resonance-catalog button { color: inherit; background: transparent; border: 0; border-radius: var(--dsw-radius-sm, 6px); padding: 8px; width: 100%; display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; cursor: pointer; font: inherit; text-align: start; }
        .resonance-catalog button:hover { background: var(--dsw-alias-interactive-bg-hover); }
        .resonance-catalog time { color: var(--dsw-alias-label-secondary); }
      `}</style>
      <h2>{t('unfinishedSessions')}</h2>
      <ul>
        {entries.map(row => <li key={row.id}><button type="button" onClick={() => {
          dismissed = null
          ctx.uiWorkspace.openSession(row.id)
        }}>
          <span>{row.displayTitle || t('summary')}</span>
          <time dateTime={new Date(row.updatedAt).toISOString()}>{new Date(row.updatedAt).toLocaleString()}</time>
        </button></li>)}
      </ul>
    </section>
  }

  slot.inject('main', () => slot.register({ name: 'main', key: PANEL, locale: NS }, FirstWorkbenchPanel))
  slot.inject('conversation.hero.options', () => slot.register({ name: 'conversation.hero.options', id: PANEL, order: 45, locale: NS }, HeroEntry))
  slot.inject('conversation.session.header.utilities', () => slot.register({ name: 'conversation.session.header.utilities', id: PANEL, locale: NS }, SessionTabRegistration))
  slot.inject('plugins.detail.section', () => slot.register({ name: 'plugins.detail.section', id: PANEL, locale: NS }, RecoveryCatalog))
}
