import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import {
  activeAnnotationVersionOf, ANNOTATION_BODY_SOFT_MAX_HEIGHT, ANNOTATION_CARD_MIN_HEIGHT, ANNOTATION_CARD_WIDTH,
  ANNOTATION_CARD_WIDTH_READING, ANNOTATION_CARD_WIDTH_WIDE, ANNOTATION_MAX_SIZE, ANNOTATION_MIN_SIZE,
  annotationVersionsOf, applyWatchEvent, hiddenExpandedArticleAnnotationIds, isInPlaceAnchorAnnotation, MAX_REASONING_CHARS,
  READER_MAX_SIZE, READER_MIN_SIZE, sameActivityFocus, sameAnnotation, sameInputFailure, sameMaterialSummary,
  type WorkbenchSnapshot,
} from '../lib/core/contract.js'
import { annotation as annotationSchema, watchEvent } from '../lib/core/schema.js'
import { buildSummonPrompt } from '../lib/core/context.js'
import {
  addAnnotation, addMaterial, applyLayout, deleteAnnotation, editAnnotation, emptyRecord,
  moveAnnotation, moveMaterial, presentAnnotation, presentMaterial, replaceMaterial, resizeAnnotation, resizeMaterial,
  resolveAnnotation, resolveMaterial, selectAnnotationVersion,
} from '../lib/core/graph.js'
import { resolveInlinePresentation } from '../lib/core/inline.js'
import {
  anchorWorldRect, ANNOTATION_LOD_MIN_ZOOM, boxIntersectsRect, boxVisibleInViewport, buildReplyEdges,
  clampZoom, computePdfCanvasDimensions, computePdfPageLayout, computePdfPageVisibility,
  computePdfProgressivePreviewDimensions, cubicEdgeGeometry,
  cubicEdgePath, descendantIdsOf, effectivePdfRenderZoom, filterAnnotations, findPageSearchMatches,
  findTextAnchorMatch, findTextSearchMatches, findUpstreamMaterialAnchorAnnotation, fitBoundsCamera, focusNearestMaterialCamera,
  focusTopReadableCamera, focusWorldPoint, gridStepForZoom, lineageOf,
  PDF_MAX_CANVAS_AXIS, PDF_MAX_CANVAS_PIXELS, PDF_PROGRESSIVE_PASS_MIN_PIXELS, screenToWorld, shouldMountPdfTextLayer,
  shouldRenderAnnotationBody, shouldRenderPdfBitmap, shouldRenderPdfTextLayer, snapToDevicePixel, zoomAtPoint,
  type MaterialAnchorGeometry,
} from '../lib/core/geometry.js'
import {
  annotationWidthOf, computeTidyLayout, defaultAnnotationWidth, estimateAnnotationHeight, hasWideMarkdownStructure,
  occupiedBoxes, overlaps, snapAnnotationWidth, type Box,
} from '../lib/core/layout.js'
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

  // Standalone visible anchored card stays in default unanchored placement, while replies cascade downstream
  const h1 = addAnnotation(record, {
    text: 'Highlight 1',
    replyTo: [],
    anchor: { kind: 'pdf-text', materialId: m1.id, page: 1, quote: 'Method', rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.05 }] },
  }, 'user')
  assert.equal(h1.layout.x, m1.layout.x)
  assert.ok(h1.layout.y >= m1.layout.y + m1.layout.height)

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
  assert.ok(estimateAnnotationHeight(r3) >= ANNOTATION_CARD_MIN_HEIGHT)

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
    const isMaterialProxy = record.materials.some((m) => m.presentation !== 'expanded' && m.articleAnnotationId === src.id)
    const width = annotationWidthOf(src, { isMaterialProxy })
    return { x: a.x, y: a.y, width, height: estimateAnnotationHeight(src, { isMaterialProxy, width }) }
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
  const geomEdge = cubicEdgeGeometry({ x: 0, y: 0, width: 100, height: 80 }, { x: 240, y: 0, width: 100, height: 80 })
  assert.equal(geomEdge.d, hEdge.d)
  assert.ok(geomEdge.bounds.x <= 100 && geomEdge.bounds.x + geomEdge.bounds.width >= 240)

  // buildReplyEdges culls offscreen edges and orders active lineage edges last
  const edgeAnns = [
    { id: 'e1', code: 'A1' as const, author: 'user' as const, text: '1', anchor: null, replyTo: [], revision: 1, pendingDeletion: false, createdAt: 1, updatedAt: 1, layout: { x: 0, y: 0, pinned: true } },
    { id: 'e2', code: 'A2' as const, author: 'model' as const, text: '2', anchor: null, replyTo: ['e1'], revision: 1, pendingDeletion: false, createdAt: 2, updatedAt: 2, layout: { x: 200, y: 0, pinned: true } },
    { id: 'e3', code: 'A3' as const, author: 'model' as const, text: '3', anchor: null, replyTo: [], revision: 1, pendingDeletion: false, createdAt: 3, updatedAt: 3, layout: { x: 5000, y: 5000, pinned: true } },
    { id: 'e4', code: 'A4' as const, author: 'model' as const, text: '4', anchor: null, replyTo: ['e3'], revision: 1, pendingDeletion: false, createdAt: 4, updatedAt: 4, layout: { x: 5300, y: 5000, pinned: true } },
  ]
  const edgeBoxes = new Map([
    ['e1', { x: 0, y: 0, width: 100, height: 60 }],
    ['e2', { x: 200, y: 0, width: 100, height: 60 }],
    ['e3', { x: 5000, y: 5000, width: 100, height: 60 }],
    ['e4', { x: 5300, y: 5000, width: 100, height: 60 }],
  ])
  const culledEdges = buildReplyEdges(edgeAnns, edgeBoxes, new Set(['reply:e1->e2']), true, { x: -50, y: -50, width: 450, height: 300 })
  assert.deepEqual(culledEdges.map((e) => [e.key, e.state]), [['reply:e1->e2', 'active']])
  const allOrderedEdges = buildReplyEdges(edgeAnns, edgeBoxes, new Set(['reply:e3->e4']), true, null)
  assert.deepEqual(allOrderedEdges.map((e) => e.state), ['dimmed', 'active'])

  assert.equal(shouldRenderAnnotationBody(ANNOTATION_LOD_MIN_ZOOM - 0.1, false, false), false)
  assert.equal(shouldRenderAnnotationBody(ANNOTATION_LOD_MIN_ZOOM - 0.1, true, false), true)
  assert.equal(shouldRenderAnnotationBody(ANNOTATION_LOD_MIN_ZOOM - 0.1, false, true), true)
  assert.equal(shouldRenderAnnotationBody(ANNOTATION_LOD_MIN_ZOOM, false, false), true)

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
  assert.equal(trace.edges.has(`anchor:${m1.id}->${a1.id}`), false)

  const descendants = descendantIdsOf(a1.id, record.annotations)
  assert.deepEqual([...descendants].sort(), [a2.id, a3.id].sort())
  assert.equal(descendantIdsOf(a3.id, record.annotations).size, 0)

  // findUpstreamMaterialAnchorAnnotation resolves multi-hop paths, skips article-only anchors, and breaks equal-depth ties nearest referenceY
  const m2 = addMaterial(record, describeFile({ name: 'second.pdf', bytes: 100, attachmentId: 'att2' }))
  const m1MarkNear = addAnnotation(record, { text: '', replyTo: [], anchor: { kind: 'pdf-text', materialId: m1.id, page: 1, quote: 'hello', rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.04 }] } }, 'user')
  const m1MarkFar = addAnnotation(record, { text: '', replyTo: [], anchor: { kind: 'pdf-text', materialId: m1.id, page: 5, quote: 'world', rects: [{ x: 0.1, y: 0.2, width: 0.2, height: 0.04 }] } }, 'user')
  const m2Bridge = addAnnotation(record, { text: 'Bridge via m2', replyTo: [m1MarkNear.id], anchor: { kind: 'pdf-text', materialId: m2.id, page: 1, quote: 'Reference', rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.04 }] } }, 'model')
  const multiHopTarget = addAnnotation(record, { text: 'Downstream insight', replyTo: [m2Bridge.id], anchor: { kind: 'article', materialId: m1.id } }, 'user')
  assert.equal(findUpstreamMaterialAnchorAnnotation(multiHopTarget.id, m1.id, record.annotations)?.id, m1MarkNear.id)

  const articleOnlySource = addAnnotation(record, { text: 'No mark path', replyTo: [a1.id], anchor: null }, 'model')
  assert.equal(findUpstreamMaterialAnchorAnnotation(articleOnlySource.id, m1.id, record.annotations), null)

  const multiBranch = addAnnotation(record, { text: 'Synthesizes both', replyTo: [m1MarkNear.id, m1MarkFar.id], anchor: null }, 'model')
  const centerYMap = new Map<string, number>([
    [m1MarkNear.id, 220],
    [m1MarkFar.id, 2100],
  ])
  assert.equal(
    findUpstreamMaterialAnchorAnnotation(multiBranch.id, m1.id, record.annotations, {
      referenceY: 1950,
      anchorCenterY: (ann) => centerYMap.get(ann.id),
    })?.id,
    m1MarkFar.id,
  )
  assert.equal(
    findUpstreamMaterialAnchorAnnotation(multiBranch.id, m1.id, record.annotations, {
      referenceY: 260,
      anchorCenterY: (ann) => centerYMap.get(ann.id),
    })?.id,
    m1MarkNear.id,
  )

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

  // focusNearestMaterialCamera preserves mid-paper reading Y instead of jumping to top, while clamping top/bottom bounds
  const insets = { top: 108, right: 48, bottom: 160, left: 48 }
  const tallPaperBox = { x: 60, y: 60, width: 680, height: 9000 }
  const midCam = { x: -800, y: Math.round(108 + 532 / 2 - 3200), zoom: 1 }
  const nearMid = focusNearestMaterialCamera(tallPaperBox, 1280, 800, midCam, insets)
  assert.equal(nearMid.zoom, 1)
  assert.equal(nearMid.x, Math.round(48 + 1184 / 2 - 400))
  assert.equal(nearMid.y, midCam.y)

  const aboveCam = { x: -800, y: 900, zoom: 1 }
  const nearTop = focusNearestMaterialCamera(tallPaperBox, 1280, 800, aboveCam, insets)
  assert.equal(nearTop.y, Math.round(108 + 20 - 60))

  const belowCam = { x: -800, y: -14000, zoom: 1 }
  const nearBottom = focusNearestMaterialCamera(tallPaperBox, 1280, 800, belowCam, insets)
  assert.equal(nearBottom.y, Math.round(800 - 160 - 20 - (60 + 9000)))

  const shortPaperCam = focusNearestMaterialCamera({ x: 60, y: 60, width: 680, height: 300 }, 1280, 800, midCam, insets)
  assert.deepEqual(shortPaperCam, focusWorldPoint(400, 210, 1280, 800, 1, insets))

  // buildSummonPrompt includes normalized rect coordinates for region highlights
  const summonPrompt = buildSummonPrompt(record, [regionMark.id])
  assert.match(summonPrompt, /region highlight on M1 \(paper\.pdf\), p\.1 \[x=25%-75%, y=30%-70%\]/)

  // 1:1 settled PDF render zoom and TextLayer skipping at bird's-eye zoom
  assert.equal(effectivePdfRenderZoom(0.15), 0.25)
  assert.equal(effectivePdfRenderZoom(0.3), 0.3)
  assert.equal(effectivePdfRenderZoom(0.5), 0.5)
  assert.equal(effectivePdfRenderZoom(0.75), 0.75)
  assert.equal(effectivePdfRenderZoom(0.85), 0.85)
  assert.equal(effectivePdfRenderZoom(0.95), 0.95)
  assert.equal(effectivePdfRenderZoom(1.0), 1)
  assert.equal(effectivePdfRenderZoom(1.12), 1.12)
  assert.equal(effectivePdfRenderZoom(1.5), 1.5)
  assert.equal(effectivePdfRenderZoom(1.1236), 1.124)
  assert.equal(effectivePdfRenderZoom(3.0), 2.5)
  assert.equal(effectivePdfRenderZoom(Number.NaN), 1)
  assert.equal(effectivePdfRenderZoom(0), 1)
  assert.equal(effectivePdfRenderZoom(-1), 1)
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

  assert.equal(snapToDevicePixel(10.26, 2), 10.5)
  assert.equal(snapToDevicePixel(10.24, 2), 10)
  assert.equal(snapToDevicePixel(10.6, 1), 11)
  assert.equal(snapToDevicePixel(Number.NaN, 2), 0)
  assert.equal(snapToDevicePixel(10.6, 0), 11)

  // Capped PDF canvas dimensions & hysteresis visibility
  assert.equal(PDF_MAX_CANVAS_AXIS, 8192)
  assert.equal(PDF_MAX_CANVAS_PIXELS, 16 * 1024 * 1024)
  const normalDims = computePdfCanvasDimensions(600, 800, 1, 1)
  assert.deepEqual(normalDims, { width: 600, height: 800 })
  assert.deepEqual(computePdfCanvasDimensions(650, 920, 2, 1.5), { width: 1950, height: 2760 })
  assert.deepEqual(computePdfCanvasDimensions(1050, 1485, 2, 1), { width: 2100, height: 2970 })
  assert.deepEqual(computePdfCanvasDimensions(649.99999, 919.99999, 2, 1), { width: 1300, height: 1840 })
  const retinaZoomDims = computePdfCanvasDimensions(1000, 1400, 2, 2.5)
  assert.ok(retinaZoomDims.width * retinaZoomDims.height <= PDF_MAX_CANVAS_PIXELS)
  assert.ok(retinaZoomDims.width <= PDF_MAX_CANVAS_AXIS && retinaZoomDims.height <= PDF_MAX_CANVAS_AXIS)
  const extremeRetinaDims = computePdfCanvasDimensions(2000, 2800, 2, 2.5)
  assert.ok(extremeRetinaDims.width * extremeRetinaDims.height <= PDF_MAX_CANVAS_PIXELS)
  assert.ok(extremeRetinaDims.width <= PDF_MAX_CANVAS_AXIS && extremeRetinaDims.height <= PDF_MAX_CANVAS_AXIS)
  const wideDims = computePdfCanvasDimensions(5000, 500, 3, 2)
  assert.ok(wideDims.width <= PDF_MAX_CANVAS_AXIS && wideDims.height <= PDF_MAX_CANVAS_AXIS)
  assert.ok(wideDims.width * wideDims.height <= PDF_MAX_CANVAS_PIXELS)
  assert.deepEqual(computePdfCanvasDimensions(0, -10, Number.NaN, Number.NaN), { width: 1, height: 1 })
  assert.equal(PDF_PROGRESSIVE_PASS_MIN_PIXELS, 4_500_000)
  assert.equal(computePdfProgressivePreviewDimensions(1300, 1840), null)
  assert.deepEqual(computePdfProgressivePreviewDimensions(2000, 2500), { width: 1000, height: 1250 })
  assert.deepEqual(computePdfProgressivePreviewDimensions(2001, 2501), { width: 1000, height: 1250 })
  assert.equal(computePdfProgressivePreviewDimensions(Number.NaN, 1200), null)
  assert.equal(computePdfProgressivePreviewDimensions(0, 5_000_000), null)
  assert.equal(computePdfProgressivePreviewDimensions(-2000, 2500), null)

  const slots = computePdfPageLayout(
    Array.from({ length: 5 }, () => ({ width: 600, height: 800 })),
    628,
  ).pages
  const enterWorld = { x: 0, y: 1800, width: 800, height: 800 }
  const keepWorld = { x: 0, y: 1000, width: 800, height: 2200 }
  const visList = slots.map((slot) => computePdfPageVisibility(slot, 0, 0, 40, enterWorld, keepWorld))
  assert.equal(visList[0]!.inEnter, false)
  assert.equal(visList[1]!.inKeep, true)
  assert.equal(visList[2]!.inEnter, true)
  assert.equal(visList[4]!.inKeep, false)
  assert.ok(visList[2]!.centerDistSq < visList[0]!.centerDistSq)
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
  assert.equal(sameAnnotation(baseAnn, { ...clonedAnn, layout: { ...clonedAnn.layout, width: 420 } }), false)
  assert.equal(sameAnnotation(baseAnn, { ...clonedAnn, layout: { ...clonedAnn.layout, height: 260 } }), false)
})

