'use client'

import { Workflow } from 'lucide-react'
import AppLink from '@/components/AppLink'
import FormField from '@/components/tool/FormField'
import SegmentedControl from '@/components/tool/SegmentedControl'

export interface CompactSegmentedControlProps<T extends string> {
  label: React.ReactNode
  value: T
  onChange: (value: T) => void
  options: ReadonlyArray<{ value: T; label: React.ReactNode }>
  optionPaddingClassName?: string
  nowrap?: boolean
}

export function CompactSegmentedControl<T extends string>({
  label,
  value,
  onChange,
  options,
  optionPaddingClassName = 'px-2',
  nowrap = false,
}: CompactSegmentedControlProps<T>) {
  return (
    <SegmentedControl
      label={label}
      value={value}
      onChange={onChange}
      options={options}
      className="flex flex-col gap-1.5"
      labelClassName="text-xs font-medium text-foreground"
      groupClassName="grid grid-cols-3 gap-1 p-1 rounded-lg bg-background border border-border"
      optionClassName={(active) =>
        `py-1.5 ${optionPaddingClassName} text-xs font-medium rounded-md transition-colors cursor-pointer${
          nowrap ? ' whitespace-nowrap' : ''
        } ${
          active
            ? 'bg-surface text-foreground border border-accent shadow-sm'
            : 'text-muted hover:text-foreground border border-transparent'
        }`
      }
    />
  )
}

export interface PointNumberFieldProps {
  label: string
  value: string
  onChange: (value: string) => void
  max: number
  min?: number
  step?: number | 'any'
  error?: string | null
}

export function PointNumberField({
  label,
  value,
  onChange,
  max,
  min = 0,
  step = 1,
  error,
}: PointNumberFieldProps) {
  return (
    <FormField
      label={label}
      error={error ?? undefined}
      className="flex flex-col gap-1.5 min-w-0"
      labelClassName="text-xs font-medium text-foreground"
    >
      {(fieldProps) => (
        <input
          {...fieldProps}
          type="number"
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="w-full rounded-lg border border-input-border bg-background px-3 py-2 font-mono text-xs tabular-nums text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        />
      )}
    </FormField>
  )
}

export interface LayoutPageRangeFieldProps {
  value: string
  onChange: (value: string) => void
  error?: string | null
  hint?: string
  placeholder?: string
  className?: string
}

export function LayoutPageRangeField({
  value,
  onChange,
  error,
  hint,
  placeholder = 'e.g. 1-4, 7, 9-12 or all',
  className = 'flex flex-col gap-1.5 min-w-0',
}: LayoutPageRangeFieldProps) {
  return (
    <FormField
      label="Pages"
      hint={hint}
      error={error ?? undefined}
      className={className}
      labelClassName="text-xs font-medium text-foreground"
    >
      {(fieldProps) => (
        <input
          {...fieldProps}
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          className="w-full rounded-lg border border-input-border bg-background px-3 py-2 font-mono text-xs text-foreground placeholder:text-muted/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        />
      )}
    </FormField>
  )
}

export function CustomWorkflowsNotice() {
  return (
    <p className="flex items-center gap-1.5 text-xs text-muted pt-1">
      <Workflow className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>
        Also available as a step in{' '}
        <AppLink
          href="/workflows"
          className="text-foreground underline decoration-border hover:decoration-accent transition-colors"
        >
          Custom Workflows
        </AppLink>
        .
      </span>
    </p>
  )
}
