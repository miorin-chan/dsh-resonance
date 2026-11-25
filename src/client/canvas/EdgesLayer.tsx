import { memo, type CSSProperties } from 'react'
import { isInPlaceAnchorAnnotation, type Annotation, type MaterialSummary } from '../../lib/core/contract.js'
import { anchorWorldRect, cubicEdgePath, type MaterialAnchorGeometry } from '../../lib/core/geometry.js'
import type { Box } from '../../lib/core/layout.js'

export interface EdgesLayerProps {
  readonly annotations: readonly Annotation[]
  readonly materialsById: ReadonlyMap<string, MaterialSummary>
  readonly materialBoxes: ReadonlyMap<string, Box>
  readonly materialGeometries: ReadonlyMap<string, MaterialAnchorGeometry>
  readonly annotationBoxes: ReadonlyMap<string, Box>
  readonly annotationAnchorBoxes: ReadonlyMap<string, Box>
  readonly lineageEdges: ReadonlySet<string> | null
  readonly dimUnrelated?: boolean
  readonly strokeWidth?: number
}

export const EdgesLayer = memo(function EdgesLayer({
  annotations, materialsById, materialBoxes, materialGeometries,
  annotationBoxes, annotationAnchorBoxes, lineageEdges, dimUnrelated = true, strokeWidth = 1.6,
}: EdgesLayerProps) {
  const paths: {
    readonly key: string
    readonly kind: 'anchor' | 'reply'
    readonly source?: 'expanded' | 'collapsed'
    readonly d: string
    readonly state: 'active' | 'dimmed' | 'normal'
  }[] = []

  const edgeState = (key: string): 'active' | 'dimmed' | 'normal' => {
    if (!lineageEdges) return 'normal'
    if (lineageEdges.has(key)) return 'active'
    return dimUnrelated ? 'dimmed' : 'normal'
  }

  for (const annotation of annotations) {
    const inPlace = isInPlaceAnchorAnnotation(annotation)
    const anchorMat = annotation.anchor?.kind === 'article'
      ? materialsById.get(annotation.anchor.materialId)
      : undefined
    const hiddenArticle = anchorMat?.presentation === 'expanded' && anchorMat.articleAnnotationId === annotation.id
    const targetBox = (inPlace || hiddenArticle)
      ? annotationAnchorBoxes.get(annotation.id)
      : annotationBoxes.get(annotation.id)
    if (!targetBox) continue

    if (annotation.anchor && !inPlace && !hiddenArticle) {
      const material = materialsById.get(annotation.anchor.materialId)
      if (material) {
        let sourceBox: Box | undefined
        if (material.presentation === 'expanded') {
          const matBox = materialBoxes.get(material.id)
          if (matBox) {
            sourceBox = annotation.anchor.kind === 'article'
              ? matBox
              : anchorWorldRect(annotation.anchor, matBox, materialGeometries.get(material.id), annotation.id)
          }
        } else if (material.articleAnnotationId && material.articleAnnotationId !== annotation.id) {
          sourceBox = annotationBoxes.get(material.articleAnnotationId)
        }
        if (sourceBox) {
          const key = `anchor:${material.id}->${annotation.id}`
          const { d } = cubicEdgePath(sourceBox, targetBox)
          paths.push({ key, kind: 'anchor', source: material.presentation, d, state: edgeState(key) })
        }
      }
    }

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
        <marker id="rc-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 1 1.5 L 7 4 L 1 6.5 z" fill="currentColor" />
        </marker>
      </defs>
      {orderedPaths.map((edge) => (
        <path
          key={edge.key}
          d={edge.d}
          className="rc-edge-path"
          data-kind={edge.kind}
          data-source={edge.source}
          data-state={edge.state}
          markerEnd="url(#rc-arrow)"
        />
      ))}
    </svg>
  )
})
