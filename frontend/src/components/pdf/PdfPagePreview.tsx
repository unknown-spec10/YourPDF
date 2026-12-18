'use client'

import { useRef } from 'react'
import { Lock } from 'lucide-react'
import AppLink from '@/components/AppLink'
import { buildUnlockHandoffHref } from '@/lib/toolRoutes'
import { usePdfDocument, type PdfSource } from './usePdfDocument'
import { usePdfPageCanvas, useViewportVisibility } from './usePdfPageCanvas'

interface PdfPagePreviewProps {
  source: PdfSource
  /** 1-based page number. */
  page?: number
  title?: string
  /** Extra classes on the frame, e.g. a blur while a password is set. */
  className?: string
  /** Shown when the file opens but this page cannot be drawn. */
  placeholder?: string
  /** Shown when the PDF requires an open password. */
  encryptedPlaceholder?: string
  /** Optional click handler to hand off an encrypted PDF to `/unlock`. */
  onUnlockHandoff?: () => void
  /** Optional return route used to render a direct link to `/unlock?returnTo=<route>`. */
  returnRoute?: string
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
  encryptedPlaceholder = 'Password-protected PDF',
  onUnlockHandoff,
  returnRoute,
}: PdfPagePreviewProps) {
  const frameRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const visible = useViewportVisibility(frameRef, { rootMargin: '600px 0px 600px 0px' })

  const { doc, pageCount, error, isEncrypted, loading } = usePdfDocument(visible ? source : null)
  const { renderError } = usePdfPageCanvas({ frameRef, canvasRef, doc, page, pageCount })

  const failed = Boolean(error) || renderError
  // A large file can parse for seconds; without this the pane is a blank canvas the
  // whole time, which is indistinguishable from a broken preview.
  const parsing = loading && !doc

  return (
    <div
      ref={frameRef}
      className={`absolute inset-0 flex items-center justify-center overflow-hidden ${className}`}
    >
      {isEncrypted ? (
        <div className="flex flex-col items-center gap-1.5 px-3 text-center">
          <Lock className="h-4 w-4 text-danger" aria-hidden="true" />
          <p className="text-[11px] font-medium leading-snug text-muted">{encryptedPlaceholder}</p>
          {onUnlockHandoff ? (
            <button
              type="button"
              onClick={onUnlockHandoff}
              className="mt-0.5 text-[11px] font-semibold text-accent-text underline underline-offset-2 hover:text-accent cursor-pointer"
            >
              Unlock this PDF
            </button>
          ) : returnRoute ? (
            <AppLink
              href={buildUnlockHandoffHref(returnRoute)}
              className="mt-0.5 text-[11px] font-semibold text-accent-text underline underline-offset-2 hover:text-accent"
            >
              Unlock this PDF
            </AppLink>
          ) : null}
        </div>
      ) : failed ? (
        <p className="px-3 text-center text-[11px] leading-snug text-muted">{placeholder}</p>
      ) : parsing ? (
        <p className="px-3 text-center text-[11px] leading-snug text-muted">Rendering preview.</p>
      ) : (
        <canvas ref={canvasRef} role="img" aria-label={title} className="max-h-full max-w-full" />
      )}
    </div>
  )
}
