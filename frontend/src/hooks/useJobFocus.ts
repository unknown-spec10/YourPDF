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

/**
 * Transfers keyboard focus to a `tabIndex={-1}` heading or container on job state transitions
 * (`isSubmitting`, `isDone`, `isError`, and reset to `idle`), preserving logical focus order
 * (WCAG 2.2 SC 2.4.3 / Technique G59).
 *
 * - Never focuses on initial mount so browser scroll restoration remains intact.
 * - Defers `.focus({ preventScroll: false })` via `requestAnimationFrame` (retrying briefly if an
 *   exit animation delays mounting the entering node) so Framer Motion `AnimatePresence` does not
 *   cancel focus placement.
 */
export function useJobFocus({
  isSubmitting,
  isDone,
  isError,
  targets,
}: UseJobFocusOptions): void {
  const phase = derivePhase({ isSubmitting, isDone, isError })
  const prevPhaseRef = useRef<JobPhase>(phase)
  const targetsRef = useRef<JobFocusTargets>(targets)
  useEffect(() => {
    targetsRef.current = targets
  }, [targets])

  useEffect(() => {
    if (prevPhaseRef.current === phase) return
    prevPhaseRef.current = phase

    let rafId = 0
    let attempts = 0

    const tryFocus = () => {
      const element = resolveElement(targetsRef.current[phase])
      if (element) {
        element.focus({ preventScroll: false })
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
