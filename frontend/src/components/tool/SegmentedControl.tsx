'use client'

import { useId } from 'react'

export interface SegmentedControlOption<T extends string> {
  value: T
  label: React.ReactNode
  description?: React.ReactNode
  icon?: React.ReactNode
  disabled?: boolean
}

export interface SegmentedControlProps<T extends string> {
  options: ReadonlyArray<SegmentedControlOption<T>>
  value: T
  onChange: (value: T) => void
  label?: React.ReactNode
  ariaLabel?: string
  className?: string
  labelClassName?: string
  groupClassName?: string
  optionClassName?: string | ((selected: boolean) => string)
  optionLabelClassName?: string
  descriptionClassName?: string
}

const DEFAULT_OPTION_CLASS = (selected: boolean) =>
  `py-2 px-2 rounded-lg text-[13px] font-semibold border transition-colors cursor-pointer ${
    selected ? 'bg-accent/10 border-accent text-accent-text' : 'border-border hover:border-accent/50'
  }`

/**
 * Shared toggle-button group primitive using native `<button type="button">` elements
 * with `aria-pressed` inside a labeled `role="group"` container.
 */
export default function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  label,
  ariaLabel,
  className,
  labelClassName = 'text-[13px] font-semibold',
  groupClassName = 'grid grid-cols-2 gap-2',
  optionClassName = DEFAULT_OPTION_CLASS,
  optionLabelClassName,
  descriptionClassName = 'block text-xs text-muted font-normal mt-0.5',
}: SegmentedControlProps<T>) {
  const labelId = useId()

  const group = (
    <div
      role="group"
      aria-labelledby={label ? labelId : undefined}
      aria-label={label ? undefined : ariaLabel}
      className={groupClassName}
    >
      {options.map((option) => {
        const selected = option.value === value
        const buttonClass =
          typeof optionClassName === 'function' ? optionClassName(selected) : optionClassName

        return (
          <button
            key={option.value}
            type="button"
            disabled={option.disabled}
            aria-pressed={selected}
            onClick={() => onChange(option.value)}
            className={buttonClass}
          >
            {option.icon}
            {option.description ? (
              <>
                <span className={optionLabelClassName}>{option.label}</span>
                <span className={descriptionClassName}>{option.description}</span>
              </>
            ) : (
              option.label
            )}
          </button>
        )
      })}
    </div>
  )

  if (!label) {
    return className ? <div className={className}>{group}</div> : group
  }

  return (
    <div className={className ?? 'flex flex-col gap-2'}>
      <span id={labelId} className={labelClassName}>
        {label}
      </span>
      {group}
    </div>
  )
}
