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
import { classifyWorkbenchError, WorkbenchError, type WorkbenchApi, type WorkbenchKey } from '@miorin/resonance/core'
import {
  ResonanceCanvas, type ResonancePrimitives, type ResonanceStyle, type ResonanceTheme,
} from '@miorin/resonance/react'
import { NAMESPACE, type Received, type WorkbenchRemote } from '../lib/rpc.js'

export { removeCanvasStyles } from '@miorin/resonance/react'
export { LABELS } from './panel-labels.js'

const PRIMITIVES: ResonancePrimitives = {
  Button,
  Tooltip: (props) => <Tooltip {...props} portal />,
  MarkdownText: (props) => <MarkdownText {...props} omitHtml />,
  ImageLightbox,
  FileTypeIcon,
  fileSizeText,
  StateDot,
  TextShimmer,
  BranchIcon: IconBranchOutlineRegular,
  CheckIcon: IconCheckOutlineRegular,
  ChevronDownIcon: IconChevronDownOutlineRegular,
  ChevronUpIcon: IconChevronUpOutlineRegular,
  CloseIcon: IconCloseOutlineRegular,
  DocumentIcon: IconDeliverDocRegular,
  DownloadIcon: IconDownloadOutlineRegular,
  DragHandleIcon: IconDragHandleOutlineRegular,
  EditIcon: IconEditOutlineRegular,
  ListIcon: IconFlatListOutlineRegular,
  FullscreenIcon: IconFullscreenOutlineRegular,
  TargetIcon: IconGoalOutlineRegular,
  LayersIcon: IconLayersOutlineRegular,
  NotesIcon: IconListPenOutlineRegular,
  SearchIcon: IconSearchOutlineRegular,
  SparkleIcon: IconSparkleRegular,
  StopIcon: IconStopFillRegular,
  ThinkIcon: IconThinkOutlineRegular,
  TrashIcon: IconTrashOutlineRegular,
}

/** The theme of DSH, in the words of the canvas. */
const THEME = {
  '--resonance-background': 'var(--dsw-alias-bg-base)',
  '--resonance-surface': 'var(--dsw-alias-card-fill)',
  '--resonance-sunken': 'var(--dsw-alias-bg-document-preview)',
  '--resonance-text': 'var(--dsw-alias-label-primary)',
  '--resonance-text-secondary': 'var(--dsw-alias-label-secondary)',
  '--resonance-text-tertiary': 'var(--dsw-alias-label-tertiary)',
  '--resonance-border': 'var(--dsw-alias-border-l2)',
  '--resonance-border-soft': 'var(--dsw-alias-border-l1)',
  '--resonance-hover': 'var(--dsw-alias-interactive-bg-hover)',
  '--resonance-accent': 'var(--dsw-alias-state-business-primary)',
  '--resonance-accent-soft': 'var(--dsw-alias-state-business-tertiary)',
  '--resonance-link': 'var(--dsw-alias-link)',
  '--resonance-selected': 'var(--dsw-alias-bg-multi-select)',
  '--resonance-selected-border': 'var(--dsw-alias-border-selected)',
  '--resonance-text-selection': 'var(--dsw-alias-bg-document-selection)',
  '--resonance-danger': 'var(--dsw-alias-state-error-primary)',
  '--resonance-danger-soft': 'var(--dsw-alias-interactive-bg-hover-danger)',
  '--resonance-success': 'var(--dsw-alias-state-success-primary)',
  '--resonance-warning': '#d97706',
  '--resonance-shadow': 'var(--dsw-elevation-panel)',
  '--resonance-shadow-raised': 'var(--dsw-elevation-prominent)',
  '--resonance-radius': 'var(--dsw-radius-md)',
  '--resonance-font-family': 'var(--dsw-font-family)',
  '--resonance-font-size': 'var(--dsh-content-font-size)',
} satisfies ResonanceTheme

/**
 * The canvas fills the conversation and goes on under the input box of DSH, which covers its lower edge.
 * DSH asks a view that does so for these declarations on the element that it returns.
 */
const STYLE: ResonanceStyle = {
  ...THEME,
  '--resonance-inset-bottom': 'var(--dsh-composer-height, 0px)',
  zIndex: 1,
  flex: '1 1 0',
  blockSize: 'auto',
  minHeight: 0,
  marginBlock: '1px calc(-1 * var(--dsh-composer-height, 152px))',
  overflow: 'hidden',
}

/** An error of the Host comes with its `code`. DSH calls the parameters of its sentence `details`. */
function fromHost(error: unknown): unknown {
  if (typeof error !== 'object' || error === null || !('code' in error)) return error
  const known = classifyWorkbenchError({ code: error.code, params: 'details' in error ? error.details : undefined })
  return known === null ? error : new WorkbenchError(known.code, known.params, { cause: error })
}

function value<T>(result: RemoteResult<T>): T {
  if (result.ok) return result.value
  throw fromHost(result.error)
}

async function bytes(result: Promise<RemoteResult<Received>>): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await value(await result).bytes.arrayBuffer())
}

function apiFor(ctx: Pick<Context, 'get' | 'fileUpload'>, sessionId: SessionId, lifetime: AbortSignal): WorkbenchApi {
  const getRemote = (): WorkbenchRemote => {
    lifetime.throwIfAborted()
    const remote = ctx.get(`remote.${NAMESPACE}`) as WorkbenchRemote | undefined
    if (!remote) throw new WorkbenchError('workbench-unavailable')
    return remote
  }
  return {
    input: {
      kind: 'host',
      async retry() { value(await getRemote().mutate(sessionId, { kind: 'retryInput' }, lifetime)) },
    },
    async *watch(signal) {
      const handle = getRemote().watch(sessionId, AbortSignal.any([lifetime, signal]))
      try {
        yield* handle
      } catch (error) {
        throw fromHost(error)
      } finally {
        handle.dispose()
      }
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
      const { receiptId } = value(await ctx.fileUpload.upload(sessionId, file, file.name || undefined, lifetime))
      value(await getRemote().mutate(sessionId, { kind: 'replaceMaterial', materialId, receiptId }, lifetime))
    },
    async summon(selection) { value(await getRemote().summon(sessionId, selection, lifetime)) },
    async stop() { value(await getRemote().stop(sessionId, lifetime)) },
  }
}

export interface WorkbenchProps {
  readonly ctx: Pick<Context, 'get' | 'fileUpload'>
  readonly sessionId: SessionId
  /** Ends when the plugin stops. */
  readonly lifetime: AbortSignal
  readonly t: (key: WorkbenchKey, params?: Record<string, string | number>) => string
}

/** The canvas of one Session, in the look of DSH and with its components. */
export function Workbench({ ctx, sessionId, lifetime, t }: WorkbenchProps) {
  const api = useMemo(() => apiFor(ctx, sessionId, lifetime), [ctx, sessionId, lifetime])
  return <ResonanceCanvas sessionId={sessionId} api={api} t={t} primitives={PRIMITIVES} style={STYLE} />
}
