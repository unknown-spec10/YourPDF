'use client'

import { useId, useState, type FormEvent } from 'react'
import { Eye, EyeOff, Loader2, Lock, Unlock } from 'lucide-react'
import AppLink from '@/components/AppLink'
import { useInlinePdfUnlock } from '@/hooks/useInlinePdfUnlock'
import { useToolHandoffs } from '@/hooks/useToolHandoffs'
import { buildUnlockHandoffHref } from '@/lib/toolRoutes'

export interface InlinePdfUnlockCardProps {
  /** Locked PDF File to decrypt via `/api/v1/unlock`. */
  file: File
  /** Current editor route (e.g. `/crop-pdf`) used for the fallback `/unlock?returnTo=` handoff. */
  route: string
  /** Called with the newly decrypted `File` so the editor can swap it in place. */
  onUnlocked: (unlockedFile: File) => void
  /** Optional notification while an unlock request is in flight. */
  onUnlockBusyChange?: (busy: boolean) => void
  /** Optional handler for choosing another file or removing this locked file. */
  onChooseAnotherFile?: () => void
  /** Label for the secondary file-reset button (default: "Choose another file"). */
  chooseAnotherLabel?: string
  /** Verb inserted into "Enter the password to unlock and continue <verb> in place." */
  actionVerb?: string
  /** Optional file badge (e.g. "Original PDF · report.pdf") for multi-file workflows. */
  fileLabel?: string
  /** Optional compact styling for tighter containers (e.g. Compare or Organize). */
  compact?: boolean
  /** Disable all unlock inputs and actions (e.g. while a batch run is active). */
  disabled?: boolean
  /** Optional override for the secondary "Open Unlock PDF" fallback button. */
  onOpenUnlockFallback?: () => void
  /** Busy state when `onOpenUnlockFallback` is controlled by the parent. */
  fallbackBusy?: boolean
  /** Hide the secondary "Open Unlock PDF" button (e.g. while an inline confirmation strip is visible). */
  hideFallbackButton?: boolean
  className?: string
}

export default function InlinePdfUnlockCard({
  file,
  route,
  onUnlocked,
  onUnlockBusyChange,
  onChooseAnotherFile,
  chooseAnotherLabel = 'Choose another file',
  actionVerb = 'editing',
  fileLabel,
  compact = false,
  disabled = false,
  onOpenUnlockFallback,
  fallbackBusy = false,
  hideFallbackButton = false,
  className = '',
}: InlinePdfUnlockCardProps) {
  const inputId = useId()
  const errorId = useId()
  const [showPassword, setShowPassword] = useState(false)

  const { password, setPassword, isUnlocking, error, unlock } = useInlinePdfUnlock({
    file,
    onUnlocked,
  })
  const { unlockBusy, unlockError, handoffToUnlock } = useToolHandoffs(route)
  const fallbackHref = buildUnlockHandoffHref(route)
  const controlsDisabled = isUnlocking || disabled
  const effectiveFallbackBusy = onOpenUnlockFallback ? fallbackBusy : Boolean(unlockBusy)

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (disabled) return
    onUnlockBusyChange?.(true)
    void unlock().finally(() => {
      onUnlockBusyChange?.(false)
    })
  }

  return (
    <div
      data-testid="inline-pdf-unlock-card"
      className={`w-full rounded-xl border border-card-border bg-surface text-left shadow-sm ${
        compact ? 'p-4' : 'max-w-[420px] p-6'
      } ${className}`}
    >
      <div className={`flex flex-col ${compact ? 'gap-3.5' : 'gap-5'}`}>
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-2 text-accent-text">
            <Lock className="h-[18px] w-[18px]" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            {fileLabel && (
              <p className="truncate font-mono text-[11px] font-medium text-muted" title={fileLabel}>
                {fileLabel}
              </p>
            )}
            <h3 className="text-[15px] font-semibold leading-snug text-foreground">
              This PDF is password-protected
            </h3>
            <p className="text-xs leading-relaxed text-muted">
              Enter the password to unlock and continue {actionVerb} in place.
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className={`flex flex-col ${compact ? 'gap-3' : 'gap-4'}`}>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={inputId} className="text-xs font-medium text-foreground">
              PDF password
            </label>
            <div className="relative flex items-center">
              <input
                id={inputId}
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="Enter PDF password"
                autoComplete="off"
                disabled={controlsDisabled}
                aria-invalid={Boolean(error)}
                aria-describedby={error ? errorId : undefined}
                className="h-10 w-full rounded-lg border border-input-border bg-background pl-3 pr-10 text-sm text-foreground placeholder:text-muted/70 transition-colors focus:border-accent focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                disabled={controlsDisabled}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                aria-pressed={showPassword}
                title={showPassword ? 'Hide password' : 'Show password'}
                className="absolute right-2 flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-muted transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
              >
                {showPassword ? (
                  <EyeOff className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Eye className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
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
          </div>

          <button
            type="submit"
            disabled={controlsDisabled}
            className="inline-flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-lg bg-accent px-4 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isUnlocking ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                <span>Unlocking PDF...</span>
              </>
            ) : (
              <>
                <Unlock className="h-4 w-4" aria-hidden="true" />
                <span>Unlock &amp; continue</span>
              </>
            )}
          </button>
        </form>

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
                if (onOpenUnlockFallback) {
                  onOpenUnlockFallback()
                } else {
                  void handoffToUnlock(file)
                }
              }}
              disabled={controlsDisabled || effectiveFallbackBusy}
              className="cursor-pointer text-xs font-medium text-muted underline underline-offset-4 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            >
              {effectiveFallbackBusy ? 'Opening Unlock PDF...' : 'Open Unlock PDF'}
            </button>
          ) : null}
        </div>

        {unlockError && (
          <div
            role="alert"
            className="flex flex-col gap-1.5 rounded-lg border border-warning/40 bg-warning-subtle px-3 py-2 text-xs text-warning"
          >
            <span>{unlockError}</span>
            <AppLink
              href={fallbackHref}
              className="font-semibold text-accent-text underline underline-offset-2 hover:text-accent"
            >
              Open Unlock PDF directly
            </AppLink>
          </div>
        )}
      </div>
    </div>
  )
}
