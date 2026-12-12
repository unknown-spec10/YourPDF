'use client'

import { useCallback, useEffect, useRef } from 'react'
import type { KeyboardEvent, ReactNode, RefObject } from 'react'
import { X } from 'lucide-react'

interface ZoomDialogProps {
  open: boolean
  onClose: () => void
  title: string
  subtitle?: string
  /** Optional fallback element to focus if the triggering tile was removed before close. */
  returnFocusRef?: RefObject<HTMLElement | null>
  children: ReactNode
}

/**
 * Full-size preview of one source page or slide.
 *
 * It shares the result lightbox's visual shell — frameless dark backdrop, floating title pill,
 * circular close, 150 ms pop-in — so opening a source page and opening a result feel like the
 * same product. It stays a native `<dialog>` for the focus trap, Escape, the back gesture and
 * focus return; the content itself remains whatever the page passes (a PDF.js canvas or a
 * rotated stage), because those previews have their own overlays.
 */
export default function ZoomDialog({
  open,
  onClose,
  title,
  subtitle,
  returnFocusRef,
  children,
}: ZoomDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const fallbackRegionRef = useRef<HTMLElement | null>(null)

  const restoreFocus = useCallback(() => {
    const previous = previousFocusRef.current
    const fallbackRegion = fallbackRegionRef.current
    previousFocusRef.current = null
    fallbackRegionRef.current = null

    if (previous?.isConnected) {
      previous.focus()
      return
    }
    if (returnFocusRef?.current?.isConnected) {
      returnFocusRef.current.focus()
      return
    }
    if (fallbackRegion?.isConnected) {
      fallbackRegion.focus()
    }
  }, [returnFocusRef])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (open && !dialog.open) {
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
      if (active && active !== document.body && !dialog.contains(active)) {
        previousFocusRef.current = active
        fallbackRegionRef.current =
          active.closest<HTMLElement>('[role="region"][tabindex="0"]') ?? null
      }
      if (!fallbackRegionRef.current) {
        // Safari does not focus buttons on mouse click, so activeElement is
        // <body> here and there is no containing region to return to. Fall back
        // to the first scrollable preview region so close lands somewhere
        // meaningful instead of <body>.
        fallbackRegionRef.current =
          document.querySelector<HTMLElement>('[role="region"][tabindex="0"]') ?? null
      }
      dialog.showModal()
      closeButtonRef.current?.focus()
    } else if (!open && dialog.open) {
      dialog.close()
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

  const requestClose = () => {
    const dialog = dialogRef.current
    if (dialog?.open) dialog.close()
    else onClose()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    requestClose()
  }

  return (
    <dialog
      ref={dialogRef}
      data-testid="zoom-lightbox-dialog"
      aria-labelledby="zoom-dialog-title"
      // Declarative light dismiss; the overlay click is the fallback for browsers without it.
      {...({ closedby: 'any' } as Record<string, string>)}
      onKeyDown={onKeyDown}
      onCancel={(event) => {
        event.preventDefault()
        requestClose()
      }}
      className="pdf-lightbox fixed inset-0 z-50 m-0 h-dvh w-screen max-h-none max-w-none overflow-hidden border-0 bg-transparent p-0 text-foreground"
    >
      {open && (
        <div
          data-testid="zoom-lightbox-backdrop"
          className="absolute inset-0 flex animate-lightbox-fade items-center justify-center bg-black/65 p-4 backdrop-blur-md sm:p-8"
          onClick={(event) => {
            if (event.target === event.currentTarget) requestClose()
          }}
        >
          <div className="pointer-events-none absolute left-4 top-4 z-20 max-w-[calc(100vw-8rem)] animate-lightbox-in rounded-2xl border border-white/15 bg-black/50 px-3 py-2 text-white shadow-lg backdrop-blur-md sm:left-6 sm:top-6">
            <h2 id="zoom-dialog-title" className="truncate text-sm font-semibold">
              {title}
            </h2>
            {subtitle && (
              <p className="mt-0.5 truncate text-[11px] text-white/70">{subtitle}</p>
            )}
          </div>

          <button
            ref={closeButtonRef}
            type="button"
            onClick={requestClose}
            aria-label="Close preview"
            className="absolute right-4 top-4 z-30 flex h-11 w-11 cursor-pointer animate-lightbox-in items-center justify-center rounded-full border border-white/15 bg-black/50 text-white shadow-lg backdrop-blur-md transition-colors hover:bg-black/70 sm:right-6 sm:top-6"
          >
            <X className="h-5 w-5" />
          </button>

          <div className="relative h-[85dvh] w-[min(90vw,64rem)] animate-lightbox-in overflow-hidden rounded-lg border border-white/10 bg-background">
            {children}
          </div>
        </div>
      )}
    </dialog>
  )
}
