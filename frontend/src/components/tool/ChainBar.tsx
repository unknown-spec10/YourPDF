'use client'

import { CHAIN_TARGETS } from '@/lib/tools'

interface ChainBarProps {
  /** Current route, so the tool that produced the file is not offered again. */
  route: string
  busyTarget: string | null
  onChain: (href: string) => void
}

/**
 * "Continue with this file" — the usual next step on the result the user just made.
 *
 * The target list used to be an inline literal inside `ToolShell`; it now comes from the tool
 * catalog so a route rename cannot leave a chain button pointing at a page that is gone.
 */
export default function ChainBar({ route, busyTarget, onChain }: ChainBarProps) {
  const current = route.replace(/\/$/, '')
  const options = CHAIN_TARGETS.filter((option) => option.href !== current)

  if (options.length === 0) return null

  return (
    <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
      <span className="text-xs font-medium text-muted">Continue with this file</span>
      {options.map((option) => (
        <button
          key={option.href}
          type="button"
          disabled={busyTarget === option.href}
          onClick={() => onChain(option.href)}
          className="inline-flex h-8 items-center rounded-full border border-border bg-surface px-3 text-xs font-semibold transition-colors hover:border-accent/50 hover:bg-surface-2 disabled:opacity-50 cursor-pointer"
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}
