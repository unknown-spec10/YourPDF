'use client'

import Link from 'next/link'
import { ArrowRight, ChevronDown, LayoutGrid } from 'lucide-react'
import { IMAGE_TOOLS, OFFICE_TOOLS, PDF_TOOLS, TOOLS } from '@/lib/tools'

export type SuiteId = 'pdf' | 'image' | 'office'

const TOOL_SUITES: { id: SuiteId; label: string; tools: typeof PDF_TOOLS }[] = [
  { id: 'pdf', label: 'PDF', tools: PDF_TOOLS },
  { id: 'image', label: 'Image', tools: IMAGE_TOOLS },
  { id: 'office', label: 'Office', tools: OFFICE_TOOLS },
]

interface DesktopToolsMenuProps {
  normalizedPathname: string
  onSelect: () => void
}

export function DesktopToolsMenu({ normalizedPathname, onSelect }: DesktopToolsMenuProps) {
  return (
    <>
      <div className="mb-3 flex items-center justify-between border-b border-border pb-3">
        <Link
          href="/tools"
          onClick={onSelect}
          className="inline-flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm font-semibold text-foreground transition-colors duration-150 hover:bg-surface-2"
        >
          <LayoutGrid className="h-4 w-4 text-accent" aria-hidden="true" />
          <span>All tools</span>
          <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-muted">
            {TOOLS.length}
          </span>
          <ArrowRight className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
        </Link>
      </div>

      <div className="grid max-h-[calc(100dvh-10rem)] grid-cols-3 gap-5 overflow-y-auto pr-1">
        {/* PDF Suite (2 columns) */}
        <div className="col-span-2">
          <p className="mb-2 px-2 text-[11px] font-semibold tracking-wider text-muted uppercase">
            PDF
          </p>
          <ul className="grid grid-cols-2 gap-x-2 gap-y-0.5">
            {PDF_TOOLS.map((tool) => {
              const Icon = tool.icon
              const isCurrent = normalizedPathname === tool.href
              return (
                <li key={tool.href}>
                  <Link
                    href={tool.href}
                    onClick={onSelect}
                    aria-current={isCurrent ? 'page' : undefined}
                    className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] transition-colors duration-150 ${
                      isCurrent
                        ? 'bg-surface-2 font-semibold text-foreground'
                        : 'text-muted hover:bg-surface-2 hover:text-foreground'
                    }`}
                  >
                    <span
                      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border tone-${tool.tone}`}
                      aria-hidden="true"
                    >
                      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                    </span>
                    <span className="truncate">{tool.name}</span>
                  </Link>
                </li>
              )
            })}
          </ul>
        </div>

        {/* Image & Office Suites (1 column) */}
        <div className="col-span-1 flex flex-col gap-4 border-l border-border/70 pl-4">
          <div>
            <p className="mb-2 px-2 text-[11px] font-semibold tracking-wider text-muted uppercase">
              Image
            </p>
            <ul className="flex flex-col gap-0.5">
              {IMAGE_TOOLS.map((tool) => {
                const Icon = tool.icon
                const isCurrent = normalizedPathname === tool.href
                return (
                  <li key={tool.href}>
                    <Link
                      href={tool.href}
                      onClick={onSelect}
                      aria-current={isCurrent ? 'page' : undefined}
                      className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] transition-colors duration-150 ${
                        isCurrent
                          ? 'bg-surface-2 font-semibold text-foreground'
                          : 'text-muted hover:bg-surface-2 hover:text-foreground'
                      }`}
                    >
                      <span
                        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border tone-${tool.tone}`}
                        aria-hidden="true"
                      >
                        <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                      </span>
                      <span className="truncate">{tool.name}</span>
                    </Link>
                  </li>
                )
              })}
            </ul>
          </div>

          <div>
            <p className="mb-2 px-2 text-[11px] font-semibold tracking-wider text-muted uppercase">
              Office
            </p>
            <ul className="flex flex-col gap-0.5">
              {OFFICE_TOOLS.map((tool) => {
                const Icon = tool.icon
                const isCurrent = normalizedPathname === tool.href
                return (
                  <li key={tool.href}>
                    <Link
                      href={tool.href}
                      onClick={onSelect}
                      aria-current={isCurrent ? 'page' : undefined}
                      className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] transition-colors duration-150 ${
                        isCurrent
                          ? 'bg-surface-2 font-semibold text-foreground'
                          : 'text-muted hover:bg-surface-2 hover:text-foreground'
                      }`}
                    >
                      <span
                        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border tone-${tool.tone}`}
                        aria-hidden="true"
                      >
                        <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                      </span>
                      <span className="truncate">{tool.name}</span>
                    </Link>
                  </li>
                )
              })}
            </ul>
          </div>
        </div>
      </div>
    </>
  )
}

interface MobileToolSuitesProps {
  normalizedPathname: string
  expandedSuite: SuiteId | null
  onToggleSuite: (suiteId: SuiteId) => void
  onSelect: () => void
}

export function MobileToolSuites({
  normalizedPathname,
  expandedSuite,
  onToggleSuite,
  onSelect,
}: MobileToolSuitesProps) {
  return (
    <>
      {TOOL_SUITES.map((suite) => {
        const isExpanded = expandedSuite === suite.id
        return (
          <div key={suite.id} className="flex flex-col">
            <button
              type="button"
              onClick={() => onToggleSuite(suite.id)}
              aria-expanded={isExpanded}
              aria-controls={isExpanded ? `mobile-suite-${suite.id}` : undefined}
              className="flex items-center justify-between rounded-lg px-3 py-2.5 text-left text-muted transition-colors duration-150 hover:bg-surface-2 hover:text-foreground cursor-pointer"
            >
              <span>{suite.label} tools</span>
              <ChevronDown
                className={`h-4 w-4 transition-transform duration-150 ${
                  isExpanded ? 'rotate-180 text-foreground' : ''
                }`}
                aria-hidden="true"
              />
            </button>
            {isExpanded && (
              <ul
                id={`mobile-suite-${suite.id}`}
                className="mt-1 mb-2 ml-3 flex flex-col gap-0.5 border-l border-border pl-3"
              >
                {suite.tools.map((tool) => {
                  const Icon = tool.icon
                  const isCurrent = normalizedPathname === tool.href
                  return (
                    <li key={tool.href}>
                      <Link
                        href={tool.href}
                        onClick={onSelect}
                        aria-current={isCurrent ? 'page' : undefined}
                        className={`flex items-center gap-2 rounded-lg px-2.5 py-2 text-[14px] transition-colors duration-150 ${
                          isCurrent
                            ? 'bg-surface-2 font-semibold text-foreground'
                            : 'text-muted hover:bg-surface-2 hover:text-foreground'
                        }`}
                      >
                        <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                        <span className="truncate">{tool.name}</span>
                      </Link>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )
      })}
    </>
  )
}
