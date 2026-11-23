'use client'

import { lazy, Suspense, useId, useState } from 'react'
import { Columns2 } from 'lucide-react'

/**
 * PDF.js is a large client-only dependency. The slider is behind a toggle, so the chunk is
 * fetched only when the user asks for it rather than on every visit to the result screen.
 */
const PdfBeforeAfter = lazy(() => import('./PdfBeforeAfter'))

export interface ResultCompareProps {
  beforeFile: File
  afterBlob: Blob
  beforeLabel?: string
  afterLabel?: string
  defaultOpen?: boolean
}

/**
 * Collapsed "Compare before / after" affordance for a result card.
 *
 * Tools whose result is a modified version of the upload (redact, watermark) should not load a
 * second PDF.js document unless the user asks to inspect it, so the slider mounts on demand.
 */
export default function ResultCompare({
  beforeFile,
  afterBlob,
  beforeLabel,
  afterLabel,
  defaultOpen = false,
}: ResultCompareProps) {
  const [open, setOpen] = useState(defaultOpen)
  const panelId = useId()

  return (
    <div className="flex w-full min-w-0 flex-col items-center gap-3">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-xl border border-border bg-surface px-3 text-xs font-semibold text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
      >
        <Columns2 className="h-3.5 w-3.5" />
        {open ? 'Hide before / after' : 'Compare before / after'}
      </button>
      {open && (
        <div id={panelId} className="w-full min-w-0">
          <Suspense
            fallback={
              <div className="flex min-h-[220px] items-center justify-center rounded-xl border border-dashed border-border bg-surface text-xs text-muted">
                Loading comparison…
              </div>
            }
          >
            <PdfBeforeAfter
              beforeFile={beforeFile}
              afterBlob={afterBlob}
              beforeLabel={beforeLabel}
              afterLabel={afterLabel}
            />
          </Suspense>
        </div>
      )}
    </div>
  )
}
