'use client'

import { useId } from 'react'

export interface DisclosureSectionProps {
  open: boolean
  onToggle: () => void
  label: React.ReactNode
  icon?: React.ReactNode
  errorCount?: number
  collapsedSummary?: React.ReactNode
  className?: string
  buttonClassName?: string
  panelClassName?: string
  children: React.ReactNode
}

/**
 * Shared accessible disclosure section with a native `<button type="button">` trigger
 * wired to its collapsible panel via `aria-expanded` and `aria-controls`.
 */
export default function DisclosureSection({
  open,
  onToggle,
  label,
  icon,
  errorCount,
  collapsedSummary,
  className,
  buttonClassName = 'inline-flex items-center gap-2 text-[13px] font-semibold text-muted hover:text-foreground transition-colors cursor-pointer',
  panelClassName = 'mt-2.5 flex flex-col gap-2.5',
  children,
}: DisclosureSectionProps) {
  const panelId = useId()
  const showErrorBadge = !open && typeof errorCount === 'number' && errorCount > 0

  return (
    <div className={className}>
      <button
        type="button"
        aria-expanded={open}
        // Only reference the panel while it exists: when closed the panel is
        // unmounted (collapsedSummary shows instead), so aria-controls would
        // dangle at a non-existent id.
        aria-controls={open ? panelId : undefined}
        onClick={onToggle}
        className={buttonClassName}
      >
        {showErrorBadge ? (
          <span className="inline-flex shrink-0 items-center gap-1.5">
            <span className="rounded-full border border-danger/40 bg-danger-subtle px-2 py-0.5 text-[10px] font-semibold text-danger tabular-nums">
              {errorCount} {errorCount === 1 ? 'issue' : 'issues'}
            </span>
            {icon}
          </span>
        ) : (
          icon
        )}
        <span>{label}</span>
      </button>

      {open ? (
        <div
          id={panelId}
          className={`animate-disclosure-enter ${panelClassName}`.trim()}
        >
          {children}
        </div>
      ) : (
        collapsedSummary ?? null
      )}
    </div>
  )
}
