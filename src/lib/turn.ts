import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import {
  buildSummonPrompt, classifyWorkbenchError, toolOnly,
  type RunState, type WorkbenchRecord,
} from './resonance.js'

export { toolOnly }

export const SUMMON_SOURCE = 'resonance-summon'
export const MATERIAL_SOURCE = 'resonance-original'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'resonance-summon': { kind: typeof SUMMON_SOURCE }
    'resonance-original': { kind: typeof MATERIAL_SOURCE }
  }
}

export function summonMessage(record: WorkbenchRecord, selection: readonly string[]): UserMessage {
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

export function resultOfRun(run: ActiveRun, reason: Extract<SessionEvent, { type: 'turn/end' }>['data']['reason']): RunState {
  const id = run.messageId
  if (reason.kind === 'completed' && run.finished) return { kind: 'completed', id }
  if (reason.kind === 'aborted' && (run.stopping || reason.reason.kind === 'user')) return { kind: 'stopped', id }
  if (reason.kind === 'error') {
    const classified = classifyWorkbenchError(reason.error)
    if (classified?.code === 'no-tool-calls') return { kind: 'failed', id, code: 'no-tool-calls' }
    return { kind: 'failed', id, code: 'error', message: reason.error.message }
  }
  if (reason.kind === 'max-tokens') return { kind: 'failed', id, code: 'max-tokens' }
  return { kind: 'failed', id, code: 'unfinished' }
}
