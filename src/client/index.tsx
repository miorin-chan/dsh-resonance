import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-file-upload/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { MainPanelId, PanelInfo } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { BYTE_LIMIT, MAX_FILES, PACKAGE, PANEL, PRESET, type WorkbenchApi } from '../lib/contract.js'
import { descriptors, NAMESPACE, type WorkbenchRemote } from '../lib/rpc.js'
import { LABELS, NS, type WorkbenchKey } from './labels.js'
import { Workbench } from './Workbench.js'

export const inject = ['locale', 'slots', 'layout', 'uiWorkspace', 'fileUpload', 'remote']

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

  function BoundWorkbench({ sessionId, title, t }: { sessionId: SessionId; title: string; t: PropsLocale<typeof NS>['t'] }) {
    const lifetime = useMemo(() => new AbortController(), [sessionId])
    useLayoutEffect(() => () => lifetime.abort(), [lifetime])
    const api = useMemo(() => apiFor(ctx, sessionId, lifetime.signal), [sessionId, lifetime])
    return <Workbench api={api} title={title} close={close} t={t} />
  }

  function Main({ useSessions, t }: PropsRuntime<'main'> & PropsLocale<typeof NS>) {
    const sessionId = useSyncExternalStore(listen, getTarget)
    const list: SessionListState = useSessions((state: SessionListState) => state)
    if (sessionId !== null) {
      return <BoundWorkbench key={sessionId} sessionId={sessionId} title={list.byId[sessionId]?.displayTitle ?? t('summary')} t={t} />
    }
    const entries = list.ids.map(id => list.byId[id]).filter(row => row?.projectionValues?.agentPreset === PRESET && row.origin !== 'subagent')
    return <section className="resonance-catalog" aria-label={t('summary')}>
      <style>{`
        .resonance-catalog { min-height: 0; height: 100%; overflow: auto; color: var(--dsw-alias-label-primary); padding: calc(var(--dsh-frame-top-clearance, 0px) + 32px) clamp(16px, 5vw, 64px) 32px; }
        html[data-windows-titlebar] .resonance-catalog { padding-top: 32px; }
        .resonance-catalog h1 { margin: 0; font-size: 1.45rem; font-weight: 600; }
        .resonance-catalog ul { margin: 22px 0; padding: 0; list-style: none; max-width: 720px; }
        .resonance-catalog button { font: inherit; text-align: start; }
        .resonance-catalog li button { color: inherit; background: transparent; border: 0; border-bottom: 1px solid var(--dsw-alias-border-l2); padding: 12px; width: 100%; display: flex; align-items: baseline; justify-content: space-between; gap: 12px; cursor: pointer; }
        .resonance-catalog button:hover { background: var(--dsw-alias-interactive-bg-hover); }
        .resonance-catalog time { color: var(--dsw-alias-label-secondary); white-space: nowrap; font-size: .82em; }
      `}</style>
      <h1>{t('summary')}</h1>
      {entries.length === 0 ? <p>{t('workbenchListEmpty')}</p> : <ul>
        {entries.map(row => <li key={row.id}><button type="button" onClick={() => {
          ctx.uiWorkspace.openSession(row.id)
          open(row.id)
        }}>
          <span>{row.displayTitle}</span>
          <time dateTime={new Date(row.updatedAt).toISOString()}>{new Date(row.updatedAt).toLocaleString()}</time>
        </button></li>)}
      </ul>}
    </section>
  }

  function ConversationEntry({ sessionId, t, useSessions, usePanelInfo, useRemoteAccess }:
    PropsRuntime<'conversation.hero.options'> & PropsLocale<typeof NS>) {
    const preset = useSessions((state: SessionListState) => state.byId[sessionId]?.projectionValues?.agentPreset)
    const activePanel = usePanelInfo((state: PanelInfo) => state.activePanelId)
    const allowed = useRemoteAccess(action)
    useLayoutEffect(() => {
      if (dismissed !== sessionId) dismissed = null
      if (allowed && activePanel === null && preset === PRESET && dismissed !== sessionId) open(sessionId)
    }, [allowed, activePanel, preset, sessionId])
    if (!allowed || preset !== PRESET) return null
    return <button type="button" style={entryStyle} onClick={() => open(sessionId)} title={t('openWorkbench')}>
      <BookIcon /><span>{t('openWorkbench')}</span>
    </button>
  }

  function RowEntry({ sessionId, useSessions, useRemoteAccess, t }:
    PropsRuntime<'sidebar.workspaces.session.row.action'> & PropsLocale<typeof NS>) {
    const preset = useSessions((state: SessionListState) => state.byId[sessionId]?.projectionValues?.agentPreset)
    const allowed = useRemoteAccess(action)
    if (!allowed || preset !== PRESET) return null
    return <button type="button" style={entryStyle} title={t('openWorkbench')} aria-label={t('openWorkbench')} onClick={() => {
      ctx.uiWorkspace.openSession(sessionId)
      open(sessionId)
    }}><BookIcon size={16} /></button>
  }

  slot.inject('main', () => slot.register({ name: 'main', key: PANEL, locale: NS }, Main))
  slot.inject('sidebar.panellist', () => slot.register({ name: 'sidebar.panellist', id: PANEL, order: 20, label: () => translate('summary') },
    ({ size }: PropsRuntime<'sidebar.panellist'>) => <BookIcon size={size} />))
  slot.inject('conversation.hero.options', () => slot.register({ name: 'conversation.hero.options', id: PANEL, order: 45, locale: NS }, ConversationEntry))
  slot.inject('conversation.session.header.utilities', () => slot.register({ name: 'conversation.session.header.utilities', id: PANEL, order: 45, locale: NS }, ConversationEntry))
  slot.inject('sidebar.workspaces.session.row.action', () => slot.register({ name: 'sidebar.workspaces.session.row.action', id: PANEL, order: 60, locale: NS }, RowEntry))
}
