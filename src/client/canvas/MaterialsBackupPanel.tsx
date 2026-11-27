import { memo } from 'react'
import {
  Button, FileTypeIcon, fileSizeText, IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular, IconCloseOutlineRegular, StateDot, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { MaterialBackupState, MaterialPresentation, MaterialSummary } from '../../lib/core/contract.js'
import { formatWorkbenchError, type Translate } from '../format.js'

export interface MaterialsBackupPanelProps {
  readonly materials: readonly MaterialSummary[]
  readonly materialJumpTooltips?: ReadonlyMap<string, string>
  readonly busy: boolean
  readonly error: unknown
  onBackup(materialId?: string): Promise<void>
  onRemoveBackup(materialId?: string): Promise<void>
  onTogglePresent?(materialId: string, next: MaterialPresentation): void
  onJump(materialId: string): void
  onClose(): void
  t: Translate
}

function statusOf(material: MaterialSummary): MaterialBackupState {
  return material.backupState ?? 'global'
}

export const MaterialsBackupPanel = memo(function MaterialsBackupPanel({
  materials, materialJumpTooltips, busy, error, onBackup, onRemoveBackup, onTogglePresent, onJump, onClose, t,
}: MaterialsBackupPanelProps) {
  const backedCount = materials.filter((item) => statusOf(item) === 'workspace').length
  const globalCount = materials.filter((item) => statusOf(item) === 'global').length

  return (
    <section
      className="rc-index-panel rc-backup-panel"
      aria-label={t('workspaceBackupsTitle')}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          onClose()
        }
      }}
    >
      <header className="rc-index-head">
        <span className="rc-panel-title">
          <strong>{t('materialsPanelTitle')}</strong>
          <span className="rc-panel-count">{backedCount}/{materials.length}</span>
        </span>
        <button type="button" className="rc-icon-btn" aria-label={t('dismiss')} onClick={onClose}>
          <IconCloseOutlineRegular size={14} />
        </button>
      </header>

      <ul className="rc-index-list">
        {materials.map((material) => {
          const status = statusOf(material)
          const dotState = status === 'workspace' ? 'done' : status === 'missing' ? 'error' : 'idle'
          const statusLabel = status === 'workspace'
            ? t('backupStatusWorkspace')
            : status === 'missing'
              ? t('materialMissingBadge')
              : t('backupStatusGlobal')
          const isExpanded = material.presentation === 'expanded'
          const presentLabel = t(isExpanded ? 'collapseMaterial' : 'expandReader')

          const jumpLabel = materialJumpTooltips?.get(material.id) ?? t('jumpTo', { target: `${material.code} ${material.name}` })
          return (
            <li key={material.id} className="rc-index-row rc-backup-row">
              <Tooltip label={jumpLabel} portal>
                <button type="button" className="rc-index-jump" onClick={() => onJump(material.id)}>
                  <span className="rc-index-meta">
                    <span className="rc-code-pill rc-code-pill-material">{material.code}</span>
                    <FileTypeIcon path={material.name} size={14} />
                    <span className="rc-backup-name">{material.name}</span>
                  </span>
                  <span className="rc-backup-status">
                    <StateDot state={dotState} size={7} />
                    <span>{statusLabel}</span>
                    <span>·</span>
                    <span>{fileSizeText(material.bytes)}</span>
                  </span>
                </button>
              </Tooltip>
              <div className="rc-backup-row-action">
                {onTogglePresent && (
                  <Tooltip label={presentLabel} portal>
                    <button
                      type="button"
                      className="rc-icon-btn"
                      aria-label={presentLabel}
                      disabled={busy}
                      onClick={() => onTogglePresent(material.id, isExpanded ? 'collapsed' : 'expanded')}
                    >
                      {isExpanded ? <IconChevronUpOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />}
                    </button>
                  </Tooltip>
                )}
                {status === 'global' && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => void onBackup(material.id)}
                  >
                    {t('backupOneToWorkspace')}
                  </Button>
                )}
                {status === 'workspace' && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => void onRemoveBackup(material.id)}
                  >
                    {t('removeBackup')}
                  </Button>
                )}
              </div>
            </li>
          )
        })}
      </ul>

      <footer className="rc-backup-footer">
        <p className="rc-backup-hint">{t('workspaceBackupsHint')}</p>
        {error !== null && (
          <p className="rc-error-text" role="alert">{formatWorkbenchError(error, 'backupActionError', t)}</p>
        )}
        <div className="rc-backup-actions">
          <Button
            variant="primary"
            size="sm"
            disabled={busy || globalCount === 0}
            onClick={() => void onBackup()}
          >
            {t('backupAllToWorkspace')}
          </Button>
          {backedCount > 0 && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void onRemoveBackup()}
            >
              {t('removeAllBackups')}
            </Button>
          )}
        </div>
      </footer>
    </section>
  )
})