function assertNoTidyOverlaps(
  record: { readonly materials: readonly ReturnType<typeof addMaterial>[]; readonly annotations: readonly ReturnType<typeof addAnnotation>[] },
  plan: ReturnType<typeof computeTidyLayout>,
  gap = 20,
  measuredHeights?: ReadonlyMap<string, number>,
  materialHeights?: ReadonlyMap<string, number>,
): Map<string, Box> {
  const boxes = new Map<string, Box>()
  const matById = new Map(record.materials.map((m) => [m.id, m]))
  const annById = new Map(record.annotations.map((a) => [a.id, a]))
  const all: { readonly label: string; readonly box: Box }[] = []

  for (const m of plan.materials) {
    const src = matById.get(m.materialId)!
    if (src.presentation !== 'expanded') continue
    const box: Box = { x: m.x, y: m.y, width: src.layout.width, height: materialHeights?.get(m.materialId) ?? src.layout.height }
    boxes.set(`mat:${m.materialId}`, box)
    all.push({ label: src.code, box })
  }
  for (const a of plan.annotations) {
    const src = annById.get(a.id)!
    const isMaterialProxy = record.materials.some((m) => m.presentation !== 'expanded' && m.articleAnnotationId === src.id)
    const width = annotationWidthOf(src, { isMaterialProxy })
    const box: Box = {
      x: a.x,
      y: a.y,
      width,
      height: measuredHeights?.get(a.id) ?? src.layout.height ?? estimateAnnotationHeight(src, { isMaterialProxy, width }),
    }
    boxes.set(a.id, box)
    all.push({ label: src.code, box })
  }

  for (let i = 0; i < all.length; i++) {
    const a = all[i]!
    assert.ok(Number.isFinite(a.box.x) && Math.abs(a.box.x) <= 100_000, `${a.label} x out of bounds: ${a.box.x}`)
    assert.ok(Number.isFinite(a.box.y) && Math.abs(a.box.y) <= 100_000, `${a.label} y out of bounds: ${a.box.y}`)
    for (let j = i + 1; j < all.length; j++) {
      const b = all[j]!
      assert.equal(overlaps(a.box, b.box, gap), false, `${a.label} (${JSON.stringify(a.box)}) overlaps ${b.label} (${JSON.stringify(b.box)})`)
    }
  }
  return boxes
}

test('tidy layout aligns replies to in-place highlights with materialGeometries and falls back monotonically without geometries', () => {
  const record = emptyRecord()
  const pdf = addMaterial(record, describeFile({ name: 'long-paper.pdf', bytes: 8192, attachmentId: 'att-long' }))

  const pageLayout = computePdfPageLayout(
    Array.from({ length: 10 }, () => ({ width: 600, height: 800 })),
    pdf.layout.width,
  )
  const totalHeight = pageLayout.totalHeight + 42
  const pageMap = new Map(pageLayout.pages.map((p) => [p.page, { x: p.x, y: p.surfaceY, width: p.width, height: p.height }]))
  const pdfGeom: MaterialAnchorGeometry = { kind: 'pdf', headerHeight: 42, pages: pageMap }
  const matHeights = new Map([[pdf.id, totalHeight]])
  const matGeoms = new Map([[pdf.id, pdfGeom]])

  const makePdfHighlight = (page: number, y: number, quote: string) =>
    addAnnotation(record, {
      text: '',
      replyTo: [],
      anchor: { kind: 'pdf-text', materialId: pdf.id, page, quote, rects: [{ x: 0.1, y, width: 0.5, height: 0.04 }] },
    }, 'user')

  const h1 = makePdfHighlight(1, 0.2, 'Intro claim')
  const h5 = makePdfHighlight(5, 0.35, 'Middle theorem')
  const h10 = makePdfHighlight(10, 0.6, 'Conclusion')

  const r1a = addAnnotation(record, insight('Question on intro', [h1.id]), 'user')
  const r1b = addAnnotation(record, insight('Answer on intro', [r1a.id]), 'model')
  const r5 = addAnnotation(record, insight('Proof note on theorem', [h5.id]), 'user')
  const r10 = addAnnotation(record, insight('Summary check', [h10.id]), 'user')

  const plan = computeTidyLayout(record, undefined, matHeights, matGeoms)
  const boxes = assertNoTidyOverlaps(record, plan, 20, undefined, matHeights)
  const mBox = boxes.get(`mat:${pdf.id}`)!
  const b1a = boxes.get(r1a.id)!
  const b1b = boxes.get(r1b.id)!
  const b5 = boxes.get(r5.id)!
  const b10 = boxes.get(r10.id)!

  // In-place replies belong in M1's margin column 0, not dumped below the 10-page PDF
  assert.equal(b1a.x, mBox.x + mBox.width + 52)
  assert.equal(b5.x, mBox.x + mBox.width + 52)
  assert.equal(b10.x, mBox.x + mBox.width + 52)
  assert.ok(b1b.x >= b1a.x + ANNOTATION_CARD_WIDTH + 64)
  assert.ok(b10.y < mBox.y + mBox.height)

  // Each column-0 reply aligns tightly to its highlight's world Y center
  for (const [h, box] of [[h1, b1a], [h5, b5], [h10, b10]] as const) {
    const anchorRect = anchorWorldRect(h.anchor as any, mBox, pdfGeom, h.id)
    const anchorCenter = anchorRect.y + anchorRect.height / 2
    const boxCenter = box.y + box.height / 2
    assert.ok(Math.abs(boxCenter - anchorCenter) < 60, `Expected ${boxCenter} near ${anchorCenter}`)
  }
  assert.ok(Math.abs((b1b.y + b1b.height / 2) - (b1a.y + b1a.height / 2)) < 40)

  // Fallback without materialGeometries still preserves page 1 < page 5 < page 10 vertical ordering inside M1's margin
  const fallbackPlan = computeTidyLayout(record, undefined, matHeights)
  const fallbackBoxes = assertNoTidyOverlaps(record, fallbackPlan, 20, undefined, matHeights)
  const fb1a = fallbackBoxes.get(r1a.id)!
  const fb5 = fallbackBoxes.get(r5.id)!
  const fb10 = fallbackBoxes.get(r10.id)!
  assert.equal(fb1a.x, mBox.x + mBox.width + 52)
  assert.ok(fb1a.y < fb5.y && fb5.y < fb10.y)
})

