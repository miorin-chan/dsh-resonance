import type { Annotation, MaterialSummary } from '../../lib/core/contract.js'
import { cubicEdgePath } from '../../lib/core/geometry.js'
import type { Box } from '../../lib/core/layout.js'

export interface EdgesLayerProps {
  readonly annotations: readonly Annotation[]
  readonly materialsById: ReadonlyMap<string, MaterialSummary>
  readonly materialBoxes: ReadonlyMap<string, Box>
  readonly annotationBoxes: ReadonlyMap<string, Box>
  readonly lineageEdges: ReadonlySet<string> | null
}

export function EdgesLayer({
  annotations, materialsById, materialBoxes, annotationBoxes, lineageEdges,
}: EdgesLayerProps) {
  const paths: {
    readonly key: string
    readonly kind: 'anchor' | 'reply'
    readonly d: string
    readonly state: 'active' | 'dimmed' | 'normal'
  }[] = []

  const edgeState = (key: string): 'active' | 'dimmed' | 'normal' => {
    if (!lineageEdges) return 'normal'
    return lineageEdges.has(key) ? 'active' : 'dimmed'
  }

  for (const annotation of annotations) {
    const targetBox = annotationBoxes.get(annotation.id)
    if (!targetBox) continue

    if (annotation.anchor) {
      const material = materialsById.get(annotation.anchor.materialId)
      if (material) {
        const sourceBox = material.presentation === 'expanded'
          ? materialBoxes.get(material.id)
          : material.articleAnnotationId && material.articleAnnotationId !== annotation.id
            ? annotationBoxes.get(material.articleAnnotationId)
            : undefined
        if (sourceBox) {
          const key = `anchor:${material.id}->${annotation.id}`
          const { d } = cubicEdgePath(sourceBox, targetBox)
          paths.push({ key, kind: 'anchor', d, state: edgeState(key) })
        }
      }
    }

    for (const parentId of annotation.replyTo) {
      const parentBox = annotationBoxes.get(parentId)
      if (!parentBox) continue
      const key = `reply:${parentId}->${annotation.id}`
      const { d } = cubicEdgePath(parentBox, targetBox)
      paths.push({ key, kind: 'reply', d, state: edgeState(key) })
    }
  }

  return (
    <svg className="rc-edges-layer" aria-hidden="true">
      <defs>
        <marker id="rc-arrow-anchor" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 1 1.5 L 7 4 L 1 6.5 z" fill="currentColor" />
        </marker>
        <marker id="rc-arrow-reply" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 1 1.5 L 7 4 L 1 6.5 z" fill="currentColor" />
        </marker>
      </defs>
      {paths.map((edge) => (
        <path
          key={edge.key}
          d={edge.d}
          className="rc-edge-path"
          data-kind={edge.kind}
          data-state={edge.state}
          markerEnd={edge.kind === 'anchor' ? 'url(#rc-arrow-anchor)' : 'url(#rc-arrow-reply)'}
        />
      ))}
    </svg>
  )
}
