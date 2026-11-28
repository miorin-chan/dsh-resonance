import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from 'react'
import type { Annotation } from '../../lib/core/contract.js'
import { boxIntersectsRect, buildReplyEdges, visibleWorldRect, type Camera } from '../../lib/core/geometry.js'
import type { Box } from '../../lib/core/layout.js'

export { buildReplyEdges }

export interface EdgesLayerProps {
  readonly annotations: readonly Annotation[]
  readonly annotationAnchorBoxes: ReadonlyMap<string, Box>
  readonly lineageEdges: ReadonlySet<string> | null
  readonly excludedNodeIds?: ReadonlySet<string>
  readonly dimUnrelated?: boolean
  readonly viewportWidth: number
  readonly viewportHeight: number
  readonly cameraRef: RefObject<Camera>
  readonly drawRef?: RefObject<((cam?: Camera, boxOverrides?: ReadonlyMap<string, Box>) => void) | null>
}

interface ThemeEdgeColors {
  readonly normal: string
  readonly active: string
}

const DEFAULT_EDGE_COLORS: ThemeEdgeColors = {
  normal: '#8c929c',
  active: '#4d6bfe',
}

export const EdgesLayer = memo(function EdgesLayer({
  annotations, annotationAnchorBoxes, lineageEdges, excludedNodeIds, dimUnrelated = true,
  viewportWidth, viewportHeight, cameraRef, drawRef,
}: EdgesLayerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const colorsRef = useRef<ThemeEdgeColors>(DEFAULT_EDGE_COLORS)
  const baseEdges = useMemo(
    () => buildReplyEdges(annotations, annotationAnchorBoxes, lineageEdges, dimUnrelated, null, excludedNodeIds),
    [annotations, annotationAnchorBoxes, lineageEdges, dimUnrelated, excludedNodeIds],
  )
  const latestRef = useRef({ annotations, annotationAnchorBoxes, lineageEdges, excludedNodeIds, dimUnrelated, baseEdges, viewportWidth, viewportHeight })
  latestRef.current = { annotations, annotationAnchorBoxes, lineageEdges, excludedNodeIds, dimUnrelated, baseEdges, viewportWidth, viewportHeight }

  const refreshColors = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas || typeof getComputedStyle !== 'function') return
    const style = getComputedStyle(canvas)
    colorsRef.current = {
      normal: style.color || DEFAULT_EDGE_COLORS.normal,
      active: style.borderTopColor || DEFAULT_EDGE_COLORS.active,
    }
  }, [])

  const draw = useCallback((camArg?: Camera, boxOverrides?: ReadonlyMap<string, Box>) => {
    const canvas = canvasRef.current
    if (!canvas) return
    const {
      annotations: anns,
      annotationAnchorBoxes: anchorBoxes,
      lineageEdges: linEdges,
      excludedNodeIds: exclIds,
      dimUnrelated: dim,
      baseEdges: cachedEdges,
      viewportWidth: vw,
      viewportHeight: vh,
    } = latestRef.current
    if (vw <= 0 || vh <= 0) return

    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const pixelW = Math.max(1, Math.round(vw * dpr))
    const pixelH = Math.max(1, Math.round(vh * dpr))
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW
      canvas.height = pixelH
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, pixelW, pixelH)
    if (anns.length === 0) return

    const cam = camArg ?? cameraRef.current
    const visibleWorld = visibleWorldRect(vw, vh, cam, 36)
    const hasOverrides = Boolean(boxOverrides && boxOverrides.size > 0)
    const edges = hasOverrides
      ? buildReplyEdges(
          anns,
          { get: (id: string) => boxOverrides!.get(id) ?? anchorBoxes.get(id) },
          linEdges,
          dim,
          visibleWorld,
          exclIds,
        )
      : cachedEdges.filter((edge) => boxIntersectsRect(edge.geometry.bounds, visibleWorld))
    if (edges.length === 0) return

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.lineCap = 'round'
    const baseStrokeWidth = Math.max(1.2, Math.min(2.4, 1.5 * Math.max(0.75, Math.min(1.2, cam.zoom))))
    const colors = colorsRef.current

    for (const edge of edges) {
      const { from, c1, c2, to } = edge.geometry
      const sx0 = from.x * cam.zoom + cam.x
      const sy0 = from.y * cam.zoom + cam.y
      const sc1x = c1.x * cam.zoom + cam.x
      const sc1y = c1.y * cam.zoom + cam.y
      const sc2x = c2.x * cam.zoom + cam.x
      const sc2y = c2.y * cam.zoom + cam.y
      const sx1 = to.x * cam.zoom + cam.x
      const sy1 = to.y * cam.zoom + cam.y

      const tx = sx1 - sc2x
      const ty = sy1 - sc2y
      const tanLen = Math.hypot(tx, ty) || Math.hypot(sx1 - sx0, sy1 - sy0) || 1
      const ux = tx / tanLen
      const uy = ty / tanLen

      const isActive = edge.state === 'active'
      const lineWidth = isActive ? baseStrokeWidth * 1.35 : baseStrokeWidth
      const arrowLen = Math.max(6.5, lineWidth * 4.6)
      const arrowHalfW = arrowLen * 0.44
      const endX = sx1 - ux * (arrowLen * 0.55)
      const endY = sy1 - uy * (arrowLen * 0.55)

      const color = isActive ? colors.active : colors.normal
      ctx.globalAlpha = isActive ? 1 : edge.state === 'dimmed' ? 0.12 : 0.42
      ctx.strokeStyle = color
      ctx.fillStyle = color
      ctx.lineWidth = lineWidth

      ctx.beginPath()
      ctx.moveTo(sx0, sy0)
      ctx.bezierCurveTo(sc1x, sc1y, sc2x, sc2y, endX, endY)
      ctx.stroke()

      ctx.beginPath()
      ctx.moveTo(sx1, sy1)
      ctx.lineTo(sx1 - ux * arrowLen - uy * arrowHalfW, sy1 - uy * arrowLen + ux * arrowHalfW)
      ctx.lineTo(sx1 - ux * (arrowLen * 0.7), sy1 - uy * (arrowLen * 0.7))
      ctx.lineTo(sx1 - ux * arrowLen + uy * arrowHalfW, sy1 - uy * arrowLen - ux * arrowHalfW)
      ctx.closePath()
      ctx.fill()
    }
    ctx.globalAlpha = 1
  }, [cameraRef])

  useLayoutEffect(() => {
    if (drawRef) drawRef.current = draw
    return () => {
      if (drawRef && drawRef.current === draw) drawRef.current = null
    }
  }, [draw, drawRef])

  useEffect(() => {
    refreshColors()
    draw()
    const doc = canvasRef.current?.ownerDocument
    const root = doc?.documentElement
    const observer = root && typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
          refreshColors()
          draw()
        })
      : null
    observer?.observe(root!, { attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'data-color-scheme'] })
    const media = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-color-scheme: dark)') : undefined
    const onThemeMedia = () => {
      refreshColors()
      draw()
    }
    media?.addEventListener?.('change', onThemeMedia)
    return () => {
      observer?.disconnect()
      media?.removeEventListener?.('change', onThemeMedia)
    }
  }, [refreshColors, draw])

  useLayoutEffect(() => {
    draw()
  }, [annotations, annotationAnchorBoxes, lineageEdges, excludedNodeIds, dimUnrelated, viewportWidth, viewportHeight, draw])

  return <canvas ref={canvasRef} className="rc-edges-layer" aria-hidden="true" />
})
