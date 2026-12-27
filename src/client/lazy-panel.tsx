// Shared source distributed by tools/dsh-plugin-ts/sync-template.mts.
/**
 * Show a panel whose code runs only when it is first opened.
 *
 * `scripts/client-panel.mts` builds such a panel into a file of its own, so that the page starts
 * without it. The file is fetched soon after the start, before anything opens the panel. Waiting
 * until then could take long: DSH's plugins page, for one, looks up the versions of every plugin at
 * once, and the browser sends a new request only after those. It could also fail, because the Host
 * no longer serves the file once the plugin is updated.
 *
 * A panel opened before its file has arrived shows the wait, or the failure with a way to try again.
 */

import { useEffect, useState, useSyncExternalStore } from 'react'
import type { ComponentType, CSSProperties, ReactNode } from 'react'

type LazyState<Part> =
  | { readonly status: 'loading' }
  | { readonly status: 'failed' }
  | { readonly status: 'ready', readonly part: Part }

/** The panel's file, which the build provides as `__DSH_LOAD_PANEL__`. */
export interface PanelFile<Exports> {
  /** Run the file, and fetch it first unless it is there. */
  (): Promise<Exports>
  /** Fetch the file without running it. */
  readonly prefetch: () => Promise<unknown>
}

/**
 * Run `task` at the user's first click or key press, which may open something that keeps the
 * connections busy, or after a pause that lets even a slow phone finish starting. Returns how to cancel.
 */
function afterStart(task: () => void): () => void {
  const waiting = new AbortController()
  const { signal } = waiting
  const run = () => {
    waiting.abort()
    task()
  }
  const timer = setTimeout(run, 5000)
  signal.addEventListener('abort', () => { clearTimeout(timer) })
  for (const type of ['pointerdown', 'keydown']) globalThis.addEventListener?.(type, run, { capture: true, signal })
  return () => { waiting.abort() }
}

/** What the panel's file provides, shared by every place that shows it. */
export interface LazyPart<Part> {
  /** Load the part unless it is there; a failed load starts again. Resolves once the outcome is known. */
  load(): Promise<void>
  getSnapshot(): LazyState<Part>
  subscribe(listener: () => void): () => void
  /** Undo `install`, and ignore a load that is still on its way. */
  dispose(): void
}

/**
 * Describe the part that `file` provides.
 * `install` prepares it before anything shows it, for example by registering its dictionaries.
 * It returns the part and the function that takes the preparation back.
 */
export function createLazyPart<Exports, Part>(
  file: PanelFile<Exports>,
  install: (loaded: Exports) => readonly [part: Part, uninstall: () => void],
): LazyPart<Part> {
  let state: LazyState<Part> = { status: 'loading' }
  let running: Promise<void> | undefined
  let disposed = false
  let uninstall: (() => void) | undefined
  const listeners = new Set<() => void>()

  const publish = (next: LazyState<Part>) => {
    state = next
    for (const listener of [...listeners]) listener()
  }
  const run = async () => {
    let outcome: LazyState<Part>
    try {
      const loaded = await file()
      if (disposed) return
      const [part, takeBack] = install(loaded)
      uninstall = takeBack
      outcome = { status: 'ready', part }
    } catch (error) {
      console.warn('A panel could not be loaded', error)
      outcome = { status: 'failed' }
    }
    running = undefined
    if (!disposed) publish(outcome)
  }

  // Opening the panel tries again, and shows a failure that lasts.
  const cancelPrefetch = afterStart(() => { file.prefetch().catch(() => {}) })

  return {
    async load() {
      if (disposed || state.status === 'ready') return
      if (state.status === 'failed') publish({ status: 'loading' })
      await (running ??= run())
    },
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose() {
      disposed = true
      cancelPrefetch()
      uninstall?.()
      uninstall = undefined
    },
  }
}

/** The part of DSH's `Button` that the retry action uses. */
export interface RetryButtonProps {
  readonly variant: 'outline'
  readonly size: 'sm'
  readonly onClick: () => void
  readonly children: ReactNode
}

export interface LazyPanelProps<Part> {
  readonly part: LazyPart<Part>
  /** Any translator of the plugin: DSH's shared vocabulary provides these texts in every language. */
  readonly t: (key: 'loading' | 'load.failed' | 'retry') => string
  /** DSH's `Button`. */
  readonly Button: ComponentType<RetryButtonProps>
  /** Draws the panel from the loaded part. */
  readonly children: (part: Part) => ReactNode
}

const PLACE: CSSProperties = {
  display: 'flex',
  flex: '1 1 auto',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 12,
  boxSizing: 'border-box',
  width: '100%',
  height: '100%',
  minHeight: 120,
  padding: 24,
  color: 'var(--dsw-alias-label-secondary)',
  fontSize: 13,
  lineHeight: '20px',
  textAlign: 'center',
}

/** Text for a wait long enough to notice: a file on this machine arrives within a few frames. */
function LoadingText({ label }: { readonly label: string }) {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => { setShown(true) }, 300)
    return () => { clearTimeout(timer) }
  }, [])
  return <span role="status" aria-busy="true">{shown ? label : null}</span>
}

/** Load the part on first appearance, and show it, the wait, or the failure with a way to try again. */
export function LazyPanel<Part>({ part, t, Button, children }: LazyPanelProps<Part>): ReactNode {
  const state = useSyncExternalStore(part.subscribe, part.getSnapshot, part.getSnapshot)
  useEffect(() => { void part.load() }, [part])
  if (state.status === 'ready') return children(state.part)
  return (
    <div style={PLACE}>
      {state.status === 'loading' ? <LoadingText label={t('loading')} /> : (
        <>
          <span role="alert">{t('load.failed')}</span>
          <Button variant="outline" size="sm" onClick={part.load}>{t('retry')}</Button>
        </>
      )}
    </div>
  )
}