test('tidy layout adapts inter-material width, compacts unannotated materials, and places synthesis zone downstream', () => {
  // 3 unannotated expanded materials sit compactly at 96px gap
  const compactRecord = emptyRecord()
  const u1 = addMaterial(compactRecord, describeFile({ name: 'a.pdf', bytes: 100, attachmentId: 'u1' }))
  const u2 = addMaterial(compactRecord, describeFile({ name: 'b.pdf', bytes: 100, attachmentId: 'u2' }))
  const u3 = addMaterial(compactRecord, describeFile({ name: 'c.pdf', bytes: 100, attachmentId: 'u3' }))
  const compactPlan = computeTidyLayout(compactRecord)
  const compactBoxes = assertNoTidyOverlaps(compactRecord, compactPlan)
  assert.equal(compactBoxes.get(`mat:${u2.id}`)!.x, compactBoxes.get(`mat:${u1.id}`)!.x + u1.layout.width + 96)
  assert.equal(compactBoxes.get(`mat:${u3.id}`)!.x, compactBoxes.get(`mat:${u2.id}`)!.x + u2.layout.width + 96)

  // M1 with a 3-layer reply chain off an in-place highlight dynamically pushes M2 past its deepest column;
  // synthesis S1 -> S2 flows downstream
  const record = emptyRecord()
  const m1 = addMaterial(record, describeFile({ name: 'paper1.md', bytes: 200, attachmentId: 'att-m1' }))
  const m2 = addMaterial(record, describeFile({ name: 'paper2.md', bytes: 200, attachmentId: 'att-m2' }))
  const h1 = addAnnotation(record, {
    text: '',
    replyTo: [],
    anchor: { kind: 'text', materialId: m1.id, start: 0, end: 10, quote: '0123456789' },
  }, 'user')
  const a1 = addAnnotation(record, insight('Claim in M1', [h1.id]), 'user')
  const a1L1 = addAnnotation(record, insight('Layer 1 reply', [a1.id]), 'model')
  const a1L2 = addAnnotation(record, insight('Layer 2 reply', [a1L1.id]), 'user')
  const h2 = addAnnotation(record, {
    text: '',
    replyTo: [],
    anchor: { kind: 'text', materialId: m2.id, start: 0, end: 10, quote: 'abcdefghij' },
  }, 'user')
  const a2 = addAnnotation(record, insight('Claim in M2', [h2.id]), 'user')
  const s1 = addAnnotation(record, insight('Synthesizes M1 and M2', [a1.id, a2.id]), 'model')
  const s2 = addAnnotation(record, insight('Follow-up on synthesis', [s1.id]), 'user')

  const plan = computeTidyLayout(record)
  const boxes = assertNoTidyOverlaps(record, plan)
  const bM1 = boxes.get(`mat:${m1.id}`)!
  const bM2 = boxes.get(`mat:${m2.id}`)!
  const bL2 = boxes.get(a1L2.id)!
  const bA2 = boxes.get(a2.id)!
  const bS1 = boxes.get(s1.id)!
  const bS2 = boxes.get(s2.id)!

  assert.ok(bM2.x >= bL2.x + bL2.width + 96, `M2 (${bM2.x}) should clear 3-layer chain (${bL2.x + bL2.width})`)
  assert.ok(bS1.x > bA2.x + bA2.width)
  assert.ok(bS1.x > bM1.x + bM1.width)
  assert.ok(bS2.x >= bS1.x + bS1.width + 64)
})

test('tidy layout stacks collapsed material clusters without overlap and keeps standalone notes near top-right', () => {
  const record = emptyRecord()
  const tallPdf = addMaterial(record, describeFile({ name: 'tall.pdf', bytes: 4096, attachmentId: 'att-tall' }))
  const c1 = addMaterial(record, describeFile({ name: 'ref1.pdf', bytes: 200, attachmentId: 'att-c1' }))
  const c2 = addMaterial(record, describeFile({ name: 'ref2.pdf', bytes: 200, attachmentId: 'att-c2' }))
  presentMaterial(record, c1.id, 'collapsed', 'Reference 1 summary')
  presentMaterial(record, c2.id, 'collapsed', 'Reference 2 summary')

  const matHeights = new Map([[tallPdf.id, 12_000]])
  const c1Highlight = addAnnotation(record, {
    text: '',
    replyTo: [],
    anchor: { kind: 'pdf-text', materialId: c1.id, page: 2, quote: 'Theorem', rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.05 }] },
  }, 'user')
  const c1R1 = addAnnotation(record, insight('Reply 1 to C1', [c1.articleAnnotationId!]), 'model')
  const c1R2 = addAnnotation(record, insight('Reply 2 to C1 highlight', [c1Highlight.id]), 'user')
  const c1R3 = addAnnotation(record, insight('Reply 3 downstream', [c1R1.id]), 'user')

  const stRoot = addAnnotation(record, insight('Standalone thread root'), 'user', { now: 10 })
  const stChild = addAnnotation(record, insight('Standalone thread child', [stRoot.id]), 'model', { now: 20 })
  const single1 = addAnnotation(record, insight('Singleton 1'), 'user', { now: 30 })
  const single2 = addAnnotation(record, insight('Singleton 2'), 'user', { now: 40 })
  const single3 = addAnnotation(record, insight('Singleton 3'), 'user', { now: 50 })
  const single4 = addAnnotation(record, insight('Singleton 4'), 'user', { now: 60 })

  const plan = computeTidyLayout(record, undefined, matHeights)
  const boxes = assertNoTidyOverlaps(record, plan, 20, undefined, matHeights)

  const bTall = boxes.get(`mat:${tallPdf.id}`)!
  const bC1 = boxes.get(c1.articleAnnotationId!)!
  const bC1R1 = boxes.get(c1R1.id)!
  const bC1R2 = boxes.get(c1R2.id)!
  const bC1R3 = boxes.get(c1R3.id)!
  const bC2 = boxes.get(c2.articleAnnotationId!)!
  const bStRoot = boxes.get(stRoot.id)!
  const bStChild = boxes.get(stChild.id)!

  // C2 sits below C1's entire reply cluster
  const c1ClusterBottom = Math.max(bC1.y + bC1.height, bC1R1.y + bC1R1.height, bC1R2.y + bC1R2.height, bC1R3.y + bC1R3.height)
  assert.ok(bC2.y >= c1ClusterBottom + 48)
  assert.ok(bC1R2.x > bC1.x)

  // Standalone thread & singletons sit beside the top of the workspace, NOT buried below y = 12,000
  assert.ok(bStRoot.x >= bTall.x + bTall.width + 96)
  assert.ok(bStRoot.y < 1200)
  assert.ok(bStChild.x > bStRoot.x)

  const sBoxes = [single1, single2, single3, single4].map((s) => boxes.get(s.id)!)
  assert.ok(sBoxes.every((b) => b.y < 1500))
  // Singletons pack into multiple horizontal columns (up to 3)
  assert.ok(new Set(sBoxes.map((b) => b.x)).size === 3)
})

test('tidy layout minimizes edge crossings, preserves diamond symmetry, and handles mixed stress graphs cleanly', () => {
  // Diamond symmetry: A1 -> [B1, B2] -> C1
  const diamond = emptyRecord()
  const a1 = addAnnotation(diamond, insight('Diamond root'), 'user', { now: 1 })
  const b1 = addAnnotation(diamond, insight('Top branch', [a1.id]), 'model', { now: 2 })
  const b2 = addAnnotation(diamond, insight('Bottom branch', [a1.id]), 'model', { now: 3 })
  const c1 = addAnnotation(diamond, insight('Diamond merge', [b1.id, b2.id]), 'user', { now: 4 })
  const diamondBoxes = assertNoTidyOverlaps(diamond, computeTidyLayout(diamond))
  const ca1 = diamondBoxes.get(a1.id)!.y + diamondBoxes.get(a1.id)!.height / 2
  const cc1 = diamondBoxes.get(c1.id)!.y + diamondBoxes.get(c1.id)!.height / 2
  assert.ok(Math.abs(ca1 - cc1) <= 2, `Diamond endpoints should align symmetrically (${ca1} vs ${cc1})`)

  // Crossing minimization on scrambled creation order:
  // Top in-place anchor -> ct0 -> ct1 (created AFTER cb1), Bottom in-place anchor -> cb0 -> cb1 (created BEFORE ct1)
  const cross = emptyRecord()
  const m = addMaterial(cross, describeFile({ name: 'doc.md', bytes: 100, attachmentId: 'att-cross' }))
  const ht0 = addAnnotation(cross, {
    text: '',
    replyTo: [],
    anchor: { kind: 'text', materialId: m.id, start: 0, end: 5, quote: 'alpha' },
  }, 'user', { now: 1 })
  const hb0 = addAnnotation(cross, {
    text: '',
    replyTo: [],
    anchor: { kind: 'text', materialId: m.id, start: 80, end: 85, quote: 'omega' },
  }, 'user', { now: 2 })
  const ct0 = addAnnotation(cross, insight('Top', [ht0.id]), 'user', { now: 3 })
  const cb0 = addAnnotation(cross, insight('Bottom', [hb0.id]), 'user', { now: 4 })
  const cb1 = addAnnotation(cross, insight('Reply to bottom', [cb0.id]), 'model', { now: 5 })
  const ct1 = addAnnotation(cross, insight('Reply to top', [ct0.id]), 'model', { now: 6 })
  const crossBoxes = assertNoTidyOverlaps(cross, computeTidyLayout(cross))
  assert.ok(crossBoxes.get(ct0.id)!.y < crossBoxes.get(cb0.id)!.y)
  assert.ok(crossBoxes.get(ct1.id)!.y < crossBoxes.get(cb1.id)!.y)

  // Mixed stress graph with 50+ annotations across expanded PDFs, collapsed materials, in-place marks, synthesis, and standalones
  const stress = emptyRecord()
  const sm1 = addMaterial(stress, describeFile({ name: 'm1.pdf', bytes: 5000, attachmentId: 's-m1' }))
  const sm2 = addMaterial(stress, describeFile({ name: 'm2.pdf', bytes: 5000, attachmentId: 's-m2' }))
  const sc1 = addMaterial(stress, describeFile({ name: 'c1.md', bytes: 500, attachmentId: 's-c1' }))
  const sc2 = addMaterial(stress, describeFile({ name: 'c2.md', bytes: 500, attachmentId: 's-c2' }))
  presentMaterial(stress, sc1.id, 'collapsed', 'Collapsed 1')
  presentMaterial(stress, sc2.id, 'collapsed', 'Collapsed 2')

  const stressHeights = new Map([[sm1.id, 6400], [sm2.id, 4800]])
  const m1Notes: ReturnType<typeof addAnnotation>[] = []
  for (let i = 0; i < 16; i++) {
    const hl = addAnnotation(stress, {
      text: '',
      replyTo: [],
      anchor: { kind: 'pdf-text', materialId: sm1.id, page: (i % 8) + 1, quote: `Q${i}`, rects: [{ x: 0.1, y: (i % 4) * 0.2, width: 0.4, height: 0.04 }] },
    }, 'user', { now: 100 + i })
    const note = addAnnotation(stress, insight(`Note on M1 #${i}`, [hl.id]), i % 2 === 0 ? 'user' : 'model', { now: 200 + i })
    m1Notes.push(note)
    if (i % 3 === 0) {
      addAnnotation(stress, insight(`Deep reply M1 #${i}`, [note.id]), 'model', { now: 300 + i })
    }
  }
  const m2Notes: ReturnType<typeof addAnnotation>[] = []
  for (let i = 0; i < 8; i++) {
    const hl = addAnnotation(stress, {
      text: '',
      replyTo: [],
      anchor: { kind: 'pdf-text', materialId: sm2.id, page: i + 1, quote: `P${i}`, rects: [{ x: 0.1, y: 0.3, width: 0.3, height: 0.04 }] },
    }, 'user', { now: 400 + i })
    const note = addAnnotation(stress, insight(`M2 note #${i}`, [hl.id]), 'user', { now: 450 + i })
    m2Notes.push(note)
  }
  for (let i = 0; i < 6; i++) {
    const synth = addAnnotation(stress, insight(`Synth #${i}`, [m1Notes[i]!.id, m2Notes[i]!.id]), 'model', { now: 500 + i })
    addAnnotation(stress, insight(`Synth child #${i}`, [synth.id]), 'user', { now: 600 + i })
  }
  for (let i = 0; i < 4; i++) {
    addAnnotation(stress, insight(`C1 reply #${i}`, [sc1.articleAnnotationId!]), 'model', { now: 700 + i })
  }
  for (let i = 0; i < 8; i++) {
    addAnnotation(stress, insight(`Standalone #${i}`), 'user', { now: 800 + i })
  }

  const planA = computeTidyLayout(stress, undefined, stressHeights)
  const planB = computeTidyLayout(stress, undefined, stressHeights)
  assert.deepEqual(planA, planB)
  assertNoTidyOverlaps(stress, planA, 20, undefined, stressHeights)

  // placeNewAnnotation replying to an in-place highlight on an expanded material lands in column 0 beside it
  const fresh = emptyRecord()
  const fm = addMaterial(fresh, describeFile({ name: 'paper.pdf', bytes: 1000, attachmentId: 'att-f' }))
  const inPlace = addAnnotation(fresh, {
    text: '',
    replyTo: [],
    anchor: { kind: 'pdf-text', materialId: fm.id, page: 1, quote: 'Exact phrase', rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.05 }] },
  }, 'user')
  const replyToInPlace = addAnnotation(fresh, insight('Comment on highlight', [inPlace.id]), 'user')
  assert.equal(replyToInPlace.layout.x, fm.layout.x + fm.layout.width + 52)
})

