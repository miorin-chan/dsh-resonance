import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import {
  ANNOTATION_CARD_WIDTH, hiddenExpandedArticleAnnotationIds, isInPlaceAnchorAnnotation,
  READER_MAX_SIZE, READER_MIN_SIZE, sameAnnotation, sameMaterialSummary,
} from '../lib/core/contract.js'
import { buildSummonPrompt } from '../lib/core/context.js'
import {
  addAnnotation, addMaterial, deleteAnnotation, editAnnotation, emptyRecord,
  moveAnnotation, moveMaterial, presentMaterial, replaceMaterial, resizeMaterial, resolveAnnotation, resolveMaterial,
} from '../lib/core/graph.js'
import {
  anchorWorldRect, boxIntersectsRect, boxVisibleInViewport, clampZoom, computePdfPageLayout,
  cubicEdgePath, descendantIdsOf, effectivePdfRenderZoom, filterAnnotations, findPageSearchMatches,
  findTextAnchorMatch, fitBoundsCamera, focusTopReadableCamera, focusWorldPoint, gridStepForZoom, lineageOf,
  screenToWorld, shouldMountPdfTextLayer, shouldRenderPdfBitmap, shouldRenderPdfTextLayer, zoomAtPoint,
} from '../lib/core/geometry.js'
import { computeTidyLayout, estimateAnnotationHeight, occupiedBoxes, overlaps } from '../lib/core/layout.js'
import { applyResolvedMentions, mentionFallbackPaths, scanFileMentions, trimTrailingMentionPunctuation } from '../lib/core/mentions.js'
import { describeFile, describeImage } from '../lib/host/materials.js'

const insight = (text: string, replyTo: readonly string[] = []) => ({ text, replyTo, anchor: null })

test('dual IDs increment monotonically and never reuse deleted codes', () => {
  const record = emptyRecord()
  const m1 = addMaterial(record, describeFile({ name: 'paper.pdf', bytes: 128, attachmentId: 'att-1' }))
  const m2 = addMaterial(record, describeFile({ name: 'notes.md', bytes: 64, attachmentId: 'att-2' }))
  assert.equal(m1.code, 'M1')
  assert.equal(m2.code, 'M2')
  assert.equal(resolveMaterial(record, 'm1').id, m1.id)
  assert.equal(resolveMaterial(record, m2.id).code, 'M2')

  const a1 = addAnnotation(record, insight('First insight'), 'user', { now: 100 })
  const a2 = addAnnotation(record, insight('Second insight', [a1.id]), 'model', { now: 200 })
  assert.equal(a1.code, 'A1')
  assert.equal(a2.code, 'A2')
  assert.equal(resolveAnnotation(record, 'a1').id, a1.id)

  deleteAnnotation(record, a1.id, 1, 300)
  const a3 = addAnnotation(record, insight('Third insight'), 'user', { now: 400 })
  assert.equal(a3.code, 'A3')
  assert.throws(() => resolveAnnotation(record, 'A1'), /no longer in the workbench/)
  assert.deepEqual(resolveAnnotation(record, 'A2').replyTo, [])
  assert.equal(resolveAnnotation(record, 'A2').revision, 2)
})

test('DAG validation rejects self-reply, missing targets, cycles, and format mismatches', () => {
  const record = emptyRecord()
  const md = addMaterial(record, describeFile({ name: 'readme.md', bytes: 40, attachmentId: 'att-md' }))
  const img = addMaterial(record, describeFile({ name: 'fig.png', bytes: 40, attachmentId: 'att-img' }))

  const textAnchor = {
    text: 'Comment on markdown',
    replyTo: [],
    anchor: { kind: 'text' as const, materialId: md.id, start: 0, end: 5, quote: 'hello' },
  }
  const a1 = addAnnotation(record, textAnchor, 'user')
  const a2 = addAnnotation(record, insight('Reply to A1', [a1.id]), 'model')
  const a3 = addAnnotation(record, insight('Multi-reply', [a1.id, a2.id]), 'user')
  assert.deepEqual(a3.replyTo, [a1.id, a2.id])

  // Self-reply, missing target, and edit-induced cycle A1 -> A2 -> A1
  assert.throws(() => editAnnotation(record, a2.id, 1, insight('self', [a2.id])), /cannot reply to itself/)
  assert.throws(() => addAnnotation(record, insight('dangling', [randomUUID()]), 'user'), /no longer in the workbench/)
  assert.throws(
    () => editAnnotation(record, a1.id, 1, { ...textAnchor, replyTo: [a2.id] }),
    /reply cycle/,
  )

  // Image allows page 1 region only, never pdf-text or page 2 region
  const validRegion = addAnnotation(record, {
    text: 'Region note',
    replyTo: [],
    anchor: { kind: 'region', materialId: img.id, page: 1, rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } },
  }, 'user')
  assert.equal(validRegion.anchor?.kind, 'region')
  assert.throws(() => addAnnotation(record, {
    text: 'Bad page',
    replyTo: [],
    anchor: { kind: 'region', materialId: img.id, page: 2, rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } },
  }, 'user'), /does not match the original format/)
  assert.throws(() => addAnnotation(record, {
    text: 'Bad text on image',
    replyTo: [],
    anchor: { kind: 'text', materialId: img.id, start: 0, end: 1, quote: 'x' },
  }, 'user'), /does not match the original format/)
})

