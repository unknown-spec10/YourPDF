import type { ReactNode } from 'react'
import { Redo2, Trash2, Undo2 } from 'lucide-react'

const FOCUS_RING = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-accent'

export interface MobileQuickBarProps {
  testId: string
  groupLabel: string
  summary?: ReactNode
  summaryTestId?: string
  trailing?: ReactNode
  footer?: ReactNode
  groupAs?: 'div' | 'nav'
  scrollable?: boolean
  segmented?: boolean
  children?: ReactNode
}

/**
 * Shared canvas-first mobile quick-control strip rendered above the preview by ToolShell.
 * Controls use pressable buttons (`aria-pressed`) because selecting one updates tool state.
 */
export function MobileQuickBar({
  testId, groupLabel, summary, summaryTestId, trailing, footer,
  groupAs = 'div', scrollable = false, segmented = false, children,
}: MobileQuickBarProps) {
  const groupClass = segmented
    ? 'flex items-center gap-1 rounded-full border border-card-border bg-surface p-1'
    : scrollable
      ? 'flex min-w-0 flex-1 items-center gap-2 overflow-x-auto no-scrollbar py-0.5'
      : 'flex flex-wrap items-center gap-1.5'
  const hasGroup = children !== undefined && children !== null
  const group = hasGroup
    ? groupAs === 'nav'
      ? <nav aria-label={groupLabel} className={groupClass}>{children}</nav>
      : <div role="group" aria-label={groupLabel} className={groupClass}>{children}</div>
    : null
  const hasTrailing = trailing !== undefined && trailing !== null && trailing !== false
  const hasSummary = summary !== undefined && summary !== null
  const hasRow = hasGroup || hasSummary || hasTrailing
  const rowClass = scrollable
    ? 'flex items-center gap-2'
    : 'flex flex-wrap items-center justify-between gap-2 py-0.5'
  const rowContent = hasRow ? (
    <>
      {group}
      {hasSummary && (
        <span data-testid={summaryTestId} className="font-mono text-xs tabular-nums text-muted">
          {summary}
        </span>
      )}
      {trailing}
    </>
  ) : null
  return footer !== undefined ? (
    <div data-testid={testId} className={hasRow ? 'flex flex-col gap-2' : undefined}>
      {hasRow && <div className={rowClass}>{rowContent}</div>}
      {footer}
    </div>
  ) : (
    <div data-testid={testId} className={rowClass}>{rowContent}</div>
  )
}

export default MobileQuickBar

export interface MobileQuickPillProps {
  children: ReactNode
  onClick: () => void
  icon?: ReactNode
  pressed?: boolean
  disabled?: boolean
  variant?: 'solid' | 'outline' | 'ghost'
  title?: string
}

export function MobileQuickPill({
  children, onClick, icon, pressed, disabled = false, variant = 'solid', title,
}: MobileQuickPillProps) {
  const inactiveClass =
    variant === 'ghost'
      ? 'border-transparent bg-transparent text-muted hover:text-foreground'
      : `border-border ${variant === 'outline' ? 'bg-transparent' : 'bg-surface'} text-muted hover:border-accent/50 hover:text-foreground`
  const stateClass = pressed === true ? 'border-accent bg-accent/15 text-accent-text' : inactiveClass
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      aria-pressed={pressed}
      onClick={onClick}
      className={`inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition-colors ${FOCUS_RING} disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:border-border disabled:hover:text-muted ${stateClass}`}
    >
      {icon}
      {children}
    </button>
  )
}

export interface MobileHistoryControlsProps {
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
  testId?: string
}

export function MobileHistoryControls({
  canUndo, canRedo, onUndo, onRedo, testId,
}: MobileHistoryControlsProps) {
  const btnClass = `inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg border border-card-border bg-surface text-foreground transition-colors hover:bg-surface-2 ${FOCUS_RING} disabled:cursor-not-allowed disabled:opacity-40`
  return (
    <div data-testid={testId} className="flex shrink-0 items-center gap-1.5">
      <button type="button" onClick={onUndo} disabled={!canUndo} aria-label="Undo" className={btnClass}>
        <Undo2 className="h-4 w-4" aria-hidden="true" />
      </button>
      <button type="button" onClick={onRedo} disabled={!canRedo} aria-label="Redo" className={btnClass}>
        <Redo2 className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  )
}

export interface MobileSelectionActionBarProps {
  testId?: string
  ariaLabel: string
  label: ReactNode
  onEdit: () => void
  editLabel?: string
  onDelete: () => void
  deleteLabel?: string
  embedded?: boolean
  className?: string
}

export function MobileSelectionActionBar({
  testId, ariaLabel, label, onEdit, editLabel = 'Edit',
  onDelete, deleteLabel = 'Delete', embedded = false, className = '',
}: MobileSelectionActionBarProps) {
  const containerClass = embedded
    ? 'flex items-center justify-between gap-2 px-3 py-2'
    : 'flex items-center justify-between gap-2 rounded-xl border border-card-border bg-surface px-3 py-2 shadow-sm'
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      data-testid={testId}
      className={`${containerClass}${className ? ` ${className}` : ''}`}
    >
      <span className="min-w-0 truncate text-xs font-medium text-muted">{label}</span>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={onEdit}
          className={`inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-full border border-border bg-surface-2 px-3 text-xs font-medium text-foreground transition-colors hover:bg-border/50 ${FOCUS_RING}`}
        >
          {editLabel}
        </button>
        <button
          type="button"
          onClick={onDelete}
          className={`inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center gap-1 rounded-full border border-danger/30 bg-danger-subtle px-3 text-xs font-medium text-danger transition-colors hover:bg-danger/15 ${FOCUS_RING}`}
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{deleteLabel}</span>
        </button>
      </div>
    </div>
  )
}
