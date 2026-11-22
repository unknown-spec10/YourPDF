'use client'

import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  GlobalWorkerOptions,
  TextLayer,
  getDocument,
  type PDFDocumentProxy,
  type PDFPageProxy,
  type RenderTask,
} from 'pdfjs-dist'
import 'pdfjs-dist/web/pdf_viewer.css'

GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs'

export interface NormalizedRect {
  x0: number
  y0: number
  x1: number
  y1: number
}

export type PdfViewerMode = 'idle' | 'draw' | 'select-text'

interface PdfCanvasViewerProps {
  file: File
  mode: PdfViewerMode
  zoom?: number
  onZoomChange?: (zoom: number) => void
  renderOverlay?: (pageIndex: number, width: number, height: number) => ReactNode
  onDrawBox?: (pageIndex: number, rect: NormalizedRect) => void
  onTextSelection?: (pageIndex: number, rects: NormalizedRect[]) => void
  onDocumentLoaded?: (pageCount: number) => void
  className?: string
}

export interface PdfPageCanvasProps {
  doc: PDFDocumentProxy
  pageIndex: number
  scale: number
  mode: PdfViewerMode
  renderOverlay?: PdfCanvasViewerProps['renderOverlay']
  onDrawBox?: PdfCanvasViewerProps['onDrawBox']
  onTextSelection?: PdfCanvasViewerProps['onTextSelection']
}

export interface PdfDocumentState {
  doc: PDFDocumentProxy | null
  pageCount: number
  error: string | null
  loading: boolean
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

export function PdfPageCanvas({
  doc,
  pageIndex,
  scale,
  mode,
  renderOverlay,
  onDrawBox,
  onTextSelection,
}: PdfPageCanvasProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const [size, setSize] = useState({ width: 595, height: 842 })
  const [draft, setDraft] = useState<NormalizedRect | null>(null)
  const drawing = useRef<{ x: number; y: number } | null>(null)

  useEffect(() => {
    const node = rootRef.current
    if (!node) return
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setVisible(true)
      },
      // Two-page overscan; pages stay mounted once rendered.
      { rootMargin: '800px 0px 800px 0px' },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!visible) return
    let cancelled = false
    let renderTask: RenderTask | null = null
    let textLayer: TextLayer | null = null
    const container = textRef.current

    const render = async () => {
      const page: PDFPageProxy = await doc.getPage(pageIndex + 1)
      if (cancelled) return
      const viewport = page.getViewport({ scale })
      const canvas = canvasRef.current
      if (!canvas || !container) return

      setSize({ width: viewport.width, height: viewport.height })
      const outputScale = window.devicePixelRatio || 1
      canvas.width = Math.floor(viewport.width * outputScale)
      canvas.height = Math.floor(viewport.height * outputScale)
      canvas.style.width = `${viewport.width}px`
      canvas.style.height = `${viewport.height}px`
      const context = canvas.getContext('2d')
      if (!context) return

      renderTask = page.render({
        canvas,
        canvasContext: context,
        viewport,
        transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined,
      })
      await renderTask.promise
      if (cancelled) return

      container.replaceChildren()
      container.style.width = `${viewport.width}px`
      container.style.height = `${viewport.height}px`
      container.style.setProperty('--total-scale-factor', String(viewport.scale))
      textLayer = new TextLayer({
        textContentSource: await page.getTextContent(),
        container,
        viewport,
      })
      await textLayer.render()
    }

    render().catch((error) => {
      if ((error as { name?: string })?.name !== 'RenderingCancelledException') {
        console.error('PDF page render failed', error)
      }
    })

    return () => {
      cancelled = true
      renderTask?.cancel()
      textLayer?.cancel()
      container?.replaceChildren()
    }
  }, [doc, pageIndex, scale, visible])

  const normalizedPoint = (event: React.PointerEvent) => {
    const rect = rootRef.current?.getBoundingClientRect()
    if (!rect) return null
    return {
      x: clamp01((event.clientX - rect.left) / rect.width),
      y: clamp01((event.clientY - rect.top) / rect.height),
    }
  }

  const onPointerDown = (event: React.PointerEvent) => {
    if (mode !== 'draw') return
    const point = normalizedPoint(event)
    if (!point) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drawing.current = point
    setDraft({ x0: point.x, y0: point.y, x1: point.x, y1: point.y })
  }

  const onPointerMove = (event: React.PointerEvent) => {
    if (mode !== 'draw' || !drawing.current) return
    const point = normalizedPoint(event)
    if (!point) return
    const start = drawing.current
    setDraft({
      x0: Math.min(start.x, point.x),
      y0: Math.min(start.y, point.y),
      x1: Math.max(start.x, point.x),
      y1: Math.max(start.y, point.y),
    })
  }

  const onPointerUp = (event: React.PointerEvent) => {
    if (mode !== 'draw' || !drawing.current) return
    const point = normalizedPoint(event)
    const start = drawing.current
    drawing.current = null
    setDraft(null)
    if (!point) return
    const rect = {
      x0: Math.min(start.x, point.x),
      y0: Math.min(start.y, point.y),
      x1: Math.max(start.x, point.x),
      y1: Math.max(start.y, point.y),
    }
    if (rect.x1 - rect.x0 >= 0.004 && rect.y1 - rect.y0 >= 0.004) {
      onDrawBox?.(pageIndex, rect)
    }
  }

  const onTextPointerUp = () => {
    if (mode !== 'select-text' || !onTextSelection) return
    const selection = window.getSelection()
    const container = textRef.current
    if (!selection || selection.isCollapsed || !container || selection.rangeCount === 0) return
    const pageRect = container.getBoundingClientRect()
    if (!pageRect.width || !pageRect.height) return
    const rects: NormalizedRect[] = []
    for (let i = 0; i < selection.rangeCount; i += 1) {
      for (const clientRect of Array.from(selection.getRangeAt(i).getClientRects())) {
        if (clientRect.width <= 0 || clientRect.height <= 0) continue
        const x0 = clamp01((clientRect.left - pageRect.left) / pageRect.width)
        const y0 = clamp01((clientRect.top - pageRect.top) / pageRect.height)
        const x1 = clamp01((clientRect.right - pageRect.left) / pageRect.width)
        const y1 = clamp01((clientRect.bottom - pageRect.top) / pageRect.height)
        if (x1 > x0 && y1 > y0) rects.push({ x0, y0, x1, y1 })
      }
    }
    if (rects.length) onTextSelection(pageIndex, rects)
  }

  return (
    <div
      ref={rootRef}
      data-page-index={pageIndex}
      className="relative mx-auto mb-4 overflow-hidden rounded-md border border-border bg-white shadow-sm last:mb-0"
      style={{ width: size.width, aspectRatio: `${size.width} / ${size.height}` }}
    >
      <canvas ref={canvasRef} className="absolute inset-0 z-0 h-full w-full" />
      <div
        ref={textRef}
        className="textLayer absolute inset-0 z-20"
        style={{ pointerEvents: mode === 'select-text' ? 'auto' : 'none' }}
        onPointerUp={onTextPointerUp}
      />
      <div
        className="absolute inset-0 z-10"
        style={{ pointerEvents: mode === 'draw' ? 'auto' : 'none', cursor: mode === 'draw' ? 'crosshair' : undefined }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      />
      <div className="pointer-events-none absolute inset-0 z-30">
        {renderOverlay?.(pageIndex, size.width, size.height)}
      </div>
      {draft && (
        <div
          className="pointer-events-none absolute z-40 border border-accent bg-[rgba(212,101,55,0.25)]"
          style={{
            left: `${draft.x0 * 100}%`,
            top: `${draft.y0 * 100}%`,
            width: `${(draft.x1 - draft.x0) * 100}%`,
            height: `${(draft.y1 - draft.y0) * 100}%`,
          }}
        />
      )}
      <span className="pointer-events-none absolute bottom-1.5 right-2 z-30 rounded bg-black/55 px-1.5 py-0.5 font-mono text-[10px] text-white">
        {pageIndex + 1}
      </span>
    </div>
  )
}