test('visible card anchors do not participate in tidy layout or pull reply chains across zones', () => {
  const record = emptyRecord()
  const m1 = addMaterial(record, describeFile({ name: 'tall.pdf', bytes: 4096, attachmentId: 'att-m1' }))
  const m2 = addMaterial(record, describeFile({ name: 'other.md', bytes: 512, attachmentId: 'att-m2' }))
  const c1 = addMaterial(record, describeFile({ name: 'collapsed.md', bytes: 256, attachmentId: 'att-c1' }))
  presentMaterial(record, c1.id, 'collapsed', 'Collapsed ref')

  const matHeights = new Map([[m1.id, 10_000], [m2.id, 880]])
  const h1 = addAnnotation(record, {
    text: '',
    replyTo: [],
    anchor: { kind: 'pdf-text', materialId: m1.id, page: 1, quote: 'Claim', rects: [{ x: 0.1, y: 0.1, width: 0.4, height: 0.04 }] },
  }, 'user', { now: 10 })
  const r1 = addAnnotation(record, insight('First reply on M1', [h1.id]), 'user', { now: 20 })
  // Carrying anchor to M2 must NOT kick r2 out of M1's reply chain into synthesis
  const r2 = addAnnotation(record, {
    text: 'Follow-up referencing M2',
    replyTo: [r1.id],
    anchor: { kind: 'article', materialId: m2.id },
  }, 'model', { now: 30 })
  // Standalone visible card with anchor to collapsed C1 must NOT attach as a reply column next to C1
  const standaloneCollapsedRef = addAnnotation(record, {
    text: 'Standalone ref to C1',
    replyTo: [],
    anchor: { kind: 'text', materialId: c1.id, start: 0, end: 5, quote: 'hello' },
  }, 'user', { now: 40 })
  // Standalone visible card anchored to page 10 of tall M1 must stay near top standalone area, not y > 8000
  const standalonePage10 = addAnnotation(record, {
    text: 'Standalone note citing page 10',
    replyTo: [],
    anchor: { kind: 'pdf-text', materialId: m1.id, page: 10, quote: 'End', rects: [{ x: 0.1, y: 0.8, width: 0.3, height: 0.04 }] },
  }, 'model', { now: 50 })

  const plan = computeTidyLayout(record, undefined, matHeights)
  const boxes = assertNoTidyOverlaps(record, plan, 20, undefined, matHeights)

  const bM1 = boxes.get(`mat:${m1.id}`)!
  const bM2 = boxes.get(`mat:${m2.id}`)!
  const bR1 = boxes.get(r1.id)!
  const bR2 = boxes.get(r2.id)!
  const bC1 = boxes.get(c1.articleAnnotationId!)!
  const bCollapsedRef = boxes.get(standaloneCollapsedRef.id)!
  const bPage10 = boxes.get(standalonePage10.id)!

  // r2 stays right next to r1 in M1's margin (before M2 starts), aligned vertically with r1
  assert.equal(bR1.x, bM1.x + bM1.width + 52)
  assert.equal(bR2.x, bR1.x + ANNOTATION_CARD_WIDTH + 64)
  assert.ok(bM2.x > bR2.x + bR2.width)
  assert.ok(Math.abs((bR2.y + bR2.height / 2) - (bR1.y + bR1.height / 2)) < 40)

  // standaloneCollapsedRef packs with standalone shelf below C1 rather than as a reply column right of C1
  assert.equal(bCollapsedRef.x, bC1.x)
  assert.ok(bCollapsedRef.y >= bC1.y + bC1.height + 48)

  // standalonePage10 stays in the top workspace shelf, not dragged down to y > 8000
  assert.ok(bPage10.y < 1500)
  assert.ok(bPage10.x > bM2.x + bM2.width)
})

test('annotation resize clamps bounds, preserves shape across moves and collapse/expand, and informs placement & tidy layout', () => {
  const record = emptyRecord()
  const mat = addMaterial(record, describeFile({ name: 'paper.pdf', bytes: 1024, attachmentId: 'att-resize' }))
  presentMaterial(record, mat.id, 'collapsed', 'Article summary')
  const article = resolveAnnotation(record, mat.articleAnnotationId!)

  // Clamping, rounding, pinned preservation, and clean reset (null, null)
  resizeAnnotation(record, article.id, 100.4, 9999.7)
  assert.deepEqual(article.layout, {
    x: article.layout.x,
    y: article.layout.y,
    pinned: false,
    width: ANNOTATION_MIN_SIZE.width,
    height: ANNOTATION_MAX_SIZE.height,
  })
  resizeAnnotation(record, article.id, 520.6, 280.2)
  assert.equal(article.layout.width, 521)
  assert.equal(article.layout.height, 280)

  // moveAnnotation, presentMaterial expand/re-collapse, and editAnnotation preserve custom dimensions
  moveAnnotation(record, article.id, 420, 180)
  assert.deepEqual(article.layout, { x: 420, y: 180, pinned: true, width: 521, height: 280 })
  presentMaterial(record, mat.id, 'expanded')
  presentMaterial(record, mat.id, 'collapsed', 'Updated summary')
  assert.deepEqual(resolveAnnotation(record, mat.articleAnnotationId!).layout, {
    x: 420,
    y: 180,
    pinned: true,
    width: 521,
    height: 280,
  })
  editAnnotation(record, article.id, article.revision, {
    text: 'Edited summary',
    replyTo: [],
    anchor: article.anchor,
  })
  assert.deepEqual(article.layout, { x: 420, y: 180, pinned: true, width: 521, height: 280 })

  // placeNewAnnotation replies past resized parent width (not hardcoded 320)
  const reply = addAnnotation(record, insight('Wide parent reply', [article.id]), 'model', {
    size: { width: 1200, height: 40 },
  })
  assert.equal(reply.layout.width, ANNOTATION_MAX_SIZE.width)
  assert.equal(reply.layout.height, ANNOTATION_MIN_SIZE.height)
  assert.ok(reply.layout.x >= article.layout.x + 521 + 64)

  // occupiedBoxes uses persisted width & height
  const boxes = occupiedBoxes(record)
  assert.equal(boxes.some((b) => b.width === 521 && b.height === 280), true)
  assert.equal(boxes.some((b) => b.width === ANNOTATION_MAX_SIZE.width && b.height === ANNOTATION_MIN_SIZE.height), true)

  // computeTidyLayout handles mixed narrow, wide, and tall resized annotations across DAG columns and singleton shelf
  const s1 = addAnnotation(record, insight('Wide singleton'), 'user', { size: { width: 640, height: 340 } })
  const s2 = addAnnotation(record, insight('Narrow singleton'), 'user', { size: { width: 220, height: 90 } })
  const s3 = addAnnotation(record, insight('Tall singleton'), 'user', { size: { width: 380, height: 500 } })
  const s4 = addAnnotation(record, insight('Fourth singleton'), 'user', { size: { width: 450, height: 210 } })
  const plan = computeTidyLayout(record)
  const tidyBoxes = assertNoTidyOverlaps(record, plan)
  assert.ok(tidyBoxes.get(reply.id)!.x >= tidyBoxes.get(article.id)!.x + 521 + 64)
  assert.equal(tidyBoxes.get(s1.id)!.width, 640)
  assert.equal(tidyBoxes.get(s2.id)!.width, 220)
  assert.equal(tidyBoxes.get(s3.id)!.height, 500)
  assert.equal(tidyBoxes.get(s4.id)!.width, 450)

  // Reset removes width & height keys cleanly
  resizeAnnotation(record, article.id, null, null)
  assert.deepEqual(article.layout, { x: 420, y: 180, pinned: true })
  assert.equal('width' in article.layout, false)
  assert.equal('height' in article.layout, false)

  // Decoupled width-only and height-only resizing preserves or clears each axis independently
  resizeAnnotation(record, article.id, 480, null)
  assert.deepEqual(article.layout, { x: 420, y: 180, pinned: true, width: 480 })
  assert.equal('height' in article.layout, false)

  resizeAnnotation(record, article.id, 480, 240)
  assert.deepEqual(article.layout, { x: 420, y: 180, pinned: true, width: 480, height: 240 })

  resizeAnnotation(record, article.id, null, 240)
  assert.deepEqual(article.layout, { x: 420, y: 180, pinned: true, height: 240 })
  assert.equal('width' in article.layout, false)

  resizeAnnotation(record, article.id, null, null)
  assert.deepEqual(article.layout, { x: 420, y: 180, pinned: true })
})

