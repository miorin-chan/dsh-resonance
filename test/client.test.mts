import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { build, buildSync } from 'esbuild'
import * as zod from 'zod'
import { WORKBENCH_ERROR_CODES, WorkbenchError } from '../lib/core/errors.js'

let activeEffectSink: (() => void)[] | null = null

function findElements(root: any, pred: (el: any) => boolean, out: any[] = []): any[] {
  if (!root || typeof root !== 'object') return out
  if (Array.isArray(root)) {
    for (const item of root) findElements(item, pred, out)
    return out
  }
  if (pred(root)) out.push(root)
  if (root.props?.children !== undefined) findElements(root.props.children, pred, out)
  return out
}

const hasClass = (cls: string) => (el: any) =>
  typeof el?.props?.className === 'string' && el.props.className.split(/\s+/).includes(cls)

let moduleEntry: any
const previousWindow = (globalThis as any).window
;(globalThis as any).window = { __ModuleLoader__: { load(entry: unknown) { moduleEntry = entry } } }
try {
  await import('../client.js' as string)
} finally {
  if (previousWindow === undefined) delete (globalThis as any).window
  else (globalThis as any).window = previousWindow
}

assert.equal(moduleEntry.id, '@miorin/dsh-resonance')
const plugin = moduleEntry.factory((id: string) => {
  if (id === 'zod') return zod
  if (id === 'react') {
    return {
      createContext: <T,>(defaultValue: T) => ({ Provider: 'Provider', _currentValue: defaultValue }),
      memo: <T,>(fn: T): T => fn,
      startTransition: (fn: () => void) => fn(),
      useCallback: <T,>(fn: T): T => fn,
      useContext: <T,>(ctx: { _currentValue: T }): T => ctx._currentValue,
      useEffect: () => {},
      useLayoutEffect(fn: () => void | (() => void)) {
        const cleanup = fn()
        if (typeof cleanup === 'function' && activeEffectSink) activeEffectSink.push(cleanup)
      },
      useMemo<T>(fn: () => T): T { return fn() },
      useRef: <T,>(init: T) => ({ current: init }),
      useState: <T,>(init: T | (() => T)) => [typeof init === 'function' ? (init as () => T)() : init, () => {}],
      useSyncExternalStore: <T,>(_sub: unknown, getSnapshot: () => T): T => getSnapshot(),
    }
  }
  if (id === 'react/jsx-runtime') {
    const create = (type: unknown, props: unknown) => ({ type, props })
    return { jsx: create, jsxs: create, Fragment: 'Fragment' }
  }
  return {}
})

function mount(component: (props: any) => any, props: any) {
  const cleanups: (() => void)[] = []
  activeEffectSink = cleanups
  try {
    component(props)
  } finally {
    activeEffectSink = null
  }
  return () => {
    for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function placeholdersOf(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
}

function makeTranslator(dict: Record<string, string>) {
  return (key: string, vars?: Record<string, string | number>) => {
    const template = dict[key] ?? key
    if (!vars) return template
    return template.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match))
  }
}

