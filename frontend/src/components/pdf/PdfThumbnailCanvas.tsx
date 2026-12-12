'use client'

import { useEffect, useRef, useState } from 'react'
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'

export interface PdfThumbnailCanvasProps {
  /** Shared PDF.js document handle parsed once by `usePdfDocumentCache`. */
  doc: PDFDocumentProxy | null
  /** 1-based page number. */
  page: number
  /** Additional clockwise rotation in 90-degree increments (0, 90, 180, 270). */
  rotation?: number
  title?: string
  className?: string
  placeholder?: string
  /** Skip IntersectionObserver (used inside modal zoom previews). */
  eager?: boolean
}

/**
 * Lazy-rendered PDF page thumbnail backed by a shared `PDFDocumentProxy`.
 *
 * Uses `IntersectionObserver` so long documents (30–100+ pages) only rasterise tiles near
 * the scroll viewport, and applies per-page rotation directly through PDF.js's viewport so
 * landscape and portrait rotations stay crisp and centred inside the tile frame.
 */
export default function PdfThumbnailCanvas({
  doc,
  page,
  rotation = 0,
  title = 'Page preview',
  className = '',
  placeholder = 'Preview unavailable.',
  eager = false,
}: PdfThumbnailCanvasProps) {
  const frameRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [visible, setVisible] = useState(eager)
  const [frame, setFrame] = useState({ width: 0, height: 0 })
  const [renderError, setRenderError] = useState(false)
  const [rendered, setRendered] = useState(false)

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
    if (!visible || !doc || frame.width < 1 || frame.height < 1) return
    let cancelled = false
    let task: RenderTask | null = null
    setRenderError(false)

    const render = async () => {
      const clampedPage = Math.min(Math.max(page, 1), doc.numPages)
      const pdfPage = await doc.getPage(clampedPage)
      if (cancelled) return

      const effectiveRotation = ((pdfPage.rotate || 0) + rotation + 360) % 360
      const base = pdfPage.getViewport({ scale: 1, rotation: effectiveRotation })
      const scale = Math.min(frame.width / base.width, frame.height / base.height)
      const viewport = pdfPage.getViewport({ scale, rotation: effectiveRotation })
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
      if (!cancelled) setRendered(true)
    }

    render().catch((reason: unknown) => {
      if ((reason as { name?: string })?.name === 'RenderingCancelledException') return
      if (!cancelled) setRenderError(true)
    })

    return () => {
      cancelled = true
      task?.cancel()
    }
  }, [visible, doc, page, rotation, frame.width, frame.height])

  return (
    <div
      ref={frameRef}
      className={`absolute inset-0 flex items-center justify-center overflow-hidden ${className}`}
    >
      {renderError ? (
        <p className="px-2 text-center text-[11px] leading-snug text-muted">{placeholder}</p>
      ) : !doc || !visible ? (
        <div
          aria-hidden="true"
          className="h-full w-full animate-pulse rounded-sm bg-surface-2/70"
        />
      ) : (
        <canvas
          ref={canvasRef}
          role="img"
          aria-label={title}
          className={`max-h-full max-w-full rounded-[2px] bg-white shadow-sm transition-opacity duration-150 ${
            rendered ? 'opacity-100' : 'opacity-0'
          }`}
        />
      )}
    </div>
  )
}
