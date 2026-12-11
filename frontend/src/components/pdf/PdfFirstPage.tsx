'use client'

import type { CSSProperties, ReactNode } from 'react'
import { PreviewTriggerButton } from '@/components/tool/PreviewTriggerButton'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import PdfPagePreview from './PdfPagePreview'

interface PdfFirstPageProps {
  /** Source file; the component owns (and revokes) the object URL it creates. */
  file?: File | Blob | null
  /** Pre-created object URL, when the page already needs one elsewhere. Wins over `file`. */
  url?: string | null
  page?: number
  title?: string
  /** Accessible label for the preview button when `onClick` is provided. */
  buttonAriaLabel?: string
  /** Extra classes on the aspect-ratio frame, e.g. a rotation transform. */
  className?: string
  /**
   * Replaces the default width cap. Passed as one class string so a page that needs a
   * viewport-relative cap (`max-w-[min(560px,39vh)]`) does not end up with two competing
   * `max-w-*` utilities whose winner depends on stylesheet order.
   */
  frameWidthClassName?: string
  /** Shown while there is no URL yet. */
  placeholder?: string
  /** Overlay content rendered above the page. Position it yourself against the frame. */
  children?: ReactNode
  /** Extra classes on the rendered page itself, e.g. a blur while a password is set. */
  previewClassName?: string
  /** Click handler on the frame (e.g. open the zoom dialog). Overlays may still opt in. */
  onClick?: () => void
  /** Inline style on the frame, e.g. `container-type` for size-relative overlays. */
  style?: CSSProperties
}

/**
 * The "first page of the uploaded PDF" preview.
 *
 * Nineteen copies of this markup existed across thirteen pages, and they had already drifted:
 * some kept `pointer-events-none`, one opted back into pointer events, two added a rotation
 * transform. One component means the wheel/pointer policy (`globals.css`) is applied once.
 *
 * The page is drawn by PDF.js rather than embedded as a browser document: a phone browser has no
 * built-in PDF viewer, so an embedded file renders as a download card instead of a page.
 *
 * `children` is the overlay slot: pages that stamp something over the page (a lock hint, a live
 * watermark, position badges) keep that markup local while the frame stays shared. The slot adds
 * no pointer policy of its own - an overlay that must stay click-through says so itself.
 */
export default function PdfFirstPage({
  file,
  url,
  page = 1,
  title = 'First page preview',
  buttonAriaLabel,
  className = '',
  frameWidthClassName = 'max-w-[560px]',
  placeholder = 'Reading document.',
  children,
  previewClassName = '',
  onClick,
  style,
}: PdfFirstPageProps) {
  const owned = useObjectUrl(file ?? null)
  const src = url ?? owned

  const frameClassName = `relative block mx-auto aspect-[3/4] w-full ${frameWidthClassName} overflow-hidden rounded-lg border border-card-border bg-background ${className}`
  const content = (
    <>
      {src ? (
        <PdfPagePreview source={src} page={page} title={title} className={previewClassName} />
      ) : (
        <div className="flex h-full items-center justify-center text-xs text-muted">
          {placeholder}
        </div>
      )}
      {children}
    </>
  )

  if (onClick) {
    return (
      <PreviewTriggerButton
        onClick={onClick}
        aria-label={buttonAriaLabel ?? `Zoom ${title}`}
        style={style}
        className={frameClassName}
      >
        {content}
      </PreviewTriggerButton>
    )
  }

  return (
    <div style={style} className={frameClassName}>
      {content}
    </div>
  )
}
