'use client'

import type { ReactNode } from 'react'
import { useRef } from 'react'

export interface FilePickerButtonProps {
  accept?: string
  multiple?: boolean
  disabled?: boolean
  ariaLabel?: string
  className?: string
  onFilesSelected: (files: File[]) => void
  children: ReactNode
}

/**
 * Accessible file picker trigger backed by a native `<button type="button">` and a hidden sibling
 * `<input type="file">`. Keeps a single focusable button in the tab order and accessibility tree
 * while resetting `input.value` after each selection so the same file can be chosen again.
 */
export default function FilePickerButton({
  accept,
  multiple,
  disabled,
  ariaLabel,
  className,
  onFilesSelected,
  children,
}: FilePickerButtonProps) {
  const inputRef = useRef<HTMLInputElement>(null)

  return (
    <>
      <button
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        onClick={() => {
          if (!disabled) inputRef.current?.click()
        }}
        className={className}
      >
        {children}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        multiple={multiple}
        disabled={disabled}
        tabIndex={-1}
        aria-hidden="true"
        className="hidden"
        onChange={(event) => {
          const next = Array.from(event.target.files ?? [])
          if (next.length > 0) {
            onFilesSelected(next)
          }
          event.target.value = ''
        }}
      />
    </>
  )
}
