import { type RefObject, useCallback, useEffect, useRef } from 'react'

export interface UseMobileDrawerFocusOptions<T extends HTMLElement = HTMLElement> {
  open: boolean
  setOpen: (open: boolean) => void
  targetRef: RefObject<T | null>
  onBeforeOpen?: () => void
}

/** Opens a controlled mobile settings drawer and defers scrolling/focusing a target until open. */
export function useMobileDrawerFocus<T extends HTMLElement = HTMLElement>({
  open, setOpen, targetRef, onBeforeOpen,
}: UseMobileDrawerFocusOptions<T>) {
  const pendingFocusRef = useRef(false)

  const focusTarget = useCallback(() => {
    const el = targetRef.current
    if (!el) return
    if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'start' })
    el.focus()
  }, [targetRef])

  const openAndFocus = useCallback(() => {
    onBeforeOpen?.()
    if (open) {
      focusTarget()
      return
    }
    pendingFocusRef.current = true
    setOpen(true)
  }, [open, setOpen, focusTarget, onBeforeOpen])

  const cancelPendingFocus = useCallback(() => {
    pendingFocusRef.current = false
  }, [])

  useEffect(() => {
    if (!open || !pendingFocusRef.current) return
    pendingFocusRef.current = false
    focusTarget()
  }, [open, focusTarget])

  return { openAndFocus, cancelPendingFocus }
}