test('spatial layout avoids overlaps, cascades replies, respects pinned coordinates, and syncs collapse/expand', () => {
  const record = emptyRecord()
  const m1 = addMaterial(record, describeFile({ name: 'first.pdf', bytes: 100, attachmentId: 'att-1' }))
  const m2 = addMaterial(record, describeFile({ name: 'second.md', bytes: 100, attachmentId: 'att-2' }))

  assert.ok(m2.layout.x >= m1.layout.x + m1.layout.width + 400)

  // Highlight annotation next to M1
  const h1 = addAnnotation(record, {
    text: 'Highlight 1',
    replyTo: [],
    anchor: { kind: 'pdf-text', materialId: m1.id, page: 1, quote: 'Method', rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }] },
  }, 'user')
  assert.ok(h1.layout.x >= m1.layout.x + m1.layout.width)

  // Reply cascades downstream without overlapping H1 or M2
  const r1 = addAnnotation(record, insight('Model reply 1', [h1.id]), 'model')
  const r2 = addAnnotation(record, insight('Model reply 2', [h1.id]), 'model')
  assert.ok(r1.layout.x > h1.layout.x)

  // Pin R1 and verify subsequent auto-placed boxes do not overlap any existing boxes
  moveAnnotation(record, r1.id, m1.layout.x + m1.layout.width + 50, 420)
  assert.equal(r1.layout.pinned, true)
  const r3 = addAnnotation(record, insight('Model reply 3', [h1.id]), 'model')

  const boxes = occupiedBoxes(record)
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      assert.equal(overlaps(boxes[i], boxes[j], 1), false, `Boxes ${i} and ${j} overlapped`)
    }
  }
  assert.ok(estimateAnnotationHeight(r3) >= 148)

  // Collapse in place, move collapsed card, then expand in place
  moveMaterial(record, m2.id, 1400, 300)
  resizeMaterial(record, m2.id, 200, 2000)
  assert.equal(m2.layout.width, READER_MIN_SIZE.width)
  assert.equal(m2.layout.height, READER_MAX_SIZE.height)
  presentMaterial(record, m2.id, 'collapsed', 'Paper summary')
  const article = resolveAnnotation(record, m2.articleAnnotationId!)
  assert.deepEqual(article.layout, { x: 1400, y: 300, pinned: true })

  moveAnnotation(record, article.id, 1520, 420)
  const replyToArticle = addAnnotation(record, insight('Reply to collapsed article', [article.id]), 'user')
  presentMaterial(record, m2.id, 'expanded')
  assert.equal(m2.layout.x, 1520)
  assert.equal(m2.layout.y, 420)
  assert.equal(m2.layout.pinned, true)
  assert.ok(ANNOTATION_CARD_WIDTH > 0)

  // Expanded material's articleAnnotationId is hidden from occupiedBoxes and computeTidyLayout,
  // while replies to it cascade from the expanded reader box without overlapping it.
  assert.deepEqual([...hiddenExpandedArticleAnnotationIds(record.materials)], [article.id])
  const expandedOccupied = occupiedBoxes(record)
  assert.equal(
    expandedOccupied.some((box) => box.x === article.layout.x && box.y === article.layout.y && box.width === ANNOTATION_CARD_WIDTH),
    false,
    'Hidden expanded article card must not reserve card space in occupiedBoxes',
  )
  const replyWhileExpanded = addAnnotation(record, insight('Reply while expanded', [article.id]), 'model')
  assert.ok(replyWhileExpanded.layout.x >= m2.layout.x + m2.layout.width + 28)

  const tidyExpanded = computeTidyLayout(record)
  assert.equal(
    tidyExpanded.annotations.some((a) => a.id === article.id),
    false,
    'Expanded material articleAnnotationId must be omitted from computeTidyLayout',
  )
  const tidyExpandedM2 = tidyExpanded.materials.find((m) => m.materialId === m2.id)!
  const tidyReplyPlan = tidyExpanded.annotations.find((a) => a.id === replyToArticle.id)!
  assert.ok(tidyReplyPlan.x >= tidyExpandedM2.x + m2.layout.width + 28)

  // Re-collapsing restores the article card to hidden=empty, occupiedBoxes, and computeTidyLayout
  presentMaterial(record, m2.id, 'collapsed', 'Collapsed summary')
  assert.equal(hiddenExpandedArticleAnnotationIds(record.materials).size, 0)
  const standalone = addAnnotation(record, insight('Standalone thought'), 'user')
  moveAnnotation(record, standalone.id, m1.layout.x + 20, m1.layout.y + 20)
  const tidy = computeTidyLayout(record)
  assert.equal(tidy.annotations.some((a) => a.id === article.id), true)
  assert.equal(tidy.materials.every((m) => m.pinned === false), true)
  assert.equal(tidy.annotations.every((a) => a.pinned === false), true)
  const tidyMatBoxes = tidy.materials
    .filter((m) => record.materials.find((src) => src.id === m.materialId)?.presentation === 'expanded')
    .map((m) => {
      const src = record.materials.find((item) => item.id === m.materialId)!
      return { x: m.x, y: m.y, width: src.layout.width, height: src.layout.height }
    })
  const tidyAnnBoxes = tidy.annotations.map((a) => {
    const src = record.annotations.find((item) => item.id === a.id)!
    return { x: a.x, y: a.y, width: ANNOTATION_CARD_WIDTH, height: estimateAnnotationHeight(src) }
  })
  const allTidyBoxes = [...tidyMatBoxes, ...tidyAnnBoxes]
  for (let i = 0; i < allTidyBoxes.length; i++) {
    for (let j = i + 1; j < allTidyBoxes.length; j++) {
      assert.equal(overlaps(allTidyBoxes[i]!, allTidyBoxes[j]!, 1), false, `Tidy boxes ${i} and ${j} overlapped`)
    }
  }
})

