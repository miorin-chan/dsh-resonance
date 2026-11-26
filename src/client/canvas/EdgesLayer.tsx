import { memo, type CSSProperties } from 'react'
import type { Annotation } from '../../lib/core/contract.js'
import { cubicEdgePath } from '../../lib/core/geometry.js'
import type { Box } from '../../lib/core/layout.js'

export interface EdgesLayerProps {
  readonly annotations: readonly Annotation[]
  readonly annotationAnchorBoxes: ReadonlyMap<string, Box>
  readonly lineageEdges: ReadonlySet<string> | null
  readonly dimUnrelated?: boolean
  readonly strokeWidth?: number
}

export const EdgesLayer = memo(function EdgesLayer({
  annotations, annotationAnchorBoxes, lineageEdges, dimUnrelated = true, strokeWidth = 1.6,
}: EdgesLayerProps) {
  const paths: {
    readonly key: string
    readonly kind: 'reply'
    readonly d: string
    readonly state: 'active' | 'dimmed' | 'normal'
  }[] = []

  const edgeState = (key: string): 'active' | 'dimmed' | 'normal' => {
    if (!lineageEdges) return 'normal'
    if (lineageEdges.has(key)) return 'active'
    return dimUnrelated ? 'dimmed' : 'normal'
  }

  for (const annotation of annotations) {
    const targetBox = annotationAnchorBoxes.get(annotation.id)
    if (!targetBox) continue

    for (const parentId of annotation.replyTo) {
      const parentBox = annotationAnchorBoxes.get(parentId)
      if (!parentBox) continue
      if (parentBox === targetBox) continue
      const key = `reply:${parentId}->${annotation.id}`
      const { d } = cubicEdgePath(parentBox, targetBox)
      paths.push({ key, kind: 'reply', d, state: edgeState(key) })
    }
  }

  const orderedPaths = lineageEdges
    ? [
        ...paths.filter((edge) => edge.state !== 'active'),
        ...paths.filter((edge) => edge.state === 'active'),
      ]
    : paths

  return (
    <svg
      className="rc-edges-layer"
      aria-hidden="true"
      style={{ '--rc-edge-width': `${strokeWidth}px` } as CSSProperties}
    >
      <defs>
        <marker id="rc-arrow" viewBox="0 0 8 8" refX="6.5" refY="4" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
          <path d="M 1.5 1.8 L 6.8 4 L 1.5 6.2 L 2.7 4 z" fill="currentColor" />
        </marker>
      </defs>
      {orderedPaths.map((edge) => (
        <path
          key={edge.key}
          d={edge.d}
          className="rc-edge-path"
          data-kind={edge.kind}
          data-state={edge.state}
          markerEnd="url(#rc-arrow)"
        />
      ))}
    </svg>
  )
})
