'use client'

import { useObjectUrl } from '@/hooks/useObjectUrl'

interface PdfFirstPageProps {
  /** Source file; the component owns (and revokes) the object URL it creates. */
  file?: File | Blob | null
  /** Pre-created object URL, when the page already needs one elsewhere. Wins over `file`. */
  url?: string | null
  page?: number
  title?: string
  /** Extra classes on the aspect-ratio frame, e.g. a rotation transform. */
  className?: string
  /** Shown while there is no URL yet. */
  placeholder?: string
}

/**
 * The "first page of the uploaded PDF" preview.
 *
 * Nineteen copies of this markup existed across thirteen pages, and they had already drifted:
 * some kept `pointer-events-none`, one opted back into pointer events, two added a rotation
 * transform. One component means the wheel/pointer policy (`globals.css`) is applied once.
 */
export default function PdfFirstPage({
  file,
  url,
  page = 1,
  title = 'First page preview',
  className = '',
  placeholder = 'Reading document…',
}: PdfFirstPageProps) {
  const owned = useObjectUrl(file ?? null)
  const src = url ?? owned

  return (
    <div
      className={`relative mx-auto aspect-[3/4] w-full max-w-[560px] overflow-hidden rounded-lg border border-card-border bg-background ${className}`}
    >
      {src ? (
        <iframe
          loading="lazy"
          src={`${src}#page=${page}&toolbar=0&navpanes=0&scrollbar=0&view=Fit`}
          className="pointer-events-none absolute inset-0 h-full w-full border-0"
          title={title}
        />
      ) : (
        <div className="flex h-full items-center justify-center text-xs text-muted">
          {placeholder}
        </div>
      )}
    </div>
  )
}
