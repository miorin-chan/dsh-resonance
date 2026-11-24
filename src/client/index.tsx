import { useMemo } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type { SessionListState, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { HocShare, PropsLocale, PropsRenderSlots, PropsRuntime, SlotMap } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { PACKAGE, PRESET, type WorkbenchApi } from '../lib/contract.js'
import { descriptors, NAMESPACE, type WorkbenchRemote } from '../lib/rpc.js'
import { installComposerEdits, resonanceEditState, type ComposerEdit, type ComposerEditState } from './composer.js'
import { LABELS, NS, type WorkbenchKey } from './labels.js'
import { Workbench } from './Workbench.js'

export const inject = ['locale', 'slots', 'uiWorkspace', 'sessions', 'conversation', 'inputTriggers', 'remote']

const workbenchSlot = 'conversation.resonance.workbench'
const watchAction = `${NAMESPACE}/watch` as const
// Slot outlets expose stable data-slot anchors for scoped styles. rc.5's tab
// list enumerates every Chat registration, including shadowed entries.
const nativeViews = '> [data-conversation-scroll] > [data-slot="conversation.session"]'
const nativeChat = '[data-slot="conversation.view"] [data-slot="conversation.chat.flow"]'
const workbench = `> [data-slot="${workbenchSlot}"] > .dsh-resonance-workbench`
const expanded = `.resonance-frame:has(${workbench}):is([data-resonance-home], :has(${nativeViews} ${nativeChat}))`
const frameStyle = `
.resonance-frame { display: contents; }
.resonance-frame ${workbench}, .resonance-frame .resonance-composer-hint { display: none; }
${expanded} { display: flex; flex: 1; flex-direction: column; min-block-size: 0; }
${expanded} ${workbench} { display: block; flex: 1; }
${expanded} > [data-conversation-scroll] { flex: 0 1 auto; }
${expanded} ${nativeViews} > :has(> ${nativeChat}) { display: none; }
${expanded} .resonance-composer-hint {
  display: block;
  color: var(--dsw-alias-label-secondary);
  font-size: 0.86em;
  box-sizing: border-box;
  inline-size: min(100%, calc(var(--dsh-composer-card-max-width) + 2 * var(--dsh-composer-side-clearance)));
  margin: 0 auto;
  padding-inline: var(--dsh-composer-side-clearance);
}
`

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'dsh-resonance': WorkbenchKey
  }
  interface SlotMap {
    'conversation.resonance.workbench': { kind: 'single'; scope: 'session-maybe' }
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
  return {
    async *watch(signal) {
      const handle = getRemote().watch(sessionId, AbortSignal.any([lifetime, signal]))
      try { yield* handle } finally { handle.dispose() }
    },
    async mutate(operation) { value(await getRemote().mutate(sessionId, operation, lifetime)) },
    async readMaterial(materialId, signal) {
      return value(await getRemote().readMaterial(sessionId, materialId, AbortSignal.any([lifetime, signal]))).bytes
    },
    async summon(selection) { value(await getRemote().summon(sessionId, selection, lifetime)) },
    async stop() { value(await getRemote().stop(sessionId, lifetime)) },
  }
}

type WorkbenchSlotProps = PropsRuntime<typeof workbenchSlot> & PropsLocale<typeof NS>

export function apply(ctx: Context): void {
  const slot = ctx.slots
  const translate = ctx.locale.bind(NS)
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort(), 'resonance: client lifetime')
  ctx.effect(() => ctx.locale.register(NS, LABELS), 'resonance: dictionaries')
  ctx.effect(async () => await ctx.remote.$mount({ package: PACKAGE, descriptors }), 'resonance: client remote')
  const edits = installComposerEdits(ctx, translate, (sessionId, operation) => apiFor(ctx, sessionId, lifetime.signal).mutate(operation))

  function BoundWorkbench({ sessionId, editing, target, t }: {
    sessionId: SessionId
    editing: ComposerEditState
    target: ComposerEdit | undefined
    t: WorkbenchSlotProps['t']
  }) {
    const api = useMemo(() => apiFor(ctx, sessionId, lifetime.signal), [sessionId])
    const composer = useMemo(() => edits.forSession(sessionId), [sessionId])
    return <Workbench api={api} composer={composer} editing={editing} target={target} t={t} />
  }

  function SessionWorkbench({ sessionId, useSession, useProjection, useRemoteAccess, useInput, t }: WorkbenchSlotProps) {
    const available = useSession((state: SessionSnapshot | undefined) => state?.subagent === null && !state.removed)
    const preset = useProjection('agentPreset')
    const allowed = useRemoteAccess(watchAction)
    const editing = useInput(resonanceEditState)
    const target = useInput((state: InputState | undefined) => edits.target(sessionId, state))
    if (!available || !allowed || preset !== PRESET || sessionId === undefined) return null
    return <BoundWorkbench key={sessionId} sessionId={sessionId} editing={editing ?? null} target={target} t={t} />
  }

  function HeroFrame({ hero, children, renderSlot }: PropsRuntime<'conversation.hero.frame'>
    & HocShare<SlotMap['conversation.hero.frame']> & PropsRenderSlots<typeof workbenchSlot>) {
    return <div className="resonance-frame" data-resonance-home={hero ? '' : undefined}>
      <style>{frameStyle}</style>
      {renderSlot(workbenchSlot, {})}
      {children}
    </div>
  }

  function ComposerHint({ useProjection, useInput, useRemoteAccess, t }:
    PropsRuntime<'conversation.input.dock'> & PropsLocale<typeof NS>) {
    const preset = useProjection('agentPreset')
    const editing = useInput(resonanceEditState)
    const allowed = useRemoteAccess(watchAction)
    return allowed && preset === PRESET && editing === null
      ? <p className="resonance-composer-hint">{t('composerHint')}</p> : null
  }

  function RecoveryCatalog({ subject, useSessions, useRemoteAccess, t }:
    PropsRuntime<'plugins.detail.section'> & PropsLocale<typeof NS>) {
    const list: SessionListState = useSessions((state: SessionListState) => state)
    const allowed = useRemoteAccess(watchAction)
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
        {entries.map(row => <li key={row.id}><button type="button" onClick={() => ctx.uiWorkspace.openSession(row.id)}>
          <span>{row.displayTitle || t('summary')}</span>
          <time dateTime={new Date(row.updatedAt).toISOString()}>{new Date(row.updatedAt).toLocaleString()}</time>
        </button></li>)}
      </ul>
    </section>
  }

  // Keep the workbench layer next to the native scroll body, inside appearance layers.
  slot.inject('conversation.hero.frame', () => slot.register({
    name: 'conversation.hero.frame', id: PRESET, order: 1000,
    children: { [workbenchSlot]: { kind: 'single', scope: 'session-maybe' } },
  }, HeroFrame))
  slot.inject(workbenchSlot, () => slot.register({ name: workbenchSlot, locale: NS }, SessionWorkbench))
  slot.inject('conversation.input.dock', () => slot.register({ name: 'conversation.input.dock', id: PRESET, locale: NS }, ComposerHint))
  slot.inject('plugins.detail.section', () => slot.register({ name: 'plugins.detail.section', id: PRESET, locale: NS }, RecoveryCatalog))
}
