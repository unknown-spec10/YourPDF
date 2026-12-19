'use client'

import { memo, useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import type {
  PDFDocumentProxy,
  PDFPageProxy,
  RenderTask,
  TextLayer as PdfjsTextLayer,
} from 'pdfjs-dist'
import 'pdfjs-dist/web/pdf_viewer.css'
import { isRenderCancelledError, loadPdfjs, renderPdfPageToCanvas } from '@/lib/pdfjs'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import { createCenteredNormalizedRect } from './CanvasPositionControls'
import InlinePdfUnlockCard from './InlinePdfUnlockCard'
import { usePdfDocument } from './usePdfDocument'
import { observeVisibility } from './visibilityObserver'

export interface NormalizedRect {
  x0: number
  y0: number
  x1: number
  y1: number
}

export interface NormalizedPoint {
  x: number
  y: number
}

export interface NormalizedLine {
  x0: number
  y0: number
  x1: number
  y1: number
}

export type PdfViewerMode = 'idle' | 'draw' | 'select-text' | 'point' | 'ink' | 'line'

const PAGE_CANVAS_RENDER_OPTIONS = {
  maxDpr: 2,
  maxPixels: 2400,
  pixelCapAxis: 'both',
} as const

const PAGE_VISIBILITY_ROOT_MARGIN = '800px 0px 800px 0px'
const INITIAL_HIDDEN_STYLE: CSSProperties = { display: 'none' }

function observePageVisibility(
  element: Element,
  rootMargin: string,
  onChange: (isIntersecting: boolean) => void,
): () => void {
  return observeVisibility(element, rootMargin, onChange)
}

interface PdfCanvasViewerProps {
  file: File
  mode: PdfViewerMode
  zoom?: number
  onZoomChange?: (zoom: number) => void
  renderOverlay?: (pageIndex: number, width: number, height: number) => ReactNode
  pageOverlayData?: ReadonlyMap<number, unknown>
  renderPageOverlay?: (
    pageIndex: number,
    width: number,
    height: number,
    data: unknown,
    pageWidthPt: number,
  ) => ReactNode
  onDrawBox?: (pageIndex: number, rect: NormalizedRect) => void
  onDrawLine?: (pageIndex: number, line: NormalizedLine) => void
  onDrawInk?: (pageIndex: number, stroke: [number, number][]) => void
  onPointClick?: (pageIndex: number, point: NormalizedPoint) => void
  onTextSelection?: (pageIndex: number, rects: NormalizedRect[]) => void
  onCanvasBackgroundClick?: (pageIndex?: number) => void
  onDocumentLoaded?: (pageCount: number) => void
  onActivePageChange?: (pageIndex: number) => void
  ariaLabel?: string
  textLayerAriaLabel?: (pageNumber: number) => string
  hideZoomControls?: boolean
  registerCommitTextSelection?: (commit: (() => boolean) | null) => void
  registerScrollToPage?: (scrollToPage: ((pageIndex: number) => boolean) | null) => void
  onFileUnlocked?: (unlockedFile: File) => void
  onChooseAnotherFile?: () => void
  unlockRoute?: string
  unlockActionVerb?: string
  className?: string
}

export interface PdfPageCanvasProps {
  doc: PDFDocumentProxy
  pageIndex: number
  scale: number
  fitWidth?: number
  mode: PdfViewerMode
  renderOverlay?: PdfCanvasViewerProps['renderOverlay']
  overlayData?: unknown
  renderPageOverlay?: PdfCanvasViewerProps['renderPageOverlay']
  onDrawBox?: PdfCanvasViewerProps['onDrawBox']
  onDrawLine?: PdfCanvasViewerProps['onDrawLine']
  onDrawInk?: PdfCanvasViewerProps['onDrawInk']
  onPointClick?: PdfCanvasViewerProps['onPointClick']
  onTextSelection?: PdfCanvasViewerProps['onTextSelection']
  onCanvasBackgroundClick?: PdfCanvasViewerProps['onCanvasBackgroundClick']
  textLayerAriaLabel?: PdfCanvasViewerProps['textLayerAriaLabel']
  onRegisterCommitTextSelection?: (pageIndex: number, commit: (() => boolean) | null) => void
}

type PageRenderStatus = 'idle' | 'loading' | 'rendered' | 'error'

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function commitCurrentTextSelection(
  container: HTMLElement | null,
  pageIndex: number,
  onTextSelection?: (pageIndex: number, rects: NormalizedRect[]) => void,
): boolean {
  if (!container || !onTextSelection) return false
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false
  const pageRect = container.getBoundingClientRect()
  if (!pageRect.width || !pageRect.height) return false
  const rects: NormalizedRect[] = []
  for (let i = 0; i < selection.rangeCount; i += 1) {
    const range = selection.getRangeAt(i)
    const inContainer =
      !range.commonAncestorContainer ||
      container.contains(range.commonAncestorContainer) ||
      (typeof range.intersectsNode === 'function' && range.intersectsNode(container))
    if (!inContainer) continue
    for (const clientRect of Array.from(range.getClientRects())) {
      if (clientRect.width <= 0 || clientRect.height <= 0) continue
      const x0 = clamp01((clientRect.left - pageRect.left) / pageRect.width)
      const y0 = clamp01((clientRect.top - pageRect.top) / pageRect.height)
      const x1 = clamp01((clientRect.right - pageRect.left) / pageRect.width)
      const y1 = clamp01((clientRect.bottom - pageRect.top) / pageRect.height)
      if (x1 > x0 && y1 > y0) rects.push({ x0, y0, x1, y1 })
    }
  }
  if (!rects.length) return false
  onTextSelection(pageIndex, rects)
  return true
}

export const PdfPageCanvas = memo(function PdfPageCanvas({
  doc,
  pageIndex,
  scale,
  fitWidth,
  mode,
  renderOverlay,
  overlayData,
  renderPageOverlay,
  onDrawBox,
  onDrawLine,
  onDrawInk,
  onPointClick,
  onTextSelection,
  onCanvasBackgroundClick,
  textLayerAriaLabel,
  onRegisterCommitTextSelection,
}: PdfPageCanvasProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const [baseSize, setBaseSize] = useState({ width: 595, height: 842 })
  const [renderStatus, setRenderStatus] = useState<PageRenderStatus>('idle')
  const [hasPaintedFrame, setHasPaintedFrame] = useState(false)
  const [retryCount, setRetryCount] = useState(0)
  const baseFitScale =
    fitWidth !== undefined && fitWidth > 0 && baseSize.width > 0
      ? Math.min(1, fitWidth / baseSize.width)
      : 1
  const effectiveScale = baseFitScale * scale
  const size = {
    width: baseSize.width * effectiveScale,
    height: baseSize.height * effectiveScale,
  }
  const drawing = useRef<{ x: number; y: number } | null>(null)
  const draftBoxRectRef = useRef<NormalizedRect | null>(null)
  const draftLineCoordsRef = useRef<NormalizedLine | null>(null)
  const inkPointsRef = useRef<[number, number][]>([])
  const inkSvgPointsRef = useRef('')
  const rafIdRef = useRef<number | null>(null)
  const draftBoxRef = useRef<HTMLDivElement>(null)
  const draftSvgRef = useRef<SVGSVGElement>(null)
  const draftLineRef = useRef<SVGLineElement>(null)
  const draftInkRef = useRef<SVGPolylineElement>(null)
  const justCommittedTextSelectionRef = useRef(false)
  const justCommittedInkRef = useRef(false)

  useEffect(() => {
    const node = rootRef.current
    if (!node) return
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    // Two-page overscan; track visibility bidirectionally via one shared observer
    // so offscreen canvases and TextLayers are evicted when scrolled out of range.
    return observePageVisibility(node, PAGE_VISIBILITY_ROOT_MARGIN, setVisible)
  }, [])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!visible) {
      if (canvas) {
        canvas.width = 0
        canvas.height = 0
      }
      setHasPaintedFrame(false)
      setRenderStatus('idle')
      return
    }
    let cancelled = false
    let renderTask: RenderTask | null = null
    setRenderStatus('loading')

    const render = async () => {
      const page: PDFPageProxy = await doc.getPage(pageIndex + 1)
      if (cancelled) return
      const baseViewport = page.getViewport({ scale: 1 })
      setBaseSize((prev) =>
        prev.width === baseViewport.width && prev.height === baseViewport.height
          ? prev
          : { width: baseViewport.width, height: baseViewport.height },
      )
      const pageFitScale =
        fitWidth !== undefined && fitWidth > 0 && baseViewport.width > 0
          ? Math.min(1, fitWidth / baseViewport.width)
          : 1
      const viewport = page.getViewport({ scale: pageFitScale * scale })
      const currentCanvas = canvasRef.current
      if (!currentCanvas) return

      renderTask = renderPdfPageToCanvas(page, currentCanvas, viewport, PAGE_CANVAS_RENDER_OPTIONS)
      if (!renderTask) {
        throw new Error('Could not initialize canvas render task')
      }
      await renderTask.promise
      if (!cancelled) {
        setHasPaintedFrame(true)
        setRenderStatus('rendered')
      }
    }

    render().catch((error) => {
      if (cancelled || isRenderCancelledError(error)) return
      console.error('PDF page render failed', error)
      setRenderStatus('error')
    })

    return () => {
      cancelled = true
      renderTask?.cancel()
      // No zeroing here: dep changes (e.g. zoom) would flash a blank canvas, and
      // eviction zeroing already happens in the !visible branch above.
    }
  }, [doc, pageIndex, scale, fitWidth, visible, retryCount])

  // A11y decision (recorded): the TextLayer DOM exists only in select-text mode. In idle/draw
  // the canvas is paint-only, so screen-reader text browsing of the page is unavailable there —
  // accepted for the lazy-build perf win (no getTextContent/TextLayer per page). Consumers
  // compensate in their primary mode: compare exposes the accessible changes list, and redact
  // users who need the text layer switch to select-text, where it builds on entry.
  useEffect(() => {
    const container = textRef.current
    if (!visible || mode !== 'select-text') {
      container?.replaceChildren()
      return
    }
    let cancelled = false
    let textLayer: PdfjsTextLayer | null = null

    const buildTextLayer = async () => {
      const page: PDFPageProxy = await doc.getPage(pageIndex + 1)
      if (cancelled) return
      let renderScale = scale
      if (fitWidth !== undefined && fitWidth > 0) {
        const baseViewport = page.getViewport({ scale: 1 })
        if (baseViewport.width > 0) {
          renderScale = Math.min(1, fitWidth / baseViewport.width) * scale
        }
      }
      const viewport = page.getViewport({ scale: renderScale })
      const textContent = await page.getTextContent()
      if (cancelled || !container) return
      const { TextLayer } = await loadPdfjs()
      if (cancelled || !container) return

      container.replaceChildren()
      container.style.width = `${viewport.width}px`
      container.style.height = `${viewport.height}px`
      container.style.setProperty('--total-scale-factor', String(viewport.scale))
      textLayer = new TextLayer({
        textContentSource: textContent,
        container,
        viewport,
      })
      await textLayer.render()
    }

    buildTextLayer().catch((error) => {
      if (!isRenderCancelledError(error)) {
        console.error('PDF text layer render failed', error)
      }
    })

    return () => {
      cancelled = true
      textLayer?.cancel()
      container?.replaceChildren()
    }
  }, [doc, pageIndex, scale, fitWidth, visible, mode])

  const cancelScheduledPreview = useCallback(() => {
    if (rafIdRef.current !== null) {
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(rafIdRef.current)
      }
      rafIdRef.current = null
    }
  }, [])

  const hidePreviewElements = useCallback(() => {
    const box = draftBoxRef.current
    if (box) {
      box.style.display = 'none'
      box.style.left = ''
      box.style.top = ''
      box.style.width = ''
      box.style.height = ''
    }
    const svg = draftSvgRef.current
    if (svg) {
      svg.style.display = 'none'
    }
    const line = draftLineRef.current
    if (line) {
      line.style.display = 'none'
    }
    const polyline = draftInkRef.current
    if (polyline) {
      polyline.style.display = 'none'
      polyline.setAttribute('points', '')
    }
  }, [])

  const flushPreview = useCallback(() => {
    const box = draftBoxRef.current
    const svg = draftSvgRef.current
    const line = draftLineRef.current
    const polyline = draftInkRef.current

    const rect = draftBoxRectRef.current
    if (rect) {
      if (box) {
        box.style.display = 'block'
        box.style.left = `${rect.x0 * 100}%`
        box.style.top = `${rect.y0 * 100}%`
        box.style.width = `${(rect.x1 - rect.x0) * 100}%`
        box.style.height = `${(rect.y1 - rect.y0) * 100}%`
      }
      if (svg) svg.style.display = 'none'
      if (line) line.style.display = 'none'
      if (polyline) polyline.style.display = 'none'
      return
    }

    const lineCoords = draftLineCoordsRef.current
    if (lineCoords) {
      if (box) box.style.display = 'none'
      if (svg) svg.style.display = 'block'
      if (line) {
        line.style.display = ''
        line.setAttribute('x1', String(lineCoords.x0 * 100))
        line.setAttribute('y1', String(lineCoords.y0 * 100))
        line.setAttribute('x2', String(lineCoords.x1 * 100))
        line.setAttribute('y2', String(lineCoords.y1 * 100))
      }
      if (polyline) polyline.style.display = 'none'
      return
    }

    if (inkPointsRef.current.length >= 2) {
      if (box) box.style.display = 'none'
      if (svg) svg.style.display = 'block'
      if (line) line.style.display = 'none'
      if (polyline) {
        polyline.style.display = ''
        polyline.setAttribute('points', inkSvgPointsRef.current)
      }
      return
    }

    hidePreviewElements()
  }, [hidePreviewElements])

  const schedulePreviewFlush = useCallback(() => {
    if (rafIdRef.current !== null) return
    if (typeof globalThis.requestAnimationFrame === 'function') {
      rafIdRef.current = globalThis.requestAnimationFrame(() => {
        rafIdRef.current = null
        flushPreview()
      })
    } else {
      flushPreview()
    }
  }, [flushPreview])

  const resetDraftGesture = useCallback(() => {
    cancelScheduledPreview()
    drawing.current = null
    draftBoxRectRef.current = null
    draftLineCoordsRef.current = null
    inkPointsRef.current = []
    inkSvgPointsRef.current = ''
    justCommittedTextSelectionRef.current = false
    justCommittedInkRef.current = false
    hidePreviewElements()
  }, [cancelScheduledPreview, hidePreviewElements])

  useEffect(() => {
    resetDraftGesture()
    return () => {
      resetDraftGesture()
    }
  }, [mode, resetDraftGesture])

  const normalizedPoint = (event: React.PointerEvent) => {
    const rect = rootRef.current?.getBoundingClientRect()
    if (!rect) return null
    return {
      x: clamp01((event.clientX - rect.left) / rect.width),
      y: clamp01((event.clientY - rect.top) / rect.height),
    }
  }

  const isPointerInteractive =
    mode === 'draw' || mode === 'line' || mode === 'ink' || mode === 'point'

  const onPointerDown = (event: React.PointerEvent) => {
    if (!isPointerInteractive) return
    const point = normalizedPoint(event)
    if (!point) return
    if (mode === 'point') {
      onPointClick?.(pageIndex, point)
      return
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    drawing.current = point
    draftBoxRectRef.current = null
    draftLineCoordsRef.current = null
    inkPointsRef.current = []
    inkSvgPointsRef.current = ''
    if (mode === 'draw') {
      draftBoxRectRef.current = { x0: point.x, y0: point.y, x1: point.x, y1: point.y }
      schedulePreviewFlush()
    } else if (mode === 'line') {
      draftLineCoordsRef.current = { x0: point.x, y0: point.y, x1: point.x, y1: point.y }
      schedulePreviewFlush()
    } else if (mode === 'ink') {
      justCommittedInkRef.current = false
      inkPointsRef.current = [[point.x, point.y]]
      inkSvgPointsRef.current = `${point.x * 100},${point.y * 100}`
      schedulePreviewFlush()
    }
  }

  const onPointerMove = (event: React.PointerEvent) => {
    if (!drawing.current) return
    const point = normalizedPoint(event)
    if (!point) return
    const start = drawing.current
    if (mode === 'draw') {
      draftBoxRectRef.current = {
        x0: Math.min(start.x, point.x),
        y0: Math.min(start.y, point.y),
        x1: Math.max(start.x, point.x),
        y1: Math.max(start.y, point.y),
      }
      schedulePreviewFlush()
    } else if (mode === 'line') {
      draftLineCoordsRef.current = { x0: start.x, y0: start.y, x1: point.x, y1: point.y }
      schedulePreviewFlush()
    } else if (mode === 'ink') {
      const points = inkPointsRef.current
      const prev = points[points.length - 1]
      if (!prev || Math.hypot(point.x - prev[0], point.y - prev[1]) >= 0.003) {
        points.push([point.x, point.y])
        const formatted = `${point.x * 100},${point.y * 100}`
        inkSvgPointsRef.current = inkSvgPointsRef.current
          ? `${inkSvgPointsRef.current} ${formatted}`
          : formatted
        schedulePreviewFlush()
      }
    }
  }

  const onPointerUp = (event: React.PointerEvent) => {
    if (!drawing.current) return
    const point = normalizedPoint(event)
    const start = drawing.current
    const inkPoints = mode === 'ink' ? inkPointsRef.current : null
    resetDraftGesture()
    if (mode === 'ink') {
      if (point && inkPoints && inkPoints.length >= 1) {
        const last = inkPoints[inkPoints.length - 1]
        if (last[0] !== point.x || last[1] !== point.y) {
          inkPoints.push([point.x, point.y])
        }
        if (inkPoints.length >= 2) {
          justCommittedInkRef.current = true
          onDrawInk?.(pageIndex, inkPoints)
        }
      }
      return
    }
    if (!point) return
    if (mode === 'line') {
      if (Math.hypot(point.x - start.x, point.y - start.y) >= 0.006) {
        onDrawLine?.(pageIndex, { x0: start.x, y0: start.y, x1: point.x, y1: point.y })
      } else {
        onDrawLine?.(pageIndex, {
          x0: start.x,
          y0: start.y,
          x1: clamp01(start.x + 0.14),
          y1: start.y,
        })
      }
      return
    }
    if (mode === 'draw') {
      const rect = {
        x0: Math.min(start.x, point.x),
        y0: Math.min(start.y, point.y),
        x1: Math.max(start.x, point.x),
        y1: Math.max(start.y, point.y),
      }
      if (rect.x1 - rect.x0 >= 0.004 && rect.y1 - rect.y0 >= 0.004) {
        onDrawBox?.(pageIndex, rect)
      } else if (rect.x1 - rect.x0 < 0.004 && rect.y1 - rect.y0 < 0.004) {
        onDrawBox?.(pageIndex, createCenteredNormalizedRect(point.x, point.y))
      }
    }
  }

  const onPointerCancel = () => {
    resetDraftGesture()
  }

  const commitSelection = useCallback(() => {
    if (mode !== 'select-text' || !onTextSelection) return false
    return commitCurrentTextSelection(textRef.current, pageIndex, onTextSelection)
  }, [mode, onTextSelection, pageIndex])

  useEffect(() => {
    if (!onRegisterCommitTextSelection) return
    onRegisterCommitTextSelection(pageIndex, commitSelection)
    return () => {
      onRegisterCommitTextSelection(pageIndex, null)
    }
  }, [commitSelection, onRegisterCommitTextSelection, pageIndex])

  const onTextPointerDown = () => {
    justCommittedTextSelectionRef.current = false
  }

  const onTextPointerUp = () => {
    if (commitSelection()) {
      justCommittedTextSelectionRef.current = true
    }
  }

  const onPageClick = () => {
    if (!onCanvasBackgroundClick) return
    if (mode === 'idle') {
      onCanvasBackgroundClick(pageIndex)
      return
    }
    if (mode === 'select-text') {
      if (justCommittedTextSelectionRef.current) {
        justCommittedTextSelectionRef.current = false
        return
      }
      const selection = typeof window !== 'undefined' ? window.getSelection() : null
      if (selection && !selection.isCollapsed) return
      onCanvasBackgroundClick(pageIndex)
      return
    }
    if (mode === 'ink') {
      if (justCommittedInkRef.current) {
        justCommittedInkRef.current = false
        return
      }
      onCanvasBackgroundClick(pageIndex)
    }
  }

  const onTextKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (mode !== 'select-text' || event.key !== 'Enter') return
    if (commitSelection()) {
      event.preventDefault()
    }
  }

  return (
    <div
      ref={rootRef}
      data-page-index={pageIndex}
      onClick={onPageClick}
      className="relative mx-auto mb-4 overflow-hidden rounded-md border border-border bg-white shadow-sm last:mb-0"
      style={{ width: size.width, aspectRatio: `${size.width} / ${size.height}` }}
    >
      <canvas ref={canvasRef} className="absolute inset-0 z-0 h-full w-full" />
      <div
        ref={textRef}
        tabIndex={mode === 'select-text' ? 0 : undefined}
        aria-label={
          mode === 'select-text'
            ? textLayerAriaLabel
              ? textLayerAriaLabel(pageIndex + 1)
              : `Selectable text on page ${pageIndex + 1}. Select text and press Enter to redact.`
            : undefined
        }
        className="textLayer absolute inset-0 z-20 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-inset"
        style={{ pointerEvents: mode === 'select-text' ? 'auto' : 'none' }}
        onPointerDown={onTextPointerDown}
        onPointerUp={onTextPointerUp}
        onKeyDown={onTextKeyDown}
      />
      <div
        data-testid={`pdf-draw-layer-${pageIndex}`}
        className={`absolute inset-0 z-10${isPointerInteractive ? ' touch-none' : ''}`}
        style={{
          pointerEvents: isPointerInteractive ? 'auto' : 'none',
          cursor: isPointerInteractive ? 'crosshair' : undefined,
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
      />
      <div className="pointer-events-none absolute inset-0 z-30">
        {renderPageOverlay
          ? renderPageOverlay(pageIndex, size.width, size.height, overlayData, baseSize.width)
          : renderOverlay?.(pageIndex, size.width, size.height)}
      </div>
      <div
        ref={draftBoxRef}
        data-testid={`pdf-draft-box-${pageIndex}`}
        aria-hidden="true"
        className="pointer-events-none absolute z-40 border border-accent bg-[rgba(212,101,55,0.25)]"
        style={INITIAL_HIDDEN_STYLE}
      />
      <svg
        ref={draftSvgRef}
        data-testid={`pdf-draft-svg-${pageIndex}`}
        className="pointer-events-none absolute inset-0 z-40 h-full w-full"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        aria-hidden="true"
        style={INITIAL_HIDDEN_STYLE}
      >
        <line
          ref={draftLineRef}
          stroke="#d46537"
          strokeWidth="0.6"
          strokeLinecap="round"
          style={INITIAL_HIDDEN_STYLE}
        />
        <polyline
          ref={draftInkRef}
          fill="none"
          stroke="#d46537"
          strokeWidth="0.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          style={INITIAL_HIDDEN_STYLE}
        />
      </svg>
      {visible && renderStatus === 'loading' && !hasPaintedFrame && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-surface/80 text-xs font-medium text-muted"
        >
          Rendering page…
        </div>
      )}
      {visible && renderStatus === 'error' && (
        <div
          role="alert"
          onPointerDown={(event) => event.stopPropagation()}
          className="absolute inset-0 z-40 flex flex-col items-center justify-center gap-2 bg-surface/95 px-4 text-center"
        >
          <p className="text-xs font-medium text-danger">Could not render page {pageIndex + 1}.</p>
          <button
            type="button"
            onClick={() => setRetryCount((count) => count + 1)}
            className="inline-flex h-8 cursor-pointer items-center justify-center rounded-lg border border-border bg-surface px-3 text-xs font-medium text-foreground shadow-sm hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            Retry
          </button>
        </div>
      )}
      <span className="pointer-events-none absolute bottom-1.5 right-2 z-30 rounded bg-black/55 px-1.5 py-0.5 font-mono text-[10px] text-white">
        {pageIndex + 1}
      </span>
    </div>
  )
})