test('content-aware 3-tier default widths, snapping, width-aware height estimation, and mixed-tier tidy layout', () => {
  // 1. Default widths across short, reading prose (CJK & English), and wide Markdown structures
  assert.equal(defaultAnnotationWidth(insight('')), ANNOTATION_CARD_WIDTH)
  assert.equal(defaultAnnotationWidth(insight('简短批注：这里缺一个前提假设。')), ANNOTATION_CARD_WIDTH)
  assert.equal(
    defaultAnnotationWidth(insight('这是一段较长的中文精读分析，用来检验当批注包含多句深入论证和推导步骤时，卡片是否会自动切换到更适合持续阅读的中宽档位，从而避免过窄导致频繁折行和过高的卡片形态。'.repeat(2))),
    ANNOTATION_CARD_WIDTH_READING,
  )
  assert.equal(
    defaultAnnotationWidth(insight('Line one observation with enough context\nLine two methodological detail and assumptions\nLine three cross-section synthesis notes\nLine four extra experimental validation notes.')),
    ANNOTATION_CARD_WIDTH_READING,
  )
  assert.equal(
    defaultAnnotationWidth(insight('| Metric | Baseline | Proposed |\n| --- | --- | --- |\n| Latency | 42ms | 18ms |')),
    ANNOTATION_CARD_WIDTH_WIDE,
  )
  assert.equal(
    defaultAnnotationWidth(insight('```ts\nconst result = computeTidyLayout(record, measuredHeights, materialHeights)\n```')),
    ANNOTATION_CARD_WIDTH_WIDE,
  )
  assert.equal(
    defaultAnnotationWidth(insight('$$\n\\mathcal{L}(\\theta) = \\sum_{i=1}^{N} \\log p_\\theta(x_i \\mid z_i) - D_{\\mathrm{KL}}(q(z_i) \\parallel p(z_i))\n$$')),
    ANNOTATION_CARD_WIDTH_WIDE,
  )

  // 2. Magnetic width snapping & clamping
  assert.equal(snapAnnotationWidth(328), 320)
  assert.equal(snapAnnotationWidth(311), 320)
  assert.equal(snapAnnotationWidth(422), 430)
  assert.equal(snapAnnotationWidth(549), 540)
  assert.equal(snapAnnotationWidth(365), 365)
  assert.equal(snapAnnotationWidth(328, true), 328)
  assert.equal(snapAnnotationWidth(120), ANNOTATION_MIN_SIZE.width)
  assert.equal(snapAnnotationWidth(1400), ANNOTATION_MAX_SIZE.width)
  assert.equal(snapAnnotationWidth(Number.NaN), ANNOTATION_CARD_WIDTH)

  // 3. Width-aware & CJK-aware height estimation with soft cap
  const shortEst = estimateAnnotationHeight(insight('Short note'))
  assert.ok(shortEst >= ANNOTATION_CARD_MIN_HEIGHT && shortEst < 120, `Short note estimate should be compact, got ${shortEst}`)

  const cjkLine = '中文每个汉字约占一点八倍宽，同字数需更多行高。'.repeat(6)
  const asciiLine = 'abcd efgh ijkl mnop qr '.repeat(6)
  assert.equal(cjkLine.length, asciiLine.length)
  assert.ok(
    estimateAnnotationHeight(insight(cjkLine), { width: 320 }) > estimateAnnotationHeight(insight(asciiLine), { width: 320 }),
  )

  const longProse = 'Detailed derivation step explaining every term in the bound clearly.\n'.repeat(20)
  assert.ok(
    estimateAnnotationHeight(insight(longProse), { width: 540, uncapped: true })
      < estimateAnnotationHeight(insight(longProse), { width: 320, uncapped: true }),
  )
  const cappedEst = estimateAnnotationHeight(insight(longProse), { width: 320 })
  const uncappedEst = estimateAnnotationHeight(insight(longProse), { width: 320, uncapped: true })
  assert.ok(cappedEst <= 48 + 8 + ANNOTATION_BODY_SOFT_MAX_HEIGHT + 28)
  assert.ok(uncappedEst > cappedEst)

  // 4. Mixed auto-tiered (320 / 430 / 540) cards place & tidy without overlap
  const record = emptyRecord()
  const aShort = addAnnotation(record, insight('Brief check'), 'user', { now: 1 })
  const aTable = addAnnotation(record, insight('| A | B |\n| --- | --- |\n| 1 | 2 |', [aShort.id]), 'model', { now: 2 })
  const aReading = addAnnotation(
    record,
    insight('这是一段需要较宽行宽来维持舒适阅读节奏的多行中文深入回应内容，补充说明了表格中的关键数据对比结论与潜在偏差来源。'.repeat(3), [aTable.id]),
    'model',
    { now: 3 },
  )
  const aFollowup = addAnnotation(record, insight('Follow-up', [aTable.id]), 'user', { now: 4 })

  assert.equal(annotationWidthOf(aShort), ANNOTATION_CARD_WIDTH)
  assert.equal(annotationWidthOf(aTable), ANNOTATION_CARD_WIDTH_WIDE)
  assert.equal(annotationWidthOf(aReading), ANNOTATION_CARD_WIDTH_READING)
  assert.ok(aReading.layout.x >= aTable.layout.x + ANNOTATION_CARD_WIDTH_WIDE + 64)

  const plan = computeTidyLayout(record)
  const boxes = assertNoTidyOverlaps(record, plan)
  assert.equal(boxes.get(aTable.id)!.width, ANNOTATION_CARD_WIDTH_WIDE)
  assert.equal(boxes.get(aReading.id)!.width, ANNOTATION_CARD_WIDTH_READING)
  assert.ok(boxes.get(aFollowup.id)!.x >= boxes.get(aTable.id)!.x + ANNOTATION_CARD_WIDTH_WIDE + 64)
})

test('watchEvent schema and applyWatchEvent handle snapshot, session transitions, reasoning tail clamping, and rejections', () => {
  const runId = randomUUID()
  const annId = randomUUID()
  const baseSnapshot: WorkbenchSnapshot = {
    materials: [],
    annotations: [],
    activity: {
      run: { kind: 'idle' },
      reasoning: '',
      focus: null,
      steps: [],
      turnCreatedIds: [],
      turnUpdatedIds: [],
    },
  }

  assert.equal(watchEvent.safeParse({ kind: 'snapshot', snapshot: baseSnapshot }).success, true)
  assert.equal(
    watchEvent.safeParse({
      kind: 'session',
      activity: { ...baseSnapshot.activity, run: { kind: 'running', id: runId } },
      inputError: { code: 'text-too-long', params: { max: 20_000 } },
    }).success,
    true,
  )
  assert.equal(watchEvent.safeParse({ kind: 'reasoning-delta', runId, delta: 'abc', focus: null }).success, true)

  // Reject malformed WatchEvent payloads
  assert.equal(watchEvent.safeParse({ kind: 'reasoning-delta', runId: 'not-a-uuid', delta: 'abc' }).success, false)
  assert.equal(watchEvent.safeParse({ kind: 'reasoning-delta', runId, delta: 'abc', extra: 1 }).success, false)
  assert.equal(watchEvent.safeParse({ kind: 'session', activity: baseSnapshot.activity, inputError: undefined, extra: true }).success, false)

  // Session & delta folding before snapshot yields null
  assert.equal(applyWatchEvent(null, { kind: 'session', activity: baseSnapshot.activity }), null)
  assert.equal(applyWatchEvent(null, { kind: 'reasoning-delta', runId, delta: 'hi' }), null)

  // Snapshot initializes state and reasoning-delta clamps to maxReasoningChars while preserving inputError
  const init = applyWatchEvent(null, { kind: 'snapshot', snapshot: baseSnapshot })!
  const withError = applyWatchEvent(init, {
    kind: 'session',
    activity: {
      run: { kind: 'running', id: runId },
      reasoning: '',
      focus: { kind: 'thinking', annotationIds: [] },
      steps: [],
      turnCreatedIds: [],
      turnUpdatedIds: [],
    },
    inputError: { code: 'file-too-large' },
  })!
  assert.deepEqual(withError.inputError, { code: 'file-too-large' })

  const afterDelta1 = applyWatchEvent(withError, {
    kind: 'reasoning-delta',
    runId,
    delta: 'abcdef',
  }, 8)!
  assert.equal(afterDelta1.activity.reasoning, 'abcdef')
  assert.deepEqual(afterDelta1.inputError, { code: 'file-too-large' })

  const afterDelta2 = applyWatchEvent(afterDelta1, {
    kind: 'reasoning-delta',
    runId,
    delta: 'ghij',
    focus: { kind: 'finishing', annotationIds: [annId] },
  }, 8)!
  assert.equal(afterDelta2.activity.reasoning, 'cdefghij')
  assert.deepEqual(afterDelta2.activity.focus, { kind: 'finishing', annotationIds: [annId] })
  assert.equal(MAX_REASONING_CHARS, 24_000)

  // Stale runId reasoning-delta is ignored
  const stale = applyWatchEvent(afterDelta2, { kind: 'reasoning-delta', runId: 'old-run', delta: 'zzz' }, 8)!
  assert.equal(stale, afterDelta2)

  // Session without inputError clears inputError cleanly without emitting an undefined property
  const cleared = applyWatchEvent(afterDelta2, { kind: 'session', activity: baseSnapshot.activity })!
  assert.equal('inputError' in cleared, false)

  assert.equal(sameActivityFocus({ kind: 'reading-material', materialId: 'm1', materialCode: 'M1', page: 2, annotationIds: ['a1'] }, { kind: 'reading-material', materialId: 'm1', materialCode: 'M1', page: 2, annotationIds: ['a1'] }), true)
  assert.equal(sameActivityFocus({ kind: 'reading-material', materialId: 'm1', materialCode: 'M1', page: 2, annotationIds: ['a1'] }, { kind: 'reading-material', materialId: 'm1', materialCode: 'M1', page: 3, annotationIds: ['a1'] }), false)
  assert.equal(sameInputFailure({ code: 'too-many-files', params: { max: 12 } }, { code: 'too-many-files', params: { max: 12 } }), true)
  assert.equal(sameInputFailure({ code: 'too-many-files', params: { max: 12 } }, { code: 'too-many-files', params: { max: 10 } }), false)
})

