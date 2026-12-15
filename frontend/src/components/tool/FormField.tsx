'use client'

import { useId } from 'react'

interface FormFieldControlProps {
  id: string
  'aria-describedby'?: string
  'aria-invalid'?: true
}

export interface FormFieldProps {
  label: React.ReactNode
  hint?: React.ReactNode
  error?: React.ReactNode
  id?: string
  describedBy?: string
  invalid?: boolean
  srOnlyLabel?: boolean
  layout?: 'stack' | 'inline'
  className?: string
  labelClassName?: string
  hintClassName?: string
  errorClassName?: string
  children: (props: FormFieldControlProps) => React.ReactNode
}

/**
 * Shared accessible form field wrapper that generates a hydration-safe `useId()` ID,
 * associates `<label htmlFor={id}>` with the child control, and wires optional hint
 * and error text via `aria-describedby` and `aria-invalid`.
 */
export default function FormField({
  label,
  hint,
  error,
  id,
  describedBy,
  invalid,
  srOnlyLabel = false,
  layout = 'stack',
  className,
  labelClassName,
  hintClassName = 'text-xs text-muted leading-relaxed',
  errorClassName = 'text-xs text-danger leading-relaxed',
  children,
}: FormFieldProps) {
  const generatedId = useId()
  const fieldId = id ?? generatedId
  const hintId = hint ? `${fieldId}-hint` : undefined
  const errorId = error ? `${fieldId}-error` : undefined

  const ariaDescribedBy = [hintId, errorId, describedBy].filter(Boolean).join(' ') || undefined
  const isInvalid = Boolean(error) || Boolean(invalid)

  const controlProps: FormFieldControlProps = {
    id: fieldId,
    ...(ariaDescribedBy ? { 'aria-describedby': ariaDescribedBy } : {}),
    ...(isInvalid ? { 'aria-invalid': true } : {}),
  }

  const resolvedLabelClass = srOnlyLabel
    ? 'sr-only'
    : (labelClassName ?? 'text-[13px] font-semibold')

  if (layout === 'inline') {
    return (
      <div className={className ?? 'flex flex-col gap-1 min-w-0'}>
        <div className="flex items-center justify-between gap-2 min-w-0">
          <label htmlFor={fieldId} className={resolvedLabelClass}>
            {label}
          </label>
          {children(controlProps)}
        </div>
        {hint && (
          <p id={hintId} className={hintClassName}>
            {hint}
          </p>
        )}
        {error && (
          <p id={errorId} className={errorClassName}>
            {error}
          </p>
        )}
      </div>
    )
  }

  return (
    <div className={className ?? 'flex flex-col gap-1.5 min-w-0'}>
      <label htmlFor={fieldId} className={resolvedLabelClass}>
        {label}
      </label>
      {children(controlProps)}
      {hint && (
        <p id={hintId} className={hintClassName}>
          {hint}
        </p>
      )}
      {error && (
        <p id={errorId} className={errorClassName}>
          {error}
        </p>
      )}
    </div>
  )
}
