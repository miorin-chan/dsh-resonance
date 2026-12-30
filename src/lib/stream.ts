import type { FinishReason, StreamChunk } from '@deepseek-ai/dsh-llm'
import { WorkbenchError } from './resonance.js'

const succeeded = ({ kind }: FinishReason): boolean => kind === 'stop' || kind === 'tool-calls'

function isText(chunk: Extract<StreamChunk, { index: number }>): boolean {
  switch (chunk.type) {
    case 'text-delta': return true
    case 'block-start': return chunk.blockType === 'text'
    case 'block-end': return chunk.block.type === 'text'
    default: return false
  }
}

/**
 * Leaves the plain text of a model out, so that it answers on the canvas alone.
 * The replay data of the adapter lists the blocks in their order, and loses the same ones.
 */
export async function* toolOnly(source: AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
  /** The blocks in the order they came in, and which of them are text. */
  const blocks = new Map<number, boolean>()
  let calledTool = false
  for await (const chunk of source) {
    if ('index' in chunk) {
      const text = isText(chunk)
      blocks.set(chunk.index, text)
      if (text) continue
      if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') calledTool = true
      yield chunk
      continue
    }
    if (chunk.type !== 'finish') {
      yield chunk
      continue
    }
    if (succeeded(chunk.reason) && !calledTool) throw new WorkbenchError('no-tool-calls')
    const dropped = [...blocks.values()]
    const { replayState } = chunk
    if (!replayState?.blocks || !dropped.includes(true)) yield chunk
    else if (replayState.blocks.length !== dropped.length) yield { type: 'finish', reason: chunk.reason }
    else yield { ...chunk, replayState: { ...replayState, blocks: replayState.blocks.filter((_, index) => !dropped[index]) } }
  }
}