test('buildSummonPrompt includes selected annotations, direct upstream/downstream context, and material catalog', () => {
  const record = emptyRecord()
  const m1 = addMaterial(record, describeFile({ name: 'attention.pdf', bytes: 2048, attachmentId: 'att-pdf' }))
  const parent = addAnnotation(record, {
    text: 'Parent observation on equation 1',
    replyTo: [],
    anchor: { kind: 'pdf-text', materialId: m1.id, page: 2, quote: 'Attention(Q, K, V)', rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }] },
  }, 'user')
  const selected = addAnnotation(record, insight('Does scaling sqrt(d_k) hold for small d_k?', [parent.id]), 'user')
  const child = addAnnotation(record, insight('Earlier answer noted gradient saturation.', [selected.id]), 'model')
  const unrelated = addAnnotation(record, insight('Unrelated typo on page 9'), 'user')

  const prompt = buildSummonPrompt(record, [selected.id])
  assert.match(prompt, /### A2 \(user, insight, rev 1\)/)
  assert.match(prompt, /Does scaling sqrt\(d_k\) hold for small d_k\?/)
  assert.match(prompt, /Replying to: A1/)
  assert.match(prompt, /A1 \[parent of selection\]/)
  assert.match(prompt, /Attention\(Q, K, V\)/)
  assert.match(prompt, /A3 \[replies to selection\]/)
  assert.match(prompt, /Earlier answer noted gradient saturation/)
  assert.match(prompt, /M1 — attention\.pdf \(pdf, 2\.0 KiB, expanded\)/)
  assert.equal(prompt.includes(unrelated.code), false)
  assert.equal(child.code, 'A3')
})

