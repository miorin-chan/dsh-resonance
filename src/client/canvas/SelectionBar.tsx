import { memo, useState } from 'react'
import {
  Button, IconBranchOutlineRegular, IconCloseOutlineRegular,
  IconLayersOutlineRegular, IconSparkleRegular, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { Annotation } from '../../lib/core/contract.js'
import { formatWorkbenchError, type Translate } from '../format.js'
import type { WorkbenchKey } from '../labels.js'

type ReplyErrorState =
  | { readonly kind: 'key'; readonly key: WorkbenchKey }
  | { readonly kind: 'error'; readonly error: unknown }
  | null

export interface SelectionBarProps {
  readonly selected: readonly Annotation[]
  readonly selecting: boolean
  readonly running: boolean
  readonly summonError: string | null
  onSummon(ids: readonly string[]): Promise<void>
  onReplySelection(ids: readonly string[], text: string): Promise<void>
  onClear(): void
  t: Translate
}

export const SelectionBar = memo(function SelectionBar({
  selected, selecting, running, summonError,
  onSummon, onReplySelection, onClear, t,
}: SelectionBarProps) {
  const [replyOpen, setReplyOpen] = useState(false)
  const [replyText, setReplyText] = useState('')
  const [replyBusy, setReplyBusy] = useState(false)
  const [replyError, setReplyError] = useState<ReplyErrorState>(null)
  const [summonBusy, setSummonBusy] = useState(false)

  if (selected.length === 0 && !selecting) return null

  const ids = selected.map((item) => item.id)
  const codes = selected.map((item) => item.code)
  const codeSummary = codes.length <= 4 ? codes.join(', ') : `${codes.slice(0, 4).join(', ')} +${codes.length - 4}`
  const replyErrorText = replyError
    ? (replyError.kind === 'key' ? t(replyError.key) : formatWorkbenchError(replyError.error, 'annotationError', t))
    : null

  async function submitReply() {
    if (replyBusy) return
    if (!replyText.trim()) {
      setReplyError({ kind: 'key', key: 'noTextOrAnchor' })
      return
    }
    setReplyBusy(true)
    setReplyError(null)
    try {
      await onReplySelection(ids, replyText.trim())
      setReplyText('')
      setReplyOpen(false)
    } catch (error) {
      setReplyError({ kind: 'error', error })
    } finally {
      setReplyBusy(false)
    }
  }

  async function triggerSummon() {
    if (summonBusy || running || ids.length === 0) return
    setSummonBusy(true)
    try {
      await onSummon(ids)
    } finally {
      setSummonBusy(false)
    }
  }

  return (
    <div className="rc-selection-dock" onPointerDown={(e) => e.stopPropagation()}>
      {replyOpen && selected.length > 0 && (
        <div className="rc-selection-reply-popover">
          <div className="rc-selection-reply-head">
            <span>{t('replyTargets', { count: selected.length })}</span>
            <span className="rc-muted">{codeSummary}</span>
          </div>
          <textarea
            className="rc-textarea"
            rows={3}
            autoFocus
            value={replyText}
            disabled={replyBusy}
            placeholder={t('replyPlaceholder')}
            onChange={(e) => setReplyText(e.currentTarget.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault()
                void submitReply()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setReplyOpen(false)
              }
            }}
          />
          {replyErrorText && <p className="rc-error-text" role="alert">{replyErrorText}</p>}
          <div className="rc-popover-actions">
            <Button variant="ghost" size="sm" onClick={() => setReplyOpen(false)} disabled={replyBusy}>
              {t('cancel')}
            </Button>
            <Button variant="primary" size="sm" onClick={() => void submitReply()} disabled={replyBusy}>
              {t('save')}
            </Button>
          </div>
        </div>
      )}

      {selected.length === 0 ? (
        <div className="rc-selection-bar rc-selection-hint">
          <IconLayersOutlineRegular size={14} />
          <span>{t('selectModeHint')}</span>
          <button type="button" className="rc-icon-btn" aria-label={t('dismiss')} onClick={onClear}>
            <IconCloseOutlineRegular size={14} />
          </button>
        </div>
      ) : (
        <div className="rc-selection-bar">
          <div className="rc-selection-summary">
            <strong>{t('selectedCount', { count: selected.length })}</strong>
            <span className="rc-muted">{codeSummary}</span>
          </div>
          <span className="rc-hud-sep" aria-hidden="true" />
          <div className="rc-selection-actions">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setReplyError(null)
                setReplyOpen((open) => !open)
              }}
            >
              <IconBranchOutlineRegular size={13} />
              <span>{t('replyToSelection')}</span>
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={running || summonBusy}
              onClick={() => void triggerSummon()}
            >
              <IconSparkleRegular size={13} />
              <span>{t('summon')}</span>
            </Button>
            <Tooltip label={t('clearSelection')} portal>
              <button
                type="button"
                className="rc-icon-btn"
                aria-label={t('clearSelection')}
                onClick={() => { setReplyOpen(false); onClear() }}
              >
                <IconCloseOutlineRegular size={14} />
              </button>
            </Tooltip>
          </div>
          {summonError && <p className="rc-error-text" role="alert">{summonError}</p>}
        </div>
      )}
    </div>
  )
})
