import type { ActivityFocus, ActivityStep, InputFailure, RunState } from '../lib/core/contract.js'
import { classifyWorkbenchError, type WorkbenchErrorCode, type WorkbenchErrorParams } from '../lib/core/errors.js'
import type { WorkbenchKey } from './labels.js'

export type Translate = (key: WorkbenchKey, vars?: Record<string, string | number>) => string

export interface MarkdownLabels {
  readonly code: { readonly copyLabel: string; readonly copiedLabel: string }
  readonly footnotes: string
}

const markdownLabelsCache = new WeakMap<Translate, MarkdownLabels>()

export function markdownLabels(t: Translate): MarkdownLabels {
  let cached = markdownLabelsCache.get(t)
  if (!cached) {
    cached = {
      code: { copyLabel: t('copy'), copiedLabel: t('copied') },
      footnotes: t('footnotes'),
    }
    markdownLabelsCache.set(t, cached)
  }
  return cached
}

const ERROR_KEY_BY_CODE: Readonly<Record<WorkbenchErrorCode, WorkbenchKey>> = {
  'workbench-unavailable': 'errWorkbenchUnavailable',
  'owner-only': 'errOwnerOnly',
  'wrong-preset': 'errWrongPreset',
  'workspace-required': 'errWorkspaceRequired',
  'material-not-found': 'errMaterialNotFound',
  'material-source-missing': 'errMaterialSourceMissing',
  'staged-upload-missing': 'errStagedUploadMissing',
  'annotation-not-found': 'errAnnotationNotFound',
  'annotation-version-not-found': 'errAnnotationVersionNotFound',
  'annotation-conflict': 'errAnnotationConflict',
  'insight-empty': 'errInsightEmpty',
  'self-reply': 'errSelfReply',
  'reply-cycle': 'errReplyCycle',
  'anchor-format-mismatch': 'errAnchorFormatMismatch',
  'article-anchor-fixed': 'errArticleAnchorFixed',
  'quote-mismatch': 'errQuoteMismatch',
  'retry-while-busy': 'errRetryWhileBusy',
  'too-many-files': 'errTooManyFiles',
  'text-too-long': 'errTextTooLong',
  'file-too-large': 'errFileTooLarge',
  'file-length-changed': 'errFileLengthChanged',
  'empty-selection': 'errEmptySelection',
  'duplicate-ids': 'errDuplicateIds',
  'tools-unavailable': 'errToolsUnavailable',
  'response-busy': 'errResponseBusy',
  'pending-messages': 'errPendingMessages',
  'no-active-response': 'errNoActiveResponse',
  'no-tool-calls': 'errNoToolCalls',
  'pdf-page-out-of-range': 'errPdfPageOutOfRange',
  'rect-out-of-bounds': 'errRectOutOfBounds',
  'text-span-mismatch': 'errTextSpanMismatch',
  'annotation-inline-unsupported': 'errAnnotationInlineUnsupported',
}

export function formatErrorCode(
  code: WorkbenchErrorCode,
  params: WorkbenchErrorParams | undefined,
  t: Translate,
): string {
  return t(ERROR_KEY_BY_CODE[code], params)
}

export function formatWorkbenchError(error: unknown, fallbackKey: WorkbenchKey, t: Translate): string {
  const classified = classifyWorkbenchError(error)
  if (classified) return formatErrorCode(classified.code, classified.params, t)
  if (error instanceof Error && error.message.trim()) return `${t(fallbackKey)} (${error.message.trim()})`
  if (typeof error === 'string' && error.trim()) return `${t(fallbackKey)} (${error.trim()})`
  return t(fallbackKey)
}

export function formatInputError(error: InputFailure, t: Translate): string {
  const parts = [t('saveMaterialsError')]
  if (error.code) parts.push(formatErrorCode(error.code, error.params, t))
  else if (error.message?.trim()) parts.push(error.message.trim())
  if (error.recordedInHistory) parts.push(t('errInputRecordedInHistory'))
  return parts.join(' ')
}

function clipQuery(query: string, max = 28): string {
  const normalized = query.replace(/\s+/g, ' ').trim()
  if (normalized.length <= max) return normalized
  let cut = max - 1
  if (cut > 0) {
    const prev = normalized.charCodeAt(cut - 1)
    const next = normalized.charCodeAt(cut)
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) cut--
  }
  return `${normalized.slice(0, cut)}…`
}

