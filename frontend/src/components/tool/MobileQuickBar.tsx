import type { ReactNode } from 'react'

export interface MobileQuickBarProps {
  testId: string
  groupLabel: string
  summary?: ReactNode
  summaryTestId?: string
  children: ReactNode
}

/**
 * Shared canvas-first mobile quick-control strip rendered above the preview by ToolShell.
 *
 * Controls are pressable buttons (`aria-pressed`) inside a labeled group rather than tab
 * semantics, because selecting one updates shared tool state instead of switching panels.
 */
export default function MobileQuickBar({
  testId,
  groupLabel,
  summary,
  summaryTestId,
  children,
}: MobileQuickBarProps) {
  return (
    <div
      data-testid={testId}
      className="flex flex-wrap items-center justify-between gap-2 py-0.5"
    >
      <div
        role="group"
        aria-label={groupLabel}
        className="flex flex-wrap items-center gap-1.5"
      >
        {children}
      </div>
      {summary !== undefined && summary !== null && (
        <span
          data-testid={summaryTestId}
          className="font-mono text-xs tabular-nums text-muted"
        >
          {summary}
        </span>
      )}
    </div>
  )
}

export interface MobileQuickPillProps {
  children: ReactNode
  onClick: () => void
  pressed?: boolean
  disabled?: boolean
  variant?: 'solid' | 'outline'
  title?: string
}

export function MobileQuickPill({
  children,
  onClick,
  pressed,
  disabled = false,
  variant = 'solid',
  title,
}: MobileQuickPillProps) {
  const stateClass =
    pressed === true
      ? 'border-accent bg-accent/15 text-accent-text'
      : `border-border ${variant === 'outline' ? 'bg-transparent' : 'bg-surface'} text-muted hover:border-accent/50 hover:text-foreground`
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      aria-pressed={pressed}
      onClick={onClick}
      className={`inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border px-3 py-1 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:border-border disabled:hover:text-muted ${stateClass}`}
    >
      {children}
    </button>
  )
}
