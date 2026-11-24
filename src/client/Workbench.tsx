import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { FormEvent, RefObject } from 'react'
import { BYTE_LIMIT, MAX_FILES, MAX_TEXT } from '../lib/contract.js'
import type {
  Anchor, Annotation, AnnotationInput, MaterialSummary, Mutation, RunState, WorkbenchApi, WorkbenchSnapshot,
} from '../lib/contract.js'
import { Reader, type ReaderKey } from './Reader.js'
import type { WorkbenchKey } from './labels.js'
import { workbenchStyle } from './workbench-style.js'

type Translate = (key: WorkbenchKey, vars?: Record<string, string | number>) => string
export interface WorkbenchProps {
  api: WorkbenchApi
  standalone?: { title: string; close(): void }
  t: Translate
}

type Failure = { message: WorkbenchKey; detail?: string }
type Connection =
  | { kind: 'loading'; snapshot: WorkbenchSnapshot | null }
  | { kind: 'live'; snapshot: WorkbenchSnapshot }
  | { kind: 'error'; snapshot: WorkbenchSnapshot | null; failure: Failure }

function failureOf(message: WorkbenchKey, error: unknown): Failure {
  return { message, detail: error instanceof Error ? error.message : undefined }
}

function ErrorNotice({ failure, t }: { failure: Failure; t: Translate }) {
  return <p className="resonance-error" role="alert">
    {t(failure.message)}{failure.detail && <span>{failure.detail}</span>}
  </p>
}

function useWorkbenchWatch(api: WorkbenchApi) {
  const [connection, setConnection] = useState<Connection>({ kind: 'loading', snapshot: null })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const disconnect = (failure: Failure) => {
      if (!signal.aborted) setConnection(({ snapshot }) => ({ kind: 'error', snapshot, failure }))
    }

    setConnection(({ snapshot }) => ({ kind: 'loading', snapshot }))
    void (async () => {
      try {
        for await (const snapshot of api.watch(signal)) {
          if (signal.aborted) return
          setConnection({ kind: 'live', snapshot })
        }
        disconnect({ message: 'watchError' })
      } catch (error) {
        disconnect(failureOf('watchError', error))
      }
    })()
    return () => controller.abort()
  }, [api, attempt])

  return { connection, retry: () => setAttempt((current) => current + 1) }
}

const RUN_LABELS = {
  running: 'runRunning',
  completed: 'runCompleted',
  stopped: 'runStopped',
  failed: 'runFailed',
} satisfies Record<Exclude<RunState['kind'], 'idle'>, WorkbenchKey>

type RunCommand = { kind: 'summon' | 'stop'; previousId: string | null }

function runAcknowledged(command: RunCommand, run: RunState): boolean {
  if (command.kind === 'summon') return run.kind !== 'idle' && run.id !== command.previousId
  return run.kind !== 'running' || run.id !== command.previousId
}

function RunControls({ api, ready, run, selected, t }: {
  api: WorkbenchApi
  ready: boolean
  run: RunState
  selected: readonly string[]
  t: Translate
}) {
  const commandRef = useRef<RunCommand | null>(null)
  const [command, setCommand] = useState<RunCommand | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const waiting = command !== null && !runAcknowledged(command, run)
  const running = run.kind === 'running'
  const status = waiting ? t(command.kind === 'summon' ? 'runStarting' : 'runStopping')
    : run.kind === 'idle' ? (ready && selected.length === 0 ? t('selectToSummon') : null) : t(RUN_LABELS[run.kind])

  useEffect(() => {
    if (command && (!ready || !waiting) && commandRef.current === command) {
      commandRef.current = null
      setCommand(null)
    }
  }, [command, ready, waiting])

  async function controlRun() {
    const active = commandRef.current
    if (!ready || (active && !runAcknowledged(active, run)) || (!running && selected.length === 0)) return
    const request: RunCommand = {
      kind: running ? 'stop' : 'summon',
      previousId: run.kind === 'idle' ? null : run.id,
    }
    commandRef.current = request
    setCommand(request)
    setFailure(null)
    try {
      if (request.kind === 'stop') await api.stop()
      else await api.summon(selected)
    } catch (error) {
      if (commandRef.current !== request) return
      commandRef.current = null
      setCommand(null)
      setFailure(failureOf(request.kind === 'stop' ? 'stopError' : 'summonError', error))
    }
  }

  return <div className="resonance-run">
    <div className="resonance-actions">
      {selected.length > 0 && <span className="resonance-muted">{t('selectedCount', { count: selected.length })}</span>}
      <button className="resonance-button" data-primary={!running} type="button" onClick={() => void controlRun()}
        disabled={!ready || waiting || (!running && selected.length === 0)}>
        {t(running ? 'stop' : 'summon')}
      </button>
    </div>
    <div className="resonance-run-status" data-status={waiting ? 'running' : run.kind} role="status">
      {status && <span>{status}</span>}
      {!waiting && run.kind === 'failed' && run.message && <span>{run.message}</span>}
    </div>
    {failure && <ErrorNotice failure={failure} t={t} />}
  </div>
}

