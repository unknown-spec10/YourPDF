'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { ArrowRight, ChevronDown, LayoutGrid, Search, X } from 'lucide-react'
import {
  IMAGE_TOOLS,
  OFFICE_TOOLS,
  PDF_TOOLS,
  SUITE_LABELS,
  TOOLS,
  searchTools,
} from '@/lib/tools'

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
  const router = useRouter()
  const [query, setQuery] = useState('')
  const searchInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    searchInputRef.current?.focus()
  }, [])

  const trimmedQuery = query.trim()
  const isSearching = trimmedQuery.length > 0
  const searchResults = useMemo(
    () => (isSearching ? searchTools(trimmedQuery) : []),
    [isSearching, trimmedQuery],
  )

  return (
    <>
      <div className="mb-3 flex items-center justify-between gap-3 border-b border-border pb-3">
        <div className="relative flex-1">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted"
            aria-hidden="true"
          />
          <input
            ref={searchInputRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && isSearching && searchResults.length > 0) {
                event.preventDefault()
                router.push(searchResults[0].href)
                onSelect()
              } else if (event.key === 'Escape') {
                // Prevent native search-input clear from consuming Escape so
                // Navbar's document Escape handler closes the menu and restores focus.
                event.preventDefault()
              }
            }}
            placeholder={`Search ${TOOLS.length} tools...`}
            aria-label="Search tools"
            className="h-9 w-full rounded-full border border-input-border bg-background pr-8 pl-8.5 text-[13px] text-foreground placeholder:text-muted focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none focus-visible:outline-none [&::-webkit-search-cancel-button]:appearance-none"
          />
          {query.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setQuery('')
                searchInputRef.current?.focus()
              }}
              aria-label="Clear tools menu search"
              className="absolute top-1/2 right-2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-muted transition-colors hover:bg-surface-2 hover:text-foreground cursor-pointer"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          )}
        </div>

        <Link
          href="/tools"
          onClick={onSelect}
          className="inline-flex shrink-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm font-semibold text-foreground transition-colors duration-150 hover:bg-surface-2"
        >
          <LayoutGrid className="h-4 w-4 text-accent" aria-hidden="true" />
          <span>All tools</span>
          <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-muted">
            {TOOLS.length}
          </span>
          <ArrowRight className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
        </Link>
      </div>

      {isSearching ? (
        <div className="max-h-[calc(100dvh-10rem)] overflow-y-auto pr-1">
          <p className="mb-2 px-2 text-[11px] text-muted" role="status" aria-live="polite">
            {searchResults.length} {searchResults.length === 1 ? 'tool' : 'tools'} matching “{trimmedQuery}”
          </p>
          {searchResults.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-background/50 px-4 py-8 text-center">
              <p className="text-[13px] font-semibold text-foreground">No tools found</p>
              <p className="mt-1 text-xs text-muted">
                No tools match “{trimmedQuery}”. Try another keyword.
              </p>
            </div>
          ) : (
            <ul className="grid grid-cols-2 gap-x-2 gap-y-1">
              {searchResults.map((tool) => {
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
                      <span className="min-w-0 flex-1 truncate">{tool.name}</span>
                      <span className="shrink-0 rounded-full border border-border bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted">
                        {SUITE_LABELS[tool.suite]}
                      </span>
                    </Link>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      ) : (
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
      )}
    </>
  )
}

interface MobileToolSuitesProps {
  normalizedPathname: string
  isOpen?: boolean
  expandedSuite: SuiteId | null
  onToggleSuite: (suiteId: SuiteId) => void
  onSelect: () => void
}

export function MobileToolSuites({
  normalizedPathname,
  isOpen = true,
  expandedSuite,
  onToggleSuite,
  onSelect,
}: MobileToolSuitesProps) {
  const router = useRouter()
  const [query, setQuery] = useState('')
  const [prevIsOpen, setPrevIsOpen] = useState(isOpen)
  const searchInputRef = useRef<HTMLInputElement>(null)

  if (isOpen !== prevIsOpen) {
    setPrevIsOpen(isOpen)
    if (!isOpen && query !== '') {
      setQuery('')
    }
  }

  const trimmedQuery = query.trim()
  const isSearching = trimmedQuery.length > 0
  const searchResults = useMemo(
    () => (isSearching ? searchTools(trimmedQuery) : []),
    [isSearching, trimmedQuery],
  )

  const handleSelectResult = () => {
    setQuery('')
    onSelect()
  }

  return (
    <>
      <div className="mb-1.5">
        <div className="relative">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-muted"
            aria-hidden="true"
          />
          <input
            ref={searchInputRef}
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && isSearching && searchResults.length > 0) {
                event.preventDefault()
                router.push(searchResults[0].href)
                handleSelectResult()
              } else if (event.key === 'Escape') {
                // Prevent native search-input clear from consuming Escape so
                // Navbar's document Escape handler closes the mobile drawer and restores focus.
                event.preventDefault()
              }
            }}
            placeholder={`Search ${TOOLS.length} tools...`}
            aria-label="Search tools"
            className="h-10 w-full rounded-full border border-input-border bg-surface pr-9 pl-9.5 text-[14px] text-foreground placeholder:text-muted focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none focus-visible:outline-none [&::-webkit-search-cancel-button]:appearance-none"
          />
          {query.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setQuery('')
                searchInputRef.current?.focus()
              }}
              aria-label="Clear mobile tools search"
              className="absolute top-1/2 right-2.5 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-muted transition-colors hover:bg-surface-2 hover:text-foreground cursor-pointer"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {isSearching ? (
        <div className="mb-1">
          <p className="mb-1.5 px-3 text-xs text-muted" role="status" aria-live="polite">
            {searchResults.length} {searchResults.length === 1 ? 'tool' : 'tools'} matching “{trimmedQuery}”
          </p>
          {searchResults.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border bg-surface px-4 py-6 text-center">
              <p className="text-sm font-semibold text-foreground">No tools found</p>
              <p className="mt-1 text-xs text-muted">
                No tools match “{trimmedQuery}”. Try another keyword.
              </p>
            </div>
          ) : (
            <ul className="flex flex-col gap-0.5">
              {searchResults.map((tool) => {
                const Icon = tool.icon
                const isCurrent = normalizedPathname === tool.href
                return (
                  <li key={tool.href}>
                    <Link
                      href={tool.href}
                      onClick={handleSelectResult}
                      aria-current={isCurrent ? 'page' : undefined}
                      className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-[14px] transition-colors duration-150 ${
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
                      <span className="min-w-0 flex-1 truncate">{tool.name}</span>
                      <span className="shrink-0 rounded-full border border-border bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted">
                        {SUITE_LABELS[tool.suite]}
                      </span>
                    </Link>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      ) : (
        TOOL_SUITES.map((suite) => {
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
        })
      )}
    </>
  )
}
