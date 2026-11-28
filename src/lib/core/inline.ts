import {
  hiddenExpandedArticleAnnotationIds, isInPlaceAnchorAnnotation,
  type Annotation, type MaterialSummary,
} from './contract.js'

export interface InlinedContextEntry {
  readonly annotation: Annotation
  readonly direct: boolean
}

export interface InlinePresentationState {
  readonly effectivelyInlinedIds: ReadonlySet<string>
  readonly hostsByInlinedId: ReadonlyMap<string, readonly string[]>
  readonly inlinedEntriesByHostId: ReadonlyMap<string, readonly InlinedContextEntry[]>
  readonly citingHostCountById: ReadonlyMap<string, number>
}

/**
 * Resolve effective inline annotation presentation in reverse topological order.
 * Inlined annotations without at least one visible citing card fall back to standalone cards.
 */
export function resolveInlinePresentation(
  materials: readonly Pick<MaterialSummary, 'presentation' | 'articleAnnotationId'>[],
  annotations: readonly Annotation[],
): InlinePresentationState {
  const hiddenArticles = hiddenExpandedArticleAnnotationIds(materials)
  const materialProxyIds = new Set<string>()
  for (const material of materials) {
    if (material.articleAnnotationId !== null) materialProxyIds.add(material.articleAnnotationId)
  }

  const inPlaceIds = new Set<string>()
  const indexById = new Map<string, number>()
  for (let i = 0; i < annotations.length; i++) {
    const ann = annotations[i]!
    indexById.set(ann.id, i)
    if (isInPlaceAnchorAnnotation(ann)) inPlaceIds.add(ann.id)
  }

  const cardAnns = annotations.filter((ann) => !hiddenArticles.has(ann.id) && !inPlaceIds.has(ann.id))
  const cardSet = new Set(cardAnns.map((ann) => ann.id))
  const annById = new Map(cardAnns.map((ann) => [ann.id, ann]))

  const childrenOf = new Map<string, string[]>()
  for (const ann of cardAnns) childrenOf.set(ann.id, [])
  for (const ann of cardAnns) {
    for (const parentId of ann.replyTo) {
      if (cardSet.has(parentId)) childrenOf.get(parentId)!.push(ann.id)
    }
  }

  const color = new Map<string, 0 | 1 | 2>()
  const postOrder: string[] = []
  const visit = (id: string) => {
    color.set(id, 1)
    for (const childId of childrenOf.get(id) ?? []) {
      if ((color.get(childId) ?? 0) === 0) visit(childId)
    }
    color.set(id, 2)
    postOrder.push(id)
  }
  for (const ann of cardAnns) {
    if ((color.get(ann.id) ?? 0) === 0) visit(ann.id)
  }
  const topoOrder = postOrder.reverse()
  const topoIndex = new Map(topoOrder.map((id, idx) => [id, idx]))

  const effectivelyInlinedIds = new Set<string>()
  const visibleHostIds = new Set<string>()
  const hostsSetById = new Map<string, Set<string>>()
  const citingHostCountById = new Map<string, number>()

  for (let i = topoOrder.length - 1; i >= 0; i--) {
    const id = topoOrder[i]!
    const ann = annById.get(id)!
    const hosts = new Set<string>()
    for (const childId of childrenOf.get(id) ?? []) {
      if (visibleHostIds.has(childId)) {
        hosts.add(childId)
      } else if (effectivelyInlinedIds.has(childId)) {
        for (const hostId of hostsSetById.get(childId) ?? []) hosts.add(hostId)
      }
    }
    hostsSetById.set(id, hosts)
    citingHostCountById.set(id, hosts.size)

    const wantsInline = ann.presentation === 'inline' && !materialProxyIds.has(id)
    if (wantsInline && hosts.size > 0) {
      effectivelyInlinedIds.add(id)
    } else {
      visibleHostIds.add(id)
    }
  }

  const hostsByInlinedId = new Map<string, readonly string[]>()
  for (const id of effectivelyInlinedIds) {
    const hosts = [...(hostsSetById.get(id) ?? [])]
    hosts.sort((a, b) => (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0))
    hostsByInlinedId.set(id, hosts)
  }

  const inlinedEntriesByHostId = new Map<string, readonly InlinedContextEntry[]>()
  for (const hostId of visibleHostIds) {
    const host = annById.get(hostId)!
    const directSet = new Set<string>()
    const queue: string[] = []
    for (const parentId of host.replyTo) {
      if (effectivelyInlinedIds.has(parentId)) {
        directSet.add(parentId)
        queue.push(parentId)
      }
    }
    if (queue.length === 0) continue

    const collected = new Set<string>()
    while (queue.length > 0) {
      const pid = queue.shift()!
      if (collected.has(pid)) continue
      collected.add(pid)
      const parent = annById.get(pid)
      if (!parent) continue
      for (const grandParentId of parent.replyTo) {
        if (effectivelyInlinedIds.has(grandParentId) && !collected.has(grandParentId)) {
          queue.push(grandParentId)
        }
      }
    }

    const ordered = [...collected].sort((a, b) => (topoIndex.get(a) ?? 0) - (topoIndex.get(b) ?? 0))
    inlinedEntriesByHostId.set(
      hostId,
      ordered.map((id) => ({ annotation: annById.get(id)!, direct: directSet.has(id) })),
    )
  }

  return {
    effectivelyInlinedIds,
    hostsByInlinedId,
    inlinedEntriesByHostId,
    citingHostCountById,
  }
}
