declare module '@deepseek-ai/dsh-client-ui-primitives' {
  export type ButtonVariant = 'primary' | 'ghost' | 'outline' | 'toolbar'

  export const Button: import('react').ForwardRefExoticComponent<{
    variant?: ButtonVariant
    size?: 'md' | 'sm'
    icon?: import('react').ReactNode
    className?: string | undefined
    children?: import('react').ReactNode
  } & import('react').ButtonHTMLAttributes<HTMLButtonElement> & import('react').RefAttributes<HTMLButtonElement>>

  export type TooltipSide = 'top' | 'bottom' | 'left' | 'right'

  export function Tooltip(props: {
    label: string | (() => string)
    shortcutKeys?: readonly string[] | undefined
    side?: TooltipSide
    align?: 'center' | 'end'
    portal?: boolean
    disabled?: boolean
    children: import('react').ReactElement
  }): import('react').JSX.Element

  export interface MarkdownCodeLabels {
    copyLabel: string
    copiedLabel: string
  }

  export interface MarkdownLabels {
    code: MarkdownCodeLabels
    footnotes: string
  }

  export const MarkdownText: import('react').ComponentType<{
    text: string
    streaming?: boolean
    labels: MarkdownLabels
    variant?: 'body' | 'compact'
    omitHtml?: boolean
    textInteractionSource?: boolean
  }>

  export interface ImageLightboxLabels {
    dialog: string
    close: string
  }

  export function ImageLightbox(props: {
    src: string
    alt: string
    labels: ImageLightboxLabels
    onClose: () => void
  }): import('react').ReactPortal

  export function FileTypeIcon(props: {
    readonly path: string
    size?: number | undefined
    className?: string | undefined
  }): import('react').ReactNode

  export function fileSizeText(bytes: number): string

  export type StateDotState = 'done' | 'warning' | 'ongoing' | 'error' | 'idle'

  export function StateDot(props: {
    state: StateDotState
    size?: number | undefined
    className?: string | undefined
    appearance?: 'dot' | 'step'
  }): import('react').JSX.Element

  export const TextShimmer: import('react').ComponentType<{
    children: import('react').ReactNode
    active?: boolean | undefined
    className?: string | undefined
    contentClassName?: string | undefined
  }>

  export interface IconProps {
    size?: number | undefined
    className?: string | undefined
  }

  export const IconCheckOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconCloseOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconEditOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconChevronDownOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconChevronUpOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconLayersOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconBranchOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconTrashOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconDownloadOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconFullscreenOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconStopFillRegular: (props: IconProps) => import('react').JSX.Element
  export const IconLinkOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconThinkOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconDatabaseOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconDeliverDocRegular: (props: IconProps) => import('react').JSX.Element
  export const IconDragHandleOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconFlatListOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconGoalOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconListPenOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconSearchOutlineRegular: (props: IconProps) => import('react').JSX.Element
  export const IconSparkleRegular: (props: IconProps) => import('react').JSX.Element
}
