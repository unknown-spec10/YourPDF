'use client'

import { useEffect, useState, type RefObject } from 'react'
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import { isRenderCancelledError, renderPdfPageToCanvas } from '@/lib/pdfjs'

export interface UseViewportVisibilityOptions {
  /** Skip IntersectionObserver and mark visible immediately (e.g. inside modal zoom previews). */
  eager?: boolean
  /** IntersectionObserver rootMargin for pre-loading frames near the scroll viewport. */
  rootMargin?: string
}

/**
 * Latch a frame element as visible once it nears the viewport.
 *
 * Falls back to visible immediately when `eager` is set or `IntersectionObserver` is unavailable
 * (older browsers and jsdom tests).
 */
export function useViewportVisibility(
  frameRef: RefObject<HTMLElement | null>,
  options: UseViewportVisibilityOptions = {},
): boolean {
  const { eager = false, rootMargin = '400px 0px 400px 0px' } = options
  const [visible, setVisible] = useState(eager)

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
      { rootMargin },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [frameRef, eager, rootMargin])

  return visible
}

export interface UsePdfPageCanvasOptions {
  frameRef: RefObject<HTMLElement | null>
  canvasRef: RefObject<HTMLCanvasElement | null>
  doc: PDFDocumentProxy | null
  /** 1-based page number. */
  page: number
  /** Total pages in `doc` (defaults to `doc.numPages` when omitted). */
  pageCount?: number
  /** Additional clockwise rotation in degrees; omitted from `getViewport` when undefined. */
  rotation?: number
  /** Defer rendering until enabled (defaults to `true`). */
  enabled?: boolean
}

export interface UsePdfPageCanvasResult {
  renderError: boolean
  rendered: boolean
}

/**
 * Measure a frame element with 1px hysteresis and render a PDF.js page onto its canvas.
 *
 * Uses `clientWidth`/`clientHeight` and `ResizeObserver` `contentRect` (not `getBoundingClientRect`)
 * so rotated preview stages do not shrink the canvas twice, falls back to `window.resize` when
 * `ResizeObserver` is unavailable, and delegates HiDPI sizing/cancellation checks to `@/lib/pdfjs`.
 */
export function usePdfPageCanvas({
  frameRef,
  canvasRef,
  doc,
  page,
  pageCount,
  rotation,
  enabled = true,
}: UsePdfPageCanvasOptions): UsePdfPageCanvasResult {
  const [frame, setFrame] = useState({ width: 0, height: 0 })
  const [renderError, setRenderError] = useState(false)
  const [rendered, setRendered] = useState(false)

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
  }, [frameRef])

  const effectivePageCount = pageCount ?? doc?.numPages ?? 0

  useEffect(() => {
    if (!enabled || !doc || effectivePageCount <= 0 || frame.width < 1 || frame.height < 1) return
    let cancelled = false
    let task: RenderTask | null = null
    setRenderError(false)

    const render = async () => {
      const clampedPage = Math.min(Math.max(page, 1), effectivePageCount)
      const pdfPage = await doc.getPage(clampedPage)
      if (cancelled) return

      const effectiveRotation =
        rotation !== undefined ? ((((pdfPage.rotate || 0) + rotation) % 360) + 360) % 360 : undefined
      const base =
        effectiveRotation !== undefined
          ? pdfPage.getViewport({ scale: 1, rotation: effectiveRotation })
          : pdfPage.getViewport({ scale: 1 })
      const scale = Math.min(frame.width / base.width, frame.height / base.height)
      const viewport =
        effectiveRotation !== undefined
          ? pdfPage.getViewport({ scale, rotation: effectiveRotation })
          : pdfPage.getViewport({ scale })
      const canvas = canvasRef.current
      if (!canvas) return

      task = renderPdfPageToCanvas(pdfPage, canvas, viewport, { maxDpr: 2 })
      if (!task) return
      await task.promise
      if (!cancelled) setRendered(true)
    }

    render().catch((reason: unknown) => {
      if (isRenderCancelledError(reason)) return
      if (!cancelled) setRenderError(true)
    })

    return () => {
      cancelled = true
      task?.cancel()
    }
  }, [enabled, doc, page, effectivePageCount, rotation, frame.width, frame.height, canvasRef])

  return { renderError, rendered }
}