test('geometry helpers convert coordinates, zoom around cursor, fit bounds, build edges, and trace lineage', () => {
  assert.equal(clampZoom(0.01), 0.1)
  assert.equal(clampZoom(10), 2.5)
  assert.equal(clampZoom(Number.NaN), 1)

  const rect = { left: 100, top: 50 }
  const cam = { x: 40, y: 20, zoom: 2 }
  const before = screenToWorld(300, 190, rect, cam)
  assert.deepEqual(before, { x: 80, y: 60 })
  const zoomed = zoomAtPoint(cam, 0.5, 300, 190, rect)
  assert.equal(zoomed.zoom, 1)
  const after = screenToWorld(300, 190, rect, zoomed)
  assert.deepEqual(after, before)

  const fit = fitBoundsCamera([{ x: 100, y: 100, width: 400, height: 200 }], 1200, 800)
  assert.ok(fit.zoom > 0.25 && fit.zoom <= 1.05)
  assert.deepEqual(fitBoundsCamera([], 1200, 800), { x: 0, y: 0, zoom: 1 })
  const focused = focusWorldPoint(300, 200, 1000, 600, 1)
  assert.deepEqual(focused, { x: 200, y: 100, zoom: 1 })

  // Asymmetric insets shift the fitted and focused camera center upward above the bottom composer
  const insets = { top: 60, right: 40, bottom: 260, left: 40 }
  const fitWithInsets = fitBoundsCamera([{ x: 0, y: 0, width: 400, height: 200 }], 1000, 800, insets)
  assert.ok(fitWithInsets.y < fit.y + 100)
  const focusedWithInsets = focusWorldPoint(200, 100, 1000, 800, 1, insets)
  // Unobstructed center: x = 40 + 920/2 = 500, y = 60 + 480/2 = 300
  assert.deepEqual(focusedWithInsets, { x: 300, y: 200, zoom: 1 })
  assert.equal(boxVisibleInViewport({ x: 150, y: 50, width: 100, height: 100 }, 1000, 800, focusedWithInsets, insets), true)
  assert.equal(boxVisibleInViewport({ x: 150, y: 460, width: 100, height: 100 }, 1000, 800, focusedWithInsets, insets), false)

  const hEdge = cubicEdgePath({ x: 0, y: 0, width: 100, height: 80 }, { x: 240, y: 0, width: 100, height: 80 })
  assert.deepEqual(hEdge.from, { x: 100, y: 40 })
  assert.deepEqual(hEdge.to, { x: 240, y: 40 })
  assert.match(hEdge.d, /^M 100\.0 40\.0 C /)

  const vEdge = cubicEdgePath({ x: 0, y: 0, width: 100, height: 80 }, { x: 10, y: 260, width: 100, height: 80 })
  assert.deepEqual(vEdge.from, { x: 50, y: 80 })
  assert.deepEqual(vEdge.to, { x: 60, y: 260 })

  assert.equal(boxIntersectsRect({ x: 10, y: 10, width: 50, height: 50 }, { x: 40, y: 40, width: 30, height: 30 }), true)
  assert.equal(boxIntersectsRect({ x: 10, y: 10, width: 50, height: 50 }, { x: 70, y: 70, width: 30, height: 30 }), false)

  const record = emptyRecord()
  const m1 = addMaterial(record, describeFile({ name: 'paper.pdf', bytes: 100, attachmentId: 'att' }))
  const a1 = addAnnotation(record, {
    text: 'Root',
    replyTo: [],
    anchor: { kind: 'article', materialId: m1.id },
  }, 'user')
  const a2 = addAnnotation(record, insight('Middle', [a1.id]), 'model')
  const a3 = addAnnotation(record, insight('Leaf', [a2.id]), 'user')
  const a4 = addAnnotation(record, insight('Unrelated'), 'user')

  const trace = lineageOf(a2.id, record.annotations)
  assert.equal(trace.nodes.has(a1.id), true)
  assert.equal(trace.nodes.has(a2.id), true)
  assert.equal(trace.nodes.has(a3.id), true)
  assert.equal(trace.nodes.has(a4.id), false)
  assert.equal(trace.materialIds.has(m1.id), true)
  assert.equal(trace.edges.has(`reply:${a1.id}->${a2.id}`), true)
  assert.equal(trace.edges.has(`reply:${a2.id}->${a3.id}`), true)
  assert.equal(trace.edges.has(`anchor:${m1.id}->${a1.id}`), true)

  const descendants = descendantIdsOf(a1.id, record.annotations)
  assert.deepEqual([...descendants].sort(), [a2.id, a3.id].sort())
  assert.equal(descendantIdsOf(a3.id, record.annotations).size, 0)

  // Context-aware matching picks the intended duplicate occurrence in Markdown source
  const mdSource = [
    '# Intro',
    'We study **spatial canvas** for reading.',
    '## Section 2',
    'Later, we evaluate **spatial canvas** under zoom.',
  ].join('\n')
  const secondIdx = mdSource.lastIndexOf('spatial canvas')
  assert.equal(
    findTextAnchorMatch(mdSource, 'spatial canvas', {
      occurrenceIndex: 1,
      approxRatio: 0.78,
      contextBefore: 'Later, we evaluate ',
      contextAfter: ' under zoom.',
    }),
    secondIdx,
  )
  assert.equal(findTextAnchorMatch(mdSource, 'missing phrase'), null)

  // Cross-page PDF search returns ordered hits with contextual snippets and respects limit
  const pages = [
    { page: 1, text: 'Introduction to Resonance Canvas and spatial reading.' },
    { page: 2, text: 'No hits on this page.' },
    { page: 3, text: 'Evaluating RESONANCE performance and resonance latency.' },
  ]
  const hits = findPageSearchMatches(pages, 'resonance')
  assert.equal(hits.length, 3)
  assert.deepEqual(hits.map((h) => h.page), [1, 3, 3])
  assert.match(hits[0]!.snippet, /Resonance Canvas/)
  assert.equal(findPageSearchMatches(pages, '   ').length, 0)
  assert.equal(findPageSearchMatches(pages, 'resonance', 2).length, 2)

  // Global annotation filtering by author, pending deletion, turn set, and text/quote/material query
  const matMap = new Map([[m1.id, m1]])
  const flagged = addAnnotation(record, {
    text: 'Check equation derivation',
    replyTo: [],
    anchor: { kind: 'pdf-text', materialId: m1.id, page: 4, quote: 'softmax(QK^T)', rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }] },
  }, 'model')
  flagged.pendingDeletion = true
  const all = record.annotations
  assert.equal(filterAnnotations(all, { filter: 'user' }).every((a) => a.author === 'user'), true)
  assert.equal(filterAnnotations(all, { filter: 'model' }).every((a) => a.author === 'model'), true)
  assert.deepEqual(filterAnnotations(all, { filter: 'pending-deletion' }).map((a) => a.id), [flagged.id])
  assert.deepEqual(filterAnnotations(all, { filter: 'turn', turnIds: new Set([a3.id]) }).map((a) => a.id), [a3.id])
  assert.deepEqual(filterAnnotations(all, { query: 'softmax', materialsById: matMap }).map((a) => a.id), [flagged.id])
  assert.equal(filterAnnotations(all, { query: 'paper.pdf', materialsById: matMap }).some((a) => a.id === a1.id), true)
})