function newSubmissionId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()

  // Non-secure Web origins can still draw random bytes for a version 4 UUID.
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function MaterialForm({ id, open, ready, api, t, onSaved }: {
  id: string
  open: boolean
  ready: boolean
  api: WorkbenchApi
  t: Translate
  onSaved(): void
}) {
  const input = useRef<HTMLInputElement>(null)
  const submissionId = useRef<string | null>(null)
  const savingRef = useRef(false)
  const [text, setText] = useState('')
  const [files, setFiles] = useState<readonly File[]>([])
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const tooLarge = files.find((file) => file.size > BYTE_LIMIT)
  const tooMany = files.length > MAX_FILES
  const tooLong = text.length > MAX_TEXT
  const canSave = ready && !saving && !tooLarge && !tooMany && !tooLong && (text.trim().length > 0 || files.length > 0)

  function updateDraft() {
    submissionId.current = null
    setSaved(false)
    setFailure(null)
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSave || savingRef.current) return
    savingRef.current = true
    setSaving(true)
    setFailure(null)
    try {
      // Retry the same payload with the same ID, including after a lost response.
      submissionId.current ??= newSubmissionId()
      await api.save(submissionId.current, text, files)
      submissionId.current = null
      setText('')
      setFiles([])
      setSaved(true)
      onSaved()
    } catch (error) {
      setFailure(failureOf('saveMaterialsError', error))
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  return <>
    <form className="resonance-form" id={id} hidden={!open} onSubmit={(event) => void save(event)}>
      <label>
        <span>{t('rawText')}</span>
        <textarea className="resonance-textarea" rows={3} value={text} disabled={saving} aria-invalid={tooLong}
          onChange={(event) => {
            updateDraft()
            setText(event.currentTarget.value)
          }} />
      </label>
      <input type="file" multiple hidden ref={input} disabled={saving} onChange={(event) => {
        const chosen = Array.from(event.currentTarget.files ?? [])
        event.currentTarget.value = ''
        if (chosen.length) {
          updateDraft()
          setFiles((previous) => [...previous, ...chosen])
        }
      }} />
      {files.length > 0 && <ul className="resonance-file-draft">
        {files.map((file, index) => <li key={`${index}-${file.name}`}>
          <span>{file.name}</span>
          <button className="resonance-button resonance-icon-button" type="button" disabled={saving}
            aria-label={t('removeFile', { name: file.name })} title={t('removeFile', { name: file.name })}
            onClick={() => { updateDraft(); setFiles((previous) => previous.filter((_, i) => i !== index)) }}>×</button>
        </li>)}
      </ul>}
      {tooLong && <p className="resonance-error" role="alert">{t('textTooLong', { limit: MAX_TEXT })}</p>}
      {tooLarge && <p className="resonance-error" role="alert">
        {t('fileTooLarge', { name: tooLarge.name, limit: BYTE_LIMIT / (1024 * 1024) })}
      </p>}
      {tooMany && <p className="resonance-error" role="alert">{t('tooManyFiles', { limit: MAX_FILES })}</p>}
      {failure && <ErrorNotice failure={failure} t={t} />}
      <div className="resonance-actions resonance-spread">
        <button className="resonance-button" type="button" disabled={saving} onClick={() => input.current?.click()}>
          {t('attachFiles')}
        </button>
        <button className="resonance-button" data-primary type="submit" disabled={!canSave}>
          {t(saving ? 'savingMaterials' : 'saveMaterials')}
        </button>
      </div>
    </form>
    <div className="resonance-muted resonance-save-status" role="status">{saved && t('materialsSaved')}</div>
  </>
}

function annotationKind(anchor: Anchor | null, t: Translate): string {
  switch (anchor?.kind) {
    case 'article': return t('articleAnnotation')
    case 'text':
    case 'pdf-text': return t('textHighlight')
    case 'region': return t('regionHighlight')
    default: return t('insight')
  }
}

function annotationQuote(anchor: Anchor | null): string | null {
  return anchor?.kind === 'text' || anchor?.kind === 'pdf-text' ? anchor.quote : null
}

function annotationPreview(annotation: Annotation, materials: ReadonlyMap<string, MaterialSummary>, t: Translate): string {
  const { anchor } = annotation
  const documentName = anchor && materials.get(anchor.materialId)?.name
  const subject = (anchor?.kind === 'article' && documentName) || annotation.text.trim() || annotationQuote(anchor)
    || documentName || annotationKind(anchor, t)
  const summary = subject.replace(/\s+/g, ' ').trim()
  return summary.length > 88 ? `${summary.slice(0, 87)}…` : summary
}

type EditorRequest =
  | { kind: 'add'; anchor: Anchor | null; replyTo: readonly string[] }
  | { kind: 'edit'; annotation: Annotation }

function AnnotationEditor({ request, annotations, preview, input, ready, busy, write, close, t }: {
  request: EditorRequest
  annotations: ReadonlyMap<string, Annotation>
  preview(annotation: Annotation): string
  input: RefObject<HTMLTextAreaElement | null>
  ready: boolean
  busy: boolean
  write(operation: Mutation, done?: () => void): void
  close(): void
  t: Translate
}) {
  const [base, setBase] = useState(request.kind === 'edit' ? request.annotation : null)
  const [text, setText] = useState(base?.text ?? '')
  const [replyTo, setReplyTo] = useState<readonly string[]>(request.kind === 'edit' ? request.annotation.replyTo : request.replyTo)
  const anchor = request.kind === 'add' ? request.anchor : base?.anchor ?? null
  const latest = base && annotations.get(base.id)
  const conflict = Boolean(latest && latest.revision !== base?.revision)
  const options = [...annotations.keys()].filter((id) => id !== base?.id)
  const missing = replyTo.filter((id) => !annotations.has(id))
  const tooLong = text.length > MAX_TEXT
  const valid = ready && !busy && !tooLong && missing.length === 0
    && (anchor !== null || text.trim().length > 0) && (!base || (latest && !conflict))
  const quote = annotationQuote(anchor)
  const heading = useId()

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!valid) return
    const annotation: AnnotationInput = { text, replyTo, anchor }
    if (base) write({ kind: 'edit', id: base.id, revision: base.revision, annotation }, close)
    else write({ kind: 'add', annotation }, close)
  }

  return <form className="resonance-form" aria-labelledby={heading} onSubmit={submit}>
    <h3 id={heading}>{t(base ? 'editAnnotation' : anchor ? 'newHighlight' : 'newInsight')}</h3>
    {quote && <blockquote className="resonance-quote">{quote}</blockquote>}
    <label><span>{t(anchor ? 'optionalComment' : 'annotationText')}</span>
      <textarea className="resonance-textarea" ref={input} autoFocus rows={3} value={text} disabled={busy} aria-invalid={tooLong}
        onChange={(event) => setText(event.currentTarget.value)} />
    </label>
    {tooLong && <p className="resonance-error" role="alert">{t('textTooLong', { limit: MAX_TEXT })}</p>}
    {missing.length > 0 && <p className="resonance-error" role="alert">{t('removeDeletedReplies')}</p>}
    {(options.length > 0 || missing.length > 0) && <details className="resonance-relations" open={missing.length > 0 || undefined}>
      <summary>{t('replyCount', { count: replyTo.length })}</summary>
      <ul>
        {[...options, ...missing].map((id) => {
          const target = annotations.get(id)
          return <li key={id}><label>
            <input type="checkbox" checked={replyTo.includes(id)} disabled={busy}
              onChange={(event) => setReplyTo(event.currentTarget.checked ? [...replyTo, id] : replyTo.filter((item) => item !== id))} />
            <span>{target ? preview(target) : t('deletedAnnotation')}</span>
          </label></li>
        })}
      </ul>
    </details>}
    {base && !latest && <p className="resonance-error" role="alert">{t('deletedAnnotation')}</p>}
    {latest && conflict && <div className="resonance-conflict">
      <p role="status">{t('editConflict')}</p>
      <button className="resonance-button" type="button" disabled={busy} onClick={() => {
        setBase(latest)
        setText(latest.text)
        setReplyTo(latest.replyTo)
      }}>{t('loadCurrent')}</button>
    </div>}
    <div className="resonance-actions">
      <button className="resonance-button" data-primary type="submit" disabled={!valid}>{t('saveAnnotation')}</button>
      <button className="resonance-button" type="button" disabled={busy} onClick={close}>{t('cancel')}</button>
    </div>
  </form>
}

