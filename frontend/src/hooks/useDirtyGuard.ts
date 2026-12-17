'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ConfirmDialogProps } from '@/components/tool/ConfirmDialog'
import { useAppStore, type DirtyWorkspaceReason } from '@/lib/store'
import { normalizeRoutePath } from '@/lib/navigationGuard'

export interface DirtyGuardPrompt {
  title: string
  description: ConfirmDialogProps['description']
  confirmLabel: string
  cancelLabel?: string
  tone?: ConfirmDialogProps['tone']
}

export interface UseDirtyGuardOptions {
  /** Whether the workspace currently has unsaved changes. Registers `beforeunload` and the global navigation guard while true. */
  isDirty: boolean
  /** Active route path (e.g. '/sign', '/workflows'). Defaults to the current window pathname when omitted. */
  route?: string
  /** Human-readable tool title displayed in the global leave confirmation dialog. */
  toolTitle?: string
  /** Primary reason leaving the workspace would discard work. */
  reason?: DirtyWorkspaceReason
  /** Number of finished batch files not yet downloaded. */
  undownloadedBatchCount?: number
  /** Optional active file name for richer edit-discard messaging. */
  fileName?: string | null
  /** Optional custom description override for the global leave confirmation dialog. */
  description?: string
}

interface GuardActionOptions {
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
 * Registers a `beforeunload` warning and the global in-app navigation guard while `isDirty`
 * is true, and routes local destructive actions through a single native `<dialog>`
 * `ConfirmDialog` instance.
 */
export function useDirtyGuard({
  isDirty,
  route,
  toolTitle = 'this workspace',
  reason,
  undownloadedBatchCount = 0,
  fileName = null,
  description,
}: UseDirtyGuardOptions): UseDirtyGuardResult {
  const [pending, setPending] = useState<PendingGuard | null>(null)
  const resolvedRoute = normalizeRoutePath(
    route ?? (typeof window !== 'undefined' ? window.location.pathname : '/'),
  )

  useEffect(() => {
    if (!isDirty) return
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault()
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [isDirty])

  useEffect(() => {
    if (!isDirty) {
      useAppStore.getState().clearDirtyWorkspace(resolvedRoute)
      return
    }
    const resolvedReason: DirtyWorkspaceReason =
      reason ?? (undownloadedBatchCount > 0 ? 'batch-results' : 'edits')
    useAppStore.getState().setDirtyWorkspace({
      route: resolvedRoute,
      toolTitle,
      reason: resolvedReason,
      undownloadedBatchCount,
      fileName,
      description,
    })
  }, [isDirty, resolvedRoute, toolTitle, reason, undownloadedBatchCount, fileName, description])

  useEffect(() => {
    return () => {
      useAppStore.getState().clearDirtyWorkspace(resolvedRoute)
    }
  }, [resolvedRoute])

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