test('tidy layout preserves vertical order across uneven-depth threads, locked L0 co-parents, and real crossing swaps', () => {
  const buildPdfWorkbench = (pagesCount = 5) => {
    const record = emptyRecord()
    const pdf = addMaterial(record, describeFile({ name: 'paper.pdf', bytes: 8192, attachmentId: 'att-uneven' }))
    const pageLayout = computePdfPageLayout(
      Array.from({ length: pagesCount }, () => ({ width: 600, height: 800 })),
      pdf.layout.width,
    )
    const pageMap = new Map(pageLayout.pages.map((p) => [p.page, { x: p.x, y: p.surfaceY, width: p.width, height: p.height }]))
    const matHeights = new Map([[pdf.id, pageLayout.totalHeight + 42]])
    const matGeoms = new Map<string, MaterialAnchorGeometry>([[pdf.id, { kind: 'pdf', headerHeight: 42, pages: pageMap }]])
    const mark = (page: number, y: number, quote: string, now: number) =>
      addAnnotation(record, {
        text: '',
        replyTo: [],
        anchor: { kind: 'pdf-text', materialId: pdf.id, page, quote, rects: [{ x: 0.1, y, width: 0.4, height: 0.04 }] },
      }, 'user', { now })
    return { record, matHeights, matGeoms, mark }
  }

  // 1. Uneven-depth anchored reply threads (only middle branch continues to L2/L3)
  {
    const { record, matHeights, matGeoms, mark } = buildPdfWorkbench(5)
    const h1 = mark(1, 0.1, 'Title claim', 10)
    const h2 = mark(1, 0.5, 'Intro balance', 20)
    const h3 = mark(2, 0.5, 'Cut formula', 30)
    const h4 = mark(3, 0.2, 'Low-level IR', 40)
    const h5 = mark(3, 0.6, 'AxCut machine', 50)

    const a1 = addAnnotation(record, insight('Question 1', [h1.id]), 'user', { now: 110 })
    const b1 = addAnnotation(record, insight('Answer 1', [a1.id]), 'model', { now: 120 })
    const a2 = addAnnotation(record, insight('Question 2', [h2.id]), 'user', { now: 130 })
    const b2 = addAnnotation(record, insight('Answer 2', [a2.id]), 'model', { now: 140 })
    const a3 = addAnnotation(record, insight('Question 3', [h3.id]), 'user', { now: 150 })
    const b3 = addAnnotation(record, insight('Answer 3', [a3.id]), 'model', { now: 160 })
    const c3 = addAnnotation(record, insight('Follow-up 3', [b3.id]), 'user', { now: 170 })
    const d3 = addAnnotation(record, insight('Answer 3b', [c3.id]), 'model', { now: 180 })
    const a4 = addAnnotation(record, insight('Question 4', [h4.id]), 'user', { now: 190 })
    const b4a = addAnnotation(record, insight('Answer 4a', [a4.id]), 'model', { now: 200 })
    const b4b = addAnnotation(record, insight('Answer 4b', [a4.id]), 'model', { now: 210 })
    const a5 = addAnnotation(record, insight('Question 5', [h5.id]), 'user', { now: 220 })
    const b5 = addAnnotation(record, insight('Answer 5', [a5.id]), 'model', { now: 230 })

    const plan = computeTidyLayout(record, undefined, matHeights, matGeoms)
    const boxes = assertNoTidyOverlaps(record, plan, 20, undefined, matHeights)

    assert.ok(boxes.get(a1.id)!.y < boxes.get(a2.id)!.y)
    assert.ok(boxes.get(a2.id)!.y < boxes.get(a3.id)!.y)
    assert.ok(boxes.get(a3.id)!.y < boxes.get(a4.id)!.y)
    assert.ok(boxes.get(a4.id)!.y < boxes.get(a5.id)!.y)

    assert.ok(boxes.get(b1.id)!.y < boxes.get(b2.id)!.y)
    assert.ok(boxes.get(b2.id)!.y < boxes.get(b3.id)!.y)
    assert.ok(boxes.get(b3.id)!.y < boxes.get(b4a.id)!.y)
    assert.ok(boxes.get(b4a.id)!.y < boxes.get(b4b.id)!.y)
    assert.ok(boxes.get(b4b.id)!.y < boxes.get(b5.id)!.y)

    const centerY = (id: string) => boxes.get(id)!.y + boxes.get(id)!.height / 2
    assert.ok(Math.abs(centerY(b2.id) - centerY(a2.id)) < 80)
    assert.ok(Math.abs(centerY(b3.id) - centerY(a3.id)) < 80)
    assert.ok(Math.abs(centerY(c3.id) - centerY(a3.id)) < 80)
    assert.ok(Math.abs(centerY(d3.id) - centerY(a3.id)) < 80)
  }

  // 2. Bottom-most deep branch with earlier createdAt must stay below upper branches
  {
    const { record, matHeights, matGeoms, mark } = buildPdfWorkbench(5)
    const h1 = mark(1, 0.15, 'Top claim', 10)
    const h2 = mark(2, 0.25, 'Middle claim', 20)
    const h5 = mark(4, 0.55, 'Bottom claim', 30)

    const a5 = addAnnotation(record, insight('Bottom Q', [h5.id]), 'user', { now: 40 })
    const b5 = addAnnotation(record, insight('Bottom A', [a5.id]), 'model', { now: 50 })
    const c5 = addAnnotation(record, insight('Bottom deeper', [b5.id]), 'user', { now: 60 })
    const a1 = addAnnotation(record, insight('Top Q', [h1.id]), 'user', { now: 100 })
    const b1 = addAnnotation(record, insight('Top A', [a1.id]), 'model', { now: 110 })
    const a2 = addAnnotation(record, insight('Mid Q', [h2.id]), 'user', { now: 120 })
    const b2 = addAnnotation(record, insight('Mid A', [a2.id]), 'model', { now: 130 })

    const plan = computeTidyLayout(record, undefined, matHeights, matGeoms)
    const boxes = assertNoTidyOverlaps(record, plan, 20, undefined, matHeights)
    assert.ok(boxes.get(b1.id)!.y < boxes.get(b2.id)!.y)
    assert.ok(boxes.get(b2.id)!.y < boxes.get(b5.id)!.y)
    assert.ok(boxes.get(c5.id)!.y > boxes.get(b2.id)!.y)
  }

  // 3. Locked L0 with unanchored co-parent keeps the unanchored root beside its anchored partner
  {
    const { record, matHeights, matGeoms, mark } = buildPdfWorkbench(4)
    const hTop = mark(1, 0.2, 'Top anchor', 10)
    const hMid = mark(2, 0.4, 'Mid anchor', 20)
    const hBot = mark(3, 0.6, 'Bot anchor', 30)

    const aTop = addAnnotation(record, insight('Top leaf', [hTop.id]), 'user', { now: 40 })
    const aMid = addAnnotation(record, insight('Mid leaf', [hMid.id]), 'user', { now: 50 })
    const aBot = addAnnotation(record, insight('Bot parent', [hBot.id]), 'user', { now: 60 })
    const u = addAnnotation(record, insight('Unanchored co-parent'), 'user', { now: 70 })
    const m = addAnnotation(record, insight('Merged reply', [aBot.id, u.id]), 'model', { now: 80 })

    const plan = computeTidyLayout(record, undefined, matHeights, matGeoms)
    const boxes = assertNoTidyOverlaps(record, plan, 20, undefined, matHeights)
    assert.ok(boxes.get(aTop.id)!.y < boxes.get(aMid.id)!.y)
    assert.ok(boxes.get(aMid.id)!.y < boxes.get(aBot.id)!.y)
    assert.ok(boxes.get(u.id)!.y > boxes.get(aMid.id)!.y)
    assert.ok(boxes.get(m.id)!.x > boxes.get(aBot.id)!.x)
  }

  // 4. Connected L1 nodes still swap to remove an actual crossing while unrelated leaves keep their slots
  {
    const { record, matHeights, matGeoms, mark } = buildPdfWorkbench(5)
    const h0 = mark(1, 0.2, 'Anchor 0', 10)
    const h1 = mark(2, 0.2, 'Anchor 1', 20)
    const h2 = mark(3, 0.2, 'Anchor 2', 30)
    const h3 = mark(4, 0.2, 'Anchor 3', 40)

    const a0 = addAnnotation(record, insight('Root 0', [h0.id]), 'user', { now: 50 })
    const a1 = addAnnotation(record, insight('Root 1', [h1.id]), 'user', { now: 60 })
    const a2 = addAnnotation(record, insight('Root 2', [h2.id]), 'user', { now: 70 })
    const a3 = addAnnotation(record, insight('Root 3', [h3.id]), 'user', { now: 80 })

    const topL1 = addAnnotation(record, insight('Top L1', [a0.id]), 'model', { now: 90 })
    const midLeaf = addAnnotation(record, insight('Unrelated leaf', [a1.id]), 'model', { now: 100 })
    const x1 = addAnnotation(record, insight('First fork', [a2.id]), 'model', { now: 110 })
    const x2 = addAnnotation(record, insight('Second fork', [a2.id]), 'model', { now: 120 })
    const botL1 = addAnnotation(record, insight('Bot L1', [a3.id]), 'model', { now: 130 })

    const yTop = addAnnotation(record, insight('Join top', [topL1.id, x2.id]), 'user', { now: 140 })
    const yBot = addAnnotation(record, insight('Join bot', [botL1.id, x1.id]), 'user', { now: 150 })

    const plan = computeTidyLayout(record, undefined, matHeights, matGeoms)
    const boxes = assertNoTidyOverlaps(record, plan, 20, undefined, matHeights)

    assert.ok(boxes.get(topL1.id)!.y < boxes.get(midLeaf.id)!.y)
    assert.ok(boxes.get(midLeaf.id)!.y < boxes.get(x2.id)!.y)
    assert.ok(boxes.get(x2.id)!.y < boxes.get(x1.id)!.y)
    assert.ok(boxes.get(x1.id)!.y < boxes.get(botL1.id)!.y)
    assert.ok(boxes.get(yTop.id)!.y < boxes.get(yBot.id)!.y)
  }
})

