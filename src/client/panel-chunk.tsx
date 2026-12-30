/**
 * What runs when a Resonance Session first shows its workbench: the canvas, its Host API, and its
 * dictionaries. The build writes this module, and what only it needs, to `client.panel.js`.
 */

import { useMemo } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-file-upload/client'
import {
  Button, FileTypeIcon, fileSizeText, IconBranchOutlineRegular, IconCheckOutlineRegular,
  IconChevronDownOutlineRegular, IconChevronUpOutlineRegular, IconCloseOutlineRegular,
  IconDeliverDocRegular, IconDownloadOutlineRegular, IconDragHandleOutlineRegular,
  IconEditOutlineRegular, IconFlatListOutlineRegular, IconFullscreenOutlineRegular,
  IconGoalOutlineRegular, IconLayersOutlineRegular, IconListPenOutlineRegular,
  IconSearchOutlineRegular, IconSparkleRegular, IconStopFillRegular, IconThinkOutlineRegular,
  IconTrashOutlineRegular, ImageLightbox, MarkdownText, StateDot, TextShimmer, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { BYTE_LIMIT, WorkbenchError, type WorkbenchApi, type WorkbenchKey } from '@miorin/resonance/core'
import { ResonanceCanvas, type ResonancePrimitives } from '@miorin/resonance/react'
import { NAMESPACE, type Received, type WorkbenchRemote } from '../lib/rpc.js'

export { LABELS } from '@miorin/resonance/core'
export { removeCanvasStyles } from '@miorin/resonance/react'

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

function value<T>(result: RemoteResult<T>): T {
  if (result.ok) return result.value
  throw new Error(result.error.message, { cause: result.error })
}

async function bytes(result: Promise<RemoteResult<Received>>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await value(await result).bytes.arrayBuffer())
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
      return bytes(getRemote().readMaterial(sessionId, materialId, AbortSignal.any([lifetime, signal])))
    },
    async readPdfAsset(kind, name, signal) {
      return bytes(getRemote().readPdfAsset(sessionId, kind, name, AbortSignal.any([lifetime, signal])))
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

export interface WorkbenchProps {
  readonly ctx: Context
  readonly sessionId: SessionId
  /** Ends when the plugin stops. */
  readonly lifetime: AbortSignal
  readonly t: (key: WorkbenchKey, params?: Record<string, string | number>) => string
}

/** The canvas of one Session, drawn with DSH's components. */
export function Workbench({ ctx, sessionId, lifetime, t }: WorkbenchProps) {
  const api = useMemo(() => apiFor(ctx, sessionId, lifetime), [ctx, sessionId, lifetime])
  return <ResonanceCanvas sessionId={sessionId} api={api} t={t} primitives={dshPrimitives} />
}
