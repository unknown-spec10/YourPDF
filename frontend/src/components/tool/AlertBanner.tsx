import { AlertTriangle, type LucideIcon } from 'lucide-react'

interface AlertBannerProps {
  children: React.ReactNode
  tone?: 'warning' | 'danger'
  icon?: LucideIcon
  className?: string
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
}: AlertBannerProps) {
  const palette =
    tone === 'warning'
      ? 'border-warning/40 bg-warning-subtle text-warning'
      : 'border-danger/40 bg-danger-subtle text-danger'

  return (
    <p
      role="alert"
      className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-left text-xs font-medium ${palette} ${className}`}
    >
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </p>
  )
}
