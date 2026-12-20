'use client'

import { useId } from 'react'
import { Loader2, Wrench } from 'lucide-react'
import AppLink from '@/components/AppLink'
import { useInlinePdfRepair } from '@/hooks/useInlinePdfRepair'
import { useToolHandoffs } from '@/hooks/useToolHandoffs'
import { buildRepairHandoffHref } from '@/lib/toolRoutes'

export interface InlinePdfRepairCardProps {
  /** Damaged PDF File to repair via `/api/v1/repair` with `mode="auto"`. */
  file: File
  /** Current tool route (e.g. `/compare`) used for the fallback `/repair?returnTo=` handoff. */
  route: string
  /** Called with the newly repaired `File` so the workspace can swap it in place. */
  onRepaired: (repairedFile: File) => void
  /** Optional notification while a repair request is in flight. */
  onRepairBusyChange?: (busy: boolean) => void
  /** Optional handler for choosing another file or removing this damaged file. */
  onChooseAnotherFile?: () => void
  /** Label for the secondary file-reset button (default: "Choose another file"). */
  chooseAnotherLabel?: string
  /** Verb inserted into the helper copy (e.g. "comparing"). */
  actionVerb?: string
  /** Optional file badge (e.g. "Modified PDF · broken.pdf") for multi-file workflows. */
  fileLabel?: string
  /** Optional compact styling for tighter containers (e.g. Compare). */
  compact?: boolean
  /** Disable all repair actions while another operation is active. */
  disabled?: boolean
  /** Optional override for the secondary "Open Repair PDF" fallback button. */
  onOpenRepairFallback?: () => void
  /** Busy state when `onOpenRepairFallback` is controlled by the parent. */
  fallbackBusy?: boolean
  /** Hide the secondary "Open Repair PDF" button. */
  hideFallbackButton?: boolean
  className?: string
}

export default function InlinePdfRepairCard({
  file,
  route,
  onRepaired,
  onRepairBusyChange,
  onChooseAnotherFile,
  chooseAnotherLabel = 'Choose another file',
  actionVerb = 'processing',
  fileLabel,
  compact = false,
  disabled = false,
  onOpenRepairFallback,
  fallbackBusy = false,
  hideFallbackButton = false,
  className = '',
}: InlinePdfRepairCardProps) {
  const errorId = useId()
  const { isRepairing, error, repair } = useInlinePdfRepair({
    file,
    onRepaired,
  })
  const { repairBusy, repairError, handoffToRepair } = useToolHandoffs(route)
  const fallbackHref = buildRepairHandoffHref(route)
  const controlsDisabled = isRepairing || disabled
  const effectiveFallbackBusy = onOpenRepairFallback ? fallbackBusy : Boolean(repairBusy)

  const handleRepair = () => {
    if (disabled) return
    onRepairBusyChange?.(true)
    void repair().finally(() => {
      onRepairBusyChange?.(false)
    })
  }

  return (
    <div
      data-testid="inline-pdf-repair-card"
      className={`w-full rounded-xl border border-card-border bg-surface text-left shadow-sm ${
        compact ? 'p-4' : 'max-w-[420px] p-6'
      } ${className}`}
    >
      <div className={`flex flex-col ${compact ? 'gap-3.5' : 'gap-5'}`}>
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-2 text-accent-text">
            <Wrench className="h-[18px] w-[18px]" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            {fileLabel && (
              <p className="truncate font-mono text-[11px] font-medium text-muted" title={fileLabel}>
                {fileLabel}
              </p>
            )}
            <h3 className="text-[15px] font-semibold leading-snug text-foreground">
              This PDF appears damaged
            </h3>
            <p className="text-xs leading-relaxed text-muted">
              Repair this file in place to continue {actionVerb}, or open Repair PDF for deep
              rebuild options.
            </p>
          </div>
        </div>

        {error && (
          <p
            id={errorId}
            role="alert"
            className="rounded-lg border border-danger/40 bg-danger-subtle px-3 py-2 text-xs font-medium text-danger"
          >
            {error}
          </p>
        )}

        <button
          type="button"
          onClick={handleRepair}
          disabled={controlsDisabled}
          aria-describedby={error ? errorId : undefined}
          className="inline-flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-lg bg-accent px-4 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:cursor-not-allowed disabled:opacity-60"
        >
          {isRepairing ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              <span>Repairing PDF...</span>
            </>
          ) : (
            <>
              <Wrench className="h-4 w-4" aria-hidden="true" />
              <span>Repair &amp; continue</span>
            </>
          )}
        </button>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
          {onChooseAnotherFile ? (
            <button
              type="button"
              onClick={onChooseAnotherFile}
              disabled={controlsDisabled}
              className="inline-flex h-8 cursor-pointer items-center justify-center rounded-lg border border-border bg-surface-2 px-3 text-xs font-medium text-foreground transition-colors hover:bg-border/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            >
              {chooseAnotherLabel}
            </button>
          ) : (
            <span />
          )}

          {!hideFallbackButton ? (
            <button
              type="button"
              onClick={() => {
                if (onOpenRepairFallback) {
                  onOpenRepairFallback()
                } else {
                  void handoffToRepair(file)
                }
              }}
              disabled={controlsDisabled || effectiveFallbackBusy}
              className="cursor-pointer text-xs font-medium text-muted underline underline-offset-4 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            >
              {effectiveFallbackBusy ? 'Opening Repair PDF...' : 'Open Repair PDF'}
            </button>
          ) : null}
        </div>

        {repairError && (
          <div
            role="alert"
            className="flex flex-col gap-1.5 rounded-lg border border-warning/40 bg-warning-subtle px-3 py-2 text-xs text-warning"
          >
            <span>{repairError}</span>
            <AppLink
              href={fallbackHref}
              className="font-semibold text-accent-text underline underline-offset-2 hover:text-accent"
            >
              Open Repair PDF directly
            </AppLink>
          </div>
        )}
      </div>
    </div>
  )
}
