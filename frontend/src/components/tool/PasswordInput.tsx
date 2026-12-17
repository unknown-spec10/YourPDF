'use client'

import { useState, type AriaAttributes, type ChangeEventHandler } from 'react'
import { Eye, EyeOff } from 'lucide-react'

export interface PasswordInputProps {
  id?: string
  'aria-label'?: string
  'aria-describedby'?: string
  'aria-invalid'?: AriaAttributes['aria-invalid']
  value: string
  onChange: ChangeEventHandler<HTMLInputElement>
  placeholder?: string
  size?: 'md' | 'sm' | 'xs'
  invalid?: boolean
  showLabel: string
  hideLabel: string
}

const SIZE_CLASSES = {
  md: {
    input: 'h-11 pl-3.5 pr-10 rounded-lg bg-surface text-sm',
    button: 'px-3',
    icon: 'h-4 w-4',
  },
  sm: {
    input: 'h-10 pl-3 pr-9 rounded-lg bg-surface text-sm',
    button: 'px-2.5',
    icon: 'h-4 w-4',
  },
  xs: {
    input: 'h-8 pl-2 pr-8 rounded-md bg-background text-xs',
    button: 'px-2',
    icon: 'h-3.5 w-3.5',
  },
} as const

/**
 * Shared password input with an integrated visibility toggle button.
 *
 * Forwards `FormField` control attributes (`id`, `aria-describedby`, `aria-invalid`)
 * and manages its own show/hide state internally. Pass a changing `key` from the
 * parent when visibility should reset (such as on full reset or file replacement).
 */
export function PasswordInput({
  id,
  'aria-label': ariaLabel,
  'aria-describedby': ariaDescribedBy,
  'aria-invalid': ariaInvalid,
  value,
  onChange,
  placeholder,
  size = 'md',
  invalid,
  showLabel,
  hideLabel,
}: PasswordInputProps) {
  const [visible, setVisible] = useState(false)

  const isInvalid =
    Boolean(invalid) ||
    (ariaInvalid !== undefined && ariaInvalid !== false && ariaInvalid !== 'false')
  const toggleLabel = visible ? hideLabel : showLabel
  const sizeClasses = SIZE_CLASSES[size]

  return (
    <div className="relative">
      <input
        id={id}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid ?? (invalid ? true : undefined)}
        type={visible ? 'text' : 'password'}
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        className={`w-full ${sizeClasses.input} border text-foreground placeholder:text-muted focus:outline-none transition-colors ${
          isInvalid
            ? 'border-danger focus:border-danger'
            : 'border-input-border focus:border-accent'
        }`}
      />
      <button
        type="button"
        onClick={() => setVisible((prev) => !prev)}
        className={`absolute inset-y-0 right-0 ${sizeClasses.button} flex items-center text-muted hover:text-foreground cursor-pointer transition-colors`}
        aria-label={toggleLabel}
        title={toggleLabel}
      >
        {visible ? (
          <EyeOff className={sizeClasses.icon} aria-hidden="true" />
        ) : (
          <Eye className={sizeClasses.icon} aria-hidden="true" />
        )}
      </button>
    </div>
  )
}

export default PasswordInput
