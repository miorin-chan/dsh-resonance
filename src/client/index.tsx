/**
 * The Client entry: the Host remote, and the session tab that shows only with the Resonance preset.
 *
 * Every page loads this module, so the workbench stays out of it: `panel-chunk.tsx` brings the
 * canvas and its dictionaries when a Resonance Session first shows it.
 */

import { useLayoutEffect } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkbenchKey } from '@miorin/resonance/core'
import { PACKAGE, PRESET } from '../lib/constants.js'
import { descriptors, NAMESPACE, type WorkbenchRemote } from '../lib/rpc.js'
import { createLazyPart, LazyPanel, type PanelFile } from '@miorin/dsh-client-micro-ui/lazy-panel'
import { TAB_LABELS } from './tab-labels.js'

/** `panel-chunk.tsx`, which the build writes to `client.panel.js`. */
declare const __DSH_LOAD_PANEL__: PanelFile<typeof import('./panel-chunk.js')>

export const inject = ['locale', 'slots', 'remote', 'fileUpload'] satisfies (keyof Context)[]
type PluginContext = Pick<Context, (typeof inject)[number] | 'effect' | 'get'>

const NS = 'dsh-resonance' as const
/** Texts of the workbench, registered when it loads. */
const PANEL_NS = 'dsh-resonance.panel' as const
const watchAction = `${NAMESPACE}/watch` as const

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'dsh-resonance': 'tab'
    'dsh-resonance.panel': WorkbenchKey
  }
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertRemoteMap {
    'resonanceWorkbench/watch': WorkbenchRemote['watch']
    'resonanceWorkbench/mutate': WorkbenchRemote['mutate']
    'resonanceWorkbench/readMaterial': WorkbenchRemote['readMaterial']
    'resonanceWorkbench/readPdfAsset': WorkbenchRemote['readPdfAsset']
    'resonanceWorkbench/summon': WorkbenchRemote['summon']
    'resonanceWorkbench/stop': WorkbenchRemote['stop']
  }
}

export function apply(ctx: PluginContext): void {
  const slot = ctx.slots
  const translate = ctx.locale.bind(NS)
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort(), 'resonance: client lifetime')
  ctx.effect(() => ctx.locale.register(NS, TAB_LABELS), 'resonance: dictionaries')
  ctx.effect(async () => await ctx.remote.$mount({ package: PACKAGE, descriptors }), 'resonance: client remote')

  const panel = createLazyPart(__DSH_LOAD_PANEL__, workbench => {
    const unregister = ctx.locale.register(PANEL_NS, workbench.LABELS)
    return [workbench, () => {
      unregister()
      workbench.removeCanvasStyles(document)
    }]
  })
  ctx.effect(() => () => { panel.dispose() }, 'resonance: workbench')

  let unregisterView: (() => void) | undefined
  let viewUpdate: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let activeViews = 0

  function scheduleViewRegistration(visible: boolean) {
    if (disposed) return
    clearTimeout(viewUpdate)
    // rc.5 refreshes every bound view when the roster changes. Allow Cordis to
    // finish releasing the previous Session scope before publishing the roster.
    viewUpdate = setTimeout(() => {
      viewUpdate = undefined
      if (disposed) return
      if (visible) {
        unregisterView ??= slot.inject('conversation.view', () => slot.register({
          name: 'conversation.view',
          id: PRESET,
          order: 5,
          label: () => translate('tab'),
          locale: PANEL_NS,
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
    unregisterView = undefined
  }, 'resonance: session view')

  function SessionWorkbench({ sessionId, useSession, useProjection, useRemoteAccess, t }:
    PropsRuntime<'conversation.view'> & PropsLocale<typeof PANEL_NS>) {
    const available = useSession((state: SessionSnapshot | undefined) => state?.subagent === null && !state.removed)
    const preset = useProjection('agentPreset')
    const allowed = useRemoteAccess(watchAction)
    if (!available || !allowed || preset !== PRESET) return null
    return (
      <LazyPanel part={panel} t={t} Button={Button}>
        {({ Workbench }) => <Workbench key={sessionId} ctx={ctx} sessionId={sessionId} lifetime={lifetime.signal} t={t} />}
      </LazyPanel>
    )
  }

  function ResonanceViewGate({ useSession, useProjection, useRemoteAccess }:
    PropsRuntime<'conversation.session.header.utilities'>) {
    const available = useSession((state: SessionSnapshot | undefined) => state?.subagent === null && !state.removed)
    const preset = useProjection('agentPreset')
    const allowed = useRemoteAccess(watchAction)
    const active = available && allowed && preset === PRESET
    useLayoutEffect(() => {
      if (!active) return
      activeViews++
      scheduleViewRegistration(true)
      return () => {
        activeViews--
        scheduleViewRegistration(activeViews > 0)
      }
    }, [active])
    return null
  }

  slot.inject('conversation.session.header.utilities', () => slot.register({
    name: 'conversation.session.header.utilities',
    id: PRESET,
  }, ResonanceViewGate))
}
