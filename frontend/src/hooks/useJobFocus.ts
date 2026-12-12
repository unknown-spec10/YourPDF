'use client'

import { useEffect, useRef, type RefObject } from 'react'

export type JobPhase = 'idle' | 'submitting' | 'done' | 'error'

export type FocusTarget =
  | RefObject<HTMLElement | null>
  | ReadonlyArray<RefObject<HTMLElement | null>>

export interface JobFocusTargets {
  /** Element(s) to focus when entering the submitting state. */
  submitting?: FocusTarget
  /** Element(s) to focus when entering the completion state. */
  done?: FocusTarget
  /** Element(s) to focus when entering the error state. */
  error?: FocusTarget
  /** Element(s) to focus when returning to the workspace or drop zone from a job state. */
  idle?: FocusTarget
}

export interface UseJobFocusOptions {
  isSubmitting: boolean
  isDone: boolean
  isError: boolean
  targets: JobFocusTargets
  /**
   * Optional boundary container for the job UI. When provided, focus is only moved if
   * `document.activeElement` is lost (`null` / `body` / `documentElement`) or still inside this
   * container, so users who tabbed elsewhere while a job ran are never interrupted.
   */
  containerRef?: RefObject<HTMLElement | null>
}

/**
 * Maximum animation frames to wait for an entering element to mount when wrapped in an exit-first
 * transition such as Framer Motion's `<AnimatePresence mode="wait">`.
 */
const MAX_FOCUS_ATTEMPTS = 40

function derivePhase({
  isSubmitting,
  isDone,
  isError,
}: Pick<UseJobFocusOptions, 'isSubmitting' | 'isDone' | 'isError'>): JobPhase {
  if (isSubmitting) return 'submitting'
  if (isError) return 'error'
  if (isDone) return 'done'
  return 'idle'
}

function resolveElement(target?: FocusTarget): HTMLElement | null {
  if (!target) return null
  const list = Array.isArray(target) ? target : [target]
  for (const ref of list) {
    const el = ref.current
    if (el && el.isConnected) return el
  }
  return null
}

function isFocusWithinOrLost(container: HTMLElement | null | undefined): boolean {
  const active = document.activeElement
  if (!active || active === document.body || active === document.documentElement) {
    return true
  }
  if (container && container.contains(active)) {
    return true
  }
  return false
}

/**
 * Transfers keyboard focus to a `tabIndex={-1}` heading or labelled region on job state transitions
 * (`done`, `error`, and reset to `idle`), preserving logical focus order
 * (WCAG 2.2 SC 2.4.3 / Technique G59).
 *
 * - Never focuses on initial mount so browser scroll restoration remains intact.
 * - Never steals focus if the user has moved focus outside `containerRef` (when provided).
 * - Uses `preventScroll: true` so deferred transitions do not cause viewport scroll jumps.
 * - Defers `.focus()` via `requestAnimationFrame` (retrying briefly if an exit animation delays
 *   mounting the entering node) and cancels pending animation frames on cleanup.
 */
export function useJobFocus({
  isSubmitting,
  isDone,
  isError,
  targets,
  containerRef,
}: UseJobFocusOptions): void {
  const phase = derivePhase({ isSubmitting, isDone, isError })
  const prevPhaseRef = useRef<JobPhase>(phase)
  const targetsRef = useRef<JobFocusTargets>(targets)
  const containerRefLatest = useRef<RefObject<HTMLElement | null> | undefined>(containerRef)
  useEffect(() => {
    targetsRef.current = targets
    containerRefLatest.current = containerRef
  }, [targets, containerRef])

  useEffect(() => {
    if (prevPhaseRef.current === phase) return
    prevPhaseRef.current = phase

    if (!targetsRef.current[phase]) return

    let rafId = 0
    let attempts = 0

    const tryFocus = () => {
      if (!isFocusWithinOrLost(containerRefLatest.current?.current)) {
        return
      }
      const element = resolveElement(targetsRef.current[phase])
      if (element) {
        element.focus({ preventScroll: true })
        return
      }
      attempts += 1
      if (attempts < MAX_FOCUS_ATTEMPTS) {
        rafId = window.requestAnimationFrame(tryFocus)
      }
    }

    rafId = window.requestAnimationFrame(tryFocus)

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId)
    }
  }, [phase])
}
