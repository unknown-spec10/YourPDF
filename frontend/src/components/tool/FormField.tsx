'use client'

import { useId, type ReactNode } from 'react'

export interface FormFieldProps {
  label: ReactNode
  /** Optional right-aligned metadata on the label row (e.g. page count). */
  labelAside?: ReactNode
  /** Optional helper text shown below the control. */
  hint?: ReactNode
  /** Optional inline validation error shown below the control. */
  error?: ReactNode
  /** Optional explicit ID override; defaults to a unique `useId()`. */
  id?: string
  /** Optional label styling override (defaults to standard tool setting label). */
  labelClassName?: string
  /** Optional wrapper class name. */
  className?: string
  /** Render prop receiving the generated/resolved ID to bind to the control. */
  children: (id: string) => ReactNode
}

export default function FormField({
  label,
  labelAside,
  hint,
  error,
  id,
  labelClassName,
  className,
  children,
}: FormFieldProps) {
  const generatedId = useId()
  const fieldId = id ?? generatedId

  const resolvedLabelClass =
    labelClassName ??
    (labelAside
      ? 'flex items-baseline justify-between gap-2 text-[13px] font-semibold'
      : 'flex items-center gap-2 text-[13px] font-semibold')

  return (
    <div className={`flex flex-col gap-1.5 min-w-0${className ? ` ${className}` : ''}`}>
      <label htmlFor={fieldId} className={resolvedLabelClass}>
        {labelAside ? (
          <>
            <span>{label}</span>
            <span className="text-xs text-muted font-normal">{labelAside}</span>
          </>
        ) : (
          label
        )}
      </label>
      {children(fieldId)}
      {hint && <p className="text-xs text-muted leading-relaxed">{hint}</p>}
      {error && <p className="text-xs text-danger leading-relaxed">{error}</p>}
    </div>
  )
}
