'use client'

import type { ReactNode } from 'react'

import ToolHeader from '@/components/tool/ToolHeader'

interface ToolPageLayoutProps {
  icon: ReactNode
  title: string
  subtitle: string
  /**
   * True once a file (or a recipe) is chosen: compact header, the page owns the viewport and
   * everything below scrolls inside one region. False keeps the wide marketing-style frame with
   * the dropzone centred.
   */
  active: boolean
  /** Optional Tailwind max-width class for the idle frame (defaults to `max-w-2xl`). */
  idleMaxWidth?: string
  children: ReactNode
}

/**
 * The frame every tool page draws: header, page width, and the one scroll region.
 *
 * Extracted so a page that does not use a dropzone — the workflow builder — can still get the
 * shell's chrome and viewport contract instead of re-implementing `lg:max-h` arithmetic. The
 * `data-active-workspace` attribute is what hides the global footer while a workspace is open.
 */
export default function ToolPageLayout({
  icon,
  title,
  subtitle,
  active,
  idleMaxWidth = 'max-w-2xl',
  children,
}: ToolPageLayoutProps) {
  return (
    <div
      data-active-workspace={active ? 'true' : undefined}
      className={`mx-auto flex w-full min-w-0 flex-1 flex-col px-4 transition-all duration-300 sm:px-6 ${
        active
          ? 'max-w-[1500px] justify-start py-3 sm:py-4 lg:h-[calc(100dvh-var(--navbar-h))] lg:flex-none lg:overflow-hidden'
          : `${idleMaxWidth} justify-center py-6 sm:py-10`
      }`}
    >
      <ToolHeader icon={icon} title={title} subtitle={subtitle} compact={active} />
      <div
        className={
          active
            ? 'flex min-h-0 flex-1 flex-col lg:overflow-y-auto lg:pr-1 lg:[scrollbar-gutter:stable]'
            : 'contents'
        }
      >
        {children}
      </div>
    </div>
  )
}
