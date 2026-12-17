'use client'

import { useCallback, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Lock, Unlock } from 'lucide-react'
import AppLink from '@/components/AppLink'
import AlertBanner from '@/components/tool/AlertBanner'
import { stashFile } from '@/lib/handoff'
import { MAX_FILE_SIZE_BYTES, MAX_FILE_SIZE_MB } from '@/lib/limits'
import { buildUnlockHandoffHref, resolveReturnTool } from '@/lib/tools'
import { useAppStore } from '@/lib/store'

export interface UseUnlockHandoffResult {
  unlockHref: string
  returnToolName: string | null
  busy: boolean
  busyKey: string | null
  error: string | null
  clearError: () => void
  handoff: (file: File, key?: string) => Promise<void>
}

export function useUnlockHandoff(returnRoute: string): UseUnlockHandoffResult {
  const router = useRouter()
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const unlockHref = buildUnlockHandoffHref(returnRoute)
  const returnToolName = resolveReturnTool(returnRoute, '/unlock')?.name ?? null

  const clearError = useCallback(() => {
    setError(null)
  }, [])

  const handoff = useCallback(
    async (file: File, key = 'default') => {
      if (file.size > MAX_FILE_SIZE_BYTES) {
        setError(
          `This file is over the ${MAX_FILE_SIZE_MB} MB handoff limit — open Unlock PDF and select it manually.`,
        )
        return
      }
      setBusyKey(key)
      setError(null)
      try {
        await stashFile('/unlock', file)
        useAppStore.getState().clearDirtyWorkspace(returnRoute)
        router.push(unlockHref)
      } catch {
        setError(
          'Could not send this file to Unlock PDF — open Unlock PDF and upload it manually.',
        )
      } finally {
        setBusyKey(null)
      }
    },
    [returnRoute, router, unlockHref],
  )

  return {
    unlockHref,
    returnToolName,
    busy: busyKey !== null,
    busyKey,
    error,
    clearError,
    handoff,
  }
}

export interface EncryptedPdfBannerProps {
  file: File | null
  returnRoute: string
  message?: string
  onReset?: () => void
  resetLabel?: string
  /** Optional custom handler overriding the default stashFile('/unlock', file) handoff. */
  onUnlockHandoff?: (file: File) => void | Promise<void>
  compact?: boolean
  className?: string
}

/**
 * Shared password-protected PDF notice with one-click `/unlock` handoff and return-route recovery.
 */
export default function EncryptedPdfBanner({
  file,
  returnRoute,
  message = 'This PDF is password-protected. Unlock it first before continuing.',
  onReset,
  resetLabel = 'Choose another file',
  onUnlockHandoff,
  compact = false,
  className = '',
}: EncryptedPdfBannerProps) {
  const { unlockHref, returnToolName, busy, error, handoff } = useUnlockHandoff(returnRoute)

  const handleUnlockClick = async () => {
    if (!file) return
    if (onUnlockHandoff) {
      await onUnlockHandoff(file)
      return
    }
    await handoff(file)
  }

  return (
    <div
      className={`mx-auto flex w-full max-w-md flex-col items-center text-center ${
        compact ? 'gap-3 py-3' : 'gap-4 py-8'
      } ${className}`}
    >
      <AlertBanner tone="danger" icon={Lock} className="w-full text-left">
        {message}
      </AlertBanner>

      <div className="flex flex-wrap items-center justify-center gap-2.5">
        {file && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleUnlockClick()}
            className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-accent px-5 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
          >
            <Unlock className="h-4 w-4" aria-hidden="true" />
            <span>{busy ? 'Opening Unlock PDF…' : 'Unlock this PDF'}</span>
          </button>
        )}
        {onReset && (
          <button
            type="button"
            onClick={onReset}
            className="inline-flex h-10 items-center justify-center gap-2 rounded-xl border border-border bg-surface px-5 text-xs font-semibold text-foreground transition-colors hover:bg-surface-2 cursor-pointer"
          >
            <span>{resetLabel}</span>
          </button>
        )}
      </div>

      {returnToolName && (
        <p className="text-xs text-muted">
          Your file opens in Unlock PDF and returns to {returnToolName} once unlocked.
        </p>
      )}

      {error && (
        <div className="flex w-full flex-col items-center gap-2">
          <AlertBanner tone="warning" className="w-full text-left">
            {error}
          </AlertBanner>
          <AppLink
            href={unlockHref}
            className="text-xs font-semibold text-accent-text underline underline-offset-2 hover:text-accent"
          >
            Open Unlock PDF
          </AppLink>
        </div>
      )}
    </div>
  )
}
