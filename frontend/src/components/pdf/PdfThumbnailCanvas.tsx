'use client'

import { memo, useRef } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { usePdfPageCanvas, useViewportVisibility } from './usePdfPageCanvas'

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
function PdfThumbnailCanvas({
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
  const visible = useViewportVisibility(frameRef, {
    eager,
    rootMargin: '400px 0px 400px 0px',
    once: false,
  })
  const { renderError, rendered } = usePdfPageCanvas({
    frameRef,
    canvasRef,
    doc,
    page,
    rotation,
    enabled: visible,
  })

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

export default memo(PdfThumbnailCanvas)
