'use client'

import { forwardRef } from 'react'
import type { ButtonHTMLAttributes, ReactNode } from 'react'

export const PREVIEW_ZOOM_OVERLAY_CLASS =
  'absolute inset-0 bg-overlay opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 flex items-center justify-center transition-opacity pointer-events-none'

type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'type'>

type AccessibleButtonLabel =
  | { 'aria-label': string; 'aria-labelledby'?: string }
  | { 'aria-labelledby': string; 'aria-label'?: string }

export type PreviewTriggerButtonProps = ButtonProps &
  AccessibleButtonLabel & {
    /** @deprecated Kept for backwards compatibility; renders a native `<button>` with CSS transitions. */
    layout?: boolean
    children?: ReactNode
  }

const BASE_TRIGGER_CLASS =
  'group text-left cursor-pointer disabled:cursor-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

/**
 * Keyboard-accessible trigger for page previews, thumbnail tiles, and selectable diff rows.
 *
 * Uses a native `<button type="button">` so Enter and Space activation, disabled semantics,
 * and focus-visible rings work consistently without re-implementing button behavior on `<div>` elements.
 */
export const PreviewTriggerButton = forwardRef<HTMLButtonElement, PreviewTriggerButtonProps>(
  function PreviewTriggerButton({ layout: _layout, className = '', children, ...rest }, ref) {
    void _layout
    const mergedClassName = `${BASE_TRIGGER_CLASS} ${className}`.trim()

    return (
      <button ref={ref} type="button" className={mergedClassName} {...rest}>
        {children}
      </button>
    )
  },
)

export default PreviewTriggerButton