test('scanFileMentions and applyResolvedMentions handle standalone, inline, quoted, and ignored mentions', () => {
  const sample = 'Mail user@example.com @[Prev](dsh-session:123) @dir/ @"docs/my notes.md" @paper.pdf'
  const scanned = scanFileMentions(sample)
  assert.deepEqual(
    scanned.map((m) => ({ path: m.path, quoted: m.quoted })),
    [
      { path: 'docs/my notes.md', quoted: true },
      { path: 'paper.pdf', quoted: false },
    ],
  )
  assert.equal(trimTrailingMentionPunctuation('paper.pdf，'), 'paper.pdf')
  assert.equal(trimTrailingMentionPunctuation('dir/,'), '')
  assert.deepEqual(mentionFallbackPaths('b.md，check'), ['b.md'])

  // Standalone mentions yield empty insight text
  assert.equal(
    applyResolvedMentions('  @paper.pdf   @"docs/my notes.md"  ', [
      { start: 2, end: 12, code: 'M1' },
      { start: 15, end: 34, code: 'M2' },
    ]),
    '',
  )

  // Leading or own-line mentions are stripped cleanly while preserving prose
  const withProse = '@"docs/my notes.md"\nRead section 2'
  const mProse = scanFileMentions(withProse)[0]!
  assert.equal(
    applyResolvedMentions(withProse, [{ start: mProse.start, end: mProse.end, code: 'M1' }]),
    'Read section 2',
  )

  // Inline mentions and punctuation-attached mentions become short codes
  const inline = 'Compare @a.md and @b.md，check @a.md'
  const inlineCandidates = scanFileMentions(inline)
  assert.equal(
    applyResolvedMentions(inline, [
      { start: inlineCandidates[0]!.start, end: inlineCandidates[0]!.end, code: 'M1' },
      { start: inlineCandidates[1]!.start, end: inlineCandidates[1]!.start + '@b.md'.length, code: 'M2' },
      { start: inlineCandidates[2]!.start, end: inlineCandidates[2]!.end, code: 'M1' },
    ]),
    'Compare M1 and M2，check M1',
  )

  const attached = '@paper.pdf，请看图2'
  const attachedMatch = scanFileMentions(attached)[0]!
  assert.equal(
    applyResolvedMentions(attached, [{ start: attachedMatch.start, end: attachedMatch.start + '@paper.pdf'.length, code: 'M1' }]),
    'M1，请看图2',
  )
})

