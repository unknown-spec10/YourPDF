import { AlertTriangle, X, type LucideIcon } from 'lucide-react'

interface AlertBannerProps {
  children: React.ReactNode
  tone?: 'warning' | 'danger'
  icon?: LucideIcon
  className?: string
  onDismiss?: () => void
}

/**
 * The `role="alert"` strip used for upload refusals, server notices and inline validation.
 *
 * `ToolShell` carried two byte-identical copies and every tool page a third; a wording or
 * colour change had to be made in each.
 */
export default function AlertBanner({
  children,
  tone = 'danger',
  icon: Icon = AlertTriangle,
  className = '',
  onDismiss,
}: AlertBannerProps) {
  const palette =
    tone === 'warning'
      ? 'border-warning/40 bg-warning-subtle text-warning'
      : 'border-danger/40 bg-danger-subtle text-danger'

  return (
    <div
      role="alert"
      className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-left text-xs font-medium ${palette} ${className}`}
    >
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">{children}</span>
      {onDismiss ? (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss alert"
          className="-mr-1 -my-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded opacity-75 transition-opacity hover:opacity-100 cursor-pointer"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  )
}
