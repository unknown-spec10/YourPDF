'use client'

import type { ReactNode } from 'react'

export interface LiveStatusRegionProps {
  /** Text message to announce. Pass empty string / null / undefined to stay mounted and silent. */
  message?: string | null
  /** Optional custom content (e.g. a visible banner) rendered inside the persistent live region. */
  children?: ReactNode
  /** `'polite'` maps to `role="status"` (`aria-live="polite"`); `'assertive'` maps to `role="alert"` (`aria-live="assertive"`). */
  politeness?: 'polite' | 'assertive'
  /** Visually hide the region with `sr-only` (default `true`) so layout geometry does not shift. */
  visuallyHidden?: boolean
  className?: string
  id?: string
}

/**
 * Persistent ARIA live region that remains mounted in the DOM before its content changes.
 *
 * NVDA, JAWS, and VoiceOver often skip announcements when a live-region container mounts at the
 * same instant as its text. Keep this component mounted and update `message` or `children` as
 * status transitions occur (WCAG 2.2 Techniques ARIA22 / ARIA19).
 */
export default function LiveStatusRegion({
  message,
  children,
  politeness = 'polite',
  visuallyHidden = true,
  className = '',
  id,
}: LiveStatusRegionProps) {
  const role = politeness === 'assertive' ? 'alert' : 'status'
  const classes = [visuallyHidden ? 'sr-only' : '', className].filter(Boolean).join(' ')

  return (
    <div
      id={id}
      role={role}
      aria-live={politeness}
      aria-atomic="true"
      className={classes || undefined}
    >
      {children ?? message ?? ''}
    </div>
  )
}