test('replaceMaterial swaps payload in place and preserves container identity, layout, and annotations across formats', () => {
  const record = emptyRecord()
  const imgDraft = describeImage({
    attachmentId: 'att-img' as any,
    name: 'diagram.png',
    mediaType: 'image/png',
    bytes: 512,
    width: 400,
    height: 300,
  })
  const m1 = addMaterial(record, imgDraft)
  moveMaterial(record, m1.id, 620, 340)
  presentMaterial(record, m1.id, 'collapsed', 'Diagram summary')
  const regionAnn = addAnnotation(record, {
    text: 'Check top-left box',
    replyTo: [],
    anchor: { kind: 'region', materialId: m1.id, page: 1, rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } },
  }, 'user')

  const seqBefore = record.nextMaterialSeq
  const layoutBefore = { ...m1.layout }
  const articleIdBefore = m1.articleAnnotationId

  // Replace normalized image with a PDF payload
  const pdfDraft = describeFile({ name: 'revised.pdf', bytes: 2048, attachmentId: 'att-pdf-2' })
  const replaced = replaceMaterial(record, m1.id, pdfDraft)
  assert.equal(replaced.id, m1.id)
  assert.equal(replaced.code, 'M1')
  assert.equal(replaced.name, 'revised.pdf')
  assert.equal(replaced.format, 'pdf')
  assert.equal(replaced.mediaType, 'application/pdf')
  assert.equal(replaced.bytes, 2048)
  assert.equal(replaced.attachmentId, 'att-pdf-2')
  assert.equal(replaced.image, undefined)
  assert.equal(replaced.presentation, 'collapsed')
  assert.equal(replaced.articleAnnotationId, articleIdBefore)
  assert.deepEqual(replaced.layout, layoutBefore)
  assert.equal(record.nextMaterialSeq, seqBefore)

  // Replace PDF payload with a Markdown file and verify unchanged incompatible anchors stay editable
  const mdDraft = describeFile({ name: 'notes.md', bytes: 128, attachmentId: 'att-md-3' })
  replaceMaterial(record, 'M1', mdDraft)
  assert.equal(m1.format, 'markdown')

  const textAnchorEdited = editAnnotation(record, regionAnn.id, regionAnn.revision, {
    text: 'Updated note text despite format change',
    replyTo: [],
    anchor: regionAnn.anchor,
  })
  assert.equal(textAnchorEdited.text, 'Updated note text despite format change')
  assert.equal(textAnchorEdited.revision, 2)

  // Changing to a mismatched new anchor still rejects
  assert.throws(
    () => editAnnotation(record, textAnchorEdited.id, textAnchorEdited.revision, {
      text: 'Switch to mismatched pdf-text',
      replyTo: [],
      anchor: { kind: 'pdf-text', materialId: m1.id, page: 1, quote: 'foo', rects: [{ x: 0.1, y: 0.1, width: 0.1, height: 0.1 }] },
    }),
    /does not match the original format/,
  )

  // Replacing with a normalized image restores the image metadata
  replaceMaterial(record, m1.id, describeImage({
    attachmentId: 'att-img-4' as any,
    name: 'reupload.webp',
    mediaType: 'image/webp',
    bytes: 600,
    width: 800,
    height: 600,
  }))
  assert.deepEqual(m1.image, { mediaType: 'image/webp', width: 800, height: 600 })
})

