'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import type { UIEvent } from 'react'
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import { ChevronLeft, ChevronRight } from 'lucide-react'

import { isRenderCancelledError, renderPdfPageToCanvas } from '@/lib/pdfjs'
import { usePdfDocument } from '@/components/pdf/usePdfDocument'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import BeforeAfterSlider from './BeforeAfterSlider'

const DEFAULT_PAGE_WIDTH = 612
const DEFAULT_PAGE_HEIGHT = 792
const MAX_RENDER_PIXELS = 2400

export interface PdfBeforeAfterProps {
  beforeFile: File
  afterBlob: Blob
  beforeLabel?: string
  afterLabel?: string
  beforeDescription?: string
  afterDescription?: string
  /**
   * Controlled 0-based page indices for aligned comparisons. Pass `null` on the side where the
   * page does not exist. When omitted, the slider owns page navigation.
   */
  pageA?: number | null
  pageB?: number | null
  initialPosition?: number
  /** Zoom the comparison opens at. '200' makes resampling/quality differences visible. */
  initialZoom?: 'fit' | '200'
  ariaLabel?: string
}

interface PageSize {
  width: number
  height: number
}

function usePageSize(doc: PDFDocumentProxy | null, pageIndex: number | null): PageSize | null {
  const [size, setSize] = useState<PageSize | null>(null)

  useEffect(() => {
    setSize(null)
    if (!doc || pageIndex == null) return
    let cancelled = false
    doc
      .getPage(pageIndex + 1)
      .then((page) => {
        if (cancelled) return
        const viewport = page.getViewport({ scale: 1 })
        setSize({ width: viewport.width, height: viewport.height })
      })
      .catch(() => {
        if (!cancelled) setSize(null)
      })
    return () => {
      cancelled = true
    }
  }, [doc, pageIndex])

  return size
}

interface PdfPageLayerProps {
  doc: PDFDocumentProxy | null
  pageIndex: number | null
  scale: number
  loading: boolean
  side: 'Before' | 'After'
  description?: string
}

/**
 * One page on one side. The canvas is sized in CSS pixels and backed at device-pixel resolution
 * so the text stays crisp on Retina displays; at 200% the backing store is capped so two pages
 * cannot balloon into hundreds of megabytes.
 *
 * Deliberately not `PdfPageCanvas`: that component owns a text layer, overlays and per-page
 * sizing, while a comparison needs two bare canvases at one shared scale and scroll origin.
 */
function PdfPageLayer({ doc, pageIndex, scale, loading, side, description }: PdfPageLayerProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    setFailed(false)
    if (!doc || pageIndex == null) return
    let cancelled = false
    let renderTask: RenderTask | null = null

    const render = async () => {
      const page = await doc.getPage(pageIndex + 1)
      if (cancelled) return
      const viewport = page.getViewport({ scale })
      const canvas = canvasRef.current
      if (!canvas) return

      renderTask = renderPdfPageToCanvas(page, canvas, viewport, {
        maxDpr: 2,
        maxPixels: MAX_RENDER_PIXELS,
        pixelCapAxis: 'width',
      })
      if (!renderTask) return
      await renderTask.promise
    }

    render().catch((reason: unknown) => {
      if (isRenderCancelledError(reason)) return
      if (!cancelled) setFailed(true)
    })

    return () => {
      cancelled = true
      renderTask?.cancel()
    }
  }, [doc, pageIndex, scale])

  if (!doc || pageIndex == null) {
    return (
      <div className="flex h-[320px] w-[240px] items-center justify-center rounded-md border border-dashed border-border bg-background px-4 text-center text-xs text-muted">
        {loading ? 'Loading page…' : 'No corresponding page'}
      </div>
    )
  }

  if (failed) {
    return (
      <div className="flex h-[320px] w-[240px] items-center justify-center rounded-md border border-dashed border-border bg-background px-4 text-center text-xs text-muted">
        This page could not be rendered.
      </div>
    )
  }

  const canvasLabel = description
    ? `${side} page ${pageIndex + 1}, ${description}`
    : `${side} page ${pageIndex + 1}`

  return (
    <canvas
      ref={canvasRef}
      role="img"
      aria-label={canvasLabel}
      className="block max-w-none bg-white"
    />
  )
}

