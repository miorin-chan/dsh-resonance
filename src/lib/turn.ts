import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { buildSummonPrompt, WorkbenchError, type ReadonlyWorkbenchRecord, type RunResult } from './resonance.js'

export const SUMMON_SOURCE = 'resonance-summon'
export const MATERIAL_SOURCE = 'resonance-original'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'resonance-summon': { kind: typeof SUMMON_SOURCE }
    'resonance-original': { kind: typeof MATERIAL_SOURCE }
  }
}

export function summonMessage(record: ReadonlyWorkbenchRecord, selection: readonly string[]): UserMessage {
  return {
    id: randomUUID() as MessageId,
    role: 'user',
    source: { kind: SUMMON_SOURCE },
    content: [{ type: 'text', text: buildSummonPrompt(record, selection) }],
  }
}

export interface ActiveRun {
  readonly agent: Agent
  readonly messageId: MessageId
  readonly turn: number
  entered: boolean
  finished: boolean
  stopping: boolean
}

/** DSH ends a turn with the message of the error, and gives any error that is not its own the code `UNKNOWN`. */
const NO_TOOL_CALLS = new WorkbenchError('no-tool-calls').message

export function resultOfRun(run: ActiveRun, reason: Extract<SessionEvent, { type: 'turn/end' }>['data']['reason']): RunResult {
  const id = run.messageId
  if (reason.kind === 'completed' && run.finished) return { kind: 'completed', id }
  if (reason.kind === 'aborted' && (run.stopping || reason.reason.kind === 'user')) return { kind: 'stopped', id }
  if (reason.kind === 'error') {
    const { message } = reason.error
    return message === NO_TOOL_CALLS ? { kind: 'failed', id, code: 'no-tool-calls' } : { kind: 'failed', id, code: 'error', message }
  }
  if (reason.kind === 'max-tokens') return { kind: 'failed', id, code: 'max-tokens' }
  return { kind: 'failed', id, code: 'unfinished' }
}
