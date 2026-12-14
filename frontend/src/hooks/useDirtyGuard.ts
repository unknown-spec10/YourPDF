'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ConfirmDialogProps } from '@/components/tool/ConfirmDialog'

export interface DirtyGuardPrompt {
  title: string
  description: ConfirmDialogProps['description']
  confirmLabel: string
  cancelLabel?: string
  tone?: ConfirmDialogProps['tone']
}

export interface UseDirtyGuardOptions {
  /** Whether the workspace currently has unsaved changes. Registers `beforeunload` while true. */
  isDirty: boolean
}

export interface GuardActionOptions {
  /** Open the confirmation dialog even when `isDirty` is false (e.g. deleting a saved item or stopping an active batch). */
  force?: boolean
}

export interface UseDirtyGuardResult {
  /**
   * Run `onConfirm` immediately when `!isDirty` (unless `options?.force` is true);
   * otherwise open the shared `ConfirmDialog` and run `onConfirm` only after confirmation.
   */
  guardAction: (
    prompt: DirtyGuardPrompt,
    onConfirm: () => void,
    options?: GuardActionOptions,
  ) => void
  /** Close any open confirmation dialog without invoking its pending action. */
  dismiss: () => void
  /** Spread directly onto a single `<ConfirmDialog {...dialogProps} />`. */
  dialogProps: ConfirmDialogProps
}

interface PendingGuard {
  prompt: DirtyGuardPrompt
  onConfirm: () => void
}

/**
 * Shared dirty-state guard for interactive tool workspaces.
 *
 * Registers a `beforeunload` warning while `isDirty` is true and routes destructive actions
 * through a single native `<dialog>` `ConfirmDialog` instance.
 */
export function useDirtyGuard({ isDirty }: UseDirtyGuardOptions): UseDirtyGuardResult {
  const [pending, setPending] = useState<PendingGuard | null>(null)

  useEffect(() => {
    if (!isDirty) return
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault()
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [isDirty])

  const dismiss = useCallback(() => {
    setPending(null)
  }, [])

  const guardAction = useCallback(
    (prompt: DirtyGuardPrompt, onConfirm: () => void, options?: GuardActionOptions) => {
      if (!isDirty && !options?.force) {
        onConfirm()
        return
      }
      setPending({ prompt, onConfirm })
    },
    [isDirty],
  )

  const handleConfirm = useCallback(() => {
    const action = pending?.onConfirm
    setPending(null)
    action?.()
  }, [pending])

  const dialogProps = useMemo<ConfirmDialogProps>(
    () => ({
      open: pending !== null,
      title: pending?.prompt.title ?? '',
      description: pending?.prompt.description ?? '',
      confirmLabel: pending?.prompt.confirmLabel ?? '',
      cancelLabel: pending?.prompt.cancelLabel ?? 'Keep editing',
      tone: pending?.prompt.tone ?? 'danger',
      onConfirm: handleConfirm,
      onCancel: dismiss,
    }),
    [pending, handleConfirm, dismiss],
  )

  return { guardAction, dismiss, dialogProps }
}
