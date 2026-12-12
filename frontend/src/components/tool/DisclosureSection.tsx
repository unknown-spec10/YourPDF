'use client'

import { useId } from 'react'
import { motion } from 'framer-motion'

export interface DisclosureSectionProps {
  open: boolean
  onToggle: () => void
  label: React.ReactNode
  icon?: React.ReactNode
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
  collapsedSummary,
  className,
  buttonClassName = 'inline-flex items-center gap-2 text-[13px] font-semibold text-muted hover:text-foreground transition-colors cursor-pointer',
  panelClassName = 'mt-2.5 flex flex-col gap-2.5',
  children,
}: DisclosureSectionProps) {
  const panelId = useId()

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
        {icon}
        <span>{label}</span>
      </button>

      {open ? (
        <motion.div
          id={panelId}
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          className={panelClassName}
        >
          {children}
        </motion.div>
      ) : (
        collapsedSummary ?? null
      )}
    </div>
  )
}
