import { useLayoutEffect, useMemo } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry/types'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-file-upload/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import {
  Button, FileTypeIcon, fileSizeText, IconBranchOutlineRegular, IconCheckOutlineRegular,
  IconChevronDownOutlineRegular, IconChevronUpOutlineRegular, IconCloseOutlineRegular,
  IconDeliverDocRegular, IconDownloadOutlineRegular, IconDragHandleOutlineRegular,
  IconEditOutlineRegular, IconFlatListOutlineRegular, IconFullscreenOutlineRegular,
  IconGoalOutlineRegular, IconLayersOutlineRegular, IconListPenOutlineRegular,
  IconSearchOutlineRegular, IconSparkleRegular, IconStopFillRegular, IconThinkOutlineRegular,
  IconTrashOutlineRegular, ImageLightbox, MarkdownText, StateDot, TextShimmer, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { BYTE_LIMIT, LABELS, WorkbenchError, type WorkbenchApi, type WorkbenchKey } from '@miorin/resonance/core'
import { removeCanvasStyles, ResonanceCanvas, type ResonancePrimitives } from '@miorin/resonance/react'
import { PACKAGE, PRESET } from '../lib/constants.js'
import { descriptors, NAMESPACE, type WorkbenchRemote } from '../lib/rpc.js'

export const inject = ['locale', 'slots', 'remote', 'fileUpload']

const NS = 'dsh-resonance' as const
const watchAction = `${NAMESPACE}/watch` as const

const dshPrimitives: ResonancePrimitives = {
  Button,
  Tooltip,
  MarkdownText,
  ImageLightbox,
  FileTypeIcon,
  fileSizeText,
  StateDot,
  TextShimmer,
  IconBranchOutlineRegular,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  IconDeliverDocRegular,
  IconDownloadOutlineRegular,
  IconDragHandleOutlineRegular,
  IconEditOutlineRegular,
  IconFlatListOutlineRegular,
  IconFullscreenOutlineRegular,
  IconGoalOutlineRegular,
  IconLayersOutlineRegular,
  IconListPenOutlineRegular,
  IconSearchOutlineRegular,
  IconSparkleRegular,
  IconStopFillRegular,
  IconThinkOutlineRegular,
  IconTrashOutlineRegular,
}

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
    'resonanceWorkbench/readPdfAsset': WorkbenchRemote['readPdfAsset']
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
    if (!remote) throw new WorkbenchError('workbench-unavailable', 'The Resonance workbench is unavailable.')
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
    async readPdfAsset(kind, name, signal) {
      return value(await getRemote().readPdfAsset(sessionId, kind, name, AbortSignal.any([lifetime, signal]))).bytes
    },
    async replaceMaterial(materialId, file) {
      lifetime.throwIfAborted()
      if (file.size > BYTE_LIMIT) {
        throw new WorkbenchError('file-too-large', 'Each original must be 20 MiB or smaller.')
      }
      const { receiptId } = value(await ctx.fileUpload.upload(sessionId, file, file.name || undefined, lifetime))
      value(await getRemote().mutate(sessionId, { kind: 'replaceMaterial', materialId, receiptId }, lifetime))
    },
    async summon(selection) { value(await getRemote().summon(sessionId, selection, lifetime)) },
    async stop() { value(await getRemote().stop(sessionId, lifetime)) },
  }
}

export function apply(ctx: Context): void {
  const slot = ctx.slots
  const translate = ctx.locale.bind(NS)
  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort(), 'resonance: client lifetime')
  ctx.effect(() => () => removeCanvasStyles(typeof document !== 'undefined' ? document : null), 'resonance: canvas styles')
  ctx.effect(() => ctx.locale.register(NS, LABELS), 'resonance: dictionaries')
  ctx.effect(async () => await ctx.remote.$mount({ package: PACKAGE, descriptors }), 'resonance: client remote')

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
          locale: NS,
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
    PropsRuntime<'conversation.view'> & PropsLocale<typeof NS>) {
    const available = useSession((state: SessionSnapshot | undefined) => state?.subagent === null && !state.removed)
    const preset = useProjection('agentPreset')
    const allowed = useRemoteAccess(watchAction)
    const api = useMemo(() => apiFor(ctx, sessionId, lifetime.signal), [sessionId])
    if (!available || !allowed || preset !== PRESET) return null
    return <ResonanceCanvas key={sessionId} sessionId={sessionId} api={api} t={t} primitives={dshPrimitives} />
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
