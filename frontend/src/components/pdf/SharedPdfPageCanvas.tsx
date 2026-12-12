'use client'

import { useEffect, useRef, useState } from 'react'
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'

interface SharedPdfPageCanvasProps {
  /** Shared PDFDocumentProxy handle loaded once by `usePdfDocument`. */
  doc: PDFDocumentProxy | null
  pageCount: number
  loading: boolean
  error: string | null
  /** 1-based page number to render. */
  page: number
  title?: string
  placeholder?: string
  className?: string
  /** Skip IntersectionObserver (e.g. inside an already-open ZoomDialog). */
  eager?: boolean
}

/**
 * Renders one PDF page onto a canvas using an externally shared `PDFDocumentProxy`.
 *
 * Unlike `PdfPagePreview`, this component never calls `usePdfDocument` itself, so
 * a board of dozens or hundreds of thumbnails shares a single parsed PDF.js document
 * instance and renders lazily as tiles approach the viewport.
 */
export default function SharedPdfPageCanvas({
  doc,
  pageCount,
  loading,
  error,
  page,
  title = 'Page preview',
  placeholder = 'Preview unavailable.',
  className = '',
  eager = false,
}: SharedPdfPageCanvasProps) {
  const frameRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [visible, setVisible] = useState(eager)
  const [frame, setFrame] = useState({ width: 0, height: 0 })
  const [renderError, setRenderError] = useState(false)

  useEffect(() => {
    if (eager) {
      setVisible(true)
      return
    }
    const node = frameRef.current
    if (!node) return
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true)
          observer.disconnect()
        }
      },
      { rootMargin: '400px 0px 400px 0px' },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [eager])

  useEffect(() => {
    const node = frameRef.current
    if (!node) return
    const apply = (width: number, height: number) => {
      setFrame((previous) =>
        Math.abs(previous.width - width) < 1 && Math.abs(previous.height - height) < 1
          ? previous
          : { width, height },
      )
    }
    apply(node.clientWidth, node.clientHeight)
    if (typeof ResizeObserver === 'undefined') {
      const measure = () => apply(node.clientWidth, node.clientHeight)
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (rect) apply(rect.width, rect.height)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!visible || !doc || pageCount <= 0 || frame.width < 1 || frame.height < 1) return
    let cancelled = false
    let task: RenderTask | null = null
    setRenderError(false)

    const render = async () => {
      const targetPage = Math.min(Math.max(page, 1), pageCount)
      const pdfPage = await doc.getPage(targetPage)
      if (cancelled) return
      const base = pdfPage.getViewport({ scale: 1 })
      const scale = Math.min(frame.width / base.width, frame.height / base.height)
      const viewport = pdfPage.getViewport({ scale })
      const canvas = canvasRef.current
      if (!canvas) return

      const ratio = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = Math.max(1, Math.floor(viewport.width * ratio))
      canvas.height = Math.max(1, Math.floor(viewport.height * ratio))
      canvas.style.width = `${viewport.width}px`
      canvas.style.height = `${viewport.height}px`

      const context = canvas.getContext('2d')
      if (!context) return
      task = pdfPage.render({
        canvas,
        canvasContext: context,
        viewport,
        transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
      })
      await task.promise
    }

    render().catch((reason: unknown) => {
      if ((reason as { name?: string })?.name === 'RenderingCancelledException') return
      if (!cancelled) setRenderError(true)
    })

    return () => {
      cancelled = true
      task?.cancel()
    }
  }, [visible, doc, page, pageCount, frame.width, frame.height])

  const failed = Boolean(error) || renderError
  const parsing = loading && !doc

  return (
    <div
      ref={frameRef}
      className={`absolute inset-0 flex items-center justify-center overflow-hidden ${className}`}
    >
      {failed ? (
        <p className="px-3 text-center text-[11px] leading-snug text-muted">{placeholder}</p>
      ) : parsing ? (
        <p className="px-3 text-center text-[11px] leading-snug text-muted">Rendering preview…</p>
      ) : (
        <canvas ref={canvasRef} role="img" aria-label={title} className="max-h-full max-w-full" />
      )}
    </div>
  )
}