export default function PdfCanvasViewer({
  file,
  mode,
  zoom = 1,
  onZoomChange,
  renderOverlay,
  pageOverlayData,
  renderPageOverlay,
  onDrawBox,
  onDrawLine,
  onDrawInk,
  onPointClick,
  onTextSelection,
  onCanvasBackgroundClick,
  onDocumentLoaded,
  onActivePageChange,
  ariaLabel,
  textLayerAriaLabel,
  hideZoomControls = false,
  registerCommitTextSelection,
  registerScrollToPage,
  onFileUnlocked,
  onChooseAnotherFile,
  unlockRoute = '/redact',
  unlockActionVerb = 'editing',
  className = '',
}: PdfCanvasViewerProps) {
  const { doc, pageCount, error, isEncrypted, loading } = usePdfDocument(file, onDocumentLoaded)
  const regionLabel =
    ariaLabel ?? (file.name ? `PDF document viewer: ${file.name}` : 'PDF document viewer')
  const scrollRegionRef = useRef<HTMLDivElement>(null)
  const pageCommittersRef = useRef(new Map<number, () => boolean>())
  const onActivePageChangeRef = useRef(onActivePageChange)
  const lastReportedPageRef = useRef<number | null>(null)
  const [containerWidth, setContainerWidth] = useState(0)

  useEffect(() => {
    onActivePageChangeRef.current = onActivePageChange
  }, [onActivePageChange])

  useEffect(() => {
    lastReportedPageRef.current = null
  }, [file, doc])

  const hasActivePageListener = Boolean(onActivePageChange)
  useEffect(() => {
    if (!hasActivePageListener || !doc || pageCount <= 0) return
    const container = scrollRegionRef.current
    if (!container) return

    let rafId: number | null = null
    const reportMostVisiblePage = () => {
      const containerRect = container.getBoundingClientRect()
      const pages = container.querySelectorAll<HTMLElement>('[data-page-index]')
      if (pages.length === 0) return
      let bestPage: number | null = null
      let bestOverlap = -1
      let bestDistance = Number.POSITIVE_INFINITY
      const containerCenterY = (containerRect.top + containerRect.bottom) / 2

      for (const page of pages) {
        const indexAttr = page.getAttribute('data-page-index')
        const pageIndex = indexAttr === null ? Number.NaN : Number.parseInt(indexAttr, 10)
        if (!Number.isInteger(pageIndex) || pageIndex < 0) continue
        const rect = page.getBoundingClientRect()
        const visibleTop = Math.max(containerRect.top, rect.top)
        const visibleBottom = Math.min(containerRect.bottom, rect.bottom)
        const overlap = Math.max(0, visibleBottom - visibleTop)
        const pageCenterY = (rect.top + rect.bottom) / 2
        const distance = Math.abs(pageCenterY - containerCenterY)
        if (overlap > bestOverlap || (overlap === bestOverlap && distance < bestDistance)) {
          bestOverlap = overlap
          bestDistance = distance
          bestPage = pageIndex
        }
      }

      if (bestPage !== null && bestPage !== lastReportedPageRef.current) {
        lastReportedPageRef.current = bestPage
        onActivePageChangeRef.current?.(bestPage)
      }
    }

    const scheduleReport = () => {
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        reportMostVisiblePage()
      })
    }

    reportMostVisiblePage()
    container.addEventListener('scroll', scheduleReport, { passive: true })
    return () => {
      container.removeEventListener('scroll', scheduleReport)
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
      }
    }
  }, [hasActivePageListener, doc, pageCount, zoom, containerWidth])

  useEffect(() => {
    const node = scrollRegionRef.current
    if (!node) return
    const apply = (width: number) => {
      setContainerWidth((previous) => (Math.abs(previous - width) < 1 ? previous : width))
    }
    apply(node.clientWidth)
    if (typeof ResizeObserver === 'undefined') {
      const measure = () => apply(node.clientWidth)
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (rect) apply(rect.width)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const handleRegisterPageCommit = useCallback(
    (pageIndex: number, commit: (() => boolean) | null) => {
      if (commit) {
        pageCommittersRef.current.set(pageIndex, commit)
      } else {
        pageCommittersRef.current.delete(pageIndex)
      }
    },
    [],
  )

  useEffect(() => {
    if (!registerCommitTextSelection) return
    registerCommitTextSelection(() => {
      let committed = false
      for (const commit of pageCommittersRef.current.values()) {
        if (commit()) committed = true
      }
      return committed
    })
    return () => {
      registerCommitTextSelection(null)
    }
  }, [registerCommitTextSelection])

  useEffect(() => {
    if (!registerScrollToPage) return
    registerScrollToPage((pageIndex: number) => {
      if (!Number.isInteger(pageIndex) || pageIndex < 0) return false
      const container = scrollRegionRef.current
      if (!container) return false
      const target = container.querySelector<HTMLElement>(`[data-page-index="${pageIndex}"]`)
      if (!target) return false
      if (typeof target.scrollIntoView === 'function') {
        const prefersReducedMotion =
          typeof window !== 'undefined' &&
          typeof window.matchMedia === 'function' &&
          window.matchMedia('(prefers-reduced-motion: reduce)').matches
        target.scrollIntoView({
          behavior: prefersReducedMotion ? 'auto' : 'smooth',
          block: 'start',
          inline: 'nearest',
        })
      }
      return true
    })
    return () => {
      registerScrollToPage(null)
    }
  }, [registerScrollToPage])

  const changeZoom = (delta: number) => {
    onZoomChange?.(Math.max(0.5, Math.min(2.5, Number((zoom + delta).toFixed(2)))))
  }

  const handleScrollRegionClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!onCanvasBackgroundClick) return
    if (event.target === event.currentTarget) {
      onCanvasBackgroundClick()
    }
  }

  return (
    <ScrollableRegion
      ref={scrollRegionRef}
      variant="custom"
      aria-label={regionLabel}
      onClick={handleScrollRegionClick}
      className={`relative min-h-[280px] min-w-0 overflow-x-auto ${className}`}
    >
      {onZoomChange && !hideZoomControls && (
        <div className="sticky top-2 z-30 mb-2 flex justify-end gap-1">
          <button
            type="button"
            onClick={() => changeZoom(-0.1)}
            className="h-8 w-8 rounded-lg border border-border bg-surface text-sm font-semibold shadow-sm hover:bg-surface-2"
            aria-label="Zoom out"
          >
            −
          </button>
          <span className="inline-flex h-8 min-w-12 items-center justify-center rounded-lg border border-border bg-surface px-2 font-mono text-xs">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            onClick={() => changeZoom(0.1)}
            className="h-8 w-8 rounded-lg border border-border bg-surface text-sm font-semibold shadow-sm hover:bg-surface-2"
            aria-label="Zoom in"
          >
            +
          </button>
          {Math.abs(zoom - 1) > 0.001 && (
            <button
              type="button"
              onClick={() => onZoomChange(1)}
              className="h-8 rounded-lg border border-border bg-surface px-2.5 text-xs font-medium shadow-sm hover:bg-surface-2"
              aria-label="Reset zoom to fit"
            >
              Fit
            </button>
          )}
        </div>
      )}

      {loading && (
        <div className="flex min-h-[240px] items-center justify-center text-xs text-muted">
          Loading PDF…
        </div>
      )}
      {error && isEncrypted && onFileUnlocked ? (
        <div className="flex min-h-[280px] items-center justify-center p-4">
          <InlinePdfUnlockCard
            file={file}
            route={unlockRoute}
            actionVerb={unlockActionVerb}
            onUnlocked={onFileUnlocked}
            onChooseAnotherFile={onChooseAnotherFile}
          />
        </div>
      ) : (
        error && (
          <div className="rounded-lg border border-danger/40 bg-danger-subtle px-3 py-3 text-xs text-danger">
            {error}
          </div>
        )
      )}
      {doc &&
        Array.from({ length: pageCount }, (_, index) => (
          <PdfPageCanvas
            key={`${file.lastModified}-${file.name}-${index}`}
            doc={doc}
            pageIndex={index}
            scale={zoom}
            fitWidth={containerWidth > 0 ? containerWidth : undefined}
            mode={mode}
            renderOverlay={renderPageOverlay ? undefined : renderOverlay}
            overlayData={pageOverlayData?.get(index)}
            renderPageOverlay={renderPageOverlay}
            onDrawBox={onDrawBox}
            onDrawLine={onDrawLine}
            onDrawInk={onDrawInk}
            onPointClick={onPointClick}
            onTextSelection={onTextSelection}
            onCanvasBackgroundClick={onCanvasBackgroundClick}
            textLayerAriaLabel={textLayerAriaLabel}
            onRegisterCommitTextSelection={handleRegisterPageCommit}
          />
        ))}
    </ScrollableRegion>
  )
}
