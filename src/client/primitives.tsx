import { useMemo, type ButtonHTMLAttributes, type ReactElement, type ReactNode } from 'react'
import * as DshPrimitives from '@deepseek-ai/dsh-client-ui-primitives'

export type UiButtonVariant = 'primary' | 'ghost' | 'outline' | 'toolbar'

export function UiButton({
  variant = 'outline',
  size = 'sm',
  icon,
  className,
  children,
  ...rest
}: {
  variant?: UiButtonVariant
  size?: 'md' | 'sm'
  icon?: ReactNode
  className?: string
  children?: ReactNode
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  const Native = DshPrimitives.Button
  if (typeof Native === 'function' || (typeof Native === 'object' && Native !== null)) {
    return (
      <Native variant={variant} size={size} icon={icon} className={className} {...rest}>
        {children}
      </Native>
    )
  }
  return (
    <button
      type={rest.type ?? 'button'}
      className={['rc-btn', className].filter(Boolean).join(' ')}
      data-variant={variant}
      data-size={size}
      {...rest}
    >
      {icon}
      {children}
    </button>
  )
}

export function UiTooltip({
  label,
  shortcutKeys,
  side = 'top',
  disabled,
  children,
}: {
  label: string
  shortcutKeys?: readonly string[]
  side?: 'top' | 'bottom' | 'left' | 'right'
  disabled?: boolean
  children: ReactElement
}) {
  const Native = DshPrimitives.Tooltip
  if (typeof Native === 'function') {
    return (
      <Native label={label} shortcutKeys={shortcutKeys} side={side} portal disabled={disabled}>
        {children}
      </Native>
    )
  }
  return children
}

export function UiMarkdown({
  text,
  streaming = false,
  variant = 'compact',
  copyLabel,
  copiedLabel,
  footnotesLabel,
}: {
  text: string
  streaming?: boolean
  variant?: 'body' | 'compact'
  copyLabel: string
  copiedLabel: string
  footnotesLabel: string
}) {
  const labels = useMemo(
    () => ({
      code: { copyLabel, copiedLabel },
      footnotes: footnotesLabel,
    }),
    [copyLabel, copiedLabel, footnotesLabel],
  )
  const Native = DshPrimitives.MarkdownText
  if (typeof Native === 'function' || (typeof Native === 'object' && Native !== null)) {
    return <Native text={text} streaming={streaming} labels={labels} variant={variant} omitHtml />
  }
  return <div className="rc-md-fallback">{text}</div>
}

export function UiLightbox({
  src,
  alt,
  dialogLabel,
  closeLabel,
  onClose,
}: {
  src: string
  alt: string
  dialogLabel: string
  closeLabel: string
  onClose: () => void
}) {
  const Native = DshPrimitives.ImageLightbox
  if (typeof Native === 'function') {
    return <Native src={src} alt={alt} labels={{ dialog: dialogLabel, close: closeLabel }} onClose={onClose} />
  }
  return (
    <div className="rc-lightbox-fallback" role="dialog" aria-label={dialogLabel} onClick={onClose}>
      <img src={src} alt={alt} />
      <button type="button" onClick={onClose}>{closeLabel}</button>
    </div>
  )
}

export function UiFileIcon({ path, size = 16, className }: { path: string; size?: number; className?: string }) {
  const Native = DshPrimitives.FileTypeIcon
  if (typeof Native === 'function') {
    return <Native path={path} size={size} className={className} />
  }
  return null
}

export function formatFileSize(bytes: number): string {
  if (typeof DshPrimitives.fileSizeText === 'function') {
    return DshPrimitives.fileSizeText(bytes)
  }
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function UiStateDot({
  state,
  size,
  className,
}: {
  state: 'done' | 'warning' | 'ongoing' | 'error' | 'idle'
  size?: number
  className?: string
}) {
  const Native = DshPrimitives.StateDot
  if (typeof Native === 'function') {
    return <Native state={state} size={size} className={className} />
  }
  return <span className={['rc-dot-fallback', className].filter(Boolean).join(' ')} data-state={state} aria-hidden="true" />
}

export function UiTextShimmer({
  children,
  active = true,
  className,
}: {
  children: ReactNode
  active?: boolean
  className?: string
}) {
  const Native = DshPrimitives.TextShimmer
  if (typeof Native === 'function' || (typeof Native === 'object' && Native !== null)) {
    return <Native active={active} className={className}>{children}</Native>
  }
  return <span className={className}>{children}</span>
}

function SvgIcon({ d, size = 14 }: { d: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  )
}

export function IconEdit() {
  const Native = DshPrimitives.IconEditOutlineRegular
  return typeof Native === 'function' ? <Native size={14} /> : <SvgIcon d="M11.5 2.5l2 2L5 13H3v-2l8.5-8.5z" />
}

export function IconReply() {
  const Native = DshPrimitives.IconBranchOutlineRegular
  return typeof Native === 'function' ? <Native size={14} /> : <SvgIcon d="M5 4v5a3 3 0 0 0 3 3h4M9 9l3 3-3 3" />
}

export function IconTrash() {
  const Native = DshPrimitives.IconTrashOutlineRegular
  return typeof Native === 'function' ? <Native size={14} /> : <SvgIcon d="M3 4h10M6 4V2.5h4V4M5 4v9h6V4" />
}

export function IconCheck() {
  const Native = DshPrimitives.IconCheckOutlineRegular
  return typeof Native === 'function' ? <Native size={14} /> : <SvgIcon d="M3 8.5l3.2 3.2L13 4.8" />
}

export function IconClose() {
  const Native = DshPrimitives.IconCloseOutlineRegular
  return typeof Native === 'function' ? <Native size={14} /> : <SvgIcon d="M4 4l8 8M12 4l-8 8" />
}

export function IconDownload() {
  const Native = DshPrimitives.IconDownloadOutlineRegular
  return typeof Native === 'function' ? <Native size={14} /> : <SvgIcon d="M8 2.5v8M5 7.5l3 3 3-3M3 13.5h10" />
}

export function IconFullscreen() {
  const Native = DshPrimitives.IconFullscreenOutlineRegular
  return typeof Native === 'function' ? <Native size={14} /> : <SvgIcon d="M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10" />
}

export function IconStop() {
  const Native = DshPrimitives.IconStopFillRegular
  return typeof Native === 'function' ? <Native size={14} /> : <SvgIcon d="M4.5 4.5h7v7h-7z" />
}

export function IconLink() {
  const Native = DshPrimitives.IconLinkOutlineRegular
  return typeof Native === 'function' ? <Native size={13} /> : <SvgIcon d="M6.5 9.5l3-3M5.5 7.5l-1.5 1.5a2.1 2.1 0 0 0 3 3L8.5 10.5M10.5 8.5L12 7a2.1 2.1 0 0 0-3-3L7.5 5.5" size={13} />
}

export function IconThink() {
  const Native = DshPrimitives.IconThinkOutlineRegular
  return typeof Native === 'function' ? <Native size={14} /> : <SvgIcon d="M8 2.5a4.5 4.5 0 0 0-2.5 8.2V12h5v-1.3A4.5 4.5 0 0 0 8 2.5zM6.5 13.8h3" />
}

export function IconChevron({ up = false }: { up?: boolean }) {
  const Native = up ? DshPrimitives.IconChevronUpOutlineRegular : DshPrimitives.IconChevronDownOutlineRegular
  return typeof Native === 'function' ? <Native size={14} /> : <SvgIcon d={up ? 'M4 10l4-4 4 4' : 'M4 6l4 4 4-4'} />
}

export function IconLayers() {
  const Native = DshPrimitives.IconLayersOutlineRegular
  return typeof Native === 'function' ? <Native size={14} /> : <SvgIcon d="M8 2.5l5.5 3L8 8.5 2.5 5.5 8 2.5zM2.5 8.5L8 11.5l5.5-3M2.5 11.5L8 14.5l5.5-3" />
}