type ReadingTarget = {
  materialId: string
  showOriginal: boolean
  reveal?: { annotationId?: string }
}

type WriteState =
  | { kind: 'idle' }
  | { kind: 'writing' }
  | { kind: 'error'; operation: Mutation; failure: Failure }

const NO_MATERIALS: readonly MaterialSummary[] = []
const NO_ANNOTATIONS: readonly Annotation[] = []
const IDLE_RUN: RunState = { kind: 'idle' }

export function Workbench({ api, standalone, t }: WorkbenchProps) {
  const { connection, retry } = useWorkbenchWatch(api)
  const snapshot = connection.snapshot
  const ready = connection.kind === 'live'
  const materials = snapshot?.materials ?? NO_MATERIALS
  const annotations = snapshot?.annotations ?? NO_ANNOTATIONS
  const materialsById = useMemo(() => new Map(materials.map((material) => [material.id, material])), [materials])
  const annotationsById = useMemo(() => new Map(annotations.map((annotation) => [annotation.id, annotation])), [annotations])
  const [selection, setSelection] = useState<ReadonlySet<string>>(() => new Set())
  const selected = [...selection].filter((id) => annotationsById.has(id))
  const [reading, setReading] = useState<ReadingTarget | null>(null)
  const [appliedReveal, setAppliedReveal] = useState<ReadingTarget | null>(null)
  const material = (reading && materialsById.get(reading.materialId))
    || materials.find((item) => item.presentation === 'expanded') || materials[0]
  const showOriginal = material && (material.presentation === 'expanded' || (reading?.materialId === material.id && reading.showOriginal))
  const articleAnnotationId = material?.articleAnnotationId
  const [materialsOpen, setMaterialsOpen] = useState<boolean | null>(null)
  const showMaterialsForm = materialsOpen ?? (!materials.length && !annotations.length)
  const [excerpt, setExcerpt] = useState<{ materialId: string; text: string; originalText: string } | null>(null)
  const [editor, setEditor] = useState<EditorRequest | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [writeState, setWriteState] = useState<WriteState>({ kind: 'idle' })
  const writingRef = useRef(false)
  const writing = writeState.kind === 'writing'
  const writeError = writeState.kind === 'error' ? writeState : null
  const composerToggle = useRef<HTMLButtonElement>(null)
  const readerHeading = useRef<HTMLHeadingElement>(null)
  const editorInput = useRef<HTMLTextAreaElement>(null)
  const editorTrigger = useRef<HTMLElement | null>(null)
  const cardRefs = useRef(new Map<string, HTMLElement>())
  const formId = useId()
  const materialsHeading = useId()
  const annotationsHeading = useId()

  useEffect(() => {
    if (!reading?.reveal) return
    readerHeading.current?.focus({ preventScroll: true })
    readerHeading.current?.scrollIntoView({ block: 'nearest' })
    // A fresh reveal can target the same annotation after the reader's page changed.
    setAppliedReveal(reading)
  }, [reading])

  useEffect(() => {
    if (editor === null) {
      editorTrigger.current?.focus()
      editorTrigger.current = null
    }
  }, [editor])

  function write(operation: Mutation, done?: () => void) {
    if (!ready || writingRef.current) return
    writingRef.current = true
    setWriteState({ kind: 'writing' })
    void (async () => {
      try {
        await api.mutate(operation)
        setWriteState({ kind: 'idle' })
        done?.()
      } catch (error) {
        setWriteState({ kind: 'error', operation, failure: failureOf(operation.kind === 'present' ? 'presentError' : 'annotationError', error) })
      } finally {
        writingRef.current = false
      }
    })()
  }

  function jumpToAnnotation(id: string) {
    const card = cardRefs.current.get(id)
    card?.focus({ preventScroll: true })
    card?.scrollIntoView({ block: 'nearest' })
  }

  function jumpToSection(id: string) {
    const heading = document.getElementById(id)
    heading?.focus({ preventScroll: true })
    heading?.scrollIntoView({ block: 'center' })
  }

  function revealOriginal(materialId: string, annotationId?: string) {
    setReading({ materialId, showOriginal: true, reveal: { annotationId } })
  }

  function beginEditor(request: EditorRequest) {
    if (editor) {
      editorInput.current?.focus()
      return
    }
    if (writeState.kind === 'error' && writeState.operation.kind !== 'present') setWriteState({ kind: 'idle' })
    editorTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setEditor(request)
  }

  function closeEditor() {
    setEditor(null)
    setWriteState((current) => current.kind === 'error' && current.operation.kind !== 'present' ? { kind: 'idle' } : current)
  }

  function preview(annotation: Annotation) {
    return annotationPreview(annotation, materialsById, t)
  }

  const readerTranslation: (key: ReaderKey) => string = t

  // dsh-client-ui-conversation 0.2.2-rc.5, ConversationRoot.module.css:
  // this opt-in lets a view scroll independently of the resident composer.
  return <section className="dsh-resonance-workbench" aria-label={t('summary')}
    data-conversation-composer-overlay={standalone ? undefined : ''}>
    <style>{workbenchStyle}</style>
    <header className="resonance-toolbar">
      <div className="resonance-inner resonance-toolbar-row">
        {standalone && <>
          <button className="resonance-button" type="button" onClick={standalone.close}>{t('returnToSession')}</button>
          <h1 title={standalone.title}>{standalone.title}</h1>
        </>}
        <RunControls api={api} ready={ready} run={snapshot?.run ?? IDLE_RUN} selected={selected} t={t} />
        {snapshot && <nav className="resonance-section-links" aria-label={t('summary')}>
          <button className="resonance-link" type="button" onClick={() => jumpToSection(materialsHeading)}>{t('materials')}</button>
          <button className="resonance-link" type="button" onClick={() => jumpToSection(annotationsHeading)}>{t('annotations')}</button>
        </nav>}
      </div>
    </header>
    {connection.kind !== 'live' && <div className="resonance-inner resonance-connection">
      {connection.kind === 'loading' ? <p className="resonance-muted" role="status">{t('loading')}</p> : <>
        <ErrorNotice failure={connection.failure} t={t} />
        <button className="resonance-button" type="button" onClick={retry}>{t('retry')}</button>
      </>}
    </div>}
    {snapshot && <div className="resonance-inner resonance-columns">
      <section className="resonance-materials" aria-labelledby={materialsHeading}>
        <div className="resonance-section-heading">
          <h2 id={materialsHeading} tabIndex={-1}>{t('materials')}</h2>
          <button className="resonance-button" type="button" aria-expanded={showMaterialsForm} aria-controls={formId}
            ref={composerToggle} onClick={() => setMaterialsOpen(!showMaterialsForm)}>{t('addMaterials')}</button>
        </div>
        <MaterialForm id={formId} api={api} t={t} open={showMaterialsForm} ready={ready} onSaved={() => {
          setMaterialsOpen(false)
          composerToggle.current?.focus()
        }} />
        {materials.length > 0 && <ul className="resonance-library">
          {materials.map((item) => <li key={item.id}>
            <button className="resonance-button resonance-material-item" type="button" aria-pressed={item.id === material?.id}
              title={item.name} onClick={() => setReading({ materialId: item.id, showOriginal: item.presentation === 'expanded' })}>
              {item.name}
            </button>
          </li>)}
        </ul>}
        {!material && !showMaterialsForm && <p className="resonance-muted">{t('materialsEmpty')}</p>}
        {material && <section className="resonance-reading" aria-label={material.name}>
          <div className="resonance-section-heading">
            <h3 tabIndex={-1} ref={readerHeading}>{material.name}</h3>
            {material.presentation === 'expanded' && excerpt?.materialId !== material.id && <button className="resonance-button"
              type="button" disabled={!ready || writing} onClick={() => {
                const text = (articleAnnotationId && annotationsById.get(articleAnnotationId)?.text) || ''
                setExcerpt({ materialId: material.id, text, originalText: text })
              }}>
              {t('useAsAnnotation')}
            </button>}
          </div>
          {writeError?.operation.kind === 'present' && writeError.operation.materialId === material.id &&
            <ErrorNotice failure={writeError.failure} t={t} />}
          {material.presentation === 'expanded' && excerpt?.materialId === material.id &&
            <form className="resonance-form" onSubmit={(event) => {
              event.preventDefault()
              if (excerpt.text.length > MAX_TEXT) return
              const operation: Mutation = { kind: 'present', materialId: material.id, presentation: 'annotation',
                ...(excerpt.text !== excerpt.originalText && { excerpt: excerpt.text }),
              }
              write(operation, () => {
                setExcerpt(null)
                setReading((current) => current === reading ? { materialId: material.id, showOriginal: false } : current)
              })
            }}>
              <label><span>{t('excerptOptional')}</span>
                <textarea className="resonance-textarea" rows={2} value={excerpt.text} disabled={writing} autoFocus
                  aria-invalid={excerpt.text.length > MAX_TEXT}
                  onChange={(event) => setExcerpt({ ...excerpt, text: event.currentTarget.value })} />
              </label>
              {excerpt.text.length > MAX_TEXT && <p className="resonance-error" role="alert">{t('textTooLong', { limit: MAX_TEXT })}</p>}
              <div className="resonance-actions">
                <button className="resonance-button" data-primary type="submit" disabled={!ready || writing || excerpt.text.length > MAX_TEXT}>
                  {t('useAsAnnotation')}
                </button>
                <button className="resonance-button" type="button" disabled={writing} onClick={() => {
                  setExcerpt(null)
                  if (writeError?.operation.kind === 'present') setWriteState({ kind: 'idle' })
                }}>{t('cancel')}</button>
              </div>
            </form>}
          {material.presentation === 'annotation' && <div className="resonance-actions">
            {!showOriginal && <button className="resonance-button" type="button" onClick={() => revealOriginal(material.id)}>
              {t('viewOriginal')}
            </button>}
            <button className="resonance-button" type="button" disabled={!ready || writing} onClick={() => {
              write({ kind: 'present', materialId: material.id, presentation: 'expanded' }, () => {
                setReading((current) => current === reading ? { materialId: material.id, showOriginal: true } : current)
              })
            }}>{t('expandMaterial')}</button>
            {articleAnnotationId && annotationsById.has(articleAnnotationId) &&
              <button className="resonance-link" type="button" onClick={() => jumpToAnnotation(articleAnnotationId)}>
                {t('viewAnnotation')}
              </button>}
          </div>}
          {showOriginal && <Reader key={material.id} material={material} annotations={annotations}
            focusId={reading === appliedReveal ? reading?.reveal?.annotationId ?? null : null}
            readMaterial={api.readMaterial} onAdd={(anchor) => beginEditor({ kind: 'add', anchor, replyTo: [] })} t={readerTranslation} />}
        </section>}
      </section>
      <section className="resonance-annotations" aria-labelledby={annotationsHeading}>
        <div className="resonance-section-heading">
          <h2 id={annotationsHeading} tabIndex={-1}>{t('annotations')}</h2>
          <div className="resonance-actions">
            <button className="resonance-button" type="button" disabled={editor !== null}
              onClick={() => beginEditor({ kind: 'add', anchor: null, replyTo: [] })}>{t('newInsight')}</button>
            {selected.length > 0 && <button className="resonance-button" type="button" disabled={editor !== null}
              onClick={() => beginEditor({ kind: 'add', anchor: null, replyTo: selected })}>{t('replyToSelection')}</button>}
          </div>
        </div>
        {writeError && (writeError.operation.kind === 'add' || writeError.operation.kind === 'edit') &&
          <ErrorNotice failure={writeError.failure} t={t} />}
        {editor && <AnnotationEditor request={editor} annotations={annotationsById} preview={preview} input={editorInput}
          ready={ready} busy={writing} write={write} close={closeEditor} t={t} />}
        {!annotations.length && !editor && <p className="resonance-muted">{t('annotationsEmpty')}</p>}
        {annotations.length > 0 && <ul className="resonance-annotation-list">
          {annotations.map((annotation) => {
            const { id, author, anchor, text, replyTo, revision, pendingDeletion } = annotation
            const source = anchor && materialsById.get(anchor.materialId)
            const quote = annotationQuote(anchor)
            const article = anchor?.kind === 'article'
            const selected = selection.has(id)
            const canWrite = ready && !writing && !(editor?.kind === 'edit' && editor.annotation.id === id)
            return <li key={id}>
              <article className="resonance-annotation" data-selected={selected} tabIndex={-1}
                aria-label={preview(annotation)} ref={(element) => {
                  if (element) cardRefs.current.set(id, element)
                  else cardRefs.current.delete(id)
                }}>
                <div className="resonance-actions resonance-annotation-meta">
                  <label>
                    <input type="checkbox" checked={selected} aria-label={t('selectAnnotation', { annotation: preview(annotation) })}
                      onChange={(event) => {
                        const checked = event.currentTarget.checked
                        setSelection((previous) => {
                          const next = new Set(previous)
                          if (checked) next.add(id)
                          else next.delete(id)
                          return next
                        })
                      }} />
                    <strong>{t(author === 'user' ? 'you' : 'model')}</strong>
                  </label>
                  <span>{annotationKind(anchor, t)}</span>
                  {anchor && 'page' in anchor && <span>{t('page')} {anchor.page}</span>}
                </div>
                {article && source && <h3>{source.name}</h3>}
                {quote && <blockquote className="resonance-quote">{quote}</blockquote>}
                {text && (!article || text !== source?.name) && <p className="resonance-note">{text}</p>}
                {anchor && source && <button className="resonance-link resonance-source-link" type="button"
                  title={source.name} onClick={() => revealOriginal(anchor.materialId, id)}>
                  {t(article ? 'viewOriginal' : 'showHighlight')}
                </button>}
                {replyTo.length > 0 && <div className="resonance-reply-links">
                  <span>{t('inReplyTo')}</span>
                  <ul aria-label={t('inReplyTo')}>
                    {replyTo.map((targetId) => {
                      const target = annotationsById.get(targetId)
                      return <li key={targetId}>{target ? <button className="resonance-link" type="button"
                        onClick={() => jumpToAnnotation(targetId)}>{preview(target)}</button> : t('deletedAnnotation')}</li>
                    })}
                  </ul>
                </div>}
                {pendingDeletion && <p className="resonance-pending">{t('pendingDeletion')}</p>}
                {writeError && (writeError.operation.kind === 'keep' || writeError.operation.kind === 'delete')
                  && writeError.operation.id === id && <ErrorNotice failure={writeError.failure} t={t} />}
                <div className="resonance-actions resonance-annotation-actions">
                  <button className="resonance-button" type="button" disabled={editor !== null}
                    onClick={() => beginEditor({ kind: 'edit', annotation })}>{t('edit')}</button>
                  {pendingDeletion && <button className="resonance-button" type="button" disabled={!canWrite}
                    onClick={() => write({ kind: 'keep', id, revision })}>{t('keep')}</button>}
                  {confirmDelete !== id && <button className="resonance-button resonance-danger" type="button" disabled={!canWrite}
                    onClick={() => setConfirmDelete(id)}>{t('delete')}</button>}
                </div>
                {confirmDelete === id && <div className="resonance-delete-confirm" role="group" aria-label={t('confirmDelete')}>
                  <p>{t('confirmDelete')}</p>
                  <div className="resonance-actions">
                    <button className="resonance-button" type="button" autoFocus onClick={() => setConfirmDelete(null)}>{t('cancel')}</button>
                    <button className="resonance-button resonance-danger" type="button" disabled={!canWrite}
                      onClick={() => write({ kind: 'delete', id, revision }, () => setConfirmDelete(null))}>{t('delete')}</button>
                  </div>
                </div>}
              </article>
            </li>
          })}
        </ul>}
      </section>
    </div>}
  </section>
}