test('mounts Resonance tab in conversation.view only after leaving blank new session', async () => {
  const clientPath = resolve(import.meta.dirname, '../client.js')
  const clientSize = statSync(clientPath).size
  assert.ok(clientSize < 768 * 1024, `client.js should stay lean (<768 KiB), got ${clientSize} bytes`)

  const clientSource = readFileSync(clientPath, 'utf8')
  assert.equal(clientSource.includes('GlobalWorkerOptions'), false, 'PDF.js runtime must not be bundled in client.js')
  assert.equal(clientSource.includes('pdfjsVersion'), false, 'PDF.js runtime must not be bundled in client.js')
  assert.equal(clientSource.includes('data-reader-scroll'), false, 'Readers must be fully unrolled without internal scroll containers')
  assert.equal(clientSource.includes('rc-collapse-popover'), false, 'Collapsing a paper must be immediate without an excerpt popover')
  assert.ok(clientSource.includes('rc-reader-toolbar'), 'Contextual floating reader toolbar must be present')
  assert.equal(
    /onToolbarState:\s*\(\w+\)\s*=>\s*onToolbarState\(/.test(clientSource),
    false,
    'Sub-viewers must receive a memoized onToolbarState callback to avoid effect loops',
  )
  const pdfViewerSrc = readFileSync(resolve(import.meta.dirname, '../src/client/canvas/ReaderFrame.tsx'), 'utf8')
  const pdfStart = pdfViewerSrc.indexOf('function PdfViewer(')
  const pdfReturn = pdfViewerSrc.indexOf('if (!pdf || !layout) return', pdfStart)
  const pdfReturnEnd = pdfViewerSrc.indexOf('return (', pdfReturn)
  assert.ok(pdfStart > 0 && pdfReturn > pdfStart && pdfReturnEnd > pdfReturn)
  const afterEarlyReturn = pdfViewerSrc.slice(pdfReturn, pdfReturnEnd)
  assert.equal(
    /\buse(?:State|Effect|LayoutEffect|Memo|Callback|Ref|Id)\s*\(/.test(afterEarlyReturn),
    false,
    'PdfViewer must not call React hooks after conditional early returns (Rules of Hooks #310)',
  )
  assert.match(pdfViewerSrc, /export const ReaderFrame = memo\(/, 'ReaderFrame must remain memoized')
  const annotationNodeSrc = readFileSync(resolve(import.meta.dirname, '../src/client/canvas/AnnotationNode.tsx'), 'utf8')
  assert.equal(annotationNodeSrc.includes('allAnnotations'), false, 'AnnotationNode must not depend on the full annotations list')
  assert.equal(annotationNodeSrc.includes('<Tooltip'), false, 'AnnotationNode must use native title instead of Tooltip portals per card')
  const canvasSrc = readFileSync(resolve(import.meta.dirname, '../src/client/canvas/ResonanceCanvas.tsx'), 'utf8')
  const readerStart = canvasSrc.indexOf('<ReaderFrame')
  const readerEnd = canvasSrc.indexOf('/>', readerStart)
  assert.ok(readerStart > 0 && readerEnd > readerStart)
  const readerJsx = canvasSrc.slice(readerStart, readerEnd)
  assert.equal(/\bon[A-Z]\w*=\{(?:async )?\(/.test(readerJsx), false, 'ReaderFrame must receive stable memoized callbacks')
  assert.equal(canvasSrc.includes('.backgroundPosition'), false, 'Dot grid backdrop must translate on GPU rather than repainting backgroundPosition')
  assert.equal(canvasSrc.includes('querySelectorAll'), false, 'Camera transform loop must not querySelectorAll inside .rc-world')
  assert.equal(canvasSrc.includes("world.style.setProperty('--rc-zoom'"), false, 'Camera transform loop must not mutate --rc-zoom on .rc-world')
  assert.equal(canvasSrc.includes('<style>{canvasStyles}</style>'), false, 'Canvas styles must be injected once instead of remounting an inline <style>')
  assert.match(canvasSrc, /handleHoverAnnotation[\s\S]*?cameraMovingRef\.current/, 'Canvas must suppress hover lineage updates during camera motion')
  for (const panel of ['ReaderToolbar.tsx', 'SelectionBar.tsx', 'AnnotationIndex.tsx', 'MaterialsBackupPanel.tsx']) {
    const src = readFileSync(resolve(import.meta.dirname, '../src/client/canvas', panel), 'utf8')
    assert.ok(src.includes('= memo('), `${panel} must be memoized`)
  }
  assert.ok(pdfViewerSrc.includes('shouldRenderPdfBitmap') && pdfViewerSrc.includes('shouldMountPdfTextLayer'), 'PdfViewer must enforce distance LOD and lazy TextLayer mounting')
  assert.equal(pdfViewerSrc.includes('disableFontFace: false'), true, 'PdfViewer must enable native FontFace rendering')
  assert.equal(pdfViewerSrc.includes('disableFontFace: true'), false, 'PdfViewer must not force JS vector path glyphs via disableFontFace: true')
  assert.equal(pdfViewerSrc.includes("scratch.getContext('2d', { alpha: false })"), false, 'PdfViewer must let PDF.js initialize scratch canvas context')
  assert.ok(canvasSrc.includes('snapToDevicePixel'), 'ResonanceCanvas must snap settled world translations to device pixels')
  assert.equal(pdfViewerSrc.includes('renderPriority={visibility.centerDistSq}'), false, 'PdfViewer must not bust PdfPageItem memoization with renderPriority prop')
  assert.equal(pdfViewerSrc.includes('setRenderZoom'), false, 'PdfViewer must not double-debounce camera zoom')
  assert.ok(pdfViewerSrc.includes('onCameraMoveStartSubscribe') && pdfViewerSrc.includes('pauseAndCancelActive'), 'PdfViewer must cancel active renders on camera motion start')
  assert.ok(pdfViewerSrc.includes('docNearViewport') && pdfViewerSrc.includes('handleDownloadOriginal'), 'PdfViewer must early-out offscreen PDFs and allocate download blobs lazily')
  assert.ok(clientSource.includes('grid-template-columns: minmax(0, 1fr)'), 'Grid cards must constrain column width to prevent long-title overflow')
  assert.ok(clientSource.includes('rc-hud-bar'), 'Top HUD must use responsive flex bar layout')
  assert.equal(clientSource.includes('calc(100% - 320px)'), false, 'Fixed 320px HUD cap must not return')

  const canvasStyleSrc = readFileSync(resolve(import.meta.dirname, '../src/client/canvas/canvas-style.ts'), 'utf8')
  assert.equal(canvasStyleSrc.includes('backdrop-filter'), false, 'Canvas HUD surfaces must avoid full-screen backdrop-filter readback passes')
  assert.equal(canvasStyleSrc.includes("data-moving='true'"), false, 'Canvas styles must not toggle shadows/transitions via data-moving')
  const ruleBlock = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const suffix = selector.endsWith(',') ? '[^{]*\\{' : '\\s*\\{'
    const matches = [...canvasStyleSrc.matchAll(new RegExp(`(?:^|\\n)${escaped}${suffix}([^}]*)\\}`, 'g'))]
    assert.ok(matches.length > 0, `Missing CSS rule for ${selector}`)
    return matches.map((m) => m[1]).join('\n')
  }
  const zIndexOf = (selector: string): number => {
    const match = ruleBlock(selector).match(/\bz-index:\s*(\d+)\s*;/)
    assert.ok(match, `Missing z-index for ${selector}`)
    return Number(match[1])
  }
  assert.match(ruleBlock('.dsh-resonance-canvas .rc-edges-layer'), /\bpointer-events:\s*none\s*;/)
  assert.match(ruleBlock('.dsh-resonance-canvas .rc-reader-frame'), /\bcontain:\s*layout\s+style\s*;/)
  const worldZ = zIndexOf('.dsh-resonance-canvas .rc-world')
  const edgesZ = zIndexOf('.dsh-resonance-canvas .rc-edges-layer')
  const hudZ = zIndexOf('.dsh-resonance-canvas .rc-hud-bar')
  assert.ok(edgesZ > worldZ && edgesZ < hudZ, `Expected .rc-edges-layer z-index (${edgesZ}) strictly between .rc-world (${worldZ}) and .rc-hud-bar (${hudZ})`)
  assert.match(ruleBlock('.dsh-resonance-canvas .rc-annotation-resize'), /\bcursor:\s*nwse-resize\s*;/)
  assert.match(ruleBlock('.dsh-resonance-canvas .rc-annotation-resize-width'), /\bcursor:\s*ew-resize\s*;/)
  assert.match(ruleBlock('.dsh-resonance-canvas .rc-annotation-resize-height'), /\bcursor:\s*ns-resize\s*;/)
  assert.match(
    ruleBlock(".dsh-resonance-canvas .rc-annotation-node[data-custom-height='true'] .rc-node-body"),
    /\boverflow-y:\s*auto\s*;/,
  )
  assert.match(
    ruleBlock(".dsh-resonance-canvas .rc-annotation-node[data-soft-folded='true'] .rc-node-body"),
    /\bmax-block-size:\s*440px\s*;[\s\S]*\boverflow:\s*hidden\s*;/,
  )
  assert.match(canvasSrc, /\.rc-annotation-node\[data-focused="true"\]\[data-custom-height="true"\] \.rc-node-body/)
  assert.equal(/target\?\.closest\(['"]\.rc-node-body['"]\)/.test(canvasSrc), false, 'Unfocused cards must not hijack canvas wheel panning')
  const tidyStart = canvasSrc.indexOf('const handleTidyLayout = useCallback(')
  const tidyEnd = canvasSrc.indexOf('\n  const createdTurnSet =', tidyStart)
  assert.ok(tidyStart > 0 && tidyEnd > tidyStart)
  const tidyBody = canvasSrc.slice(tidyStart, tidyEnd)
  assert.equal(/\b(?:updateCamera|fitBoundsCamera|focusTopReadableCamera)\b/.test(tidyBody), false, 'handleTidyLayout must keep camera stationary')

  assert.ok(canvasSrc.includes('focusNearestMaterialCamera') && canvasSrc.includes('findUpstreamMaterialAnchorAnnotation'))
  const focusPaperStart = canvasSrc.indexOf('const handleFocusPaper = useCallback(')
  const focusPaperEnd = canvasSrc.indexOf('\n  const handleEditAnnotation =', focusPaperStart)
  assert.ok(focusPaperStart > 0 && focusPaperEnd > focusPaperStart)
  assert.equal(/\bfocusMaterialTop\b/.test(canvasSrc.slice(focusPaperStart, focusPaperEnd)), false, 'handleFocusPaper must land nearest, not top')
  const jumpMatStart = canvasSrc.indexOf('const handleJumpMaterial = useCallback(')
  const jumpMatEnd = canvasSrc.indexOf('\n  const handleCloseBackupPanel =', jumpMatStart)
  assert.ok(jumpMatStart > 0 && jumpMatEnd > jumpMatStart)
  assert.equal(/\bfocusMaterialTop\b/.test(canvasSrc.slice(jumpMatStart, jumpMatEnd)), false, 'handleJumpMaterial must land nearest, not top')

  const indexSrc = readFileSync(resolve(import.meta.dirname, '../src/client/canvas/AnnotationIndex.tsx'), 'utf8')
  const readerSrc = readFileSync(resolve(import.meta.dirname, '../src/client/canvas/ReaderFrame.tsx'), 'utf8')
  assert.match(indexSrc, /className="rc-index-jump"[^>]*title=\{jumpTooltip\}/)
  assert.match(readerSrc, /className="rc-anchor-chip"[\s\S]*?title=\{t\('jumpTo'/)

  const edgesIdx = canvasSrc.indexOf('<EdgesLayer')
  const readerIdx = canvasSrc.indexOf('<ReaderFrame')
  const annIdx = canvasSrc.indexOf('<AnnotationNode')
  const hudIdx = canvasSrc.indexOf('className="rc-hud-bar"')
  assert.ok(readerIdx > 0 && annIdx > readerIdx && edgesIdx > annIdx && hudIdx > edgesIdx, 'EdgesLayer must be mounted after .rc-world and beneath .rc-hud-bar')
  assert.ok(canvasSrc.includes('registerCardMeasureElement') && canvasSrc.includes('rc-reader-resize-ghost'))

  const edgesBundle = await build({
    entryPoints: [resolve(import.meta.dirname, '../src/client/canvas/EdgesLayer.tsx')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    plugins: [
      {
        name: 'stub-react',
        setup(build) {
          build.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, (args) => ({ path: args.path, namespace: 'stub-react' }))
          build.onLoad({ filter: /.*/, namespace: 'stub-react' }, (args) => ({
            contents: args.path === 'react'
              ? [
                  'export const memo = (fn) => fn;',
                  'export const useCallback = (fn) => fn;',
                  'export const useEffect = () => {};',
                  'export const useId = () => "id";',
                  'export const useLayoutEffect = () => {};',
                  'export const useMemo = (fn) => fn();',
                  'export const useRef = (init) => ({ current: init });',
                ].join('\n')
              : 'export const jsx = (type, props, key) => ({ type, props, key }); export const jsxs = jsx; export const Fragment = "Fragment";',
            loader: 'js',
          }))
        },
      },
    ],
  })
  const { EdgesLayer, buildReplyEdges } = await import(`data:text/javascript;base64,${Buffer.from(edgesBundle.outputFiles[0].text).toString('base64')}`)
  const a1Box = { x: 0, y: 0, width: 100, height: 60 }
  const a2Box = { x: 200, y: 0, width: 100, height: 60 }
  const a3Box = { x: 200, y: 120, width: 100, height: 60 }
  const edgeEl = EdgesLayer({
    annotations: [
      { id: 'a1', code: 'A1', author: 'user', text: '1', anchor: null, replyTo: [], status: 'saved', createdAt: 1, updatedAt: 1, layout: { x: 0, y: 0, pinned: true } },
      { id: 'a2', code: 'A2', author: 'model', text: '2', anchor: null, replyTo: ['a1'], status: 'saved', createdAt: 2, updatedAt: 2, layout: { x: 200, y: 0, pinned: true } },
      { id: 'a3', code: 'A3', author: 'model', text: '3', anchor: null, replyTo: ['a1'], status: 'saved', createdAt: 3, updatedAt: 3, layout: { x: 200, y: 120, pinned: true } },
    ],
    annotationAnchorBoxes: new Map([['a1', a1Box], ['a2', a2Box], ['a3', a3Box]]),
    lineageEdges: new Set(['reply:a1->a2']),
    viewportWidth: 1000,
    viewportHeight: 800,
    cameraRef: { current: { x: 0, y: 0, zoom: 1 } },
  })
  assert.equal(edgeEl.type, 'canvas')
  assert.equal(edgeEl.props.className, 'rc-edges-layer')
  const renderedPaths = buildReplyEdges(
    [
      { id: 'a1', code: 'A1', author: 'user', text: '1', anchor: null, replyTo: [], status: 'saved', createdAt: 1, updatedAt: 1, layout: { x: 0, y: 0, pinned: true } },
      { id: 'a2', code: 'A2', author: 'model', text: '2', anchor: null, replyTo: ['a1'], status: 'saved', createdAt: 2, updatedAt: 2, layout: { x: 200, y: 0, pinned: true } },
      { id: 'a3', code: 'A3', author: 'model', text: '3', anchor: null, replyTo: ['a1'], status: 'saved', createdAt: 3, updatedAt: 3, layout: { x: 200, y: 120, pinned: true } },
    ],
    new Map([['a1', a1Box], ['a2', a2Box], ['a3', a3Box]]),
    new Set(['reply:a1->a2']),
  )
  assert.deepEqual(
    renderedPaths.map((p: any) => p.state),
    ['dimmed', 'active'],
    'Active lineage edges must paint after non-active edges',
  )

  const m1Box = { x: 0, y: 0, width: 680, height: 880 }
  const aM1NoteBox = { x: 740, y: 120, width: 320, height: 148 }
  const aM1ReplyBox = { x: 740, y: 320, width: 320, height: 148 }
  const aM2Box = { x: 1200, y: 60, width: 320, height: 148 }
  const aM2NoteBox = { x: 1580, y: 60, width: 320, height: 148 }
  const mixedPaths = buildReplyEdges(
    [
      { id: 'a-m1', code: 'A1', author: 'user', text: 'Summary 1', anchor: { kind: 'article', materialId: 'm1' }, replyTo: [], revision: 1, pendingDeletion: false, createdAt: 1, updatedAt: 1, layout: { x: 0, y: 0, pinned: true } },
      { id: 'a-m1-note', code: 'A2', author: 'user', text: 'Expanded note', anchor: { kind: 'text', materialId: 'm1', start: 0, end: 4, quote: 'word' }, replyTo: [], revision: 1, pendingDeletion: false, createdAt: 2, updatedAt: 2, layout: { x: 740, y: 120, pinned: true } },
      { id: 'a-m1-reply', code: 'A3', author: 'model', text: 'Reply to article', anchor: null, replyTo: ['a-m1'], revision: 1, pendingDeletion: false, createdAt: 3, updatedAt: 3, layout: { x: 740, y: 320, pinned: true } },
      { id: 'a-m2', code: 'A4', author: 'user', text: 'Summary 2', anchor: { kind: 'article', materialId: 'm2' }, replyTo: [], revision: 1, pendingDeletion: false, createdAt: 4, updatedAt: 4, layout: { x: 1200, y: 60, pinned: true } },
      { id: 'a-m2-note', code: 'A5', author: 'user', text: 'Collapsed note', anchor: { kind: 'text', materialId: 'm2', start: 0, end: 4, quote: 'word' }, replyTo: [], revision: 1, pendingDeletion: false, createdAt: 5, updatedAt: 5, layout: { x: 1580, y: 60, pinned: true } },
    ],
    new Map([['a-m1', m1Box], ['a-m1-note', aM1NoteBox], ['a-m1-reply', aM1ReplyBox], ['a-m2', aM2Box], ['a-m2-note', aM2NoteBox]]),
    null,
  )
  const edgeByKey = new Map(mixedPaths.map((p: any) => [p.key, p]))
  assert.equal(mixedPaths.some((p: any) => String(p.key).startsWith('anchor:')), false, 'Canvas must not emit dashed anchor edges')
  assert.equal(edgeByKey.size, 1)
  assert.equal(edgeByKey.get('reply:a-m1->a-m1-reply')?.kind, 'reply')

  assert.equal(canvasStyleSrc.includes("data-kind='anchor'"), false, 'Dashed anchor edge CSS must be removed')
  assert.match(ruleBlock('.dsh-resonance-canvas .rc-source-jump-btn'), /\bcursor:\s*pointer\s*;/)
  assert.ok(canvasSrc.includes('hiddenExpandedArticleAnnotationIds'))
  assert.ok(canvasSrc.includes('hiddenArticleAnnotationIdsRef.current.has(ann.id)'))

  // AnnotationNode separates material proxy cards from ordinary anchored cards and renders compact jump trigger
  const nodeBundle = await build({
    entryPoints: [resolve(import.meta.dirname, '../src/client/canvas/AnnotationNode.tsx')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    plugins: [
      {
        name: 'stub-ui',
        setup(b) {
          b.onResolve({ filter: /^(react(\/jsx-runtime)?|@deepseek-ai\/dsh-client-ui-primitives)$/ }, (args) => ({
            path: args.path,
            namespace: 'stub-ui',
          }))
          b.onLoad({ filter: /.*/, namespace: 'stub-ui' }, (args) => {
            if (args.path === 'react') {
              return {
                contents: [
                  'export const memo = (fn) => fn;',
                  'export const useState = (init) => [typeof init === "function" ? init() : init, () => {}];',
                  'export const useRef = (init) => ({ current: init });',
                  'export const useMemo = (fn) => fn();',
                  'export const useEffect = () => {};',
                  'export const useId = () => "id";',
                  'export const useLayoutEffect = () => {};',
                ].join('\n'),
                loader: 'js',
              }
            }
            if (args.path === 'react/jsx-runtime') {
              return {
                contents: 'export const jsx = (type, props, key) => ({ type, props, key }); export const jsxs = jsx; export const Fragment = "Fragment";',
                loader: 'js',
              }
            }
            return {
              contents: [
                'const Comp = (name) => Object.assign((props) => ({ type: name, props }), { displayName: name });',
                'export const Button = Comp("Button");',
                'export const FileTypeIcon = Comp("FileTypeIcon");',
                'export const IconBranchOutlineRegular = Comp("IconBranchOutlineRegular");',
                'export const IconCheckOutlineRegular = Comp("IconCheckOutlineRegular");',
                'export const IconChevronDownOutlineRegular = Comp("IconChevronDownOutlineRegular");',
                'export const IconCloseOutlineRegular = Comp("IconCloseOutlineRegular");',
                'export const IconEditOutlineRegular = Comp("IconEditOutlineRegular");',
                'export const IconThinkOutlineRegular = Comp("IconThinkOutlineRegular");',
                'export const IconTrashOutlineRegular = Comp("IconTrashOutlineRegular");',
                'export const MarkdownText = Comp("MarkdownText");',
              ].join('\n'),
              loader: 'js',
            }
          })
        },
      },
    ],
  })
  const { AnnotationNode } = await import(`data:text/javascript;base64,${Buffer.from(nodeBundle.outputFiles[0].text).toString('base64')}`)

  const expandedMat = {
    id: 'm1', code: 'M1', name: 'paper.pdf', format: 'pdf', mediaType: 'application/pdf',
    bytes: 1024, presentation: 'expanded', articleAnnotationId: 'a-proxy',
    layout: { x: 0, y: 0, width: 680, height: 880, pinned: true },
  }
  const collapsedMat = { ...expandedMat, presentation: 'collapsed' }
  const nodeT = makeTranslator({
    you: 'You',
    model: 'Model',
    showInReader: 'Jump to source',
    expandAndJumpToSource: 'Open reader and jump to source',
    pageShort: 'p.{page}',
    inReplyTo: 'Replying to',
    expandReader: 'Open reader',
    inPlaceMarksCount: '{count} marks',
    summon: 'Summon model',
    reply: 'Reply',
    edit: 'Edit',
    delete: 'Delete',
    copy: 'Copy',
    copied: 'Copied',
    footnotes: 'Footnotes',
    insight: 'Insight',
    articleAnnotation: 'Article',
    textHighlight: 'Text highlight',
    regionHighlight: 'Region',
    resizeAnnotation: 'Resize annotation (double-click to reset)',
    resizeAnnotationWidth: 'Resize annotation width (double-click to reset)',
    resizeAnnotationHeight: 'Resize annotation height (double-click for auto height)',
    expandAnnotation: 'Show more',
    collapseAnnotation: 'Show less',
    jumpTo: 'Jump to {target}',
  })
  const baseNodeProps = {
    x: 0,
    y: 0,
    selected: false,
    focused: false,
    selecting: false,
    lineageState: 'normal',
    turnBadge: null,
    busy: false,
    getReplyOptions: () => [],
    onSelectToggle: () => {},
    onFocus: () => {},
    onJumpToAnnotation: () => {},
    onHover: () => {},
    onStartMove: () => {},
    onStartResize: () => {},
    onResetSize: () => {},
    onStartReply: () => {},
    onJumpToAnchor: () => {},
    onExpandMaterial: async () => {},
    onEdit: async () => {},
    onKeep: async () => {},
    onDelete: async () => {},
    onMeasureHeight: () => {},
    t: nodeT,
  }

  // 1. Non-proxy card with article anchor: pure icon when single material, no .rc-article-head / .rc-kind-label / .rc-node-links
  const articleNote = {
    id: 'a2', code: 'A2', author: 'model', revision: 1, pendingDeletion: false,
    text: 'Overall argument note', replyTo: [],
    anchor: { kind: 'article', materialId: 'm1' },
    createdAt: 1, updatedAt: 1, layout: { x: 0, y: 0, pinned: true },
  }
  const singleMatTree = AnnotationNode({
    ...baseNodeProps,
    annotation: articleNote,
    material: expandedMat,
    replyTargets: [],
    showMaterialCode: false,
  })
  assert.equal(findElements(singleMatTree, hasClass('rc-article-head')).length, 0)
  assert.equal(findElements(singleMatTree, hasClass('rc-kind-label')).length, 0)
  assert.equal(findElements(singleMatTree, hasClass('rc-node-links')).length, 0)
  const singleJumpBtns = findElements(singleMatTree, hasClass('rc-source-jump-btn'))
  assert.equal(singleJumpBtns.length, 1)
  assert.equal(singleJumpBtns[0].props['data-with-code'], undefined)
  assert.equal(findElements(singleJumpBtns[0], hasClass('rc-source-jump-code')).length, 0)
  assert.match(singleJumpBtns[0].props.title, /Jump to source · M1 paper\.pdf/)

  // 2. Multi-material mode shows progressive M1 code prefix inside the compact jump button
  const multiMatTree = AnnotationNode({
    ...baseNodeProps,
    annotation: articleNote,
    material: expandedMat,
    replyTargets: [],
    showMaterialCode: true,
  })
  const multiJumpBtn = findElements(multiMatTree, hasClass('rc-source-jump-btn'))[0]
  assert.equal(multiJumpBtn.props['data-with-code'], true)
  const jumpCodes = findElements(multiJumpBtn, hasClass('rc-source-jump-code'))
  assert.equal(jumpCodes.length, 1)
  assert.equal(jumpCodes[0].props.children, 'M1')

  // 3. Anchored card with replyTo keeps reply chips in footer while omitting source chip, and reflects collapsed tooltip + page
  const pageNoteTree = AnnotationNode({
    ...baseNodeProps,
    annotation: {
      id: 'a3', code: 'A3', author: 'user', revision: 1, pendingDeletion: false,
      text: 'Check Lemma 2', replyTo: ['a1'],
      anchor: { kind: 'pdf-text', materialId: 'm1', page: 3, quote: 'Lemma 2', rects: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.04 }] },
      createdAt: 2, updatedAt: 2, layout: { x: 0, y: 0, pinned: true },
    },
    material: collapsedMat,
    replyTargets: [{ id: 'a1', code: 'A1' }],
    showMaterialCode: true,
  })
  const pageJumpBtn = findElements(pageNoteTree, hasClass('rc-source-jump-btn'))[0]
  assert.match(pageJumpBtn.props.title, /Open reader and jump to source · M1 paper\.pdf · p\.3/)
  const footerChips = findElements(pageNoteTree, hasClass('rc-link-chip'))
  assert.equal(footerChips.length, 1)
  assert.deepEqual(footerChips[0].props.children.props.children, ['↩ ', 'A1'])
  assert.equal(footerChips[0].props.title, 'Jump to A1')
  assert.equal(footerChips[0].props['aria-label'], 'Jump to A1')

  const jumpedArgs: Array<[string, string | undefined]> = []
  const hoveredSources: Array<{ readonly materialId: string; readonly annotationId: string } | null> = []
  const resolvedSourceTree = AnnotationNode({
    ...baseNodeProps,
    annotation: articleNote,
    material: expandedMat,
    replyTargets: [{ id: 'm1-mark', code: 'A9', tooltip: 'Jump to M1 paper.pdf · A9 · p.4 · Key quote' }],
    resolvedSourceTarget: { annotationId: 'm1-mark', code: 'A9', page: 4, preview: 'Key quote' },
    onJumpToAnnotation: (targetId: string, sourceId?: string) => jumpedArgs.push([targetId, sourceId]),
    onHoverSource: (target: { readonly materialId: string; readonly annotationId: string } | null) => hoveredSources.push(target),
  })
  const resolvedBtn = findElements(resolvedSourceTree, hasClass('rc-source-jump-btn'))[0]
  assert.equal(resolvedBtn.props.title, 'Jump to source · M1 paper.pdf · A9 · p.4 · Key quote')
  resolvedBtn.props.onMouseEnter()
  assert.deepEqual(hoveredSources, [{ materialId: 'm1', annotationId: 'm1-mark' }])
  const resolvedChips = findElements(resolvedSourceTree, hasClass('rc-link-chip'))
  assert.equal(resolvedChips[0].props.title, 'Jump to M1 paper.pdf · A9 · p.4 · Key quote')
  resolvedChips[0].props.onClick()
  assert.deepEqual(jumpedArgs, [['m1-mark', 'a2']])

  // 4. Collapsed material proxy card keeps .rc-article-head + expand button, omits jump arrow, and shows hover highlight
  const proxyTree = AnnotationNode({
    ...baseNodeProps,
    annotation: {
      id: 'a-proxy', code: 'A1', author: 'user', revision: 1, pendingDeletion: false,
      text: 'Paper summary', replyTo: [],
      anchor: { kind: 'article', materialId: 'm1' },
      createdAt: 0, updatedAt: 0, layout: { x: 0, y: 0, pinned: true },
    },
    material: collapsedMat,
    replyTargets: [],
    inPlaceCount: 2,
    sourceTargetActive: true,
  })
  assert.equal(proxyTree.props['data-article'], true)
  assert.equal(proxyTree.props['data-source-highlight'], true)
  assert.equal(findElements(proxyTree, hasClass('rc-article-head')).length, 1)
  assert.equal(findElements(proxyTree, hasClass('rc-article-jump-btn')).length, 1)
  assert.equal(findElements(proxyTree, hasClass('rc-source-jump-btn')).length, 0)

  // 5. Every AnnotationNode renders decoupled width, height, and corner resize handles, applies 3-tier default widths, and honors width-only/both-axis props
  const startedResizes: string[] = []
  const resetResizes: string[] = []
  for (const tree of [singleMatTree, proxyTree]) {
    for (const [cls, label] of [
      ['rc-annotation-resize-width', 'Resize annotation width (double-click to reset)'],
      ['rc-annotation-resize-height', 'Resize annotation height (double-click for auto height)'],
      ['rc-annotation-resize', 'Resize annotation (double-click to reset)'],
    ] as const) {
      const handles = findElements(tree, hasClass(cls))
      assert.equal(handles.length, 1, `Expected handle ${cls}`)
      assert.equal(handles[0].props['data-no-drag'], '')
      assert.equal(handles[0].props.title, label)
      assert.equal(handles[0].props['aria-label'], label)
      if (cls === 'rc-annotation-resize') {
        assert.equal(findElements(handles[0].props.children.type(), hasClass('rc-annotation-resize-icon')).length, 1)
      }
    }
  }

  const spyTree = AnnotationNode({
    ...baseNodeProps,
    annotation: articleNote,
    material: expandedMat,
    replyTargets: [],
    onStartResize: (_id: string, _event: unknown, axis = 'both') => startedResizes.push(axis),
    onResetSize: (_id: string, axis = 'both') => resetResizes.push(axis),
  })
  for (const cls of ['rc-annotation-resize-width', 'rc-annotation-resize-height', 'rc-annotation-resize']) {
    const handle = findElements(spyTree, hasClass(cls))[0]
    handle.props.onPointerDown({ button: 0, shiftKey: false, stopPropagation() {}, preventDefault() {} })
    handle.props.onDoubleClick({ shiftKey: false, stopPropagation() {} })
  }
  assert.deepEqual(startedResizes, ['width', 'height', 'both'])
  assert.deepEqual(resetResizes, ['width', 'height', 'both'])

  assert.equal(singleMatTree.props.style.width, 320)
  const readingTree = AnnotationNode({
    ...baseNodeProps,
    annotation: {
      ...articleNote,
      text: 'This is a multi-sentence reading annotation explaining the derivation steps and experimental nuances across sections in detail.'.repeat(2),
    },
    material: expandedMat,
    replyTargets: [],
  })
  assert.equal(readingTree.props.style.width, 430)

  const tableTree = AnnotationNode({
    ...baseNodeProps,
    annotation: {
      ...articleNote,
      text: '| Metric | Base | New |\n| --- | --- | --- |\n| Speed | 10ms | 4ms |',
    },
    material: expandedMat,
    replyTargets: [],
  })
  assert.equal(tableTree.props.style.width, 540)

  const widthOnlyResizedTree = AnnotationNode({
    ...baseNodeProps,
    annotation: articleNote,
    material: expandedMat,
    replyTargets: [],
    width: 480,
  })
  assert.equal(widthOnlyResizedTree.props.style.width, 480)
  assert.equal(widthOnlyResizedTree.props.style.height, undefined)
  assert.equal(widthOnlyResizedTree.props['data-custom-height'], undefined)

  const resizedTree = AnnotationNode({
    ...baseNodeProps,
    annotation: articleNote,
    material: expandedMat,
    replyTargets: [],
    width: 480,
    height: 260,
    resizing: true,
  })
  assert.equal(resizedTree.props.style.width, 480)
  assert.equal(resizedTree.props.style.height, 260)
  assert.equal(resizedTree.props['data-custom-height'], true)
  assert.equal(resizedTree.props['data-resizing'], true)

  const pendingDeleteResizedTree = AnnotationNode({
    ...baseNodeProps,
    annotation: { ...articleNote, pendingDeletion: true },
    material: expandedMat,
    replyTargets: [],
    width: 480,
    height: 260,
  })
  assert.equal(pendingDeleteResizedTree.props.style.width, 480)
  assert.equal(pendingDeleteResizedTree.props.style.height, undefined)
  assert.equal(pendingDeleteResizedTree.props.style.minHeight, 260)
  assert.equal(pendingDeleteResizedTree.props['data-custom-height'], undefined)

  // 6. AnnotationNode LOD mode skips MarkdownText when unfocused and keeps full MarkdownText when focused
  const rendersMarkdownText = (el: { type: unknown; props: Record<string, unknown> }) =>
    typeof el.type === 'function' &&
    findElements(
      (el.type as (p: Record<string, unknown>) => unknown)(el.props),
      (child) =>
        typeof child.type === 'function' &&
        (child.type as (p: Record<string, unknown>) => { type?: unknown } | null)(child.props)?.type === 'MarkdownText',
    ).length > 0

  const lodTree = AnnotationNode({
    ...baseNodeProps,
    annotation: articleNote,
    material: expandedMat,
    replyTargets: [],
    lodCompact: true,
    measuredHeight: 240,
  })
  assert.equal(lodTree.props['data-lod-compact'], true)
  assert.equal(lodTree.props.style.minHeight, 240)
  assert.equal(findElements(lodTree, hasClass('rc-node-body-lod')).length, 1)
  assert.equal(findElements(lodTree, hasClass('rc-markdown-selectable')).length, 0)
  assert.equal(findElements(lodTree, rendersMarkdownText).length, 0)

  const focusedLodTree = AnnotationNode({
    ...baseNodeProps,
    annotation: articleNote,
    material: expandedMat,
    replyTargets: [],
    lodCompact: true,
    focused: true,
    measuredHeight: 240,
  })
  assert.equal(focusedLodTree.props['data-lod-compact'], undefined)
  assert.equal(findElements(focusedLodTree, hasClass('rc-node-body-lod')).length, 0)
  assert.equal(findElements(focusedLodTree, rendersMarkdownText).length, 1)

  const annEnd = canvasSrc.indexOf('/>', annIdx)
  assert.ok(annEnd > annIdx)
  const annNodeJsx = canvasSrc.slice(annIdx, annEnd)
  assert.equal(/\bon[A-Z]\w*=\{(?:async )?\(/.test(annNodeJsx), false, 'AnnotationNode must receive stable memoized callbacks')
  assert.match(annNodeJsx, /onStartResize=\{handleStartResizeAnnotation\}/)
  assert.match(annNodeJsx, /onResetSize=\{handleResetAnnotationSize\}/)

  const nodeBodyRule = ruleBlock('.dsh-resonance-canvas .rc-node-body')
  assert.match(nodeBodyRule, /\buser-select:\s*none\s*;/)
  assert.equal(/\buser-select:\s*text\s*;/.test(nodeBodyRule), false)
  assert.equal(/\bmax-block-size:\s*360px\b/.test(nodeBodyRule), false)
  assert.equal(/\boverflow-y:\s*auto\b/.test(nodeBodyRule), false)
  assert.match(
    canvasStyleSrc,
    /\.dsh-resonance-canvas \.rc-annotation-node:not\(\[data-focused='true'\]\) \.rc-node-body \*[\s\S]*?\.dsh-resonance-canvas \.rc-annotation-node:not\(\[data-focused='true'\]\) \.rc-node-quote[\s\S]*?\{[^}]*\buser-select:\s*none\s*;/,
  )
  assert.match(
    canvasStyleSrc,
    /\.dsh-resonance-canvas:not\(\[data-selecting='true'\]\) \.rc-annotation-node\[data-focused='true'\] \.rc-node-body,[\s\S]*?\.dsh-resonance-canvas:not\(\[data-selecting='true'\]\) \.rc-annotation-node\[data-focused='true'\] \.rc-node-quote\s*\{[^}]*\buser-select:\s*text\s*;/,
  )
  assert.equal(/className="rc-node-body[^"]*"[^>]*data-no-drag/.test(annotationNodeSrc), false)
  assert.equal(/className="rc-node-quote"[^>]*data-no-drag/.test(annotationNodeSrc), false)
  assert.match(annotationNodeSrc, /if\s*\(focused\s*&&\s*target\.closest\('\.rc-node-body,\s*\.rc-node-quote'\)\)\s*return/)
  assert.match(annotationNodeSrc, /sel\.removeAllRanges\(\)/)
  for (const leaked of ['Resize reader', 'Listing materials', 'Writing annotation', 'Thinking…']) {
    const occurrences = clientSource.split(leaked).length - 1
    assert.ok(occurrences <= 1, `Unexpected extra occurrence of "${leaked}" in client.js (${occurrences})`)
  }

  assert.deepEqual(plugin.inject, ['locale', 'slots', 'remote', 'fileUpload'])

  const registrations = new Map<string, any>()
  const components = new Map<string, (...args: any[]) => any>()
  const labels = new Map<string, any>()
  const effects: Promise<any>[] = []
  let activeLocale: 'zh' | 'en' = 'zh'
  let remoteMounted = false
  let viewUnregisterCount = 0

  const ctx = {
    effect(install: () => unknown) {
      effects.push(Promise.resolve(install()))
    },
    locale: {
      register(namespace: string, dictionaries: unknown) {
        labels.set(namespace, dictionaries)
        return () => { labels.delete(namespace) }
      },
      bind(namespace: string) {
        return (key: string, vars?: Record<string, string | number>) => {
          const dict = labels.get(namespace)?.[activeLocale] ?? {}
          return makeTranslator(dict)(key, vars)
        }
      },
    },
    remote: {
      async $mount({ descriptors }: { descriptors: readonly { method: string }[] }) {
        assert.deepEqual(
          descriptors.map((descriptor) => descriptor.method),
          ['watch', 'mutate', 'readMaterial', 'readPdfAsset', 'summon', 'stop'],
        )
        remoteMounted = true
        return async () => { remoteMounted = false }
      },
    },
    slots: {
      inject(_slot: string, register: () => unknown) {
        const dispose = register()
        ctx.effect(() => dispose)
        return dispose
      },
      register(options: { name: string }, component: (...args: any[]) => any) {
        assert.equal(typeof component, 'function')
        registrations.set(options.name, options)
        components.set(options.name, component)
        let active = true
        return () => {
          if (!active) return
          active = false
          if (options.name === 'conversation.view') viewUnregisterCount++
          if (components.get(options.name) === component) {
            registrations.delete(options.name)
            components.delete(options.name)
          }
        }
      },
    },
  }

  plugin.apply(ctx)
  const disposers = await Promise.all(effects)
  assert.deepEqual([...registrations.keys()], ['conversation.session.header.utilities'])

  const renderGate = components.get('conversation.session.header.utilities')!
  const props = {
    sessionId: 'test-session',
    useSession: (select: (s: any) => unknown) => select({ subagent: null, removed: false }),
    useProjection: () => 'resonance',
    useRemoteAccess: () => true,
    t: (key: string) => key,
  }

  // Non-Resonance preset keeps conversation.view unregistered
  const unmountStandard = mount(renderGate, { ...props, useProjection: () => 'standard' })
  await tick()
  assert.equal(registrations.has('conversation.view'), false)
  unmountStandard()

  // Active Resonance session registers conversation.view right after chat (order: 5)
  const unmountSessionA = mount(renderGate, props)
  await tick()
  assert.equal(registrations.has('conversation.view'), true)
  const viewOptions = registrations.get('conversation.view')
  assert.equal(viewOptions.id, 'resonance')
  assert.equal(viewOptions.order, 5)
  assert.equal(viewOptions.locale, 'dsh-resonance')
  assert.equal(viewOptions.label(), '共鸣')
  activeLocale = 'en'
  assert.equal(viewOptions.label(), 'Resonance')

  const renderWorkbench = components.get('conversation.view')!
  assert.equal(renderWorkbench({ ...props, useProjection: () => 'standard' }), null)
  assert.equal(renderWorkbench({ ...props, useRemoteAccess: () => false }), null)
  assert.equal(renderWorkbench({ ...props, useSession: (select: any) => select({ subagent: {} }) }), null)
  assert.notEqual(renderWorkbench(props), null)

  // Switching directly to another Resonance session keeps conversation.view mounted without flicker
  const unmountSessionB = mount(renderGate, { ...props, sessionId: 'test-session-2' })
  unmountSessionA()
  await tick()
  assert.equal(registrations.has('conversation.view'), true)
  assert.equal(viewUnregisterCount, 0)

  // Leaving Resonance sessions unregisters conversation.view
  unmountSessionB()
  await tick()
  assert.equal(registrations.has('conversation.view'), false)
  assert.equal(viewUnregisterCount, 1)

  const dictionaries = labels.get('dsh-resonance')
  assert.equal(dictionaries.zh.summary, '共鸣模式')
  assert.equal(dictionaries.zh.tab, '共鸣')
  assert.equal(dictionaries.en.tab, 'Resonance')
  assert.deepEqual(Object.keys(dictionaries).sort(), ['de', 'en', 'es', 'fr', 'ja', 'pt', 'ru', 'zh'])
  const keys = Object.keys(dictionaries.en).sort()
  for (const [locale, dictionary] of Object.entries(dictionaries) as [string, Record<string, string>][]) {
    assert.deepEqual(Object.keys(dictionary).sort(), keys)
    for (const key of keys) {
      assert.equal(typeof dictionary[key], 'string', `${locale}.${key} must be a string`)
      assert.deepEqual(
        placeholdersOf(dictionary[key]),
        placeholdersOf(dictionaries.en[key]),
        `Placeholder mismatch for ${locale}.${key}`,
      )
    }
  }

  assert.equal(remoteMounted, true)
  for (const dispose of disposers.reverse()) await dispose()
  assert.equal(registrations.size, 0)
  assert.equal(labels.size, 0)
  assert.equal(remoteMounted, false)
})

test('client formatters localize every activity state, run failure, and domain error in Chinese', async () => {
  const bundle = buildSync({
    entryPoints: [resolve(import.meta.dirname, '../src/client/format.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
  })
  const formatMod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`)

  const labels: Record<string, any> = {}
  const captureCtx = {
    effect(fn: () => unknown) { fn() },
    locale: {
      register(ns: string, dict: unknown) { labels[ns] = dict },
      bind() { return (key: string) => key },
    },
    remote: { $mount() { return async () => {} } },
    slots: { inject() { return () => {} }, register() { return () => {} } },
  }
  plugin.apply(captureCtx)
  const zh = makeTranslator(labels['dsh-resonance'].zh)
  const en = makeTranslator(labels['dsh-resonance'].en)

  assert.equal(formatMod.formatFocus({ kind: 'thinking', annotationIds: [] }, zh), '思考中…')
  assert.equal(formatMod.formatFocus({ kind: 'reading-material', materialId: 'm1', materialCode: 'M1', page: 3, annotationIds: [] }, zh), '正在阅读 M1 第 3 页')
  assert.equal(formatMod.formatFocus({ kind: 'reading-annotations', codes: ['A1', 'A2'], annotationIds: ['1', '2'] }, zh), '正在查看 A1, A2')
  assert.equal(formatMod.formatFocus({ kind: 'listing-annotations', query: 'Lemma 4', annotationIds: [] }, zh), '正在搜索批注「Lemma 4」')
  assert.equal(formatMod.formatFocus({ kind: 'searching-materials', query: 'Lemma 4', annotationIds: [] }, zh), '正在搜索材料「Lemma 4」')
  assert.equal(formatMod.formatFocus({ kind: 'searching-materials', query: 'Lemma 4', materialId: 'm1', materialCode: 'M1', annotationIds: [] }, zh), '正在 M1 中搜索「Lemma 4」')
  assert.equal(formatMod.formatFocus({ kind: 'searching-materials', query: 'Lemma 4', materialId: 'm1', materialCode: 'M1', annotationIds: [] }, en), 'Searching M1 for “Lemma 4”')
  assert.equal(
    formatMod.formatFocus({ kind: 'searching-materials', query: '0123456789012345678901234567890123456789', annotationIds: [] }, en),
    'Searching materials for “012345678901234567890123456…”',
  )
  // Surrogate pair straddling clipQuery's 27-code-unit cut point stays well-formed
  const surrogateQuery = `${'a'.repeat(26)}𝔼xyz`
  const clippedSurrogateFocus = formatMod.formatFocus({ kind: 'searching-materials', query: surrogateQuery, annotationIds: [] }, en)
  assert.equal(clippedSurrogateFocus.isWellFormed(), true)
  assert.equal(clippedSurrogateFocus, `Searching materials for “${'a'.repeat(26)}…”`)

  assert.equal(formatMod.formatStep({ callId: 's0', tool: 'list_annotations', status: 'running', detail: { kind: 'list-annotations', query: 'ablation' } }, en), 'Searching annotations for “ablation”')
  assert.equal(formatMod.formatStep({ callId: 's0d', tool: 'list_annotations', status: 'done', detail: { kind: 'list-annotations', query: 'ablation', count: 2 } }, en), '2 annotation(s) for “ablation”')
  assert.equal(formatMod.formatStep({ callId: 's0dz', tool: 'list_annotations', status: 'done', detail: { kind: 'list-annotations', query: 'ablation', count: 2 } }, zh), '搜索批注「ablation」命中 2 条')
  assert.equal(formatMod.formatStep({ callId: 's0c', tool: 'list_annotations', status: 'done', detail: { kind: 'list-annotations', codes: ['A1', 'A2'], count: 2 } }, en), 'Read A1, A2')
  assert.equal(formatMod.formatStep({ callId: 's0cz', tool: 'list_annotations', status: 'done', detail: { kind: 'list-annotations', codes: ['A1', 'A2'], count: 2 } }, zh), '已查看 A1, A2')
  assert.equal(formatMod.formatStep({ callId: 's1', tool: 'search_materials', status: 'running', detail: { kind: 'search-materials', query: 'Lemma 4' } }, zh), '正在搜索材料「Lemma 4」')
  assert.equal(formatMod.formatStep({ callId: 's2', tool: 'search_materials', status: 'done', detail: { kind: 'search-materials', query: 'Lemma 4', matchCount: 3 } }, zh), '搜索「Lemma 4」命中 3 处')
  assert.equal(formatMod.formatStep({ callId: 's3', tool: 'search_materials', status: 'done', detail: { kind: 'search-materials', query: 'Lemma 4', materialCode: 'M1', matchCount: 2 } }, zh), 'M1 搜索「Lemma 4」命中 2 处')
  assert.equal(formatMod.formatStep({ callId: 's4', tool: 'search_materials', status: 'done', detail: { kind: 'search-materials', query: 'Lemma 4', materialCode: 'M1', matchCount: 2 } }, en), 'M1: 2 match(es) for “Lemma 4”')
  assert.equal(formatMod.formatStep({ callId: '1', tool: 'add_annotation', status: 'done', detail: { kind: 'add-annotation', createdCode: 'A5' } }, zh), '已新增 A5')
  assert.equal(formatMod.formatStep({ callId: '2', tool: 'finish_response', status: 'done', detail: { kind: 'finish-response' } }, zh), '回应已完成')
  assert.equal(formatMod.formatRunFailure({ kind: 'failed', id: 'r1', code: 'no-tool-calls' }, zh), '模型未调用任何批注工具。')
  assert.equal(formatMod.formatRunFailure({ kind: 'failed', id: 'r2', code: 'max-tokens' }, zh), '模型输出达到长度上限，未完成收尾。')
  assert.equal(formatMod.formatInputError({ code: 'text-too-long', params: { max: 20000 }, recordedInHistory: true }, zh), '无法保存材料。 单条见解不能超过 20000 个字符。 原生发送记录已保留在会话历史中。')

  for (const code of WORKBENCH_ERROR_CODES) {
    const err = new WorkbenchError(code, 'raw', { max: 12, pages: 5 })
    const formatted = formatMod.formatWorkbenchError(err, 'annotationError', zh)
    assert.ok(!/^[A-Za-z0-9\s.,!?'"-]+$/.test(formatted), `Error code ${code} fell back to ASCII/English: ${formatted}`)
  }

  // Raw English messages classified back to localized Chinese
  assert.equal(
    formatMod.formatWorkbenchError(new Error('This annotation has changed. Review its latest revision.'), 'annotationError', zh),
    '该批注已被修改，请先查看最新版本。',
  )
  assert.equal(
    formatMod.formatWorkbenchError(new Error('This PDF has 4 pages.'), 'annotationError', zh),
    '该 PDF 共有 4 页。',
  )
  assert.equal(formatMod.markdownLabels(zh), formatMod.markdownLabels(zh))
  assert.notEqual(formatMod.markdownLabels(zh), formatMod.markdownLabels((k: string) => k))
})

test('PdfBitmapCache, MaterialBytesCache, and PriorityRenderQueue manage LRU budgets and priority scheduling', async () => {
  const runtimeBundle = buildSync({
    entryPoints: [resolve(import.meta.dirname, '../src/client/canvas/pdf-runtime.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
  })
  const runtimeMod = await import(`data:text/javascript;base64,${Buffer.from(runtimeBundle.outputFiles[0].text).toString('base64')}`)
  const { MaterialBytesCache, PdfBitmapCache, PriorityRenderQueue, SharedPdfWorkerPool } = runtimeMod

  const bytesCache = new MaterialBytesCache(10)
  bytesCache.set('m1:4:a', 'm1', new Uint8Array([1, 2, 3, 4]))
  bytesCache.set('m2:4:b', 'm2', new Uint8Array([5, 6, 7, 8]))
  assert.ok(bytesCache.get('m1:4:a')) // promote m1
  bytesCache.set('m3:4:c', 'm3', new Uint8Array([9, 10, 11, 12])) // evicts m2
  assert.equal(bytesCache.get('m2:4:b'), undefined)
  assert.ok(bytesCache.get('m1:4:a'))
  bytesCache.deleteByMaterialId('m1')
  assert.equal(bytesCache.get('m1:4:a'), undefined)

  const closed: string[] = []
  const mkBmp = (name: string) => ({ close() { closed.push(name) } })
  const bmpCache = new PdfBitmapCache({ fullMaxBytes: 200, thumbMaxBytes: 100 })
  bmpCache.set('doc1:p1', { bitmap: mkBmp('p1'), width: 10, height: 2, zoom: 1, byteSize: 80 }, 'full')
  bmpCache.set('doc1:p2', { bitmap: mkBmp('p2'), width: 10, height: 2, zoom: 1, byteSize: 80 }, 'full')
  assert.ok(bmpCache.get('doc1:p1', 'full')) // touch p1 -> p2 becomes oldest
  bmpCache.set('doc1:p3', { bitmap: mkBmp('p3'), width: 10, height: 2, zoom: 1, byteSize: 80 }, 'full')
  assert.equal(bmpCache.get('doc1:p2', 'full'), undefined)
  assert.deepEqual(closed, ['p2'])
  bmpCache.set('doc1:thumb:p1', { bitmap: mkBmp('t1'), width: 5, height: 2, zoom: 0.25, byteSize: 40 }, 'thumb')
  bmpCache.clearDoc('doc1')
  assert.equal(bmpCache.stats().fullCount, 0)
  assert.equal(bmpCache.stats().thumbCount, 0)
  assert.deepEqual(closed.sort(), ['p1', 'p2', 'p3', 't1'])

  const defaultBmpCache = new PdfBitmapCache()
  defaultBmpCache.set('doc2:p1', { bitmap: mkBmp('hi-res'), width: 3200, height: 3200, zoom: 1.5, byteSize: 40 * 1024 * 1024 }, 'full')
  assert.ok(defaultBmpCache.get('doc2:p1', 'full'), 'Default PdfBitmapCache budget must retain a 40 MiB full-resolution page')
  defaultBmpCache.clearDoc('doc2')

  let paused = true
  const queue = new PriorityRenderQueue({ concurrency: 1, isPaused: () => paused })
  const order: string[] = []
  const ac = new AbortController()
  const pFar = queue.enqueue(500).then((release: () => void) => { order.push('far'); release() })
  const pAbort = queue.enqueue(10, ac.signal)
  const pNear = queue.enqueue(5).then((release: () => void) => { order.push('near'); release() })
  ac.abort('cancelled')
  await assert.rejects(pAbort, /cancelled/)
  await Promise.resolve()
  assert.deepEqual(order, []) // still paused

  paused = false
  queue.notifyResume()
  await Promise.all([pFar, pNear])
  assert.deepEqual(order, ['near', 'far'])

  // Active render cancelers fire immediately on pauseAndCancelActive and resume only after notifyResume
  let cancelled = false
  const unregister = queue.registerActiveCancel(() => { cancelled = true })
  paused = true
  const queuedDuringMotion = queue.enqueue(1).then((release: () => void) => {
    order.push('after-motion')
    release()
  })
  queue.pauseAndCancelActive()
  assert.equal(cancelled, true)
  unregister()
  await Promise.resolve()
  assert.deepEqual(order, ['near', 'far'])
  paused = false
  queue.notifyResume()
  await queuedDuringMotion
  assert.deepEqual(order, ['near', 'far', 'after-motion'])

  // SharedPdfWorkerPool shares one worker across concurrent leases and tears down after idle timeout
  let createdWorkers = 0
  let disposedWorkers = 0
  const pool = new SharedPdfWorkerPool({
    idleMs: 30,
    createEntry: () => {
      const id = ++createdWorkers
      const errListeners = new Set<() => void>()
      return {
        worker: { id } as any,
        onError(cb: () => void) {
          errListeners.add(cb)
          return () => { errListeners.delete(cb) }
        },
        dispose() {
          disposedWorkers++
          errListeners.clear()
        },
      }
    },
  })
  const fakeRuntime = {} as any
  const lease1 = pool.acquire(fakeRuntime)
  const lease2 = pool.acquire(fakeRuntime)
  assert.equal(lease1.worker, lease2.worker)
  assert.equal(createdWorkers, 1)
  assert.equal(pool.activeLeases, 2)
  assert.equal(pool.hasWorker, true)

  lease1.release()
  lease1.release() // idempotent double release must not drop refCount twice
  assert.equal(pool.activeLeases, 1)
  assert.equal(disposedWorkers, 0)

  lease2.release()
  assert.equal(pool.activeLeases, 0)
  // Re-acquiring before idle timeout reuses existing warm worker
  const lease3 = pool.acquire(fakeRuntime)
  assert.equal(createdWorkers, 1)
  assert.equal(disposedWorkers, 0)
  lease3.release()

  for (let i = 0; i < 20 && pool.hasWorker; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(pool.hasWorker, false)
  assert.equal(disposedWorkers, 1)

  // Invalidate replaces worker cleanly without letting stale releases affect the next slot
  const lease4 = pool.acquire(fakeRuntime)
  assert.equal(createdWorkers, 2)
  lease4.invalidate()
  assert.equal(disposedWorkers, 2)
  const lease5 = pool.acquire(fakeRuntime)
  assert.equal(createdWorkers, 3)
  lease4.release() // stale lease release must not decrement activeLeases
  assert.equal(pool.activeLeases, 1)
  pool.disposeNow()
  assert.equal(disposedWorkers, 3)
})

test('createActivityStore isolates reasoning deltas from unrelated UI subscribers and ActivityDrawer collapses cleanly', async () => {
  const storeBundle = await build({
    entryPoints: [resolve(import.meta.dirname, '../src/client/canvas/activity-store.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    plugins: [
      {
        name: 'stub-react-sync',
        setup(b) {
          b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'stub-react-sync' }))
          b.onLoad({ filter: /.*/, namespace: 'stub-react-sync' }, () => ({
            contents: 'export const useSyncExternalStore = (_sub, getSnap) => getSnap();',
            loader: 'js',
          }))
        },
      },
    ],
  })
  const { createActivityStore } = await import(`data:text/javascript;base64,${Buffer.from(storeBundle.outputFiles[0].text).toString('base64')}`)
  const store = createActivityStore(20)

  let metaCalls = 0
  let focusCalls = 0
  let summaryCalls = 0
  let reasoningCalls = 0
  let inputErrorCalls = 0
  store.subscribeMeta(() => { metaCalls++ })
  store.subscribeFocus(() => { focusCalls++ })
  store.subscribeSummary(() => { summaryCalls++ })
  store.subscribeReasoning(() => { reasoningCalls++ })
  store.subscribeInputError(() => { inputErrorCalls++ })

  store.update({
    run: { kind: 'running', id: 'run-1' },
    reasoning: '',
    focus: { kind: 'thinking', annotationIds: [] },
    steps: [
      {
        callId: 'c1',
        tool: 'read_material',
        status: 'done',
        detail: { kind: 'read-material', materialCode: 'M1', page: 3 },
        materialId: 'm1',
        page: 3,
      },
    ],
    turnCreatedIds: [],
    turnUpdatedIds: [],
  })
  assert.deepEqual({ metaCalls, focusCalls, summaryCalls, reasoningCalls, inputErrorCalls }, {
    metaCalls: 1, focusCalls: 1, summaryCalls: 1, reasoningCalls: 0, inputErrorCalls: 0,
  })

  // First non-empty reasoning chunk flips hasReasoning false -> true, so summary notifies once
  store.applyReasoningDelta('run-1', 'Step 1: ')
  assert.deepEqual({ metaCalls, focusCalls, summaryCalls, reasoningCalls, inputErrorCalls }, {
    metaCalls: 1, focusCalls: 1, summaryCalls: 2, reasoningCalls: 1, inputErrorCalls: 0,
  })

  // Subsequent reasoning chunks with unchanged focus MUST NOT fire meta, focus, summary, or inputError
  store.applyReasoningDelta('run-1', 'analyze M1 ')
  store.applyReasoningDelta('run-1', 'and tail trim')
  assert.deepEqual({ metaCalls, focusCalls, summaryCalls, reasoningCalls, inputErrorCalls }, {
    metaCalls: 1, focusCalls: 1, summaryCalls: 2, reasoningCalls: 3, inputErrorCalls: 0,
  })
  assert.equal(store.getSummary().hasReasoning, true)
  assert.equal(store.getReasoning().length, 20)

  // Stale runId is ignored cleanly
  store.applyReasoningDelta('stale-run', 'ignored')
  assert.equal(reasoningCalls, 3)

  // Check ActivityDrawer isolates expanded reasoning into ActivityDrawerReasoning
  const overlayBundle = await build({
    entryPoints: [resolve(import.meta.dirname, '../src/client/canvas/ResonanceOverlay.tsx')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    external: ['@deepseek-ai/*'],
    write: false,
    plugins: [
      {
        name: 'stub-react-overlay',
        setup(b) {
          b.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, (args) => ({ path: args.path, namespace: 'stub-react-overlay' }))
          b.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives$/ }, () => ({ path: 'ui', namespace: 'stub-ui-overlay' }))
          b.onLoad({ filter: /.*/, namespace: 'stub-react-overlay' }, (args) => ({
            contents: args.path === 'react'
              ? [
                  'export const createContext = (val) => ({ _currentValue: val, Provider: (p) => p.children });',
                  'export const memo = (fn) => fn;',
                  'export const useCallback = (fn) => fn;',
                  'export const useContext = (ctx) => ctx._currentValue;',
                  'export const useEffect = () => {};',
                  'export const useMemo = (fn) => fn();',
                  'export const useRef = (init) => ({ current: init });',
                  'export const useState = (init) => [globalThis.__overlayExpanded && init === false ? true : init, () => {}];',
                  'export const useSyncExternalStore = (_sub, getSnap) => getSnap();',
                ].join('\n')
              : 'export const jsx = (type, props, key) => ({ type, props, key }); export const jsxs = jsx; export const Fragment = "Fragment";',
            loader: 'js',
          }))
          b.onLoad({ filter: /.*/, namespace: 'stub-ui-overlay' }, () => ({
            contents: [
              'const Comp = (name) => (props) => ({ type: name, props });',
              'export const Button = Comp("Button");',
              'export const IconChevronDownOutlineRegular = Comp("IconChevronDown");',
              'export const IconChevronUpOutlineRegular = Comp("IconChevronUp");',
              'export const IconCloseOutlineRegular = Comp("IconClose");',
              'export const IconStopFillRegular = Comp("IconStop");',
              'export const IconThinkOutlineRegular = Comp("IconThink");',
              'export const MarkdownText = Comp("MarkdownText");',
              'export const StateDot = Comp("StateDot");',
              'export const TextShimmer = Comp("TextShimmer");',
            ].join('\n'),
            loader: 'js',
          }))
        },
      },
    ],
  })
  const { ActivityDrawer } = await import(`data:text/javascript;base64,${Buffer.from(overlayBundle.outputFiles[0].text).toString('base64')}`)
  const t = (k: string, params?: Record<string, string | number>) => (k === 'jumpTo' ? `Jump to ${params?.target}` : k)
  ;(globalThis as any).__overlayExpanded = false
  const collapsedTree = ActivityDrawer({
    activityStore: store,
    dismissedRunId: null,
    onDismiss: () => {},
    onStop: async () => {},
    onJumpToTarget: () => {},
    t,
  })
  assert.equal(findElements(collapsedTree, hasClass('rc-activity-body')).length, 0)
  assert.equal(
    findElements(collapsedTree, (el) => typeof el.type === 'function' && findElements(el.type(el.props), hasClass('rc-activity-reasoning')).length > 0).length,
    0,
  )

  ;(globalThis as any).__overlayExpanded = true
  try {
    const expandedTree = ActivityDrawer({
      activityStore: store,
      dismissedRunId: null,
      onDismiss: () => {},
      onStop: async () => {},
      onJumpToTarget: () => {},
      t,
    })
    assert.equal(findElements(expandedTree, hasClass('rc-activity-body')).length, 1)
    assert.equal(
      findElements(expandedTree, (el) => typeof el.type === 'function' && findElements(el.type(el.props), hasClass('rc-activity-reasoning')).length > 0).length,
      1,
    )
    const stepButtons = findElements(expandedTree, hasClass('rc-step-jump'))
    assert.equal(stepButtons.length, 1)
    assert.equal(stepButtons[0].props.title, 'Jump to stepReadMaterialPage')
  } finally {
    delete (globalThis as any).__overlayExpanded
  }
})

test('MaterialsBackupPanel and ReaderToolbar expose jump tooltips without duplicate name tooltips', async () => {
  const uiBundle = await build({
    entryPoints: [
      resolve(import.meta.dirname, '../src/client/canvas/MaterialsBackupPanel.tsx'),
      resolve(import.meta.dirname, '../src/client/canvas/ReaderToolbar.tsx'),
    ],
    outdir: 'out',
    splitting: false,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    plugins: [
      {
        name: 'stub-react-jump-ui',
        setup(b) {
          b.onResolve({ filter: /^(react(\/jsx-runtime)?|@deepseek-ai\/dsh-client-ui-primitives)$/ }, (args) => ({
            path: args.path,
            namespace: 'stub-react-jump-ui',
          }))
          b.onLoad({ filter: /.*/, namespace: 'stub-react-jump-ui' }, (args) => {
            if (args.path === 'react') {
              return {
                contents: [
                  'export const memo = (fn) => fn;',
                  'export const useEffect = () => {};',
                  'export const useState = (init) => [typeof init === "function" ? init() : init, () => {}];',
                ].join('\n'),
                loader: 'js',
              }
            }
            if (args.path === 'react/jsx-runtime') {
              return {
                contents: 'export const jsx = (type, props, key) => ({ type, props, key }); export const jsxs = jsx; export const Fragment = "Fragment";',
                loader: 'js',
              }
            }
            return {
              contents: [
                'const Comp = (name) => Object.assign((props) => ({ type: name, props }), { displayName: name });',
                'export const Button = Comp("Button");',
                'export const FileTypeIcon = Comp("FileTypeIcon");',
                'export const fileSizeText = (bytes) => `${bytes} B`;',
                'export const IconChevronDownOutlineRegular = Comp("IconChevronDown");',
                'export const IconChevronUpOutlineRegular = Comp("IconChevronUp");',
                'export const IconCloseOutlineRegular = Comp("IconClose");',
                'export const IconFlatListOutlineRegular = Comp("IconFlatList");',
                'export const IconFullscreenOutlineRegular = Comp("IconFullscreen");',
                'export const IconSearchOutlineRegular = Comp("IconSearch");',
                'export const StateDot = Comp("StateDot");',
                'export const Tooltip = Comp("Tooltip");',
              ].join('\n'),
              loader: 'js',
            }
          })
        },
      },
    ],
  })

  const backupOut = uiBundle.outputFiles.find((f) => f.path.endsWith('MaterialsBackupPanel.js'))!
  const toolbarOut = uiBundle.outputFiles.find((f) => f.path.endsWith('ReaderToolbar.js'))!
  const { MaterialsBackupPanel } = await import(`data:text/javascript;base64,${Buffer.from(backupOut.text).toString('base64')}`)
  const { ReaderToolbar } = await import(`data:text/javascript;base64,${Buffer.from(toolbarOut.text).toString('base64')}`)

  const t = (key: string, params?: Record<string, string | number>) => {
    if (key === 'jumpTo') return `Jump to ${params?.target}`
    return key
  }

  const backupTree = MaterialsBackupPanel({
    materials: [
      { id: 'm1', code: 'M1', name: 'paper.pdf', format: 'pdf', mediaType: 'application/pdf', bytes: 2048, presentation: 'expanded', layout: { x: 0, y: 0, width: 680, height: 880, pinned: true } },
    ],
    materialJumpTooltips: new Map([['m1', 'Jump to M1 paper.pdf · A2 · p.3']]),
    busy: false,
    error: null,
    onBackup: async () => {},
    onRemoveBackup: async () => {},
    onJump: () => {},
    onClose: () => {},
    t,
  })
  const backupTooltips = findElements(backupTree, (el) => el.type?.displayName === 'Tooltip' && el.props.portal === true && findElements(el.props.children, hasClass('rc-index-jump')).length > 0)
  assert.equal(backupTooltips.length, 1)
  assert.equal(backupTooltips[0].props.label, 'Jump to M1 paper.pdf · A2 · p.3')
  const backupNames = findElements(backupTree, hasClass('rc-backup-name'))
  assert.equal(backupNames[0].props.title, undefined)

  const toolbarTree = ReaderToolbar({
    state: {
      kind: 'markdown',
      materialId: 'm1',
      code: 'M1',
      name: 'notes.md',
      mode: 'rendered',
      setMode: () => {},
      requestCollapse: () => {},
    },
    showMaterialName: true,
    onFocusPaper: () => {},
    t,
  })
  const paperTooltips = findElements(toolbarTree, (el) => el.type?.displayName === 'Tooltip' && el.props.portal === true && findElements(el.props.children, hasClass('rc-toolbar-paper')).length > 0)
  assert.equal(paperTooltips.length, 1)
  assert.equal(paperTooltips[0].props.label, 'Jump to M1 notes.md')

  const overriddenToolbarTree = ReaderToolbar({
    state: {
      kind: 'markdown',
      materialId: 'm1',
      code: 'M1',
      name: 'notes.md',
      mode: 'rendered',
      setMode: () => {},
      requestCollapse: () => {},
    },
    showMaterialName: true,
    paperTooltip: 'Jump to M1 notes.md · A2',
    onFocusPaper: () => {},
    t,
  })
  const overriddenTooltips = findElements(overriddenToolbarTree, (el) => el.type?.displayName === 'Tooltip' && el.props.portal === true && findElements(el.props.children, hasClass('rc-toolbar-paper')).length > 0)
  assert.equal(overriddenTooltips[0].props.label, 'Jump to M1 notes.md · A2')
})

test('unified author color system styles highlights, regions, badges, cards, reply chips, and PDF paper surfaces consistently', async () => {
  const canvasStyleSrc = readFileSync(resolve(import.meta.dirname, '../src/client/canvas/canvas-style.ts'), 'utf8')
  const readerSrc = readFileSync(resolve(import.meta.dirname, '../src/client/canvas/ReaderFrame.tsx'), 'utf8')
  const nodeSrc = readFileSync(resolve(import.meta.dirname, '../src/client/canvas/AnnotationNode.tsx'), 'utf8')
  const canvasSrc = readFileSync(resolve(import.meta.dirname, '../src/client/canvas/ResonanceCanvas.tsx'), 'utf8')

  const ruleBlock = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const matches = [...canvasStyleSrc.matchAll(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 'g'))]
    assert.ok(matches.length > 0, `Missing CSS rule for ${selector}`)
    return matches.map((m) => m[1]).join('\n')
  }

  // Light, dark, and white-paper PDF surface author palettes are all defined
  const lightCanvas = ruleBlock('.dsh-resonance-canvas')
  const darkCanvas = ruleBlock('body[data-ds-dark-theme] .dsh-resonance-canvas')
  const pdfSurface = ruleBlock('.dsh-resonance-canvas .rc-pdf-surface')
  for (const token of ['--rc-user-accent', '--rc-user-ink', '--rc-user-mark-bg', '--rc-model-accent', '--rc-model-ink', '--rc-model-mark-bg']) {
    assert.ok(lightCanvas.includes(token), `Light canvas missing ${token}`)
    assert.ok(darkCanvas.includes(token), `Dark canvas missing ${token}`)
    assert.ok(pdfSurface.includes(token), `PDF white-paper surface missing ${token}`)
  }

  // Author styling rules across marks, regions, badges, cards, quote bars, reply chips, and model focus
  assert.match(ruleBlock(".dsh-resonance-canvas .rc-highlight-rect[data-author='user']"), /var\(--rc-user-mark-bg\)/)
  assert.match(ruleBlock(".dsh-resonance-canvas .rc-highlight-rect[data-author='model']"), /var\(--rc-model-mark-bg\)/)
  assert.match(ruleBlock(".dsh-resonance-canvas .rc-highlight-rect[data-region='true']"), /var\(--rc-user-accent\)/)
  assert.match(ruleBlock(".dsh-resonance-canvas .rc-highlight-rect[data-region='true'][data-author='model']"), /var\(--rc-model-accent\)/)
  assert.match(ruleBlock(".dsh-resonance-canvas .rc-text-mark[data-author='model']"), /var\(--rc-model-mark-bg\)/)
  assert.match(ruleBlock(".dsh-resonance-canvas .rc-text-mark[data-author-mixed='true']"), /linear-gradient\(/)
  assert.match(ruleBlock(".dsh-resonance-canvas .rc-inplace-badge[data-author='model']"), /var\(--rc-model-badge-bg\)/)
  assert.match(ruleBlock(".dsh-resonance-canvas .rc-inplace-actions[data-author='user']"), /var\(--rc-user-accent\)/)
  assert.match(ruleBlock(".dsh-resonance-canvas .rc-inplace-actions[data-author='model']"), /var\(--rc-model-accent\)/)
  assert.match(ruleBlock(".dsh-resonance-canvas .rc-annotation-node[data-author='user']:not([data-article='true'])"), /var\(--rc-user-accent\)/)
  assert.match(ruleBlock(".dsh-resonance-canvas .rc-annotation-node[data-author='model']:not([data-article='true'])"), /var\(--rc-model-accent\)/)
  assert.match(ruleBlock(".dsh-resonance-canvas .rc-author-badge[data-author='user']"), /var\(--rc-user-badge-bg\)/)
  assert.match(ruleBlock(".dsh-resonance-canvas .rc-author-badge[data-author='model']"), /var\(--rc-model-badge-bg\)/)
  assert.match(ruleBlock(".dsh-resonance-canvas .rc-link-chip[data-target-author='user']"), /var\(--rc-user-soft\)/)
  assert.match(ruleBlock(".dsh-resonance-canvas .rc-link-chip[data-target-author='model']"), /var\(--rc-model-soft\)/)
  assert.match(ruleBlock('.dsh-resonance-canvas .rc-focus-ray'), /var\(--rc-model-accent\)/)
  assert.match(ruleBlock('.dsh-resonance-canvas .rc-model-focus-pill'), /var\(--rc-model-accent\)/)
  assert.equal(ruleBlock('.dsh-resonance-canvas .rc-search-hit').includes('#f59e0b'), false, 'Search hits must stay distinct from user amber')

  // Interactive focus and selection rules remain after author rules so interactive states override cleanly
  const modelRectIdx = canvasStyleSrc.indexOf(".rc-highlight-rect[data-author='model']")
  const selectedRectIdx = canvasStyleSrc.indexOf(".rc-highlight-rect[data-selected='true']")
  assert.ok(modelRectIdx > 0 && selectedRectIdx > modelRectIdx)

  // ReaderFrame emits data-author across overlays, source marks, fallback chips, and InPlaceMicroBar
  assert.match(readerSrc, /className="rc-inplace-actions"[\s\S]*?data-author=\{annotation\.author\}/)
  assert.match(readerSrc, /className="rc-author-badge"\s+data-author=\{annotation\.author\}/)
  assert.match(readerSrc, /className="rc-anchor-chip"[\s\S]*?data-author=\{item\.author\}/)
  assert.match(readerSrc, /className="rc-text-mark"[\s\S]*?data-author=\{primary\.author\}[\s\S]*?data-author-mixed=/)
  assert.match(readerSrc, /className="rc-highlight-rect"[\s\S]*?data-author=\{author\}/)
  assert.match(readerSrc, /className="rc-inplace-badge"[\s\S]*?data-author=\{author\}/)
  assert.ok(canvasSrc.includes('triggerSourcePulse(ann.anchor.materialId, id)'))

  // AnnotationNode emits data-target-author and wires onHoverSource on reply/evidence chips
  assert.equal(nodeSrc.includes('<Tooltip'), false)
  const nodeBundle = await build({
    entryPoints: [resolve(import.meta.dirname, '../src/client/canvas/AnnotationNode.tsx')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    plugins: [
      {
        name: 'stub-ui-author',
        setup(b) {
          b.onResolve({ filter: /^(react(\/jsx-runtime)?|@deepseek-ai\/dsh-client-ui-primitives)$/ }, (args) => ({
            path: args.path,
            namespace: 'stub-ui-author',
          }))
          b.onLoad({ filter: /.*/, namespace: 'stub-ui-author' }, (args) => {
            if (args.path === 'react') {
              return {
                contents: [
                  'export const memo = (fn) => fn;',
                  'export const useState = (init) => [typeof init === "function" ? init() : init, () => {}];',
                  'export const useRef = (init) => ({ current: init });',
                  'export const useMemo = (fn) => fn();',
                  'export const useEffect = () => {};',
                  'export const useId = () => "id";',
                  'export const useLayoutEffect = () => {};',
                ].join('\n'),
                loader: 'js',
              }
            }
            if (args.path === 'react/jsx-runtime') {
              return {
                contents: 'export const jsx = (type, props, key) => ({ type, props, key }); export const jsxs = jsx; export const Fragment = "Fragment";',
                loader: 'js',
              }
            }
            return {
              contents: [
                'const Comp = (name) => Object.assign((props) => ({ type: name, props }), { displayName: name });',
                'export const Button = Comp("Button");',
                'export const FileTypeIcon = Comp("FileTypeIcon");',
                'export const IconBranchOutlineRegular = Comp("IconBranchOutlineRegular");',
                'export const IconCheckOutlineRegular = Comp("IconCheckOutlineRegular");',
                'export const IconChevronDownOutlineRegular = Comp("IconChevronDownOutlineRegular");',
                'export const IconCloseOutlineRegular = Comp("IconCloseOutlineRegular");',
                'export const IconEditOutlineRegular = Comp("IconEditOutlineRegular");',
                'export const IconThinkOutlineRegular = Comp("IconThinkOutlineRegular");',
                'export const IconTrashOutlineRegular = Comp("IconTrashOutlineRegular");',
                'export const MarkdownText = Comp("MarkdownText");',
              ].join('\n'),
              loader: 'js',
            }
          })
        },
      },
    ],
  })
  const { AnnotationNode } = await import(`data:text/javascript;base64,${Buffer.from(nodeBundle.outputFiles[0].text).toString('base64')}`)
  const hoverEvents: unknown[] = []
  const jumped: unknown[] = []
  const nodeT = makeTranslator({
    you: 'You', model: 'Model', insight: 'Insight', articleAnnotation: 'Article', textHighlight: 'Text highlight',
    regionHighlight: 'Region', summon: 'Summon model', reply: 'Reply', edit: 'Edit', delete: 'Delete',
    copy: 'Copy', copied: 'Copied', footnotes: 'Footnotes', jumpTo: 'Jump to {target}',
    resizeAnnotation: 'Resize', resizeAnnotationWidth: 'Resize W', resizeAnnotationHeight: 'Resize H',
  })
  const tree = AnnotationNode({
    annotation: {
      id: 'a7', code: 'A7', author: 'model', revision: 1, pendingDeletion: false,
      text: 'Evidence-backed reply', replyTo: ['a1', 'a4'], anchor: null,
      createdAt: 1, updatedAt: 1, layout: { x: 0, y: 0, pinned: true },
    },
    x: 0, y: 0, selected: false, focused: false, selecting: false, lineageState: 'normal', turnBadge: null, busy: false,
    material: undefined,
    replyTargets: [
      { id: 'a1', code: 'A1', author: 'user', tooltip: 'Jump to A1' },
      { id: 'a4', code: 'A4', author: 'model', sourceTarget: { materialId: 'm1', annotationId: 'a4' }, tooltip: 'Jump to A4' },
    ],
    getReplyOptions: () => [],
    onSelectToggle: () => {},
    onFocus: () => {},
    onJumpToAnnotation: (targetId: string, sourceId?: string) => jumped.push([targetId, sourceId]),
    onHover: () => {},
    onHoverSource: (target: unknown) => hoverEvents.push(target),
    onStartMove: () => {},
    onStartResize: () => {},
    onResetSize: () => {},
    onStartReply: () => {},
    onJumpToAnchor: () => {},
    onExpandMaterial: async () => {},
    onEdit: async () => {},
    onKeep: async () => {},
    onDelete: async () => {},
    onMeasureHeight: () => {},
    t: nodeT,
  })
  const chips = findElements(tree, hasClass('rc-link-chip'))
  assert.equal(chips.length, 2)
  assert.equal(chips[0].props['data-target-author'], 'user')
  assert.equal(chips[0].props.onMouseEnter, undefined)
  assert.equal(chips[1].props['data-target-author'], 'model')
  assert.deepEqual(chips[1].props.children.props.children, ['↩ ', 'A4'])
  chips[1].props.onMouseEnter()
  chips[1].props.onMouseLeave()
  chips[1].props.onClick()
  assert.deepEqual(hoverEvents, [{ materialId: 'm1', annotationId: 'a4' }, null, null])
  assert.deepEqual(jumped, [['a4', 'a7']])
})

test('AnnotationNode, EdgesLayer, and AnnotationIndex render and control inline annotation contexts', async () => {
  const bundle = await build({
    entryPoints: [
      resolve(import.meta.dirname, '../src/client/canvas/AnnotationNode.tsx'),
      resolve(import.meta.dirname, '../src/client/canvas/AnnotationIndex.tsx'),
      resolve(import.meta.dirname, '../src/client/canvas/EdgesLayer.tsx'),
    ],
    outdir: 'out',
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    plugins: [
      {
        name: 'stub-ui-inline',
        setup(b) {
          b.onResolve({ filter: /^(react(\/jsx-runtime)?|@deepseek-ai\/dsh-client-ui-primitives)$/ }, (args) => ({
            path: args.path,
            namespace: 'stub-ui-inline',
          }))
          b.onLoad({ filter: /.*/, namespace: 'stub-ui-inline' }, (args) => {
            if (args.path === 'react') {
              return {
                contents: [
                  'export const memo = (fn) => fn;',
                  'export const useState = (init) => [typeof init === "function" ? init() : init, () => {}];',
                  'export const useRef = (init) => ({ current: init });',
                  'export const useMemo = (fn) => fn();',
                  'export const useCallback = (fn) => fn;',
                  'export const useEffect = () => {};',
                  'export const useId = () => "id";',
                  'export const useLayoutEffect = () => {};',
                ].join('\n'),
                loader: 'js',
              }
            }
            if (args.path === 'react/jsx-runtime') {
              return {
                contents: 'export const jsx = (type, props, key) => ({ type, props, key }); export const jsxs = jsx; export const Fragment = "Fragment";',
                loader: 'js',
              }
            }
            return {
              contents: [
                'const Comp = (name) => Object.assign((props) => ({ type: name, props }), { displayName: name });',
                'export const Button = Comp("Button");',
                'export const FileTypeIcon = Comp("FileTypeIcon");',
                'export const IconBranchOutlineRegular = Comp("IconBranchOutlineRegular");',
                'export const IconCheckOutlineRegular = Comp("IconCheckOutlineRegular");',
                'export const IconChevronDownOutlineRegular = Comp("IconChevronDownOutlineRegular");',
                'export const IconCloseOutlineRegular = Comp("IconCloseOutlineRegular");',
                'export const IconEditOutlineRegular = Comp("IconEditOutlineRegular");',
                'export const IconThinkOutlineRegular = Comp("IconThinkOutlineRegular");',
                'export const IconTrashOutlineRegular = Comp("IconTrashOutlineRegular");',
                'export const MarkdownText = Comp("MarkdownText");',
              ].join('\n'),
              loader: 'js',
            }
          })
        },
      },
    ],
  })
  const nodeOut = bundle.outputFiles.find((f) => f.path.endsWith('AnnotationNode.js'))!
  const indexOut = bundle.outputFiles.find((f) => f.path.endsWith('AnnotationIndex.js'))!
  const edgesOut = bundle.outputFiles.find((f) => f.path.endsWith('EdgesLayer.js'))!
  const { AnnotationNode } = await import(`data:text/javascript;base64,${Buffer.from(nodeOut.text).toString('base64')}`)
  const { AnnotationIndex } = await import(`data:text/javascript;base64,${Buffer.from(indexOut.text).toString('base64')}`)
  const { buildReplyEdges } = await import(`data:text/javascript;base64,${Buffer.from(edgesOut.text).toString('base64')}`)

  const t = makeTranslator({
    you: 'You', model: 'Model', insight: 'Insight', articleAnnotation: 'Article', textHighlight: 'Text highlight',
    regionHighlight: 'Region', summon: 'Summon model', reply: 'Reply', edit: 'Edit', delete: 'Delete',
    inlineAnnotation: 'Inline into {count} reference(s)',
    popOutAnnotation: 'Pop out as standalone card',
    inlinedCountBadge: 'Inlined ×{count}',
    inlineUsagesHint: 'Inlined in {count} places — click to jump to next',
    foldInlineContext: 'Collapse inline context',
    unfoldInlineContext: 'Expand inline context',
    confirmDelete: 'Delete this annotation?',
    confirmDeleteInlined: 'Delete this annotation? It will be removed from {count} citing cards.',
    filterAll: 'All', filterInlined: 'Inlined', filterPendingDeletion: 'Pending deletion', filterCurrentTurn: 'This turn',
    annotationsNav: 'Annotations', annotationsIndex: 'Annotations ({count})',
    annotationSearchPlaceholder: 'Search…', annotationSearchEmpty: 'Empty',
    selectFiltered: 'Select matches', deselectFiltered: 'Deselect matches',
    expandReader: 'Open reader', inPlaceMarksCount: '{count} marks',
    copy: 'Copy', copied: 'Copied', footnotes: 'Footnotes', jumpTo: 'Jump to {target}', inReplyTo: 'Replying to',
    resizeAnnotation: 'Resize', resizeAnnotationWidth: 'Resize W', resizeAnnotationHeight: 'Resize H',
  })

  const presented: Array<[string, string]> = []
  const cycled: Array<[string, string]> = []
  const focused: string[] = []
  const toggled: string[] = []

  const hubAnn = {
    id: 'a1', code: 'A1', author: 'user', revision: 1, pendingDeletion: false, presentation: 'inline',
    text: 'Shared axiom context', replyTo: [], anchor: null,
    createdAt: 1, updatedAt: 1, layout: { x: 0, y: 0, pinned: true },
  }
  const hostAnn = {
    id: 'a2', code: 'A2', author: 'model', revision: 1, pendingDeletion: false,
    text: 'Host commentary body', replyTo: ['a1'], anchor: null,
    createdAt: 2, updatedAt: 2, layout: { x: 400, y: 0, pinned: true },
  }
  const commonProps = {
    x: 0, y: 0, selected: false, focused: false, selecting: false, lineageState: 'normal', turnBadge: null, busy: false,
    material: undefined, replyTargets: [],
    getReplyOptions: () => [],
    onSelectToggle: (id: string) => toggled.push(id),
    onFocus: (id: string) => focused.push(id),
    onJumpToAnnotation: () => {},
    onHover: () => {},
    onStartMove: () => {},
    onStartResize: () => {},
    onResetSize: () => {},
    onStartReply: () => {},
    onPresentAnnotation: async (id: string, p: string) => { presented.push([id, p]) },
    onCycleInlineHost: (id: string, hostId: string) => { cycled.push([id, hostId]) },
    onJumpToAnchor: () => {},
    onExpandMaterial: async () => {},
    onEdit: async () => {},
    onKeep: async () => {},
    onDelete: async () => {},
    onMeasureHeight: () => {},
    t,
  }

  // 1. Standalone card with citingCount > 0 shows Inline button (and zero <Tooltip>); citingCount === 0 hides it
  const citableTree = AnnotationNode({ ...commonProps, annotation: { ...hubAnn, presentation: undefined }, citingCount: 3 })
  const inlineBtns = findElements(citableTree, hasClass('rc-inline-toggle-btn'))
  assert.equal(inlineBtns.length, 1)
  assert.equal(inlineBtns[0].props.title, 'Inline into 3 reference(s)')
  inlineBtns[0].props.onClick()
  assert.deepEqual(presented, [['a1', 'inline']])

  const uncitedTree = AnnotationNode({ ...commonProps, annotation: { ...hubAnn, presentation: undefined }, citingCount: 0 })
  assert.equal(findElements(uncitedTree, hasClass('rc-inline-toggle-btn')).length, 0)

  // 2. Host card renders .rc-inline-contexts above .rc-node-body-wrap with author, usage count, pop-out, focus/select
  const hostTree = AnnotationNode({
    ...commonProps,
    annotation: hostAnn,
    inlinedContexts: [
      {
        annotation: hubAnn,
        material: undefined,
        replyTargets: [],
        hostCount: 3,
        direct: true,
        selected: false,
        focused: false,
        lineageActive: true,
        turnBadge: null,
        pulsed: true,
      },
    ],
  })
  const children = hostTree.props.children.flat(Infinity).filter(Boolean)
  const contextsIdx = children.findIndex((el: any) => el?.type === 'section' && el?.props?.className === 'rc-inline-contexts')
  const bodyIdx = children.findIndex((el: any) => el?.type === 'div' && el?.props?.className === 'rc-node-body-wrap')
  assert.ok(contextsIdx >= 0 && bodyIdx > contextsIdx, '.rc-inline-contexts must render above .rc-node-body-wrap')

  const inlineItemFn = children[contextsIdx].props.children[0]
  const inlineTree = inlineItemFn.type(inlineItemFn.props)
  assert.equal(inlineTree.props['data-author'], 'user')
  assert.equal(inlineTree.props['data-pulsed'], true)
  assert.equal(inlineTree.props['data-lineage-active'], true)
  const countBtn = findElements(inlineTree, hasClass('rc-inline-count-btn'))[0]
  assert.deepEqual(countBtn.props.children, ['×', 3])
  countBtn.props.onClick({ stopPropagation() {} })
  assert.deepEqual(cycled, [['a1', 'a2']])

  const popOutBtn = findElements(inlineTree, hasClass('rc-inline-popout-btn'))[0]
  popOutBtn.props.onClick({ stopPropagation() {} })
  assert.deepEqual(presented, [['a1', 'inline'], ['a1', 'card']])

  inlineTree.props.onClick({ shiftKey: false, target: { closest: () => null }, stopPropagation() {} })
  inlineTree.props.onClick({ shiftKey: true, target: { closest: () => null }, stopPropagation() {} })
  assert.deepEqual(focused, ['a1'])
  assert.deepEqual(toggled, ['a1'])

  // 3. LOD compact renders lightweight chips instead of InlineContextItem
  const lodHostTree = AnnotationNode({
    ...commonProps,
    annotation: hostAnn,
    lodCompact: true,
    inlinedContexts: [
      {
        annotation: hubAnn, material: undefined, replyTargets: [], hostCount: 3, direct: true,
        selected: false, focused: false, lineageActive: false, turnBadge: null, pulsed: false,
      },
    ],
  })
  assert.equal(findElements(lodHostTree, hasClass('rc-inline-lod-row')).length, 1)
  assert.equal(findElements(lodHostTree, hasClass('rc-inline-contexts')).length, 0)

  // 4. EdgesLayer skips edges incident to excluded inlined hubs
  const edges = buildReplyEdges(
    [hubAnn, hostAnn],
    new Map([
      ['a1', { x: 0, y: 0, width: 100, height: 60 }],
      ['a2', { x: 400, y: 0, width: 100, height: 60 }],
    ]),
    null,
    true,
    null,
    new Set(['a1']),
  )
  assert.equal(edges.length, 0)

  // 5. AnnotationIndex shows filterInlined chip, badge, and pop-out button
  const indexPopped: string[] = []
  const indexTree = AnnotationIndex({
    annotations: [hubAnn, hostAnn],
    materialsById: new Map(),
    selectedIds: new Set(),
    focusedId: null,
    turnIds: new Set(),
    inlinedIds: new Set(['a1']),
    inlinedHostCounts: new Map([['a1', 3]]),
    onToggleSelect: () => {},
    onSelectMany: () => {},
    onDeselectMany: () => {},
    onJump: () => {},
    onPopOutInline: (id: string) => indexPopped.push(id),
    onClose: () => {},
    t,
  })
  const chips2 = findElements(indexTree, hasClass('rc-index-chip'))
  assert.ok(chips2.some((c) => c.props.children === 'Inlined'))
  const badges = findElements(indexTree, hasClass('rc-inline-badge'))
  assert.equal(badges.length, 1)
  assert.equal(badges[0].props.children, 'Inlined ×3')
  const indexPopBtn = findElements(indexTree, hasClass('rc-index-popout-btn'))[0]
  indexPopBtn.props.onClick({ stopPropagation() {} })
  assert.deepEqual(indexPopped, ['a1'])
})

test('canvas stylesheet refreshes stale content in place and removes on plugin teardown', async () => {
  const styleBundle = buildSync({
    entryPoints: [resolve(import.meta.dirname, '../src/client/canvas/canvas-style.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
  })
  const { STYLE_ATTR, canvasStyles, ensureCanvasStyles, removeCanvasStyles } = await import(
    `data:text/javascript;base64,${Buffer.from(styleBundle.outputFiles[0].text).toString('base64')}`,
  )

  assert.equal(STYLE_ATTR, 'data-dsh-resonance-styles')

  const createFakeDoc = () => {
    const elements: Array<{
      tagName: string
      attrs: Map<string, string>
      textContent: string | null
      textWrites: number
      setAttribute(name: string, value: string): void
      remove(): void
    }> = []
    return {
      elements,
      head: {
        appendChild(el: (typeof elements)[number]) {
          elements.push(el)
          return el
        },
      },
      createElement(tagName: string) {
        let text: string | null = ''
        const el = {
          tagName,
          attrs: new Map<string, string>(),
          textWrites: 0,
          get textContent() { return text },
          set textContent(value: string | null) {
            text = value
            el.textWrites++
          },
          setAttribute(name: string, value: string) {
            el.attrs.set(name, value)
          },
          remove() {
            const idx = elements.indexOf(el)
            if (idx >= 0) elements.splice(idx, 1)
          },
        }
        return el
      },
      querySelector(selector: string) {
        if (selector === `style[${STYLE_ATTR}]`) {
          return elements.find((el) => el.tagName === 'style' && el.attrs.has(STYLE_ATTR)) ?? null
        }
        return null
      },
    }
  }

  // (a) ensureCanvasStyles injects once and refreshes stale CSS in place without duplicates
  const doc = createFakeDoc()
  ensureCanvasStyles(doc as unknown as Document)
  assert.equal(doc.elements.length, 1)
  const injected = doc.elements[0]
  assert.equal(injected.attrs.get(STYLE_ATTR), '1')
  assert.equal(injected.textContent, canvasStyles)
  assert.equal(injected.textWrites, 1)

  // Calling again when content already matches avoids unnecessary rewrite and duplicates
  ensureCanvasStyles(doc as unknown as Document)
  assert.equal(doc.elements.length, 1)
  assert.equal(injected.textWrites, 1)

  // Stale stylesheet content is updated in place without appending a second <style>
  injected.textContent = '/* stale resonance styles */'
  assert.equal(injected.textWrites, 2)
  ensureCanvasStyles(doc as unknown as Document)
  assert.equal(doc.elements.length, 1)
  assert.equal(doc.elements[0], injected)
  assert.equal(injected.textContent, canvasStyles)
  assert.equal(injected.textWrites, 3)

  // (b) removeCanvasStyles removes the injected element and is safe when absent or null
  removeCanvasStyles(doc as unknown as Document)
  assert.equal(doc.elements.length, 0)
  removeCanvasStyles(doc as unknown as Document)
  assert.equal(doc.elements.length, 0)
  removeCanvasStyles(null)

  // Plugin ctx.effect teardown removes the injected stylesheet from document.head
  const pluginDoc = createFakeDoc()
  const prevDocument = (globalThis as { document?: unknown }).document
  ;(globalThis as { document?: unknown }).document = pluginDoc
  try {
    ensureCanvasStyles()
    assert.equal(pluginDoc.elements.length, 1)

    const effects: Array<Promise<unknown> | unknown> = []
    const teardownCtx = {
      effect(fn: () => unknown) {
        effects.push(fn())
      },
      locale: {
        register() { return () => {} },
        bind() { return (key: string) => key },
      },
      remote: { $mount() { return async () => {} } },
      slots: { inject() { return () => {} }, register() { return () => {} } },
    }
    plugin.apply(teardownCtx)
    const disposers = await Promise.all(effects)
    assert.equal(pluginDoc.elements.length, 1)
    for (const dispose of disposers.reverse()) {
      if (typeof dispose === 'function') await dispose()
    }
    assert.equal(pluginDoc.elements.length, 0)
  } finally {
    if (prevDocument === undefined) delete (globalThis as { document?: unknown }).document
    else (globalThis as { document?: unknown }).document = prevDocument
  }
})

test('AnnotationNode version stepper, error formatting, wheel KaTeX selectors, and ReaderFrame KaTeX serialization', async () => {
  const bundle = await build({
    entryPoints: [
      resolve(import.meta.dirname, '../src/client/canvas/AnnotationNode.tsx'),
      resolve(import.meta.dirname, '../src/client/canvas/ReaderFrame.tsx'),
      resolve(import.meta.dirname, '../src/client/format.ts'),
      resolve(import.meta.dirname, '../src/client/labels.ts'),
    ],
    outdir: 'out',
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    plugins: [
      {
        name: 'stub-ui-version-katex',
        setup(b) {
          b.onResolve({ filter: /^(react(\/jsx-runtime)?|@deepseek-ai\/dsh-client-ui-primitives)$/ }, (args) => ({
            path: args.path,
            namespace: 'stub-ui-version-katex',
          }))
          b.onLoad({ filter: /.*/, namespace: 'stub-ui-version-katex' }, (args) => {
            if (args.path === 'react') {
              return {
                contents: [
                  'export const createContext = (v) => ({ Provider: "Provider", _currentValue: v });',
                  'export const memo = (fn) => fn;',
                  'export const useState = (init) => [typeof init === "function" ? init() : init, () => {}];',
                  'export const useRef = (init) => ({ current: init });',
                  'export const useMemo = (fn) => fn();',
                  'export const useCallback = (fn) => fn;',
                  'export const useContext = (ctx) => ctx._currentValue;',
                  'export const useEffect = () => {};',
                  'export const useId = () => "id";',
                  'export const useLayoutEffect = () => {};',
                ].join('\n'),
                loader: 'js',
              }
            }
            if (args.path === 'react/jsx-runtime') {
              return {
                contents: 'export const jsx = (type, props, key) => ({ type, props, key }); export const jsxs = jsx; export const Fragment = "Fragment";',
                loader: 'js',
              }
            }
            return {
              contents: [
                'const Comp = (name) => Object.assign((props) => ({ type: name, props }), { displayName: name });',
                'export const Button = Comp("Button");',
                'export const FileTypeIcon = Comp("FileTypeIcon");',
                'export const fileSizeText = (b) => `${b} B`;',
                'export const IconBranchOutlineRegular = Comp("IconBranchOutlineRegular");',
                'export const IconCheckOutlineRegular = Comp("IconCheckOutlineRegular");',
                'export const IconChevronDownOutlineRegular = Comp("IconChevronDownOutlineRegular");',
                'export const IconChevronUpOutlineRegular = Comp("IconChevronUpOutlineRegular");',
                'export const IconCloseOutlineRegular = Comp("IconCloseOutlineRegular");',
                'export const IconDownloadOutlineRegular = Comp("IconDownloadOutlineRegular");',
                'export const IconDragHandleOutlineRegular = Comp("IconDragHandleOutlineRegular");',
                'export const IconEditOutlineRegular = Comp("IconEditOutlineRegular");',
                'export const IconThinkOutlineRegular = Comp("IconThinkOutlineRegular");',
                'export const IconTrashOutlineRegular = Comp("IconTrashOutlineRegular");',
                'export const ImageLightbox = Comp("ImageLightbox");',
                'export const MarkdownText = Comp("MarkdownText");',
                'export const Tooltip = Comp("Tooltip");',
              ].join('\n'),
              loader: 'js',
            }
          })
        },
      },
    ],
  })
  const nodeOut = bundle.outputFiles.find((f) => f.path.endsWith('AnnotationNode.js'))!
  const readerOut = bundle.outputFiles.find((f) => f.path.endsWith('ReaderFrame.js'))!
  const formatOut = bundle.outputFiles.find((f) => f.path.endsWith('format.js'))!
  const labelsOut = bundle.outputFiles.find((f) => f.path.endsWith('labels.js'))!
  const { AnnotationNode } = await import(`data:text/javascript;base64,${Buffer.from(nodeOut.text).toString('base64')}`)
  const { collectRenderedMarkdownSegments } = await import(`data:text/javascript;base64,${Buffer.from(readerOut.text).toString('base64')}`)
  const { formatErrorCode } = await import(`data:text/javascript;base64,${Buffer.from(formatOut.text).toString('base64')}`)
  const { LABELS } = await import(`data:text/javascript;base64,${Buffer.from(labelsOut.text).toString('base64')}`)

  const tEn = makeTranslator(LABELS.en)
  const tZh = makeTranslator(LABELS.zh)
  assert.equal(formatErrorCode('annotation-version-not-found', undefined, tEn), 'This annotation version does not exist.')
  assert.equal(formatErrorCode('annotation-version-not-found', undefined, tZh), '该批注版本不存在。')

  const selectedCalls: Array<[string, number, number]> = []
  const baseProps = {
    x: 0, y: 0, selected: false, focused: false, selecting: false, lineageState: 'normal', turnBadge: null, busy: false,
    material: undefined, replyTargets: [],
    getReplyOptions: () => [],
    onSelectToggle: () => {},
    onFocus: () => {},
    onJumpToAnnotation: () => {},
    onHover: () => {},
    onStartMove: () => {},
    onStartResize: () => {},
    onResetSize: () => {},
    onStartReply: () => {},
    onJumpToAnchor: () => {},
    onExpandMaterial: async () => {},
    onEdit: async () => {},
    onSelectVersion: async (id: string, revision: number, version: number) => { selectedCalls.push([id, revision, version]) },
    onKeep: async () => {},
    onDelete: async () => {},
    onMeasureHeight: () => {},
    t: tEn,
  }

  // Single-version annotation hides version stepper
  const singleAnn = {
    id: 'a1', code: 'A1', author: 'user', revision: 1, activeVersion: 1, pendingDeletion: false,
    text: 'Only v1', replyTo: [], anchor: null, createdAt: 1, updatedAt: 1,
    versions: [{ version: 1, author: 'user', text: 'Only v1', replyTo: [], anchor: null, createdAt: 1 }],
    layout: { x: 0, y: 0, pinned: true },
  }
  const singleTree = AnnotationNode({ ...baseProps, annotation: singleAnn })
  assert.equal(findElements(singleTree, hasClass('rc-version-stepper')).length, 0)

  // Multi-version annotation renders stepper with boundary disable states and callback
  const multiVersions = [
    { version: 1, author: 'user', text: 'v1 note', replyTo: [], anchor: null, createdAt: 1 },
    { version: 2, author: 'model', text: '$$E = mc^2$$', replyTo: [], anchor: null, createdAt: 2, turn: 1 },
    { version: 3, author: 'model', text: '$$E^2 = p^2 c^2 + m^2 c^4$$', replyTo: [], anchor: null, createdAt: 3, turn: 2 },
  ]
  const v2Ann = {
    ...singleAnn,
    author: 'model', revision: 3, activeVersion: 2, text: multiVersions[1]!.text, versions: multiVersions,
  }
  const v2Tree = AnnotationNode({ ...baseProps, annotation: v2Ann })
  assert.equal(findElements(v2Tree, hasClass('rc-version-stepper')).length, 1)
  assert.equal(findElements(v2Tree, hasClass('rc-version-label'))[0].props.children, 'v2/3')
  const v2Btns = findElements(v2Tree, hasClass('rc-version-step-btn'))
  assert.equal(v2Btns.length, 2)
  assert.equal(v2Btns[0].props.disabled, false)
  assert.equal(v2Btns[1].props.disabled, false)
  v2Btns[0].props.onClick({ stopPropagation() {} })
  v2Btns[1].props.onClick({ stopPropagation() {} })
  assert.deepEqual(selectedCalls, [['a1', 3, 1], ['a1', 3, 3]])

  // At v1, previous is disabled; at v3, next is disabled
  const v1Btns = findElements(
    AnnotationNode({ ...baseProps, annotation: { ...v2Ann, activeVersion: 1, text: multiVersions[0]!.text } }),
    hasClass('rc-version-step-btn'),
  )
  assert.equal(v1Btns[0].props.disabled, true)
  assert.equal(v1Btns[1].props.disabled, false)
  const v3Btns = findElements(
    AnnotationNode({ ...baseProps, annotation: { ...v2Ann, activeVersion: 3, text: multiVersions[2]!.text } }),
    hasClass('rc-version-step-btn'),
  )
  assert.equal(v3Btns[0].props.disabled, false)
  assert.equal(v3Btns[1].props.disabled, true)

  // InlineContextItem also renders version stepper when an inlined annotation has 2+ versions
  const hostTree = AnnotationNode({
    ...baseProps,
    annotation: { ...singleAnn, id: 'a2', code: 'A2', replyTo: ['a1'] },
    inlinedContexts: [{
      annotation: v2Ann,
      material: undefined,
      replyTargets: [],
      hostCount: 1,
      direct: true,
      selected: false,
      focused: false,
      lineageActive: false,
      turnBadge: null,
      pulsed: false,
    }],
  })
  const inlineSections = findElements(hostTree, hasClass('rc-inline-contexts'))
  assert.equal(inlineSections.length, 1)
  const inlineItemEl = inlineSections[0].props.children[0]
  const inlineTree = inlineItemEl.type(inlineItemEl.props)
  assert.equal(findElements(inlineTree, hasClass('rc-version-stepper')).length, 1)
  assert.equal(findElements(inlineTree, hasClass('rc-version-label'))[0].props.children, 'v2/3')

  // Verify ResonanceCanvas wheel KaTeX pass-through and lossless selectVersion undo
  const canvasSrc = readFileSync(resolve(import.meta.dirname, '../src/client/canvas/ResonanceCanvas.tsx'), 'utf8')
  assert.ok(canvasSrc.includes('.katex-display'), 'Wheel handler must exempt .katex-display horizontal scrolling')
  assert.ok(canvasSrc.includes(':has(.katex)'), 'Wheel handler must exempt wide inline KaTeX blocks')
  assert.equal(canvasSrc.includes("kind: 'editAnnotation'"), false, 'Undo stack must use selectVersion instead of destructive edit')

  // Verify ReaderFrame collectRenderedMarkdownSegments serializes KaTeX from TeX annotations and skips .katex-html
  const textNode = (data: string) => ({ nodeType: 3, data })
  const elemNode = (
    nodeName: string,
    classes: string[],
    childNodes: any[],
    attrs: Record<string, string> = {},
    textContent?: string,
  ) => ({
    nodeType: 1,
    nodeName,
    textContent: textContent ?? null,
    childNodes,
    classList: { contains: (c: string) => classes.includes(c) },
    getAttribute: (name: string) => attrs[name] ?? null,
  })
  const inlineKatex = elemNode('SPAN', ['katex'], [
    elemNode('SPAN', ['katex-mathml'], [
      elemNode('MATH', [], [
        elemNode('MROW', [], [textNode('E=mc2')]),
        elemNode('ANNOTATION', [], [], { encoding: 'application/x-tex' }, 'E = mc^2'),
      ]),
    ]),
    elemNode('SPAN', ['katex-html'], [textNode('E=mc2')]),
  ])
  const displayKatex = elemNode('SPAN', ['katex-display'], [
    elemNode('SPAN', ['katex'], [
      elemNode('SPAN', ['katex-mathml'], [
        elemNode('ANNOTATION', [], [], { encoding: 'application/x-tex' }, '\\int_0^1 x\\,dx'),
      ]),
      elemNode('SPAN', ['katex-html'], [textNode('∫01xdx')]),
    ]),
  ])
  const mockRoot = elemNode('DIV', [], [
    elemNode('P', [], [textNode('Since '), inlineKatex, textNode(' holds:')]),
    displayKatex,
  ])
  const projected = collectRenderedMarkdownSegments(mockRoot)
  assert.equal(projected.full, 'Since $E = mc^2$ holds:$$\\int_0^1 x\\,dx$$')
  assert.equal(projected.segments.length, 4)
  assert.equal(projected.segments[1].kind, 'element')
  assert.equal(projected.segments[1].element, inlineKatex)
  assert.equal(projected.segments[3].kind, 'element')
  assert.equal(projected.segments[3].element, displayKatex)
})
