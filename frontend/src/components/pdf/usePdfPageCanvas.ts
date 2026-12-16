'use client'

import { useEffect, useRef, useState, type RefObject } from 'react'
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
import { isRenderCancelledError, renderPdfPageToCanvas } from '@/lib/pdfjs'

const FRAME_SIZE_QUANTUM_PX = 8

interface SharedVisibilityObserver {
  observer: IntersectionObserver
  callbacks: Map<Element, (isIntersecting: boolean) => void>
}

const sharedVisibilityObservers = new Map<string, SharedVisibilityObserver>()

function observeViewportVisibility(
  element: Element,
  rootMargin: string,
  once: boolean,
  onChange: (isIntersecting: boolean) => void,
): () => void {
  let entry = sharedVisibilityObservers.get(rootMargin)
  if (!entry) {
    const callbacks = new Map<Element, (isIntersecting: boolean) => void>()
    const observer = new IntersectionObserver(
      (ioEntries) => {
        for (const ioEntry of ioEntries) {
          callbacks.get(ioEntry.target)?.(ioEntry.isIntersecting)
        }
      },
      { rootMargin },
    )
    entry = { observer, callbacks }
    sharedVisibilityObservers.set(rootMargin, entry)
  }

  const pool = entry
  let disposed = false
  const cleanup = () => {
    if (disposed) return
    disposed = true
    pool.callbacks.delete(element)
    pool.observer.unobserve?.(element)
    if (pool.callbacks.size === 0) {
      pool.observer.disconnect()
      if (sharedVisibilityObservers.get(rootMargin) === pool) {
        sharedVisibilityObservers.delete(rootMargin)
      }
    }
  }

  pool.callbacks.set(element, (isIntersecting) => {
    if (once) {
      if (isIntersecting) {
        onChange(true)
        cleanup()
      }
    } else {
      onChange(isIntersecting)
    }
  })
  pool.observer.observe(element)

  return cleanup
}

interface SharedResizeObserver {
  observer: ResizeObserver
  callbacks: Map<Element, (width: number, height: number) => void>
}

let sharedResizeObserver: SharedResizeObserver | null = null

function observeElementResize(
  element: Element,
  onResize: (width: number, height: number) => void,
): () => void {
  if (!sharedResizeObserver) {
    const callbacks = new Map<Element, (width: number, height: number) => void>()
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const rect = entry.contentRect
        if (rect) {
          callbacks.get(entry.target)?.(rect.width, rect.height)
        }
      }
    })
    sharedResizeObserver = { observer, callbacks }
  }

  const pool = sharedResizeObserver
  let disposed = false
  pool.callbacks.set(element, onResize)
  pool.observer.observe(element)

  return () => {
    if (disposed) return
    disposed = true
    pool.callbacks.delete(element)
    pool.observer.unobserve?.(element)
    if (pool.callbacks.size === 0) {
      pool.observer.disconnect()
      if (sharedResizeObserver === pool) {
        sharedResizeObserver = null
      }
    }
  }
}

function quantizeFrameDimension(value: number): number {
  if (!Number.isFinite(value) || value < 1) return 0
  return Math.max(
    FRAME_SIZE_QUANTUM_PX,
    Math.round(value / FRAME_SIZE_QUANTUM_PX) * FRAME_SIZE_QUANTUM_PX,
  )
}

export interface UseViewportVisibilityOptions {
  /** Skip IntersectionObserver and mark visible immediately (e.g. inside modal zoom previews). */
  eager?: boolean
  /** IntersectionObserver rootMargin for pre-loading frames near the scroll viewport. */
  rootMargin?: string
  /** Latch visible once on first intersection (defaults to `true`); pass `false` for bidirectional tracking. */
  once?: boolean
}

/**
 * Track whether a frame element is near the viewport via a shared `IntersectionObserver` pool
 * keyed by `rootMargin`.
 *
 * Defaults to latching (`once: true`) so document-owning previews keep their parsed handles once
 * seen; pass `once: false` to track enter/exit bidirectionally. Falls back to visible immediately
 * when `eager` is set or `IntersectionObserver` is unavailable (older browsers and jsdom tests).
 */
export function useViewportVisibility(
  frameRef: RefObject<HTMLElement | null>,
  options: UseViewportVisibilityOptions = {},
): boolean {
  const { eager = false, rootMargin = '400px 0px 400px 0px', once = true } = options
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
    return observeViewportVisibility(node, rootMargin, once, setVisible)
  }, [frameRef, eager, rootMargin, once])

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
 * Measure an enabled frame element with 8px quantization via a shared `ResizeObserver` and render
 * a PDF.js page onto its canvas, evicting the canvas backing store when `enabled` turns `false`.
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
  const lastCanvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    if (!enabled) return
    const node = frameRef.current
    if (!node) return
    const apply = (width: number, height: number) => {
      const nextWidth = quantizeFrameDimension(width)
      const nextHeight = quantizeFrameDimension(height)
      setFrame((previous) =>
        previous.width === nextWidth && previous.height === nextHeight
          ? previous
          : { width: nextWidth, height: nextHeight },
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
    return observeElementResize(node, apply)
  }, [frameRef, enabled])

  const effectivePageCount = pageCount ?? doc?.numPages ?? 0

  useEffect(() => {
    if (!enabled) {
      const canvas = canvasRef.current ?? lastCanvasRef.current
      if (canvas) {
        canvas.width = 0
        canvas.height = 0
      }
      lastCanvasRef.current = null
      setRendered(false)
      return
    }
    if (!doc || effectivePageCount <= 0 || frame.width < 1 || frame.height < 1) return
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
      lastCanvasRef.current = canvas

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
      // No zeroing here: dep changes (e.g. page or rotation) would flash a blank canvas, and
      // eviction zeroing already happens in the !enabled branch above.
    }
  }, [enabled, doc, page, effectivePageCount, rotation, frame.width, frame.height, canvasRef])

  return { renderError, rendered }
}
