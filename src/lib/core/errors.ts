export const WORKBENCH_ERROR_CODES = [
  'workbench-unavailable',
  'owner-only',
  'wrong-preset',
  'workspace-required',
  'material-not-found',
  'material-source-missing',
  'staged-upload-missing',
  'annotation-not-found',
  'annotation-version-not-found',
  'annotation-conflict',
  'insight-empty',
  'self-reply',
  'reply-cycle',
  'anchor-format-mismatch',
  'article-anchor-fixed',
  'quote-mismatch',
  'retry-while-busy',
  'too-many-files',
  'text-too-long',
  'file-too-large',
  'file-length-changed',
  'empty-selection',
  'duplicate-ids',
  'tools-unavailable',
  'response-busy',
  'pending-messages',
  'no-active-response',
  'no-tool-calls',
  'pdf-page-out-of-range',
  'rect-out-of-bounds',
  'text-span-mismatch',
  'annotation-inline-unsupported',
] as const

export type WorkbenchErrorCode = (typeof WORKBENCH_ERROR_CODES)[number]
export type WorkbenchErrorParams = Readonly<Record<string, string | number>>

export interface ClassifiedWorkbenchError {
  readonly code: WorkbenchErrorCode
  readonly params?: WorkbenchErrorParams
}

const KNOWN_CODES = new Set<string>(WORKBENCH_ERROR_CODES)

export class WorkbenchError extends Error {
  readonly code: WorkbenchErrorCode
  readonly params?: WorkbenchErrorParams

  constructor(code: WorkbenchErrorCode, message: string, params?: WorkbenchErrorParams, options?: ErrorOptions) {
    super(message, options)
    this.name = 'WorkbenchError'
    this.code = code
    if (params !== undefined) this.params = params
  }
}

const EXACT_MESSAGE_MAP: Readonly<Record<string, WorkbenchErrorCode>> = {
  'The Resonance workbench is unavailable.': 'workbench-unavailable',
  'This workbench belongs to the Host owner.': 'owner-only',
  'Open a session with the Resonance preset.': 'wrong-preset',
  'Open a Resonance session inside a workspace directory.': 'workspace-required',
  'This original does not belong to the current workbench.': 'material-not-found',
  'The original file is missing.': 'material-source-missing',
  'The uploaded file is no longer available. Please upload it again.': 'staged-upload-missing',
  'This annotation is no longer in the workbench.': 'annotation-not-found',
  'This annotation version does not exist.': 'annotation-version-not-found',
  'This annotation has changed. Review its latest revision.': 'annotation-conflict',
  'An insight needs text or an original position.': 'insight-empty',
  'An annotation cannot reply to itself.': 'self-reply',
  'Annotations cannot form a reply cycle.': 'reply-cycle',
  'The position does not match the original format.': 'anchor-format-mismatch',
  'The article annotation stays linked to its original.': 'article-anchor-fixed',
  'The quoted text does not match the original.': 'quote-mismatch',
  'Wait for the current turn to finish before retrying the save.': 'retry-while-busy',
  'Each original must be 20 MiB or smaller.': 'file-too-large',
  'The original file length changed.': 'file-length-changed',
  'Select at least one annotation.': 'empty-selection',
  'IDs must be distinct.': 'duplicate-ids',
  'replyTo targets must be distinct.': 'duplicate-ids',
  'The Resonance preset tools are unavailable.': 'tools-unavailable',
  'Wait for the current response or stop it first.': 'response-busy',
  'Clear pending chat messages before summoning the model.': 'pending-messages',
  'The workbench has no active response.': 'no-active-response',
  'The model returned no tool calls. Use annotation tools and finish_response.': 'no-tool-calls',
  'The rectangle must be inside the page.': 'rect-out-of-bounds',
  'The text span must match the quote length.': 'text-span-mismatch',
  'This annotation cannot be inlined.': 'annotation-inline-unsupported',
}

const SUBSTRING_MESSAGE_MAP: readonly (readonly [string, WorkbenchErrorCode])[] = [
  ['IDs must be distinct.', 'duplicate-ids'],
  ['Select at least one annotation.', 'empty-selection'],
  ['The rectangle must be inside the page.', 'rect-out-of-bounds'],
  ['The text span must match the quote length.', 'text-span-mismatch'],
  ['The original file is missing.', 'material-source-missing'],
  ['The uploaded file is no longer available. Please upload it again.', 'staged-upload-missing'],
]

function isErrorParams(value: unknown): value is WorkbenchErrorParams {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Object.values(value).every((v) => typeof v === 'string' || typeof v === 'number')
}

export function classifyWorkbenchError(error: unknown): ClassifiedWorkbenchError | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const candidate = (error as { code?: unknown; params?: unknown })
    if (typeof candidate.code === 'string' && KNOWN_CODES.has(candidate.code)) {
      return isErrorParams(candidate.params)
        ? { code: candidate.code as WorkbenchErrorCode, params: candidate.params }
        : { code: candidate.code as WorkbenchErrorCode }
    }
  }

  const message = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : typeof error === 'object' && error !== null && 'message' in error && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : ''
  if (!message) return null

  const exact = EXACT_MESSAGE_MAP[message]
  if (exact !== undefined) return { code: exact }

  const tooManyFiles = message.match(/A submission can include at most (\d+) attachments\./)
  if (tooManyFiles) return { code: 'too-many-files', params: { max: Number(tooManyFiles[1]) } }

  const textTooLong = message.match(/An insight must be at most (\d+) characters\./)
  if (textTooLong) return { code: 'text-too-long', params: { max: Number(textTooLong[1]) } }

  const pdfPages = message.match(/This PDF has (\d+) pages\./)
  if (pdfPages) return { code: 'pdf-page-out-of-range', params: { pages: Number(pdfPages[1]) } }

  for (const [needle, code] of SUBSTRING_MESSAGE_MAP) {
    if (message.includes(needle)) return { code }
  }

  return null
}