test('in-place anchor annotations, unrolled PDF geometry, readable top focus, and region summon coordinates', () => {
  const record = emptyRecord()
  const pdf = addMaterial(record, describeFile({ name: 'paper.pdf', bytes: 4096, attachmentId: 'att-pdf' }))
  const img = addMaterial(record, describeFile({ name: 'chart.png', bytes: 512, attachmentId: 'att-img' }))
  const md = addMaterial(record, describeFile({ name: 'notes.md', bytes: 128, attachmentId: 'att-md' }))

  const pdfHighlight = addAnnotation(record, {
    text: '',
    replyTo: [],
    anchor: {
      kind: 'pdf-text',
      materialId: pdf.id,
      page: 2,
      quote: 'Key theorem',
      rects: [{ x: 0.1, y: 0.2, width: 0.5, height: 0.05 }, { x: 0.1, y: 0.26, width: 0.3, height: 0.05 }],
    },
  }, 'user')
  const regionMark = addAnnotation(record, {
    text: '   ',
    replyTo: [],
    anchor: { kind: 'region', materialId: pdf.id, page: 1, rect: { x: 0.25, y: 0.3, width: 0.5, height: 0.4 } },
  }, 'user')
  const textMark = addAnnotation(record, {
    text: '',
    replyTo: [],
    anchor: { kind: 'text', materialId: md.id, start: 10, end: 20, quote: '0123456789' },
  }, 'user')
  const commentedHighlight = addAnnotation(record, {
    text: 'Needs proof check',
    replyTo: [],
    anchor: { kind: 'pdf-text', materialId: pdf.id, page: 1, quote: 'Lemma 1', rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }] },
  }, 'user')
  const standalone = addAnnotation(record, insight('Overall note'), 'user')

  assert.equal(isInPlaceAnchorAnnotation(pdfHighlight), true)
  assert.equal(isInPlaceAnchorAnnotation(regionMark), true)
  assert.equal(isInPlaceAnchorAnnotation(textMark), true)
  assert.equal(isInPlaceAnchorAnnotation(commentedHighlight), false)
  assert.equal(isInPlaceAnchorAnnotation(standalone), false)

  presentMaterial(record, img.id, 'collapsed', 'Chart')
  const articleAnn = resolveAnnotation(record, img.articleAnnotationId!)
  assert.equal(isInPlaceAnchorAnnotation(articleAnn), false)

  // occupiedBoxes and computeTidyLayout skip in-place marks and honor unrolled materialHeights
  const heights = new Map([[pdf.id, 4200]])
  const occupied = occupiedBoxes(record, undefined, { materialHeights: heights })
  assert.equal(occupied.some((b) => b.height === 4200), true)
  const tidy = computeTidyLayout(record, undefined, heights)
  assert.equal(tidy.annotations.some((a) => a.id === pdfHighlight.id), false)
  assert.equal(tidy.annotations.some((a) => a.id === regionMark.id), false)
  assert.equal(tidy.annotations.some((a) => a.id === commentedHighlight.id), true)
  assert.equal(tidy.annotations.some((a) => a.id === standalone.id), true)

  // Unrolled PDF page layout & exact world rect mapping
  const pdfLayout = computePdfPageLayout([{ width: 600, height: 800 }, { width: 600, height: 800 }], 628)
  assert.equal(pdfLayout.pages.length, 2)
  assert.equal(pdfLayout.pages[0]!.width, 600)
  assert.equal(pdfLayout.pages[0]!.height, 800)
  assert.ok(pdfLayout.pages[1]!.surfaceY > pdfLayout.pages[0]!.surfaceY + 800)

  const pageMap = new Map(pdfLayout.pages.map((p) => [p.page, { x: p.x, y: p.surfaceY, width: p.width, height: p.height }]))
  const matBox = { x: 100, y: 200, width: 630, height: pdfLayout.totalHeight + 40 }
  const pdfGeom = { kind: 'pdf' as const, headerHeight: 40, pages: pageMap }

  const hlBox = anchorWorldRect(pdfHighlight.anchor as any, matBox, pdfGeom)
  const p2 = pageMap.get(2)!
  assert.equal(Math.round(hlBox.x), Math.round(matBox.x + p2.x + 0.1 * p2.width))
  assert.equal(Math.round(hlBox.y), Math.round(matBox.y + 40 + p2.y + 0.2 * p2.height))
  assert.equal(Math.round(hlBox.width), Math.round(0.5 * p2.width))
  assert.equal(Math.round(hlBox.height), Math.round(0.11 * p2.height))

  const imgGeom = { kind: 'image' as const, headerHeight: 40, surface: { x: 12, y: 12, width: 400, height: 300 } }
  const imgRegionBox = anchorWorldRect({ kind: 'region', materialId: img.id, page: 1, rect: { x: 0.25, y: 0.5, width: 0.5, height: 0.25 } }, matBox, imgGeom)
  assert.deepEqual(imgRegionBox, { x: 100 + 12 + 100, y: 200 + 40 + 12 + 150, width: 200, height: 75 })

  const textGeom = {
    kind: 'text' as const,
    headerHeight: 40,
    surface: { x: 0, y: 0, width: 600, height: 500 },
    textLength: 100,
    markBoxes: new Map([[textMark.id, { x: 16, y: 88, width: 120, height: 18 }]]),
  }
  assert.deepEqual(anchorWorldRect(textMark.anchor as any, matBox, textGeom, textMark.id), { x: 116, y: 328, width: 120, height: 18 })
  const textFallbackBox = anchorWorldRect(textMark.anchor as any, matBox, { ...textGeom, markBoxes: undefined })
  assert.equal(textFallbackBox.y, 200 + 40 + 0.1 * 500)

  // focusTopReadableCamera aligns top of tall unrolled papers rather than zooming out to a sliver
  const tallCam = focusTopReadableCamera({ x: 60, y: 60, width: 680, height: 9000 }, 1280, 800, { top: 108, right: 48, bottom: 160, left: 48 }, 0.95)
  assert.equal(tallCam.zoom, 0.95)
  assert.equal(tallCam.y, Math.round(108 + 20 - 60 * 0.95))

  // buildSummonPrompt includes normalized rect coordinates for region highlights
  const summonPrompt = buildSummonPrompt(record, [regionMark.id])
  assert.match(summonPrompt, /region highlight on M1 \(paper\.pdf\), p\.1 \[x=25%-75%, y=30%-70%\]/)

  // Adaptive PDF render zoom and TextLayer skipping at bird's-eye zoom
  assert.equal(effectivePdfRenderZoom(0.15), 0.25)
  assert.equal(effectivePdfRenderZoom(0.3), 0.35)
  assert.equal(effectivePdfRenderZoom(0.5), 0.5)
  assert.equal(effectivePdfRenderZoom(0.75), 0.75)
  assert.equal(effectivePdfRenderZoom(1.0), 1)
  assert.equal(effectivePdfRenderZoom(1.5), 1.5)
  assert.equal(effectivePdfRenderZoom(3.0), 2.5)
  assert.equal(effectivePdfRenderZoom(Number.NaN), 1)
  assert.equal(shouldRenderPdfTextLayer(0.25, false), false)
  assert.equal(shouldRenderPdfTextLayer(0.35, false), false)
  assert.equal(shouldRenderPdfTextLayer(0.35, true), true)
  assert.equal(shouldRenderPdfTextLayer(0.5, false), true)

  // Distance-based PDF LOD, lazy single-page TextLayer, and bounded dot-grid step
  assert.equal(shouldRenderPdfBitmap(200, false), false)
  assert.equal(shouldRenderPdfBitmap(279, false), false)
  assert.equal(shouldRenderPdfBitmap(280, false), true)
  assert.equal(shouldRenderPdfBitmap(120, true), true)
  assert.equal(shouldRenderPdfBitmap(Number.NaN, false), false)

  assert.equal(shouldMountPdfTextLayer(400, false, false), false)
  assert.equal(shouldMountPdfTextLayer(299, true, false), false)
  assert.equal(shouldMountPdfTextLayer(300, true, false), true)
  assert.equal(shouldMountPdfTextLayer(150, false, true), true)
  assert.equal(shouldMountPdfTextLayer(Number.NaN, true, false), false)

  assert.equal(gridStepForZoom(1), 24)
  assert.equal(gridStepForZoom(0.1), 19.2)
  assert.equal(gridStepForZoom(2.5), 30)
  assert.equal(gridStepForZoom(Number.NaN), 24)
  assert.equal(gridStepForZoom(-1), 24)
})

