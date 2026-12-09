import { activeAnnotationVersionOf, annotationVersionsOf, type Annotation } from './contract.js'
import { resolveAnnotation } from './graph.js'
import type { StoredMaterial, WorkbenchRecord } from './schema.js'

const CONTEXT_TEXT_LIMIT = 600

function clipText(text: string, limit = CONTEXT_TEXT_LIMIT): string {
  const normalized = text.trim()
  if (normalized.length <= limit) return normalized
  return `${normalized.slice(0, limit)}… [truncated; call list_annotations for full text]`
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function formatPercent(value: number): string {
  return `${Math.round(value * 100)}%`
}

function anchorSummary(annotation: Annotation, materialsById: ReadonlyMap<string, StoredMaterial>): string {
  const { anchor } = annotation
  if (!anchor) return 'insight'
  const material = materialsById.get(anchor.materialId)
  const matLabel = material ? `${material.code} (${material.name})` : anchor.materialId
  switch (anchor.kind) {
    case 'article':
      return `article ${matLabel}`
    case 'text':
      return `text highlight on ${matLabel}`
    case 'pdf-text':
      return `PDF highlight on ${matLabel}, p.${anchor.page}`
    case 'region': {
      const { rect } = anchor
      return `region highlight on ${matLabel}, p.${anchor.page} [x=${formatPercent(rect.x)}-${formatPercent(rect.x + rect.width)}, y=${formatPercent(rect.y)}-${formatPercent(rect.y + rect.height)}]`
    }
  }
}

function anchorQuote(annotation: Annotation): string | null {
  const { anchor } = annotation
  if (anchor?.kind === 'text' || anchor?.kind === 'pdf-text') return anchor.quote
  return null
}

function formatAnnotationBlock(
  annotation: Annotation,
  annotationsById: ReadonlyMap<string, Annotation>,
  materialsById: ReadonlyMap<string, StoredMaterial>,
  fullText: boolean,
  relationPrefix?: string,
): string {
  const versions = annotationVersionsOf(annotation)
  const flags = [
    annotation.author,
    anchorSummary(annotation, materialsById),
    ...(versions.length > 1 ? [`v${activeAnnotationVersionOf(annotation)}/${versions.length}`] : []),
    ...(annotation.pendingDeletion ? ['pending deletion'] : []),
  ].join(', ')
  const heading = relationPrefix
    ? `- ${annotation.code} [${relationPrefix}] (${flags})`
    : `### ${annotation.code} (${flags}, rev ${annotation.revision})`
  const lines = [heading]
  const quote = anchorQuote(annotation)
  if (quote) lines.push(`Quote: "${clipText(quote, 300)}"`)
  if (annotation.replyTo.length > 0) {
    const parents = annotation.replyTo.map((id) => annotationsById.get(id)?.code ?? id)
    lines.push(`Replying to: ${parents.join(', ')}`)
  }
  const text = fullText ? annotation.text.trim() : clipText(annotation.text)
  if (text) lines.push(text)
  return lines.join('\n')
}

/** Assemble selected annotations, direct upstream/downstream context, and material catalog for the model turn. */
export function buildSummonPrompt(record: WorkbenchRecord, selectedRefs: readonly string[]): string {
  const annotationsById = new Map(record.annotations.map((item) => [item.id, item]))
  const materialsById = new Map(record.materials.map((item) => [item.id, item]))
  const selected = selectedRefs.map((ref) => resolveAnnotation(record, ref))
  const selectedIds = new Set(selected.map((item) => item.id))

  const sections: string[] = ['Respond to the selected annotations on the Resonance canvas.']

  sections.push('## Selected annotations')
  for (const item of selected) {
    sections.push(formatAnnotationBlock(item, annotationsById, materialsById, true))
  }

  const upstreamIds = new Set<string>()
  for (const item of selected) {
    for (const parentId of item.replyTo) {
      if (!selectedIds.has(parentId) && annotationsById.has(parentId)) upstreamIds.add(parentId)
    }
  }
  const downstreamIds = new Set<string>()
  for (const item of record.annotations) {
    if (selectedIds.has(item.id) || upstreamIds.has(item.id)) continue
    if (item.replyTo.some((parentId) => selectedIds.has(parentId))) downstreamIds.add(item.id)
  }

  if (upstreamIds.size > 0 || downstreamIds.size > 0) {
    sections.push('## Direct context')
    for (const id of upstreamIds) {
      const parent = annotationsById.get(id)
      if (parent) sections.push(formatAnnotationBlock(parent, annotationsById, materialsById, false, 'parent of selection'))
    }
    for (const id of downstreamIds) {
      const child = annotationsById.get(id)
      if (child) sections.push(formatAnnotationBlock(child, annotationsById, materialsById, false, 'replies to selection'))
    }
  }

  sections.push('## Materials in workbench')
  if (record.materials.length === 0) {
    sections.push('- (none)')
  } else {
    for (const material of record.materials) {
      const article = material.articleAnnotationId ? annotationsById.get(material.articleAnnotationId) : undefined
      const articleNote = article ? `, article annotation ${article.code}` : ''
      sections.push(`- ${material.code} — ${material.name} (${material.format}, ${formatBytes(material.bytes)}, ${material.presentation}${articleNote})`)
    }
  }

  sections.push(
    'Use short codes (such as A1, M1) or full IDs with annotation/material tools. Output tool calls only and finish with finish_response.',
  )
  return sections.join('\n\n')
}