test('inline annotation presentation resolves fan-out, chains, diamonds, fallbacks, and decouples layout and edges', () => {
  const record = emptyRecord()
  const m1 = addMaterial(record, describeFile({ name: 'paper-1.pdf', bytes: 8192, attachmentId: 'att-inline-1' }))
  const m2 = addMaterial(record, describeFile({ name: 'paper-2.md', bytes: 1024, attachmentId: 'att-inline-2' }))

  const pageLayout = computePdfPageLayout(
    Array.from({ length: 4 }, () => ({ width: 600, height: 800 })),
    m1.layout.width,
  )
  const pageMap = new Map(pageLayout.pages.map((p) => [p.page, { x: p.x, y: p.surfaceY, width: p.width, height: p.height }]))
  const matHeights = new Map([[m1.id, pageLayout.totalHeight + 42]])
  const matGeoms = new Map<string, MaterialAnchorGeometry>([[m1.id, { kind: 'pdf', headerHeight: 42, pages: pageMap }]])

  const markP1 = addAnnotation(record, {
    text: '',
    replyTo: [],
    anchor: { kind: 'pdf-text', materialId: m1.id, page: 1, quote: 'Claim on p1', rects: [{ x: 0.1, y: 0.15, width: 0.4, height: 0.04 }] },
  }, 'user', { now: 10 })
  const markP4 = addAnnotation(record, {
    text: '',
    replyTo: [],
    anchor: { kind: 'pdf-text', materialId: m1.id, page: 4, quote: 'Claim on p4', rects: [{ x: 0.1, y: 0.65, width: 0.4, height: 0.04 }] },
  }, 'user', { now: 20 })
  const markM2 = addAnnotation(record, {
    text: '',
    replyTo: [],
    anchor: { kind: 'text', materialId: m2.id, start: 0, end: 5, quote: 'Hello' },
  }, 'user', { now: 30 })

  // Starfish hub H (and chained upstream hub G) referenced across M1 p.1, M1 p.4, and M2
  const g = addAnnotation(record, insight('Grandparent axiom G'), 'user', { now: 40 })
  const h = addAnnotation(record, insight('Shared core lemma H\n\nDetailed explanation for co-reading.', [g.id]), 'model', { now: 50 })
  moveAnnotation(record, h.id, 999, 888)
  const c1 = addAnnotation(record, insight('Usage near page 1', [markP1.id, h.id]), 'user', { now: 60 })
  const c2 = addAnnotation(record, insight('Usage near page 4', [markP4.id, h.id]), 'model', { now: 70 })
  const c3 = addAnnotation(record, insight('Usage on M2 (diamond with G)', [markM2.id, g.id, h.id]), 'user', { now: 80 })

  // Collapse M2 to test proxy rejection and proxy fallback
  presentMaterial(record, m2.id, 'collapsed', 'M2 summary')
  const proxy = resolveAnnotation(record, m2.articleAnnotationId!)

  // 1. presentAnnotation rejects material proxies and in-place marks
  assert.throws(() => presentAnnotation(record, proxy.id, 'inline'), { code: 'annotation-inline-unsupported' })
  assert.throws(() => presentAnnotation(record, markP1.id, 'inline'), { code: 'annotation-inline-unsupported' })

  // 2. presentAnnotation preserves revision, updatedAt, and layout
  const hRevBefore = h.revision
  const hUpdatedBefore = h.updatedAt
  const hLayoutBefore = { ...h.layout }
  presentAnnotation(record, h.id, 'inline')
  assert.equal(h.presentation, 'inline')
  assert.equal(h.revision, hRevBefore)
  assert.equal(h.updatedAt, hUpdatedBefore)
  assert.deepEqual(h.layout, hLayoutBefore)

  presentAnnotation(record, g.id, 'inline')
  presentMaterial(record, m2.id, 'expanded')

  // 3. Chained + diamond resolution flattens in topological order without duplicates
  const state = resolveInlinePresentation(record.materials, record.annotations)
  assert.equal(state.effectivelyInlinedIds.has(g.id), true)
  assert.equal(state.effectivelyInlinedIds.has(h.id), true)
  assert.deepEqual(state.hostsByInlinedId.get(h.id), [c1.id, c2.id, c3.id])
  assert.deepEqual(state.hostsByInlinedId.get(g.id), [c1.id, c2.id, c3.id])
  assert.deepEqual(
    state.inlinedEntriesByHostId.get(c1.id)?.map((e) => [e.annotation.id, e.direct]),
    [[g.id, false], [h.id, true]],
  )
  assert.deepEqual(
    state.inlinedEntriesByHostId.get(c3.id)?.map((e) => [e.annotation.id, e.direct]),
    [[g.id, true], [h.id, true]],
  )

  // 4. occupiedBoxes excludes inlined nodes and adds height to host cards
  const baseC1Height = estimateAnnotationHeight(c1, { isMaterialProxy: false })
  const withInlineC1Height = estimateAnnotationHeight(c1, {
    isMaterialProxy: false,
    inlinedContexts: [g, h],
    excludedReplyIds: state.effectivelyInlinedIds,
  })
  assert.ok(withInlineC1Height > baseC1Height)
  const boxes = occupiedBoxes(record, undefined, { materialHeights: matHeights })
  assert.equal(boxes.some((b) => b.x === hLayoutBefore.x && b.y === hLayoutBefore.y), false)

  // 5. Tidy layout uses inlined nodes as cut points: c1 stays near p1, c2 stays near p4, c3 stays in M2 zone (not synthesis!)
  const plan = computeTidyLayout(record, undefined, matHeights, matGeoms)
  const planById = new Map(plan.annotations.map((item) => [item.id, item]))
  assert.equal(planById.has(g.id), false)
  assert.equal(planById.has(h.id), false)
  assert.ok(planById.get(c1.id)!.y < planById.get(c2.id)!.y - 800, 'c1 and c2 must stay separated near p1 and p4')
  const m2Plan = plan.materials.find((m) => m.materialId === m2.id)!
  assert.ok(
    planById.get(c3.id)!.x > m2Plan.x + m2.layout.width && planById.get(c3.id)!.x < m2Plan.x + m2.layout.width + 200,
    'c3 must remain in M2 zone rather than being pushed to synthesis',
  )
  applyLayout(record, plan.materials, plan.annotations)
  assert.deepEqual(h.layout, hLayoutBefore, 'Tidy layout must preserve hidden inlined node coordinates')

  // 6. placeNewAnnotation anchors near non-inlined co-parent rather than hidden hub coordinates
  const c4 = addAnnotation(record, insight('Another p4 note', [markP4.id, h.id]), 'user', { now: 90 })
  assert.ok(Math.abs(c4.layout.x - (m1.layout.x + m1.layout.width + 52)) < 420)
  assert.ok(c4.layout.y >= m1.layout.y)

  // 7. buildReplyEdges skips inlined endpoints while lineageOf, buildSummonPrompt, and filterAnnotations reflect true topology
  const boxMap = new Map<string, Box>(
    plan.annotations.map((a) => [a.id, { x: a.x, y: a.y, width: 320, height: 140 }]),
  )
  boxMap.set(h.id, { x: h.layout.x, y: h.layout.y, width: 320, height: 140 })
  boxMap.set(g.id, { x: g.layout.x, y: g.layout.y, width: 320, height: 140 })
  const edges = buildReplyEdges(record.annotations, boxMap, null, true, null, state.effectivelyInlinedIds)
  assert.equal(edges.some((e) => e.key.includes(h.id) || e.key.includes(g.id)), false)

  const lin = lineageOf(h.id, record.annotations)
  assert.ok(lin.nodes.has(g.id) && lin.nodes.has(c1.id) && lin.nodes.has(c2.id) && lin.nodes.has(c3.id))
  const prompt = buildSummonPrompt(record, [c1.id])
  assert.match(prompt, new RegExp(h.code))
  assert.deepEqual(
    filterAnnotations(record.annotations, { filter: 'inlined', inlinedIds: state.effectivelyInlinedIds }).map((a) => a.id),
    [g.id, h.id],
  )

  // 8. Zero-black-hole fallback: deleting all hosts of H (c1..c4) reverts H to standalone hosting G;
  //    and inlined child citing only a collapsed article proxy falls back when that material expands
  deleteAnnotation(record, c1.id, c1.revision, 100)
  deleteAnnotation(record, c2.id, c2.revision, 101)
  deleteAnnotation(record, c3.id, c3.revision, 102)
  deleteAnnotation(record, c4.id, c4.revision, 103)
  const fallbackState = resolveInlinePresentation(record.materials, record.annotations)
  assert.equal(fallbackState.effectivelyInlinedIds.has(h.id), false, 'Orphaned H must fall back to visible standalone card')
  assert.equal(fallbackState.effectivelyInlinedIds.has(g.id), true, 'G remains inlined inside recovered H')
  assert.deepEqual(fallbackState.hostsByInlinedId.get(g.id), [h.id])

  presentAnnotation(record, g.id, 'card')
  presentAnnotation(record, h.id, 'card')
  const m2Expanded = resolveAnnotation(record, proxy.id)
  assert.ok(m2Expanded.id === proxy.id)
  presentMaterial(record, m2.id, 'collapsed', 'M2 summary')
  const proxyChild = addAnnotation(record, insight('Note citing collapsed M2', [h.id]), 'user', { now: 110 })
  assert.ok(proxyChild.id)
  // H cited only by proxy? Let's test proxy directly as sole host of a dedicated inline note
  const soleProxyNote = addAnnotation(record, insight('Citing only proxy'), 'user', { now: 111 })
  editAnnotation(record, proxy.id, proxy.revision, { text: proxy.text, replyTo: [soleProxyNote.id], anchor: proxy.anchor }, 112)
  presentAnnotation(record, soleProxyNote.id, 'inline')
  assert.equal(resolveInlinePresentation(record.materials, record.annotations).effectivelyInlinedIds.has(soleProxyNote.id), true)
  presentMaterial(record, m2.id, 'expanded')
  assert.equal(resolveInlinePresentation(record.materials, record.annotations).effectivelyInlinedIds.has(soleProxyNote.id), false)
  presentMaterial(record, m2.id, 'collapsed')
  assert.equal(resolveInlinePresentation(record.materials, record.annotations).effectivelyInlinedIds.has(soleProxyNote.id), true)
})

test('findTextSearchMatches, filterAnnotations extensions, and search activity schema validate valid and rejected inputs', () => {
  const doc = '# Intro\nFirst Lemma 4 statement here.\n\nSecond line with lemma 4 proof details.\nThird LEMMA 4 mention.'
  const matches = findTextSearchMatches(doc, 'lemma 4', 10, 12)
  assert.equal(matches.length, 3)
  assert.equal(matches[0]!.line, 2)
  assert.equal(doc.slice(matches[0]!.offset, matches[0]!.offset + 7), 'Lemma 4')
  assert.match(matches[0]!.snippet, /^….*Lemma 4.*…$/)
  assert.equal(matches[1]!.line, 4)
  assert.equal(doc.slice(matches[1]!.offset, matches[1]!.offset + 7), 'lemma 4')
  assert.equal(matches[2]!.line, 5)
  assert.equal(doc.slice(matches[2]!.offset, matches[2]!.offset + 7), 'LEMMA 4')

  assert.equal(findTextSearchMatches(doc, 'lemma 4', 2, 12).length, 2)
  assert.deepEqual(findTextSearchMatches(doc, '   ', 10), [])
  assert.deepEqual(findTextSearchMatches(doc, 'lemma 4', 0), [])

  const pageMatches = findPageSearchMatches([{ page: 1, text: '0123456789012345678901234567890123456789 Lemma 4 tail' }], 'lemma 4', 5, 4)
  assert.equal(pageMatches.length, 1)
  assert.match(pageMatches[0]!.snippet, /^…789 Lemma 4 tai…$/)

  // Whitespace-normalized, line-wrap, PDF soft-hyphen, compound-hyphen, and UTF-16 surrogate-safe snippets
  const wrappedDoc = 'Intro line\nWe prove convergence\n  rate under Lemma  4 and 𝔼[X].\nTail.'
  const wrappedHits = findTextSearchMatches(wrappedDoc, 'convergence rate', 5, 10)
  assert.equal(wrappedHits.length, 1)
  assert.equal(wrappedHits[0]!.line, 2)
  assert.equal(wrappedHits[0]!.offset, wrappedDoc.indexOf('convergence'))

  const surrogatePrefix = '12345𝔼abcd Lemma 4 efgh𝕏67890'
  const surrogateHits = findTextSearchMatches(surrogatePrefix, 'lemma 4', 5, 6)
  assert.equal(surrogateHits.length, 1)
  assert.equal(surrogateHits[0]!.snippet.isWellFormed(), true)
  assert.match(surrogateHits[0]!.snippet, /𝔼abcd Lemma 4/)

  const pdfWrapPages = [
    { page: 1, text: 'We propose algo-\nrithm X and multi-\nhead attention under Lemma  4.\nProve convergence\nbound with 𝔼[X].' },
  ]
  const softHyphenHits = findPageSearchMatches(pdfWrapPages, 'propose algorithm X', 5, 12)
  assert.equal(softHyphenHits.length, 1)
  assert.equal(softHyphenHits[0]!.page, 1)
  assert.equal(softHyphenHits[0]!.index, 3)

  const compoundHyphenHits = findPageSearchMatches(pdfWrapPages, 'multi-head attention', 5, 12)
  assert.equal(compoundHyphenHits.length, 1)
  assert.equal(compoundHyphenHits[0]!.page, 1)

  const doubleSpacePdfHits = findPageSearchMatches(pdfWrapPages, 'lemma 4', 5, 12)
  assert.equal(doubleSpacePdfHits.length, 1)
  assert.equal(doubleSpacePdfHits[0]!.page, 1)

  const wrappedPdfHits = findPageSearchMatches(pdfWrapPages, 'convergence bound', 5, 8)
  assert.equal(wrappedPdfHits.length, 1)
  assert.equal(wrappedPdfHits[0]!.snippet.isWellFormed(), true)

  const record = emptyRecord()
  const m1 = addMaterial(record, describeFile({ name: 'alpha.pdf', bytes: 100, attachmentId: 'att-a' }))
  const m2 = addMaterial(record, describeFile({ name: 'beta.md', bytes: 80, attachmentId: 'att-b' }))
  const a1 = addAnnotation(record, { text: 'Alpha claim', replyTo: [], anchor: { kind: 'article', materialId: m1.id } }, 'user', { now: 1 })
  const a2 = addAnnotation(record, { text: 'Alpha rebuttal', replyTo: [a1.id], anchor: { kind: 'article', materialId: m1.id } }, 'model', { now: 2 })
  a2.pendingDeletion = true
  const a3 = addAnnotation(record, { text: 'Beta claim', replyTo: [], anchor: { kind: 'article', materialId: m2.id } }, 'model', { now: 3 })
  const a4 = addAnnotation(record, insight('Standalone alpha note'), 'user', { now: 4 })
  const matsById = new Map(record.materials.map((m) => [m.id, m]))

  assert.deepEqual(
    filterAnnotations(record.annotations, { materialId: m1.id, materialsById: matsById }).map((a) => a.id),
    [a1.id, a2.id],
  )
  assert.deepEqual(
    filterAnnotations(record.annotations, { materialId: m1.id, pendingDeletion: true, materialsById: matsById }).map((a) => a.id),
    [a2.id],
  )
  assert.deepEqual(
    filterAnnotations(record.annotations, { materialId: m1.id, pendingDeletion: false, query: 'alpha', materialsById: matsById }).map((a) => a.id),
    [a1.id],
  )
  assert.deepEqual(
    filterAnnotations(record.annotations, { filter: 'model', pendingDeletion: false, materialsById: matsById }).map((a) => a.id),
    [a3.id],
  )
  assert.equal(a4.anchor, null)

  // sameActivityFocus compares query and optional material fields
  assert.equal(
    sameActivityFocus(
      { kind: 'listing-annotations', query: 'alpha', annotationIds: [] },
      { kind: 'listing-annotations', query: 'alpha', annotationIds: [] },
    ),
    true,
  )
  assert.equal(
    sameActivityFocus(
      { kind: 'listing-annotations', query: 'alpha', annotationIds: [] },
      { kind: 'listing-annotations', query: 'beta', annotationIds: [] },
    ),
    false,
  )
  const matUuid = randomUUID()
  assert.equal(
    sameActivityFocus(
      { kind: 'searching-materials', query: 'lemma', materialId: matUuid, materialCode: 'M1', annotationIds: [] },
      { kind: 'searching-materials', query: 'lemma', materialId: matUuid, materialCode: 'M1', annotationIds: [] },
    ),
    true,
  )
  assert.equal(
    sameActivityFocus(
      { kind: 'searching-materials', query: 'lemma', materialId: matUuid, materialCode: 'M1', annotationIds: [] },
      { kind: 'searching-materials', query: 'lemma', annotationIds: [] },
    ),
    false,
  )

  // watchEvent schema accepts valid search activity and rejects malformed fields
  const runId = randomUUID()
  assert.equal(
    watchEvent.safeParse({
      kind: 'session',
      activity: {
        run: { kind: 'running', id: runId },
        reasoning: '',
        focus: { kind: 'searching-materials', query: 'lemma', materialId: matUuid, materialCode: 'M1', annotationIds: [] },
        steps: [
          {
            callId: 'c1',
            tool: 'search_materials',
            status: 'done',
            detail: { kind: 'search-materials', query: 'lemma', materialCode: 'M1', matchCount: 3 },
            materialId: matUuid,
            page: 2,
          },
          {
            callId: 'c2',
            tool: 'list_annotations',
            status: 'running',
            detail: { kind: 'list-annotations', query: 'proof' },
          },
        ],
        turnCreatedIds: [],
        turnUpdatedIds: [],
      },
    }).success,
    true,
  )
  assert.equal(
    watchEvent.safeParse({
      kind: 'session',
      activity: {
        run: { kind: 'running', id: runId },
        reasoning: '',
        focus: { kind: 'searching-materials', query: 'lemma', materialCode: 'BAD', annotationIds: [] },
        steps: [],
        turnCreatedIds: [],
        turnUpdatedIds: [],
      },
    }).success,
    false,
  )
  assert.equal(
    watchEvent.safeParse({
      kind: 'session',
      activity: {
        run: { kind: 'running', id: runId },
        reasoning: '',
        focus: null,
        steps: [
          {
            callId: 'c1',
            tool: 'search_materials',
            status: 'done',
            detail: { kind: 'search-materials', query: 'lemma', matchCount: -1 },
          },
        ],
        turnCreatedIds: [],
        turnUpdatedIds: [],
      },
    }).success,
    false,
  )
})