test('snapshot equality helpers detect all field mutations and match cloned identical snapshots', () => {
  const baseMaterial = {
    id: 'm1',
    code: 'M1' as const,
    name: 'paper.pdf',
    format: 'pdf' as const,
    mediaType: 'application/pdf',
    bytes: 1024,
    presentation: 'expanded' as const,
    articleAnnotationId: 'a0',
    layout: { x: 40, y: 80, width: 680, height: 880, pinned: true },
    backupState: 'workspace' as const,
  }
  const clonedMaterial = { ...baseMaterial, layout: { ...baseMaterial.layout } }
  assert.equal(sameMaterialSummary(baseMaterial, clonedMaterial), true)
  assert.equal(sameMaterialSummary(baseMaterial, { ...clonedMaterial, presentation: 'collapsed' }), false)
  assert.equal(sameMaterialSummary(baseMaterial, { ...clonedMaterial, backupState: 'missing' }), false)
  assert.equal(sameMaterialSummary(baseMaterial, { ...clonedMaterial, articleAnnotationId: 'a1' }), false)
  assert.equal(sameMaterialSummary(baseMaterial, { ...clonedMaterial, layout: { ...clonedMaterial.layout, width: 780 } }), false)
  assert.equal(sameMaterialSummary(baseMaterial, { ...clonedMaterial, layout: { ...clonedMaterial.layout, pinned: false } }), false)

  const baseAnn = {
    id: 'a1',
    code: 'A1' as const,
    author: 'user' as const,
    text: 'Key lemma',
    replyTo: ['a0'],
    anchor: { kind: 'text' as const, materialId: 'm1', start: 10, end: 20, quote: 'some quote' },
    revision: 2,
    pendingDeletion: false,
    createdAt: 100,
    updatedAt: 200,
    turn: 1,
    layout: { x: 500, y: 120, pinned: true },
  }
  const clonedAnn = {
    ...baseAnn,
    replyTo: [...baseAnn.replyTo],
    anchor: { ...baseAnn.anchor },
    layout: { ...baseAnn.layout },
  }
  assert.equal(sameAnnotation(baseAnn, clonedAnn), true)
  assert.equal(sameAnnotation(baseAnn, { ...clonedAnn, text: 'Updated lemma' }), false)
  assert.equal(sameAnnotation(baseAnn, { ...clonedAnn, replyTo: ['a0', 'a2'] }), false)
  assert.equal(sameAnnotation(baseAnn, { ...clonedAnn, anchor: { ...clonedAnn.anchor, end: 21 } }), false)
  assert.equal(sameAnnotation(baseAnn, { ...clonedAnn, pendingDeletion: true }), false)
  assert.equal(sameAnnotation(baseAnn, { ...clonedAnn, revision: 3 }), false)
  assert.equal(sameAnnotation(baseAnn, { ...clonedAnn, turn: 2 }), false)
  assert.equal(sameAnnotation(baseAnn, { ...clonedAnn, layout: { ...clonedAnn.layout, x: 510 } }), false)
})