export function formatFocus(focus: ActivityFocus, t: Translate): string {
  switch (focus.kind) {
    case 'thinking':
      return t('thinking')
    case 'listing-annotations':
      return focus.query
        ? t('stepSearchingAnnotations', { query: clipQuery(focus.query) })
        : t('stepListingAnnotations')
    case 'reading-annotations':
      return t('stepReadingAnnotations', { codes: focus.codes.slice(0, 4).join(', ') })
    case 'listing-materials':
      return t('stepListingMaterials')
    case 'reading-material':
      return focus.page !== undefined
        ? t('stepReadingMaterialPage', { code: focus.materialCode, page: focus.page })
        : t('stepReadingMaterial', { code: focus.materialCode })
    case 'searching-materials':
      return focus.materialCode
        ? t('stepSearchingMaterial', { code: focus.materialCode, query: clipQuery(focus.query) })
        : t('stepSearchingMaterials', { query: clipQuery(focus.query) })
    case 'writing-annotation':
      return t('stepWritingAnnotation')
    case 'editing-annotation':
      return t('stepEditingAnnotation', { code: focus.targetCode })
    case 'flagging-deletion':
      return t(focus.pending ? 'stepFlaggingDeletion' : 'stepUnflaggingDeletion', { code: focus.targetCode })
    case 'finishing':
      return t('stepFinishing')
  }
}

export function formatStep(step: ActivityStep, t: Translate): string {
  if (step.status === 'error') {
    if (step.errorCode) return formatErrorCode(step.errorCode, step.errorParams, t)
    if (step.errorMessage?.trim()) return step.errorMessage.trim()
  }
  const { detail } = step
  switch (detail.kind) {
    case 'list-annotations':
      if (detail.codes?.length) {
        const codes = detail.codes.slice(0, 4).join(', ')
        return t(step.status === 'done' ? 'stepReadAnnotations' : 'stepReadingAnnotations', { codes })
      }
      if (detail.query) {
        const q = clipQuery(detail.query)
        return step.status === 'done' && detail.count !== undefined
          ? t('stepSearchedAnnotations', { count: detail.count, query: q })
          : t('stepSearchingAnnotations', { query: q })
      }
      return step.status === 'done' && detail.count !== undefined
        ? t('stepListedAnnotations', { count: detail.count })
        : t('stepListingAnnotations')
    case 'list-materials':
      return step.status === 'done' && detail.count !== undefined
        ? t('stepListedMaterials', { count: detail.count })
        : t('stepListingMaterials')
    case 'read-material':
      if (step.status === 'done') {
        return detail.page !== undefined
          ? t('stepReadMaterialPage', { code: detail.materialCode, page: detail.page })
          : t('stepReadMaterial', { code: detail.materialCode })
      }
      return detail.page !== undefined
        ? t('stepReadingMaterialPage', { code: detail.materialCode, page: detail.page })
        : t('stepReadingMaterial', { code: detail.materialCode })
    case 'search-materials': {
      const q = clipQuery(detail.query)
      if (step.status === 'done' && detail.matchCount !== undefined) {
        return detail.materialCode
          ? t('stepSearchedMaterial', { code: detail.materialCode, count: detail.matchCount, query: q })
          : t('stepSearchedMaterials', { count: detail.matchCount, query: q })
      }
      return detail.materialCode
        ? t('stepSearchingMaterial', { code: detail.materialCode, query: q })
        : t('stepSearchingMaterials', { query: q })
    }
    case 'add-annotation':
      return detail.createdCode
        ? t('stepAddedAnnotation', { code: detail.createdCode })
        : t('stepWritingAnnotation')
    case 'edit-annotation':
      return t(step.status === 'done' ? 'stepUpdatedAnnotation' : 'stepEditingAnnotation', { code: detail.targetCode })
    case 'mark-deletion':
      if (step.status === 'done') {
        return t(detail.pending ? 'stepFlaggedDeletion' : 'stepKeptAnnotation', { code: detail.targetCode })
      }
      return t(detail.pending ? 'stepFlaggingDeletion' : 'stepUnflaggingDeletion', { code: detail.targetCode })
    case 'finish-response':
      return t(step.status === 'done' ? 'runCompleted' : 'stepFinishing')
  }
}

export function formatRunFailure(run: Extract<RunState, { kind: 'failed' }>, t: Translate): string {
  switch (run.code) {
    case 'max-tokens':
      return t('runFailMaxTokens')
    case 'unfinished':
      return t('runFailUnfinished')
    case 'no-tool-calls':
      return t('runFailNoToolCalls')
    case 'session-closed':
      return t('runFailSessionClosed')
    case 'error':
      return run.message?.trim() ? formatWorkbenchError(run.message, 'runFailed', t) : ''
  }
}
