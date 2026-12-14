'use client'

import { useCallback, useEffect, useRef } from 'react'
import type { KeyboardEvent, MouseEvent, RefObject, SyntheticEvent } from 'react'

export type DialogFocusOrder = 'previous-first' | 'return-first'

export interface UseNativeDialogOptions {
  open: boolean
  onClose: () => void
  /** Element to focus when the dialog opens (omit to let `autoFocus` or browser defaults apply). */
  initialFocusRef?: RefObject<HTMLElement | null>
  /** Whether to capture and restore focus when the dialog closes. Defaults to `true`. */
  restoreFocus?: boolean
  /** Explicit element to focus on close (priority controlled by `focusOrder`). */
  returnFocusRef?: RefObject<HTMLElement | null>
  /**
   * Priority between the previously focused element and `returnFocusRef`:
   * - `'previous-first'` (default): previous `activeElement` -> `returnFocusRef` -> fallback
   * - `'return-first'`: `returnFocusRef` -> previous `activeElement` -> fallback
   */
  focusOrder?: DialogFocusOrder
  /** Optional resolver captured at open time as a last-resort focus target on close. */
  resolveFallbackFocus?: (activeElement: HTMLElement | null) => HTMLElement | null
  /** Whether Escape keydown should call `event.stopPropagation()`. Defaults to `false`. */
  stopEscapePropagation?: boolean
  /**
   * When `true`, the native `close` event only invokes `onClose` if `open` is still `true`
   * (prevents notifying `onClose` when the parent programmatically flips `open` to `false`).
   * Defaults to `false`.
   */
  onlyNotifyWhenOpen?: boolean
}

export interface UseNativeDialogResult {
  dialogRef: RefObject<HTMLDialogElement | null>
  requestClose: () => void
  closeSilently: () => void
  handleCancel: (event: SyntheticEvent<HTMLDialogElement>) => void
  handleKeyDown: (event: KeyboardEvent<HTMLDialogElement>) => void
  handleBackdropClick: (event: MouseEvent<HTMLElement>) => void
}

/**
 * Manages the native `<dialog>` top-layer modal lifecycle:
 * - Synchronizes `open` with `showModal()` / `close()` and falls back to the `open` attribute
 *   when those methods are unavailable (e.g. jsdom without polyfills).
 * - Listens to native `close` events so Esc, light-dismiss, and back gestures stay in sync
 *   with React state.
 * - Captures and restores focus on open/close with configurable priority and fallback resolution.
 * - Provides `requestClose`, `closeSilently`, `handleCancel`, `handleKeyDown`, and
 *   `handleBackdropClick` handlers.
 */
export function useNativeDialog({
  open,
  onClose,
  initialFocusRef,
  restoreFocus = true,
  returnFocusRef,
  focusOrder = 'previous-first',
  resolveFallbackFocus,
  stopEscapePropagation = false,
  onlyNotifyWhenOpen = false,
}: UseNativeDialogOptions): UseNativeDialogResult {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const fallbackFocusRef = useRef<HTMLElement | null>(null)
  const isOpenRef = useRef(open)
  const silentCloseRef = useRef(false)
  const resolveFallbackFocusRef = useRef(resolveFallbackFocus)

  useEffect(() => {
    isOpenRef.current = open
  }, [open])

  useEffect(() => {
    resolveFallbackFocusRef.current = resolveFallbackFocus
  }, [resolveFallbackFocus])

  const restoreFocusTarget = useCallback(() => {
    const previous = previousFocusRef.current
    const fallback = fallbackFocusRef.current
    previousFocusRef.current = null
    fallbackFocusRef.current = null

    if (!restoreFocus) return

    const returnTarget = returnFocusRef?.current ?? null
    const primary = focusOrder === 'return-first' ? returnTarget : previous
    const secondary = focusOrder === 'return-first' ? previous : returnTarget

    if (primary?.isConnected) {
      primary.focus()
      return
    }
    if (secondary?.isConnected) {
      secondary.focus()
      return
    }
    if (fallback?.isConnected) {
      fallback.focus()
    }
  }, [restoreFocus, returnFocusRef, focusOrder])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return

    if (open) {
      silentCloseRef.current = false
      if (!dialog.open && !dialog.hasAttribute('open')) {
        if (restoreFocus) {
          const active =
            document.activeElement instanceof HTMLElement ? document.activeElement : null
          const previous =
            active && active !== document.body && !dialog.contains(active) ? active : null
          previousFocusRef.current = previous
          fallbackFocusRef.current = resolveFallbackFocusRef.current?.(previous) ?? null
        }

        if (typeof dialog.showModal === 'function') {
          dialog.showModal()
        } else {
          dialog.setAttribute('open', '')
        }

        initialFocusRef?.current?.focus()
      }
    } else if (dialog.open || dialog.hasAttribute('open')) {
      if (typeof dialog.close === 'function' && dialog.open) {
        dialog.close()
      } else {
        dialog.removeAttribute('open')
      }
    }
  }, [open, restoreFocus, initialFocusRef])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return

    const handleClose = () => {
      if (silentCloseRef.current) {
        silentCloseRef.current = false
        return
      }
      if (!onlyNotifyWhenOpen || isOpenRef.current) {
        onClose()
      }
      restoreFocusTarget()
    }

    dialog.addEventListener('close', handleClose)
    return () => dialog.removeEventListener('close', handleClose)
  }, [onlyNotifyWhenOpen, onClose, restoreFocusTarget])

  const requestClose = useCallback(() => {
    const dialog = dialogRef.current
    if (dialog && dialog.open && typeof dialog.close === 'function') {
      dialog.close()
      return
    }
    if (dialog?.hasAttribute('open')) {
      dialog.removeAttribute('open')
    }
    if (!onlyNotifyWhenOpen || isOpenRef.current) {
      onClose()
    }
    restoreFocusTarget()
  }, [onlyNotifyWhenOpen, onClose, restoreFocusTarget])

  const closeSilently = useCallback(() => {
    const dialog = dialogRef.current
    previousFocusRef.current = null
    fallbackFocusRef.current = null
    silentCloseRef.current = true
    if (dialog && dialog.open && typeof dialog.close === 'function') {
      dialog.close()
    } else {
      if (dialog?.hasAttribute('open')) {
        dialog.removeAttribute('open')
      }
      silentCloseRef.current = false
    }
  }, [])

  const handleCancel = useCallback(
    (event: SyntheticEvent<HTMLDialogElement>) => {
      event.preventDefault()
      requestClose()
    },
    [requestClose],
  )

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDialogElement>) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      if (stopEscapePropagation) {
        event.stopPropagation()
      }
      requestClose()
    },
    [requestClose, stopEscapePropagation],
  )

  const handleBackdropClick = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      if (event.target === event.currentTarget) {
        requestClose()
      }
    },
    [requestClose],
  )

  return {
    dialogRef,
    requestClose,
    closeSilently,
    handleCancel,
    handleKeyDown,
    handleBackdropClick,
  }
}
