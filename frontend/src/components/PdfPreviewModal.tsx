'use client'

import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { ChevronLeft, ChevronRight, Loader2, Minus, Plus, RefreshCw, X } from 'lucide-react'
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import ErrorBoundary from '@/components/ErrorBoundary'

interface PdfPreviewModalProps {
  isOpen: boolean
  onClose: () => void
  pdfUrl: string
  fileName?: string
}

type PdfjsModule = typeof import('pdfjs-dist')

// PDF.js is ~440 KB and this lightbox opens only after a job finishes, yet seventeen tool pages
// import this component. Loading the library statically meant every one of those pages paid for
// it on first paint. The import is deferred until a preview actually opens; the static CSS entry
// is gone with it (the viewer styles live in `components/pdf/PdfCanvasViewer`).
let pdfjsPromise: Promise<PdfjsModule> | null = null

function loadPdfjs(): Promise<PdfjsModule> {
  pdfjsPromise ??= import('pdfjs-dist').then((module) => {
    // Same worker URL as `lib/pdfjs`; set here so this chunk stays self-contained.
    module.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs'
    return module
  })
  return pdfjsPromise
}

const MIN_ZOOM = 50
const MAX_ZOOM = 250
const ZOOM_STEP = 25
// The stage is `p-2 sm:p-4`; subtract the larger gutter so "Fit" never triggers a scrollbar
// just because of padding rounding.
const STAGE_GUTTER = 32

function clampPercent(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value))
}

/**
 * The result lightbox: one crisp PDF.js page on a frameless, blurred backdrop.
 *
 * Deliberately still a native `<dialog>`: `showModal()` owns the focus trap, the inert page,
 * Escape, the back gesture and focus return. The visual shell is a full-viewport overlay inside
 * it, so the browser's PDF toolbar and nested scrollbars are gone while the accessibility
 * behaviour stays. Only the page canvas scrolls, and only when zoom makes it larger than 85vh.
 */
