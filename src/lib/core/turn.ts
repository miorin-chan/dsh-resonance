import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FinishReason, MessageId, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { buildSummonPrompt } from './context.js'
import type { RunState } from './contract.js'
import { classifyWorkbenchError, WorkbenchError } from './errors.js'
import type { WorkbenchRecord } from './schema.js'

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

/** Keep tools and reasoning while preserving the adapter's block-aligned replay data. */
export async function* toolOnly(source: AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
  const positions = new Map<number, boolean>()
  let toolEnded = false
  for await (const chunk of source) {
    if ('index' in chunk) {
      const text = chunk.type === 'text-delta'
        || (chunk.type === 'block-start' && chunk.blockType === 'text')
        || (chunk.type === 'block-end' && chunk.block.type === 'text')
      positions.set(chunk.index, text || positions.get(chunk.index) === true)
      if (positions.get(chunk.index)) continue
      if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') toolEnded = true
      yield chunk
      continue
    }
    if (chunk.type === 'finish') {
      if (success(chunk.reason) && !toolEnded) {
        throw new WorkbenchError('no-tool-calls', 'The model returned no tool calls. Use annotation tools and finish_response.')
      }
      const replay = chunk.replayState
      if (replay?.blocks && [...positions.values()].some(Boolean)) {
        if (replay.blocks.length === positions.size) {
          const dropped = [...positions.values()]
          yield { ...chunk, replayState: { ...replay, blocks: replay.blocks.filter((_, index) => !dropped[index]) } }
        } else {
          yield { type: 'finish', reason: chunk.reason }
        }
        continue
      }
    }
    yield chunk
  }
}

function success(reason: FinishReason): boolean {
  return reason.kind === 'stop' || reason.kind === 'tool-calls'
}
