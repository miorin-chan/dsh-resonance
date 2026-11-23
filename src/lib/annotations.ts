import { randomUUID } from 'node:crypto'
import type { Annotation, AnnotationInput, MaterialSummary } from './contract.js'
import type { annotationInput, SessionRecord, StoredMaterial } from './schema.js'

type StoredInput = ReturnType<typeof annotationInput.parse>

export function findMaterial(record: SessionRecord, id: string): StoredMaterial {
  const material = record.materials.find(item => item.id === id)
  if (!material) throw new Error('This original does not belong to the current workbench.')
  return material
}

export function findAnnotation(record: SessionRecord, id: string, revision?: number): SessionRecord['annotations'][number] {
  const annotation = record.annotations.find(item => item.id === id)
  if (!annotation) throw new Error('This annotation is no longer in the workbench.')
  if (revision !== undefined && annotation.revision !== revision) throw new Error('This annotation has changed. Review its latest revision.')
  return annotation
}

/** Both browser and model call the same validators before writing an annotation. */
export function checkAnnotation(record: SessionRecord, input: AnnotationInput, editingId?: string): void {
  const { anchor, replyTo, text } = input
  if (anchor === null && !text.trim()) throw new Error('An insight needs text or an original position.')
  for (const id of replyTo) {
    if (id === editingId) throw new Error('An annotation cannot reply to itself.')
    findAnnotation(record, id)
  }
  if (anchor === null) return
  const { format } = findMaterial(record, anchor.materialId)
  const compatible = anchor.kind === 'article'
    || (anchor.kind === 'text' && format === 'text')
    || (anchor.kind === 'pdf-text' && format === 'pdf')
    || (anchor.kind === 'region' && (format === 'pdf' || (format === 'image' && anchor.page === 1)))
  if (!compatible) throw new Error('The position does not match the original format.')
}

export function addAnnotation(record: SessionRecord, input: StoredInput, author: Annotation['author']): Annotation {
  checkAnnotation(record, input)
  const annotation = { ...input, id: randomUUID(), author, revision: 1, pendingDeletion: false }
  record.annotations.push(annotation)
  return annotation
}

export function editAnnotation(record: SessionRecord, id: string, revision: number,
  input: Parameters<typeof addAnnotation>[1]): SessionRecord['annotations'][number] {
  const before = findAnnotation(record, id, revision)
  const summary = record.materials.find(material => material.articleAnnotationId === id)
  if (summary && (input.anchor?.kind !== 'article' || input.anchor.materialId !== summary.id)) {
    throw new Error('The article annotation stays linked to its original.')
  }
  checkAnnotation(record, input, id)
  Object.assign(before, input, { revision: before.revision + 1 })
  return before
}

export function deleteAnnotation(record: SessionRecord, id: string, revision: number): void {
  findAnnotation(record, id, revision)
  record.annotations = record.annotations.filter(annotation => annotation.id !== id)
  for (const annotation of record.annotations) {
    if (!annotation.replyTo.includes(id)) continue
    annotation.replyTo = annotation.replyTo.filter(reply => reply !== id)
    annotation.revision++
  }
  const material = record.materials.find(item => item.articleAnnotationId === id)
  if (material) Object.assign(material, { articleAnnotationId: null, presentation: 'expanded' })
}

export function presentMaterial(record: SessionRecord, materialId: string,
  presentation: MaterialSummary['presentation'], excerpt?: string): void {
  const material = findMaterial(record, materialId)
  if (presentation === 'annotation') {
    if (material.articleAnnotationId === null) {
      const annotation = addAnnotation(record, {
        text: excerpt?.trim() ? excerpt : '', replyTo: [], anchor: { kind: 'article', materialId },
      }, 'user')
      material.articleAnnotationId = annotation.id
    } else if (excerpt !== undefined) {
      const annotation = findAnnotation(record, material.articleAnnotationId)
      if (annotation.text !== excerpt) {
        annotation.text = excerpt
        annotation.revision++
      }
    }
  }
  material.presentation = presentation
}