export default function PdfPreviewModal({
  isOpen,
  onClose,
  pdfUrl,
  fileName = 'Document Preview',
}: PdfPreviewModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const renderTaskRef = useRef<RenderTask | null>(null)

  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null)
  const [pageCount, setPageCount] = useState(0)
  const [pageNumber, setPageNumber] = useState(1)
  const [pageSize, setPageSize] = useState<{ width: number; height: number } | null>(null)
  const [zoomMode, setZoomMode] = useState<'fit' | 'custom'>('fit')
  const [zoomPercent, setZoomPercent] = useState(100)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [viewportSize, setViewportSize] = useState({ width: 1024, height: 768 })

  // Open and close the native modal. The dialog element stays mounted so `showModal` can be
  // called the moment React says the lightbox is open.
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (isOpen && !dialog.open) dialog.showModal()
    else if (!isOpen && dialog.open) dialog.close()
  }, [isOpen])

  // A native close (Esc, light dismiss, back gesture) has to be reported upward so React stays
  // the source of truth rather than the dialog drifting out of sync.
  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const handleClose = () => onClose()
    dialog.addEventListener('close', handleClose)
    return () => dialog.removeEventListener('close', handleClose)
  }, [onClose])

  // Load one document per open. PDF.js v6 no longer exposes `destroy()` on the document proxy;
  // destroying the loading task releases the document, transport and worker resources, whether
  // the load is still pending or already settled.
  useEffect(() => {
    if (!isOpen || !pdfUrl) {
      setPdfDoc(null)
      setPageCount(0)
      setPageSize(null)
      setPageNumber(1)
      setZoomMode('fit')
      setZoomPercent(100)
      setLoading(false)
      setError(null)
      return
    }

    let disposed = false
    let loadingTask: { promise: Promise<PDFDocumentProxy>; destroy: () => Promise<void> } | null =
      null

    setPdfDoc(null)
    setPageCount(0)
    setPageSize(null)
    setPageNumber(1)
    setZoomMode('fit')
    setZoomPercent(100)
    setLoading(true)
    setError(null)

    const load = async () => {
      try {
        const { getDocument } = await loadPdfjs()
        if (disposed) return
        loadingTask = getDocument({ url: pdfUrl })
        const doc = await loadingTask.promise
        if (disposed) return
        setPdfDoc(doc)
        setPageCount(doc.numPages)
        setLoading(false)
      } catch {
        if (disposed) return
        setError('This PDF could not be previewed in the browser.')
        setLoading(false)
      }
    }
    void load()

    return () => {
      disposed = true
      renderTaskRef.current?.cancel()
      renderTaskRef.current = null
      void loadingTask?.destroy()
    }
  }, [isOpen, pdfUrl])

  // Fit is relative to the viewport, so a window resize has to re-run the scale calculation.
  useEffect(() => {
    if (!isOpen) return
    const update = () => {
      setViewportSize({ width: window.innerWidth, height: window.innerHeight })
    }
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [isOpen])

  // Page dimensions at 100% (PDF.js scale 1) drive the fit calculation. They are fetched
  // separately from the render so a page with a different size gets its own fit.
  useEffect(() => {
    if (!isOpen || !pdfDoc) {
      setPageSize(null)
      return
    }
    let cancelled = false
    setPageSize(null)
    pdfDoc
      .getPage(pageNumber)
      .then((page) => {
        if (cancelled) return
        const viewport = page.getViewport({ scale: 1 })
        setPageSize({ width: viewport.width, height: viewport.height })
      })
      .catch(() => {
        if (!cancelled) setError('This page could not be rendered.')
      })
    return () => {
      cancelled = true
    }
  }, [isOpen, pdfDoc, pageNumber])

  const fitScale = pageSize
    ? Math.max(
        0.1,
        Math.min(
          (viewportSize.width * 0.9 - STAGE_GUTTER) / pageSize.width,
          (viewportSize.height * 0.85 - STAGE_GUTTER) / pageSize.height,
          3,
        ),
      )
    : 1
  const scale = zoomMode === 'fit' ? fitScale : zoomPercent / 100

  // Render the active page. A page or zoom change cancels the previous render before starting
  // the next, so a slow page cannot paint over a newer one.
  useEffect(() => {
    if (!isOpen || !pdfDoc || !pageSize) return
    let cancelled = false
    setError(null)
    renderTaskRef.current?.cancel()
    renderTaskRef.current = null

    const render = async () => {
      const page = await pdfDoc.getPage(pageNumber)
      if (cancelled) return
      const pageViewport = page.getViewport({ scale })
      const canvas = canvasRef.current
      if (!canvas) return

      const ratio = Math.min(
        window.devicePixelRatio || 1,
        2,
        3200 / Math.max(pageViewport.width, pageViewport.height, 1),
      )
      canvas.width = Math.max(1, Math.floor(pageViewport.width * ratio))
      canvas.height = Math.max(1, Math.floor(pageViewport.height * ratio))
      canvas.style.width = `${pageViewport.width}px`
      canvas.style.height = `${pageViewport.height}px`

      const context = canvas.getContext('2d')
      if (!context) return
      const renderTask = page.render({
        canvas,
        canvasContext: context,
        viewport: pageViewport,
        transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
      })
      renderTaskRef.current = renderTask
      await renderTask.promise
      if (renderTaskRef.current === renderTask) renderTaskRef.current = null
    }

    render().catch((reason: unknown) => {
      if ((reason as { name?: string })?.name === 'RenderingCancelledException') return
      if (!cancelled) setError('This page could not be rendered.')
    })

    return () => {
      cancelled = true
      renderTaskRef.current?.cancel()
      renderTaskRef.current = null
    }
  }, [isOpen, pdfDoc, pageNumber, pageSize, scale])

  // A new page or zoom level starts at the top-left rather than inheriting the old scroll.
  useEffect(() => {
    const node = scrollRef.current
    if (!node) return
    node.scrollTop = 0
    node.scrollLeft = 0
  }, [pageNumber, scale])

  const requestClose = () => {
    const dialog = dialogRef.current
    if (dialog?.open) dialog.close()
    else onClose()
  }

  const goToPage = (next: number) => {
    if (pageCount <= 0) return
    setPageNumber(Math.min(pageCount, Math.max(1, next)))
  }

  const stepZoom = (delta: 1 | -1) => {
    const base = zoomMode === 'fit' ? 100 : zoomPercent
    setZoomMode('custom')
    setZoomPercent(clampPercent(base + delta * ZOOM_STEP))
  }

  const toggleZoom = () => {
    if (zoomMode === 'fit') {
      setZoomMode('custom')
      setZoomPercent(100)
    } else {
      setZoomMode('fit')
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      requestClose()
      return
    }
    if (pageCount <= 1) return
    if (event.key === 'ArrowLeft') {
      event.preventDefault()
      goToPage(pageNumber - 1)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      goToPage(pageNumber + 1)
    }
  }

  const empty = !pdfUrl
  const showHud = pageCount > 0
  const showSpinner = !empty && !error && (loading || !pageSize)

  return (
    <dialog
      ref={dialogRef}
      data-testid="pdf-lightbox-dialog"
      aria-labelledby="pdf-lightbox-title"
      // `closedby` is the declarative light-dismiss attribute; React's types lag behind it.
      {...({ closedby: 'any' } as Record<string, string>)}
      onKeyDown={onKeyDown}
      onCancel={(event) => {
        event.preventDefault()
        requestClose()
      }}
      className="pdf-lightbox fixed inset-0 z-50 m-0 h-dvh w-screen max-h-none max-w-none overflow-hidden border-0 bg-transparent p-0 text-foreground"
    >
      {isOpen && (
        <div
          data-testid="pdf-lightbox-backdrop"
          className="absolute inset-0 flex animate-lightbox-fade items-center justify-center bg-black/65 p-4 backdrop-blur-md sm:p-8"
          onClick={(event) => {
            if (event.target === event.currentTarget) requestClose()
          }}
        >
          <div className="pointer-events-none absolute left-4 top-4 z-20 flex max-w-[calc(100vw-8rem)] animate-lightbox-in items-center gap-2 rounded-full border border-white/15 bg-black/50 px-3 py-1.5 text-xs text-white shadow-lg backdrop-blur-md sm:left-6 sm:top-6">
            <h2 id="pdf-lightbox-title" className="min-w-0 truncate font-medium">
              {fileName}
            </h2>
            {pageCount > 0 && (
              <>
                <span aria-hidden="true" className="text-white/40">
                  ·
                </span>
                <span
                  aria-live="polite"
                  className="shrink-0 font-mono text-[11px] tabular-nums text-white/75"
                >
                  Page {pageNumber} / {pageCount}
                </span>
              </>
            )}
          </div>

          <button
            type="button"
            onClick={requestClose}
            autoFocus
            aria-label="Close preview"
            className="absolute right-4 top-4 z-30 flex h-11 w-11 cursor-pointer animate-lightbox-in items-center justify-center rounded-full border border-white/15 bg-black/50 text-white shadow-lg backdrop-blur-md transition-colors hover:bg-black/70 sm:right-6 sm:top-6"
          >
            <X className="h-5 w-5" />
          </button>

          <div
            ref={scrollRef}
            className="flex max-h-[85vh] max-w-[90vw] animate-lightbox-in overflow-auto overscroll-contain rounded-lg p-2 sm:p-4"
          >
            <ErrorBoundary
              resetKeys={[pdfUrl, pageNumber, isOpen]}
              fallback={({ reset }) => (
                <div
                  role="alert"
                  className="m-auto flex min-h-[180px] w-[min(26rem,80vw)] flex-col items-center justify-center gap-3 rounded-xl border border-white/15 bg-black/55 px-5 py-6 text-center text-white backdrop-blur-md"
                >
                  <p className="text-sm font-semibold">Preview could not render</p>
                  <p className="text-xs leading-relaxed text-white/70">
                    This PDF could not be previewed in your browser, but your file is still ready to download.
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={reset}
                      className="inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-lg border border-white/20 bg-white/10 px-3 text-xs font-semibold text-white transition-colors hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Retry preview</span>
                    </button>
                    {pdfUrl && (
                      <a
                        href={pdfUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex h-9 items-center rounded-lg border border-white/20 bg-white/10 px-3 text-xs font-semibold text-white transition-colors hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        Open PDF in a new tab
                      </a>
                    )}
                  </div>
                </div>
              )}
            >
              {empty ? (
                <div className="m-auto flex min-h-[180px] w-[min(26rem,80vw)] flex-col items-center justify-center gap-2 rounded-xl border border-white/15 bg-black/55 px-5 py-6 text-center text-white backdrop-blur-md">
                  <p className="text-sm font-semibold">No preview URL found.</p>
                  <p className="text-xs text-white/70">
                    The processed file is still ready to download.
                  </p>
                </div>
              ) : error ? (
                <div
                  role="alert"
                  className="m-auto flex min-h-[180px] w-[min(26rem,80vw)] flex-col items-center justify-center gap-3 rounded-xl border border-white/15 bg-black/55 px-5 py-6 text-center text-white backdrop-blur-md"
                >
                  <p className="text-sm font-semibold">Preview unavailable</p>
                  <p className="text-xs leading-relaxed text-white/70">{error}</p>
                  <a
                    href={pdfUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex h-9 items-center rounded-lg border border-white/20 bg-white/10 px-3 text-xs font-semibold text-white transition-colors hover:bg-white/20"
                  >
                    Open PDF in a new tab
                  </a>
                </div>
              ) : showSpinner ? (
                <div className="m-auto flex min-h-[180px] w-[min(20rem,70vw)] flex-col items-center justify-center gap-3 text-white/80" role="status">
                  <Loader2 className="h-6 w-6 animate-spin" />
                  <span className="text-xs">Loading preview…</span>
                </div>
              ) : (
                <canvas
                  ref={canvasRef}
                  data-testid="pdf-preview-canvas"
                  role="img"
                  aria-label={`Preview of page ${pageNumber}`}
                  className="m-auto block max-w-none rounded-lg bg-white shadow-2xl"
                />
              )}
            </ErrorBoundary>
          </div>

          {showHud && (
            <div className="absolute bottom-4 left-1/2 z-30 flex -translate-x-1/2 animate-lightbox-in items-center gap-1 rounded-full border border-white/15 bg-black/60 px-3 py-1.5 text-white shadow-lg backdrop-blur-md sm:bottom-6">
              {pageCount > 1 && (
                <>
                  <button
                    type="button"
                    aria-label="Previous page"
                    onClick={() => goToPage(pageNumber - 1)}
                    disabled={pageNumber <= 1}
                    className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-white/80 transition-colors hover:bg-white/15 hover:text-white disabled:cursor-default disabled:opacity-35"
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </button>
                  <span className="min-w-[48px] text-center font-mono text-xs tabular-nums">
                    {pageNumber} / {pageCount}
                  </span>
                  <button
                    type="button"
                    aria-label="Next page"
                    onClick={() => goToPage(pageNumber + 1)}
                    disabled={pageNumber >= pageCount}
                    className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-white/80 transition-colors hover:bg-white/15 hover:text-white disabled:cursor-default disabled:opacity-35"
                  >
                    <ChevronRight className="h-4 w-4" />
                  </button>
                  <span aria-hidden="true" className="mx-1 h-5 w-px bg-white/20" />
                </>
              )}

              <button
                type="button"
                aria-label="Zoom out"
                onClick={() => stepZoom(-1)}
                disabled={zoomMode === 'custom' && zoomPercent <= MIN_ZOOM}
                className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-white/80 transition-colors hover:bg-white/15 hover:text-white disabled:cursor-default disabled:opacity-35"
              >
                <Minus className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={toggleZoom}
                aria-label={zoomMode === 'fit' ? 'Switch to 100% zoom' : 'Fit page to screen'}
                className="h-9 min-w-[52px] cursor-pointer rounded-full px-2 text-xs font-semibold text-white transition-colors hover:bg-white/15"
              >
                {zoomMode === 'fit' ? 'Fit' : `${zoomPercent}%`}
              </button>
              <button
                type="button"
                aria-label="Zoom in"
                onClick={() => stepZoom(1)}
                disabled={zoomMode === 'custom' && zoomPercent >= MAX_ZOOM}
                className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-white/80 transition-colors hover:bg-white/15 hover:text-white disabled:cursor-default disabled:opacity-35"
              >
                <Plus className="h-4 w-4" />
              </button>
            </div>
          )}
        </div>
      )}
    </dialog>
  )
}
