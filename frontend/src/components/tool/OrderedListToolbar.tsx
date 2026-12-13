'use client'

export function compareFileNames(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
}

export interface OrderedListToolbarProps {
  count: number
  onSortAsc: () => void
  onSortDesc: () => void
  hint?: string
  className?: string
}

export default function OrderedListToolbar({
  count,
  onSortAsc,
  onSortDesc,
  hint = 'Drag to reorder or use arrows',
  className,
}: OrderedListToolbarProps) {
  return (
    <div className={`flex flex-wrap items-center justify-between gap-2${className ? ` ${className}` : ''}`}>
      <p className="text-xs text-muted leading-relaxed">{hint}</p>
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={onSortAsc}
          disabled={count < 2}
          className="inline-flex h-7 items-center rounded-lg border border-border bg-surface px-2.5 text-xs font-semibold text-muted hover:text-foreground hover:bg-surface-2 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
        >
          Sort A-Z
        </button>
        <button
          type="button"
          onClick={onSortDesc}
          disabled={count < 2}
          className="inline-flex h-7 items-center rounded-lg border border-border bg-surface px-2.5 text-xs font-semibold text-muted hover:text-foreground hover:bg-surface-2 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
        >
          Sort Z-A
        </button>
      </div>
    </div>
  )
}