/**
 * Before/after comparison for PDFs: two synced canvases, one scroll position.
 *
 * The right-hand document is the scroll container; the left-hand document is a viewport-sized
 * overlay whose content is translated by the right side's scroll offsets. That keeps the divider
 * anchored while both pages pan together at 200%.
 */
export default function PdfBeforeAfter({
  beforeFile,
  afterBlob,
  beforeLabel,
  afterLabel,
  beforeDescription,
  afterDescription,
  pageA,
  pageB,
  initialPosition = 50,
  initialZoom = 'fit',
  ariaLabel,
}: PdfBeforeAfterProps) {
  const before = usePdfDocument(beforeFile)
  const afterFile = useMemo(
    () =>
      afterBlob instanceof File
        ? afterBlob
        : new File([afterBlob], 'result.pdf', {
            type: afterBlob.type || 'application/pdf',
          }),
    [afterBlob],
  )
  const after = usePdfDocument(afterFile)

  const frameRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [frameWidth, setFrameWidth] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(420)
  const [scroll, setScroll] = useState({ x: 0, y: 0 })
  const [zoom, setZoom] = useState<'fit' | '200'>(initialZoom)
  const [pageIndex, setPageIndex] = useState(0)

  useEffect(() => {
    const update = () => {
      setFrameWidth(frameRef.current?.clientWidth ?? 0)
      setViewportHeight(Math.max(320, Math.min(window.innerHeight * 0.55, 620)))
    }
    update()
    const node = frameRef.current
    if (node && typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(update)
      observer.observe(node)
      return () => observer.disconnect()
    }
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])

  // A new result starts at page one; page two of the old result is meaningless.
  useEffect(() => {
    setPageIndex(0)
  }, [beforeFile, afterBlob])

  const totalPages = Math.max(before.pageCount, after.pageCount)
  useEffect(() => {
    if (totalPages > 0) setPageIndex((current) => Math.min(current, totalPages - 1))
  }, [totalPages])

  const controlled = pageA !== undefined || pageB !== undefined
  const resolveIndex = (raw: number | null, count: number): number | null =>
    raw != null && raw >= 0 && raw < count ? raw : null
  const indexA = resolveIndex(pageA !== undefined ? pageA : pageIndex, before.pageCount)
  const indexB = resolveIndex(pageB !== undefined ? pageB : pageIndex, after.pageCount)

  const sizeA = usePageSize(before.doc, indexA)
  const sizeB = usePageSize(after.doc, indexB)
  const maxWidth = Math.max(sizeA?.width ?? 0, sizeB?.width ?? 0) || DEFAULT_PAGE_WIDTH
  const maxHeight = Math.max(sizeA?.height ?? 0, sizeB?.height ?? 0) || DEFAULT_PAGE_HEIGHT
  const availableWidth = frameWidth > 0 ? frameWidth : 720
  const fitScale = Math.max(
    0.1,
    Math.min(availableWidth / maxWidth, viewportHeight / maxHeight, 1.5),
  )
  const scale = zoom === 'fit' ? fitScale : Math.min(fitScale * 2, 4)
  const contentWidth = Math.max(availableWidth, maxWidth * scale)
  const contentHeight = Math.max(viewportHeight, maxHeight * scale)
  const isOverflowing =
    zoom === '200' || contentWidth > availableWidth + 1 || contentHeight > viewportHeight + 1

  // Both sides share one scroll origin: reset it whenever the page or zoom changes.
  useEffect(() => {
    setScroll({ x: 0, y: 0 })
    const node = scrollRef.current
    if (node) {
      node.scrollTop = 0
      node.scrollLeft = 0
    }
  }, [indexA, indexB, zoom])

  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    setScroll({ x: event.currentTarget.scrollLeft, y: event.currentTarget.scrollTop })
  }

  const loading = before.loading || after.loading
  const error = before.error ?? after.error

  const footer = (
    <div className="flex items-center justify-between gap-2">
      <div className="flex items-center gap-1">
        {!controlled && totalPages > 1 && (
          <>
            <button
              type="button"
              aria-label="Previous page"
              onClick={() => setPageIndex((current) => Math.max(0, current - 1))}
              disabled={pageIndex <= 0}
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:cursor-default disabled:opacity-40"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="min-w-[56px] text-center font-mono text-xs tabular-nums text-muted">
              {pageIndex + 1} / {totalPages}
            </span>
            <button
              type="button"
              aria-label="Next page"
              onClick={() => setPageIndex((current) => Math.min(totalPages - 1, current + 1))}
              disabled={pageIndex >= totalPages - 1}
              className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:cursor-default disabled:opacity-40"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </>
        )}
      </div>

      <div className="ml-auto flex items-center gap-0.5 rounded-lg border border-border bg-background p-0.5">
        <button
          type="button"
          aria-pressed={zoom === 'fit'}
          onClick={() => setZoom('fit')}
          className={`h-7 cursor-pointer rounded-md px-2.5 text-[11px] font-semibold transition-colors ${
            zoom === 'fit' ? 'bg-surface-2 text-foreground shadow-sm' : 'text-muted hover:text-foreground'
          }`}
        >
          Fit
        </button>
        <button
          type="button"
          aria-pressed={zoom === '200'}
          onClick={() => setZoom('200')}
          className={`h-7 cursor-pointer rounded-md px-2.5 text-[11px] font-semibold transition-colors ${
            zoom === '200' ? 'bg-surface-2 text-foreground shadow-sm' : 'text-muted hover:text-foreground'
          }`}
        >
          200%
        </button>
      </div>
    </div>
  )

  if (error) {
    return (
      <div ref={frameRef} className="w-full min-w-0">
        <div className="flex min-h-[220px] flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border bg-surface px-5 py-8 text-center">
          <p className="text-sm font-semibold">Inline comparison isn&apos;t available</p>
          <p className="max-w-sm text-xs leading-relaxed text-muted">
            This PDF can&apos;t be previewed in the browser. Your processed file is still ready to
            download.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div ref={frameRef} className="w-full min-w-0">
      <BeforeAfterSlider
        beforeLabel={beforeLabel}
        afterLabel={afterLabel}
        initialPosition={initialPosition}
        ariaLabel={ariaLabel}
        handleOnly={isOverflowing}
        footer={footer}
        before={
          <div className="h-full w-full overflow-hidden">
            <div
              className="flex items-center justify-center will-change-transform"
              style={{
                width: `${contentWidth}px`,
                height: `${contentHeight}px`,
                transform: `translate(${-scroll.x}px, ${-scroll.y}px)`,
              }}
            >
              <PdfPageLayer
                doc={before.doc}
                pageIndex={indexA}
                scale={scale}
                loading={before.loading}
                side="Before"
                description={beforeDescription}
              />
            </div>
          </div>
        }
        after={
          <ScrollableRegion
            ref={scrollRef}
            variant="custom"
            aria-label={ariaLabel ? `${ariaLabel} scrollable viewport` : 'Comparison scrollable viewport'}
            className="w-full overflow-auto"
            style={{ height: `${viewportHeight}px` }}
            onScroll={onScroll}
          >
            <div
              className="flex items-center justify-center"
              style={{ width: `${contentWidth}px`, height: `${contentHeight}px` }}
            >
              <PdfPageLayer
                doc={after.doc}
                pageIndex={indexB}
                scale={scale}
                loading={after.loading}
                side="After"
                description={afterDescription}
              />
            </div>
          </ScrollableRegion>
        }
      />
      {loading && (
        <p className="mt-2 text-center text-[11px] text-muted" role="status">
          Preparing pages…
        </p>
      )}
    </div>
  )
}
