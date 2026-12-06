'use client'

import { useEffect, useRef, useState } from 'react'
import type { RenderTask } from 'pdfjs-dist'
import { usePdfDocument, type PdfSource } from './usePdfDocument'

interface PdfPagePreviewProps {
  source: PdfSource
  /** 1-based page number. */
  page?: number
  title?: string
  /** Extra classes on the frame, e.g. a blur while a password is set. */
  className?: string
  /** Shown when the file opens but this page cannot be drawn. */
  placeholder?: string
}

/**
 * One rendered PDF page, used wherever a preview is a picture rather than a document.
 *
 * These panes used to embed the file in an iframe element and rely on the browser's built-in
 * PDF viewer. That viewer is a desktop feature: Chrome/Android and Firefox/Android do not render
 * a PDF inside a frame at all, they show a download card carrying the blob URL's UUID and an
 * "Open" button, so every preview pane was blank on a phone. PDF.js draws a canvas instead, so
 * there is no plugin dependency and a phone shows the same page a desktop does.
 *
 * The canvas fills its positioned parent and letterboxes the page, which also replaced the
 * `-top-1 -right-[24px] w-[calc(100%+24px)]` crop the old tiles used to hide the viewer chrome.
 * Parsing starts only when the frame scrolls near the viewport; a capped grid of thumbnails
 * therefore does not read ten documents at once.
 */
export default function PdfPagePreview({
  source,
  page = 1,
  title = 'Page preview',
  className = '',
  placeholder = 'Preview unavailable.',
}: PdfPagePreviewProps) {
  const frameRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [visible, setVisible] = useState(false)
  const [frame, setFrame] = useState({ width: 0, height: 0 })
  const [renderError, setRenderError] = useState(false)

  const { doc, pageCount, error, loading } = usePdfDocument(visible ? source : null)

  useEffect(() => {
    const node = frameRef.current
    if (!node) return
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
    } else {
      const observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            setVisible(true)
            observer.disconnect()
          }
        },
        { rootMargin: '600px 0px 600px 0px' },
      )
      observer.observe(node)
      return () => observer.disconnect()
    }
  }, [])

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
    // `clientWidth`/`contentRect`, not `getBoundingClientRect`: a rotated preview stage
    // transforms its descendants, and the bounding box would then report the rotated page and
    // shrink the canvas twice.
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
    if (!doc || pageCount <= 0 || frame.width < 1 || frame.height < 1) return
    let cancelled = false
    let task: RenderTask | null = null
    setRenderError(false)

    const render = async () => {
      const pdfPage = await doc.getPage(Math.min(Math.max(page, 1), pageCount))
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
  }, [doc, page, pageCount, frame.width, frame.height])

  const failed = Boolean(error) || renderError
  // A large file can parse for seconds; without this the pane is a blank canvas the
  // whole time, which is indistinguishable from a broken preview.
  const parsing = loading && !doc

  return (
    <div
      ref={frameRef}
      className={`absolute inset-0 flex items-center justify-center overflow-hidden ${className}`}
    >
      {failed ? (
        <p className="px-3 text-center text-[11px] leading-snug text-muted">{placeholder}</p>
      ) : parsing ? (
        <p className="px-3 text-center text-[11px] leading-snug text-muted">Rendering preview.</p>
      ) : (
        <canvas ref={canvasRef} role="img" aria-label={title} className="max-h-full max-w-full" />
      )}
    </div>
  )
}
