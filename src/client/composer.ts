import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import type { CommandClaim, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { MAX_TEXT, type Anchor, type Annotation, type Mutation } from '../lib/contract.js'
import type { NS } from './labels.js'

const name = 'resonance-annotation'
const token = `/${name} `

export interface AnnotationDraft {
  readonly base: Annotation | undefined
  readonly anchor: Anchor | null
  replyTo: readonly string[]
}

export interface ComposerEdit {
  readonly text: string
  readonly hint: string
  readonly annotation?: AnnotationDraft
  mutation(text: string): Mutation
}

export interface WorkbenchComposer {
  open(edit: ComposerEdit): boolean
  cancel(): void
}

export type ComposerEditState = 'claimed' | 'submitting' | null

export function resonanceEditState(state: InputState | undefined): ComposerEditState {
  if (state?.claim?.name !== name) return null
  return state.phase === 'claimed' || state.phase === 'submitting' ? state.phase : null
}

export function installComposerEdits(
  ctx: Context,
  t: TranslateNS<typeof NS>,
  mutate: (sessionId: SessionId, operation: Mutation) => Promise<void>,
) {
  const edits = new Map<SessionId, ComposerEdit>()
  const inputFor = (sessionId: SessionId) => {
    const binding = ctx.sessions.binding(sessionId)
    return binding && ctx.conversation.input.for(binding.ctx)
  }
  const claim = (sessionId: SessionId, edit?: ComposerEdit): CommandClaim => ({
    name, token, hint: edit?.hint ?? t('composerEditExpired'),
    async submit(text) {
      if (edit === undefined || edits.get(sessionId) !== edit) return { kind: 'error', text: t('composerEditExpired') }
      if (text.length > MAX_TEXT) return { kind: 'error', text: t('textTooLong', { limit: MAX_TEXT }) }
      try {
        await mutate(sessionId, edit.mutation(text))
        if (edits.get(sessionId) === edit) edits.delete(sessionId)
        return { kind: 'success' }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : t('annotationError') }
      }
    },
  })

  ctx.effect(() => ctx.inputTriggers.registerSource({
    trigger: '/', name,
    async candidates() { return [] },
    onPick() { return undefined },
    async matchClaim({ sessionId }, draftToken) {
      if (draftToken.trimEnd() === token.trimEnd()) return claim(sessionId, edits.get(sessionId))
    },
    async matchEnter({ sessionId }, line) {
      if (line === token.trimEnd() || line.startsWith(token)) return { claim: claim(sessionId) }
    },
  }), 'resonance: annotation composer')

  return {
    target(sessionId: SessionId | undefined, state: InputState | undefined): ComposerEdit | undefined {
      if (sessionId !== undefined && resonanceEditState(state) !== null) return edits.get(sessionId)
    },
    forSession(sessionId: SessionId): WorkbenchComposer {
      return {
        open(edit) {
          const input = inputFor(sessionId)
          if (!input) return false
          const state = input.state.getSnapshot()
          if (resonanceEditState(state) !== null) {
            input.focus()
            return false
          }
          if (state.phase !== 'plain' || state.draft.trim() || state.attachmentIds.length > 0) {
            input.notify('error', t('composerDraftInUse'))
            input.focus()
            return false
          }
          input.setDraft(edit.text)
          const draftRev = input.state.getSnapshot().draftRev
          edits.set(sessionId, edit)
          if (!input.beginCommand(claim(sessionId, edit), { start: 0, end: 0, draftRev })) {
            edits.delete(sessionId)
            input.setDraft(state.draft)
            return false
          }
          input.focus()
          return true
        },
        cancel() {
          const input = inputFor(sessionId)
          if (!input) return
          const state = input.state.getSnapshot()
          if (resonanceEditState(state) !== 'claimed') return
          const canceled = edits.delete(sessionId)
          // A restored chip can outlive its target. Keep its text when releasing it.
          input.setDraft(canceled ? '' : state.draft.slice(token.trimEnd().length).replace(/^ /, ''))
          input.focus()
        },
      }
    },
  }
}
