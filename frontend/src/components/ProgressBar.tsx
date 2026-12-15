'use client'

import { useEffect, useState } from 'react'
import { cancelActiveJob } from '@/lib/api'

interface ProgressBarProps {
  message: string
  /** Optional cancel handler for callers managing their own AbortController. Falls back to cancelActiveJob(). */
  onCancel?: () => void
}

/**
 * Busy state built on a native `<progress>` element.
 *
 * The element is the semantic source of truth: without a `value` attribute it is indeterminate,
 * which assistive technology announces as such, and the styled ring is only paint on top. The
 * previous version was three animated divs with a hand-maintained `aria-valuenow`, which was
 * simultaneously wrong (it claimed 50%) and invisible to the accessibility tree when it changed.
 */
export default function ProgressBar({ message, onCancel }: ProgressBarProps) {
  const [elapsed, setElapsed] = useState(0)

  useEffect(() => {
    const started = Date.now()
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(timer)
  }, [])

  return (
    <div className="flex w-full items-center gap-3 py-4">
      <progress className="spinner shrink-0" aria-label={message} />

      {/* Live announcements are owned by the parent's persistent LiveStatusRegion so busy
          messages are never announced twice when ProgressBar mounts. */}
      <span className="min-w-0 flex-1 text-[13px] font-medium text-muted">
        {message}
      </span>

      {elapsed >= 5 && (
        // aria-hidden: a per-second counter inside a live region would chatter.
        <span aria-hidden="true" className="shrink-0 font-mono text-xs tabular-nums text-foreground">
          {elapsed}s
        </span>
      )}

      <button
        type="button"
        onClick={() => {
          if (onCancel) {
            onCancel()
          } else {
            void cancelActiveJob()
          }
        }}
        title="Stops waiting in this tab. The server may still finish the job."
        className="shrink-0 cursor-pointer rounded-lg px-2.5 py-1 text-xs font-semibold text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
      >
        Stop waiting
      </button>
    </div>
  )
}
