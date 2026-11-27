import { createContext, useCallback, useContext, useEffect, useRef } from 'react'

export interface ZoomScaleRegistry {
  setZoom(zoom: number): void
  register(el: HTMLElement): () => void
}

/** Tracks only the few counter-scaled canvas overlays so zoom updates avoid DOM queries and root style invalidation. */
export function createZoomScaleRegistry(initialZoom = 1): ZoomScaleRegistry {
  let currentZoom = initialZoom
  const elements = new Set<HTMLElement>()
  return {
    setZoom(zoom: number) {
      if (!Number.isFinite(zoom) || zoom === currentZoom) return
      currentZoom = zoom
      const text = String(zoom)
      for (const el of elements) {
        el.style.setProperty('--rc-zoom', text)
      }
    },
    register(el: HTMLElement) {
      el.style.setProperty('--rc-zoom', String(currentZoom))
      elements.add(el)
      return () => {
        elements.delete(el)
        el.style.removeProperty('--rc-zoom')
      }
    },
  }
}

export const ZoomRegistryContext = createContext<ZoomScaleRegistry | null>(null)

export function useCounterScaleRef<T extends HTMLElement>() {
  const registry = useContext(ZoomRegistryContext)
  const elRef = useRef<T | null>(null)
  const cleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => () => {
    cleanupRef.current?.()
    cleanupRef.current = null
  }, [])

  return useCallback((node: T | null) => {
    if (elRef.current === node) return
    cleanupRef.current?.()
    cleanupRef.current = null
    elRef.current = node
    if (node && registry) {
      cleanupRef.current = registry.register(node)
    }
  }, [registry])
}