test('immutable annotation versions append on edit, switch safely, reject cycles/missing versions, and stay legacy-compatible', () => {
  const record = emptyRecord()
  const md = addMaterial(record, describeFile({ name: 'notes.md', bytes: 64, attachmentId: 'att-md' }))

  // 1. addAnnotation creates v1; editAnnotation appends immutable v2 and v3 with distinct authors/turns
  const a1 = addAnnotation(record, insight('Initial intuition'), 'user', { now: 100 })
  assert.equal(a1.activeVersion, 1)
  assert.equal(annotationVersionsOf(a1).length, 1)
  assert.equal(activeAnnotationVersionOf(a1), 1)
  assert.equal(buildSummonPrompt(record, [a1.id]).includes('v1/1'), false)

  editAnnotation(
    record,
    a1.id,
    1,
    insight('Formalized: $$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$'),
    { author: 'model', turn: 2, now: 200 },
  )
  assert.equal(a1.revision, 2)
  assert.equal(a1.activeVersion, 2)
  assert.equal(a1.author, 'model')
  assert.equal(a1.turn, 2)
  assert.equal(annotationVersionsOf(a1).length, 2)
  assert.equal(annotationVersionsOf(a1)[0]!.text, 'Initial intuition')
  assert.equal(annotationVersionsOf(a1)[0]!.author, 'user')
  assert.equal(annotationVersionsOf(a1)[1]!.author, 'model')
  assert.equal(annotationVersionsOf(a1)[1]!.turn, 2)

  editAnnotation(
    record,
    a1.id,
    2,
    insight('Polished note with $E = mc^2$'),
    { author: 'user', now: 300 },
  )
  assert.equal(a1.revision, 3)
  assert.equal(a1.activeVersion, 3)
  assert.equal(a1.author, 'user')
  assert.equal(a1.turn, undefined)
  assert.equal(annotationVersionsOf(a1).length, 3)

  // 2. selectAnnotationVersion switches active version cleanly, no-ops on same version, rejects unknown versions
  const beforeSwitch = structuredClone(a1)
  selectAnnotationVersion(record, a1.id, 3, 2, 400)
  assert.equal(a1.revision, 4)
  assert.equal(a1.activeVersion, 2)
  assert.equal(a1.author, 'model')
  assert.equal(a1.turn, 2)
  assert.match(a1.text, /\\frac\{1\}\{3\}/)
  assert.equal(sameAnnotation(beforeSwitch, a1), false)
  assert.match(buildSummonPrompt(record, [a1.id]), /### A1 \(model, insight, v2\/3, rev 4\)/)

  // Selecting already-active version is a no-op without bumping revision
  selectAnnotationVersion(record, a1.id, 4, 2, 410)
  assert.equal(a1.revision, 4)

  // Unknown version throws annotation-version-not-found
  assert.throws(
    () => selectAnnotationVersion(record, a1.id, 4, 99, 420),
    (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: string }).code === 'annotation-version-not-found',
  )

  // 3. Cycle rejection when switching back to a historical version whose replyTo would form a cycle
  const b1 = addAnnotation(record, insight('Node B'), 'user', { now: 500 })
  const c1 = addAnnotation(record, insight('Node C', [b1.id]), 'user', { now: 510 })
  editAnnotation(record, c1.id, 1, insight('Node C detached', []), { author: 'user', now: 520 })
  editAnnotation(record, b1.id, 1, insight('Node B now cites C', [c1.id]), { author: 'user', now: 530 })
  assert.throws(
    () => selectAnnotationVersion(record, c1.id, 2, 1, 540),
    (err: unknown) => typeof err === 'object' && err !== null && (err as { code?: string }).code === 'reply-cycle',
  )

  // 4. deleteAnnotation prunes deleted IDs from historical versions so subsequent switching succeeds
  const d1 = addAnnotation(record, insight('Ephemeral parent'), 'user', { now: 600 })
  const e1 = addAnnotation(record, insight('Child citing D', [d1.id]), 'user', { now: 610 })
  editAnnotation(record, e1.id, 1, insight('Child v2 detached', []), { author: 'model', now: 620 })
  deleteAnnotation(record, d1.id, 1, 630)
  assert.deepEqual(annotationVersionsOf(e1)[0]!.replyTo, [])
  assert.equal(e1.revision, 3)
  selectAnnotationVersion(record, e1.id, 3, 1, 640)
  assert.equal(e1.activeVersion, 1)
  assert.deepEqual(e1.replyTo, [])

  // 5. In-place highlight promoted to card stays a card even when viewing empty-text v1
  const mark = addAnnotation(
    record,
    { text: '', replyTo: [], anchor: { kind: 'text', materialId: md.id, start: 0, end: 5, quote: 'hello' } },
    'user',
    { now: 700 },
  )
  assert.equal(isInPlaceAnchorAnnotation(mark), true)
  editAnnotation(
    record,
    mark.id,
    1,
    { text: '$$E = mc^2$$', replyTo: [], anchor: mark.anchor },
    { author: 'model', now: 710 },
  )
  assert.equal(isInPlaceAnchorAnnotation(mark), false)
  selectAnnotationVersion(record, mark.id, 2, 1, 720)
  assert.equal(mark.text, '')
  assert.equal(isInPlaceAnchorAnnotation(mark), false)

  // 6. Legacy annotation without versions/activeVersion parses, synthesizes v1, and upgrades cleanly
  const legacyId = randomUUID()
  const legacyRaw = {
    id: legacyId,
    code: 'A99',
    author: 'user' as const,
    revision: 1,
    pendingDeletion: false,
    text: 'Legacy note',
    replyTo: [],
    anchor: null,
    createdAt: 10,
    updatedAt: 10,
    layout: { x: 0, y: 0, pinned: false },
  }
  assert.equal(annotationSchema.safeParse(legacyRaw).success, true)
  assert.equal(annotationVersionsOf(legacyRaw).length, 1)
  assert.equal(activeAnnotationVersionOf(legacyRaw), 1)
  record.annotations.push(legacyRaw)
  editAnnotation(record, legacyId, 1, insight('Upgraded note'), { author: 'model', now: 800 })
  assert.equal(legacyRaw.activeVersion, 2)
  assert.equal(annotationVersionsOf(legacyRaw).length, 2)
  assert.equal(annotationVersionsOf(legacyRaw)[0]!.text, 'Legacy note')
  assert.equal(annotationVersionsOf(legacyRaw)[1]!.text, 'Upgraded note')

  // 7. Schema rejects non-monotonic versions and out-of-range activeVersion
  assert.equal(
    annotationSchema.safeParse({
      ...legacyRaw,
      activeVersion: 2,
      versions: [
        { version: 2, author: 'user', text: 'b', replyTo: [], anchor: null, createdAt: 20 },
        { version: 1, author: 'user', text: 'a', replyTo: [], anchor: null, createdAt: 10 },
      ],
    }).success,
    false,
  )
  assert.equal(
    annotationSchema.safeParse({
      ...legacyRaw,
      activeVersion: 5,
      versions: [
        { version: 1, author: 'user', text: 'a', replyTo: [], anchor: null, createdAt: 10 },
      ],
    }).success,
    false,
  )

  // 8. sameAnnotation detects version history changes even if top-level text matches
  const cloneA = structuredClone(a1)
  const cloneB = structuredClone(a1)
  assert.equal(sameAnnotation(cloneA, cloneB), true)
  cloneB.versions![0] = { ...cloneB.versions![0]!, text: 'Mutated history' }
  assert.equal(sameAnnotation(cloneA, cloneB), false)
})

test('layout math heuristics detect bracket and fenced math for wide cards and add vertical display-math allowance', () => {
  assert.equal(
    hasWideMarkdownStructure('\\[\\sum_{i=1}^{n} \\frac{\\partial L}{\\partial w_i} \\Delta w_i = 0\\]'),
    true,
  )
  assert.equal(
    hasWideMarkdownStructure('```math\na = b + c\nd = e + f\n```'),
    true,
  )
  assert.equal(
    defaultAnnotationWidth({ text: '```math\n\\begin{aligned}\nx &= 1 \\\\\ny &= 2\n\\end{aligned}\n```', anchor: null }),
    ANNOTATION_CARD_WIDTH_WIDE,
  )
  assert.equal(hasWideMarkdownStructure('Short plain note'), false)

  // Plain prose height stays unaffected while tall display math adds vertical buffer
  const plainText = 'Line one\nLine two\nLine three'
  const tallMathText = '$$\n\\begin{aligned}\n\\mathcal{L}(\\theta) &= \\sum_{i=1}^N \\frac{\\int_0^1 f_i(x)\\,dx}{Z(\\theta)}\n\\end{aligned}\n$$'
  const plainHeight = estimateAnnotationHeight({ text: plainText, replyTo: [], anchor: null }, { width: ANNOTATION_CARD_WIDTH_WIDE })
  const mathHeight = estimateAnnotationHeight({ text: tallMathText, replyTo: [], anchor: null }, { width: ANNOTATION_CARD_WIDTH_WIDE })
  assert.ok(mathHeight > plainHeight + 40, `Expected tall math height (${mathHeight}) > plain height (${plainHeight}) + 40`)
})