/**
 * Load a PDF once and expose it to any number of page components.
 *
 * `PdfCanvasViewer` uses this for a single scroll view; the compare page uses the same
 * document handle to render two aligned columns without parsing either file twice.
 */
export function usePdfDocument(
  file: File | null,
  onDocumentLoaded?: (pageCount: number) => void,
): PdfDocumentState {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [pageCount, setPageCount] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const loadedCallback = useRef(onDocumentLoaded)

  useEffect(() => {
    loadedCallback.current = onDocumentLoaded
  }, [onDocumentLoaded])

  useEffect(() => {
    if (!file) {
      setDoc(null)
      setPageCount(0)
      setError(null)
      setLoading(false)
      return
    }

    let cancelled = false
    let loadingTask: ReturnType<typeof getDocument> | null = null
    setLoading(true)
    setError(null)
    setDoc(null)
    setPageCount(0)

    const load = async () => {
      const data = new Uint8Array(await file.arrayBuffer())
      loadingTask = getDocument({ data })
      const loaded = await loadingTask.promise
      if (cancelled) return
      setDoc(loaded)
      setPageCount(loaded.numPages)
      loadedCallback.current?.(loaded.numPages)
      setLoading(false)
    }
    load().catch((reason) => {
      if (!cancelled) {
        setError((reason as Error)?.message || 'Could not open this PDF.')
        setLoading(false)
      }
    })

    return () => {
      cancelled = true
      void loadingTask?.destroy()
    }
  }, [file])

  return { doc, pageCount, error, loading }
}

export default function PdfCanvasViewer({
  file,
  mode,
  zoom = 1,
  onZoomChange,
  renderOverlay,
  onDrawBox,
  onTextSelection,
  onDocumentLoaded,
  className = '',
}: PdfCanvasViewerProps) {
  const { doc, pageCount, error, loading } = usePdfDocument(file, onDocumentLoaded)

  const changeZoom = (delta: number) => {
    onZoomChange?.(Math.max(0.5, Math.min(2.5, Number((zoom + delta).toFixed(2)))))
  }

  return (
    <div className={`relative min-h-[280px] min-w-0 overflow-x-auto ${className}`}>
      {onZoomChange && (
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
        </div>
      )}

      {loading && (
        <div className="flex min-h-[240px] items-center justify-center text-xs text-muted">
          Loading PDF…
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-danger/40 bg-danger-subtle px-3 py-3 text-xs text-danger">
          {error}
        </div>
      )}
      {doc &&
        Array.from({ length: pageCount }, (_, index) => (
          <PdfPageCanvas
            key={`${file.lastModified}-${file.name}-${index}`}
            doc={doc}
            pageIndex={index}
            scale={zoom}
            mode={mode}
            renderOverlay={renderOverlay}
            onDrawBox={onDrawBox}
            onTextSelection={onTextSelection}
          />
        ))}
    </div>
  )
}
