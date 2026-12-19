'use client'

import { useId } from 'react'

import { formatPages } from '@/lib/format'
import { MAX_SOURCE_PAGES } from '@/lib/limits'

export interface PageRangeInputProps {
  value: string
  onChange: (value: string) => void
  pageCount: number | null
  countingPages?: boolean
  error: string | null
  maxPages?: number
  limitHint?: string
}

export default function PageRangeInput({
  value,
  onChange,
  pageCount,
  countingPages = false,
  error,
  maxPages = MAX_SOURCE_PAGES,
  limitHint,
}: PageRangeInputProps) {
  const hintId = useId()
  const errorId = useId()

  return (
    <label className="flex flex-col gap-1.5 text-xs font-medium text-muted">
      <span className="flex items-center justify-between gap-2">
        <span>Page range</span>
        <span className="font-mono text-[11px] tabular-nums text-muted">
          {countingPages
            ? 'counting…'
            : pageCount !== null
              ? formatPages(pageCount)
              : `up to ${maxPages} per job`}
        </span>
      </span>
      <input
        type="text"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder="all, or 1-3, 5"
        aria-invalid={Boolean(error) || undefined}
        aria-describedby={error ? `${errorId} ${hintId}` : hintId}
        className={`h-10 rounded-lg border bg-background px-3 text-sm text-foreground placeholder:text-muted focus:ring-2 focus:ring-ring focus:outline-none ${
          error
            ? 'border-danger focus:border-danger'
            : 'border-input-border focus:border-accent'
        }`}
      />
      {error && (
        <span id={errorId} role="alert" className="text-xs font-semibold text-danger">
          {error}
        </span>
      )}
      <span id={hintId} className="text-[11px] font-normal text-muted">
        <code>all</code>, or a range like <code>1-3, 5</code>.{' '}
        {limitHint ?? `Up to ${maxPages} pages per job.`}
      </span>
    </label>
  )
}
