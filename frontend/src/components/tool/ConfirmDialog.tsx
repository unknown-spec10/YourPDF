'use client'

import { useCallback, useEffect, useId, useRef } from 'react'
import type { KeyboardEvent, ReactNode, RefObject } from 'react'

export interface ConfirmDialogProps {
  open: boolean
  title: string
  description: ReactNode
  confirmLabel: string
  cancelLabel?: string
  tone?: 'danger' | 'default'
  onConfirm: () => void
  onCancel: () => void
  /** Optional fallback element to focus if the triggering control was removed before close. */
  returnFocusRef?: RefObject<HTMLElement | null>
}

/**
 * Reusable native `<dialog>` confirmation prompt for destructive actions.
 *
 * Follows `ZoomDialog`'s focus capture and focus restoration pattern, uses the browser's
 * top-layer modal focus trap and Escape handling, and always places initial keyboard focus
 * on the safe cancel button — never on the destructive action.
 */
export default function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = 'Keep editing',
  tone = 'danger',
  onConfirm,
  onCancel,
  returnFocusRef,
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const cancelButtonRef = useRef<HTMLButtonElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const isOpenRef = useRef(open)
  const closingViaConfirmRef = useRef(false)

  const titleId = useId()
  const descriptionId = useId()

  useEffect(() => {
    isOpenRef.current = open
  }, [open])

  const restoreFocus = useCallback(() => {
    const previous = previousFocusRef.current
    previousFocusRef.current = null

    if (previous?.isConnected) {
      previous.focus()
      return
    }
    if (returnFocusRef?.current?.isConnected) {
      returnFocusRef.current.focus()
    }
  }, [returnFocusRef])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return

    if (open && !dialog.open) {
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
      if (active && active !== document.body && !dialog.contains(active)) {
        previousFocusRef.current = active
      }
      if (typeof dialog.showModal === 'function') {
        dialog.showModal()
      } else {
        dialog.setAttribute('open', '')
      }
      cancelButtonRef.current?.focus()
    } else if (!open && dialog.open) {
      if (typeof dialog.close === 'function') {
        dialog.close()
      } else {
        dialog.removeAttribute('open')
      }
    }
  }, [open])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return

    const handleClose = () => {
      if (closingViaConfirmRef.current) {
        closingViaConfirmRef.current = false
        return
      }
      if (isOpenRef.current) {
        onCancel()
      }
      restoreFocus()
    }

    dialog.addEventListener('close', handleClose)
    return () => dialog.removeEventListener('close', handleClose)
  }, [onCancel, restoreFocus])

  const requestCancel = useCallback(() => {
    const dialog = dialogRef.current
    if (dialog?.open && typeof dialog.close === 'function') {
      dialog.close()
      return
    }
    if (dialog?.hasAttribute('open')) {
      dialog.removeAttribute('open')
    }
    onCancel()
    restoreFocus()
  }, [onCancel, restoreFocus])

  const handleConfirm = useCallback(() => {
    const dialog = dialogRef.current
    closingViaConfirmRef.current = true
    if (dialog?.open && typeof dialog.close === 'function') {
      dialog.close()
    } else {
      if (dialog?.hasAttribute('open')) {
        dialog.removeAttribute('open')
      }
      closingViaConfirmRef.current = false
    }
    onConfirm()
  }, [onConfirm])

  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    requestCancel()
  }

  const confirmButtonClass =
    tone === 'danger'
      ? 'inline-flex h-10 items-center justify-center rounded-lg bg-danger px-4 text-sm font-medium text-white transition-colors hover:bg-danger/90 dark:bg-[color-mix(in_srgb,var(--danger)_60%,black)] dark:hover:bg-[color-mix(in_srgb,var(--danger)_70%,black)] focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface cursor-pointer'
      : 'inline-flex h-10 items-center justify-center rounded-lg bg-accent px-4 text-sm font-medium text-accent-foreground transition-colors hover:bg-accent-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface cursor-pointer'

  return (
    <dialog
      ref={dialogRef}
      data-testid="confirm-dialog"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      {...({ closedby: 'any' } as Record<string, string>)}
      onKeyDown={onKeyDown}
      onCancel={(event) => {
        event.preventDefault()
        requestCancel()
      }}
      className="fixed inset-0 z-50 m-0 h-dvh w-screen max-h-none max-w-none overflow-hidden border-0 bg-transparent p-0 text-foreground"
    >
      {open && (
        <div
          data-testid="confirm-dialog-backdrop"
          className="absolute inset-0 flex animate-lightbox-fade items-center justify-center bg-[var(--overlay)] p-4"
          onClick={(event) => {
            if (event.target === event.currentTarget) requestCancel()
          }}
        >
          <div className="w-full max-w-[440px] animate-lightbox-in rounded-xl border border-card-border bg-surface p-6 shadow-lg">
            <h2 id={titleId} className="text-base font-semibold text-foreground">
              {title}
            </h2>
            <p id={descriptionId} className="mt-2 text-sm leading-relaxed text-muted">
              {description}
            </p>
            <div className="mt-6 flex items-center justify-end gap-3">
              <button
                ref={cancelButtonRef}
                type="button"
                onClick={requestCancel}
                className="inline-flex h-10 items-center justify-center rounded-lg border border-border bg-transparent px-4 text-sm font-medium text-foreground transition-colors hover:bg-surface-2 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:ring-offset-surface cursor-pointer"
              >
                {cancelLabel}
              </button>
              <button
                type="button"
                onClick={handleConfirm}
                className={confirmButtonClass}
              >
                {confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </dialog>
  )
}
