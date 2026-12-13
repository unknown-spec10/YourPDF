'use client'

import { useCallback, useEffect, useId, useRef } from 'react'
import type { KeyboardEvent, ReactNode, RefObject } from 'react'
import { X } from 'lucide-react'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

interface MobileSettingsSheetProps {
  open: boolean
  onClose: () => void
  title: string
  returnFocusRef?: RefObject<HTMLElement | null>
  children: ReactNode
}

/**
 * Accessible mobile bottom sheet dialog for tool settings on viewports below `lg`.
 *
 * Uses a native `<dialog>` with `showModal()` so `ToolShell`'s capture-phase Escape
 * listener automatically defers to it, while adding explicit background scroll lock,
 * Tab focus trapping, Escape/backdrop dismissal, and focus restoration to the trigger.
 */
export default function MobileSettingsSheet({
  open,
  onClose,
  title,
  returnFocusRef,
  children,
}: MobileSettingsSheetProps) {
  const headingId = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  const restoreFocus = useCallback(() => {
    const returnTarget = returnFocusRef?.current
    const previous = previousFocusRef.current
    previousFocusRef.current = null

    if (returnTarget?.isConnected) {
      returnTarget.focus()
      return
    }
    if (previous?.isConnected) {
      previous.focus()
    }
  }, [returnFocusRef])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return

    if (open) {
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
      if (active && active !== document.body && !dialog.contains(active)) {
        previousFocusRef.current = active
      }
      if (!dialog.open) {
        if (typeof dialog.showModal === 'function') {
          dialog.showModal()
        } else {
          dialog.setAttribute('open', '')
        }
      }
      closeButtonRef.current?.focus()
    } else if (dialog.open || dialog.hasAttribute('open')) {
      if (typeof dialog.close === 'function' && dialog.open) {
        dialog.close()
      } else {
        dialog.removeAttribute('open')
      }
    }
  }, [open])

  // Lock background page scroll while the bottom sheet is open.
  useEffect(() => {
    if (!open || typeof document === 'undefined') return
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previousOverflow
    }
  }, [open])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const handleClose = () => {
      onClose()
      restoreFocus()
    }
    dialog.addEventListener('close', handleClose)
    return () => dialog.removeEventListener('close', handleClose)
  }, [onClose, restoreFocus])

  const requestClose = useCallback(() => {
    const dialog = dialogRef.current
    if (dialog && dialog.open && typeof dialog.close === 'function') {
      dialog.close()
    } else {
      dialog?.removeAttribute('open')
      onClose()
      restoreFocus()
    }
  }, [onClose, restoreFocus])

  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      requestClose()
      return
    }

    if (event.key === 'Tab' && panelRef.current) {
      const focusable = Array.from(
        panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      ).filter((el) => el.offsetParent !== null || el === document.activeElement)
      if (focusable.length === 0) return

      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
  }

  return (
    <dialog
      ref={dialogRef}
      data-testid="mobile-settings-sheet"
      aria-modal="true"
      aria-labelledby={headingId}
      onKeyDown={onKeyDown}
      onCancel={(event) => {
        event.preventDefault()
        requestClose()
      }}
      className="fixed inset-0 z-50 m-0 h-dvh w-screen max-h-none max-w-none overflow-hidden border-0 bg-transparent p-0 text-foreground backdrop:bg-transparent"
    >
      {open && (
        <div
          data-testid="mobile-settings-backdrop"
          className="flex h-full w-full flex-col justify-end bg-overlay backdrop-blur-xs"
          onClick={(event) => {
            if (event.target === event.currentTarget) requestClose()
          }}
        >
          <div
            ref={panelRef}
            className="flex max-h-[85dvh] w-full flex-col rounded-t-2xl border-t border-card-border bg-surface shadow-lg"
          >
            {/* Visual sheet handle */}
            <div className="flex justify-center pt-2.5 pb-1" aria-hidden="true">
              <span className="h-1 w-10 rounded-full bg-border" />
            </div>

            {/* Header */}
            <div className="flex items-center justify-between gap-3 border-b border-border px-4 pb-3 pt-1">
              <h2 id={headingId} className="text-sm font-semibold tracking-tight text-foreground">
                {title}
              </h2>
              <button
                ref={closeButtonRef}
                type="button"
                onClick={requestClose}
                aria-label={`Close ${title.toLowerCase()}`}
                className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border bg-surface-2 text-muted transition-colors hover:text-foreground"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            {/* Scrollable settings content */}
            <div className="flex-1 overflow-y-auto px-4 py-4">
              <div className="flex flex-col gap-4">{children}</div>
            </div>
          </div>
        </div>
      )}
    </dialog>
  )
}
