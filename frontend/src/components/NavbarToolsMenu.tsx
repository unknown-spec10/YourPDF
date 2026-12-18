'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import AppLink from '@/components/AppLink'
import { useRouter } from 'next/navigation'
import { ArrowRight, ChevronDown, LayoutGrid, Search, X } from 'lucide-react'
import { useToolSearchNavigation } from '@/hooks/useToolSearchNavigation'
import { navigateWithGuard } from '@/lib/navigationGuard'
import {
  TOOL_COUNT,
  TOOL_SUITE_LAYOUTS,
  getToolSearchBadgeLabel,
  searchTools,
  type Tool,
  type ToolSuite,
} from '@/lib/tools'

export type SuiteId = ToolSuite

const GROUPED_SUITE_LAYOUTS = TOOL_SUITE_LAYOUTS.filter((suite) => suite.displayMode === 'grouped')
const FLAT_SUITE_LAYOUTS = TOOL_SUITE_LAYOUTS.filter((suite) => suite.displayMode === 'flat')

interface DesktopToolLinkItemProps {
  tool: Tool
  normalizedPathname: string
  onSelect: () => void
  showSuiteBadge?: boolean
  isHighlighted?: boolean
  onMouseEnter?: () => void
}

function DesktopToolLinkItem({
  tool,
  normalizedPathname,
  onSelect,
  showSuiteBadge = false,
  isHighlighted = false,
  onMouseEnter,
}: DesktopToolLinkItemProps) {
  const Icon = tool.icon
  const isCurrent = normalizedPathname === tool.href
  return (
    <li>
      <AppLink
        href={tool.href}
        onClick={onSelect}
        onMouseEnter={onMouseEnter}
        aria-current={isCurrent ? 'page' : undefined}
        data-active={isHighlighted ? 'true' : undefined}
        className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] transition-colors duration-150 ${
          isCurrent
            ? 'bg-surface-2 font-semibold text-foreground'
            : isHighlighted
              ? 'bg-surface-2 text-foreground'
              : 'text-muted hover:bg-surface-2 hover:text-foreground'
        }`}
      >
        <span
          className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md border tone-${tool.tone}`}
          aria-hidden="true"
        >
          <Icon className="h-3.5 w-3.5" aria-hidden="true" />
        </span>
        <span className={showSuiteBadge ? 'min-w-0 flex-1 truncate' : 'truncate'}>
          {tool.name}
        </span>
        {showSuiteBadge && (
          <span className="shrink-0 rounded-full border border-border bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted">
            {getToolSearchBadgeLabel(tool)}
          </span>
        )}
      </AppLink>
    </li>
  )
}

interface DesktopToolsMenuProps {
  normalizedPathname: string
  onSelect: () => void
}

export function DesktopToolsMenu({ normalizedPathname, onSelect }: DesktopToolsMenuProps) {
  const router = useRouter()
  const [query, setQuery] = useState('')
  const [showBottomFade, setShowBottomFade] = useState(false)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const scrollContainerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    searchInputRef.current?.focus()
  }, [])

  const trimmedQuery = query.trim()
  const isSearching = trimmedQuery.length > 0
  const searchResults = useMemo(
    () => (isSearching ? searchTools(trimmedQuery) : []),
    [isSearching, trimmedQuery],
  )

  const handleSelectTool = useCallback(
    (tool: Tool) => {
      onSelect()
      navigateWithGuard(tool.href, (href) => router.push(href))
    },
    [onSelect, router],
  )

  const { activeIndex, setActiveIndex, resetActiveIndex, handleKeyDown } = useToolSearchNavigation({
    results: searchResults,
    isOpen: isSearching,
    onSelect: handleSelectTool,
  })

  const updateScrollFade = useCallback(() => {
    const el = scrollContainerRef.current
    if (!el) {
      setShowBottomFade(false)
      return
    }
    const remaining = el.scrollHeight - el.clientHeight - el.scrollTop
    setShowBottomFade(remaining > 4)
  }, [])

  useEffect(() => {
    const el = scrollContainerRef.current
    if (!el) return
    el.scrollTop = 0
  }, [trimmedQuery])

  useEffect(() => {
    const el = scrollContainerRef.current
    if (!el) return

    const frameId = requestAnimationFrame(updateScrollFade)
    window.addEventListener('resize', updateScrollFade)

    let resizeObserver: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(updateScrollFade)
      resizeObserver.observe(el)
    }

    return () => {
      cancelAnimationFrame(frameId)
      window.removeEventListener('resize', updateScrollFade)
      resizeObserver?.disconnect()
    }
  }, [isSearching, searchResults.length, trimmedQuery, updateScrollFade])

  return (
    <>
      <div className="mb-3 flex shrink-0 items-center justify-between gap-3 border-b border-border pb-3">
        <div className="relative flex-1">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-muted"
            aria-hidden="true"
          />
          <input
            ref={searchInputRef}
            type="search"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              resetActiveIndex()
            }}
            onKeyDown={handleKeyDown}
            placeholder={`Search ${TOOL_COUNT} tools...`}
            aria-label="Search tools"
            className="h-9 w-full rounded-full border border-input-border bg-background pr-8 pl-8.5 text-[13px] text-foreground placeholder:text-muted focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none focus-visible:outline-none [&::-webkit-search-cancel-button]:appearance-none"
          />
          {query.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setQuery('')
                resetActiveIndex()
                searchInputRef.current?.focus()
              }}
              aria-label="Clear tools menu search"
              className="absolute top-1/2 right-2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-muted transition-colors hover:bg-surface-2 hover:text-foreground cursor-pointer"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          )}
        </div>

        <AppLink
          href="/tools"
          onClick={onSelect}
          className="inline-flex shrink-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm font-semibold text-foreground transition-colors duration-150 hover:bg-surface-2"
        >
          <LayoutGrid className="h-4 w-4 text-accent" aria-hidden="true" />
          <span>All tools</span>
          <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-medium text-muted">
            {TOOL_COUNT}
          </span>
          <ArrowRight className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
        </AppLink>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollContainerRef}
          onScroll={updateScrollFade}
          data-testid="desktop-tools-scroll-container"
          className="min-h-0 flex-1 overflow-y-auto pr-1 pb-2"
        >
          {isSearching ? (
            <div>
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
                  {searchResults.map((tool, index) => (
                    <DesktopToolLinkItem
                      key={tool.href}
                      tool={tool}
                      normalizedPathname={normalizedPathname}
                      onSelect={onSelect}
                      showSuiteBadge
                      isHighlighted={index === activeIndex}
                      onMouseEnter={() => setActiveIndex(index)}
                    />
                  ))}
                </ul>
              )}
            </div>
          ) : (
            <div className="grid grid-cols-3 gap-5">
              {/* Grouped suites by task tone (2 columns) */}
              <div className="col-span-2 space-y-4">
                {GROUPED_SUITE_LAYOUTS.flatMap((suite) => suite.sections).map((section) => (
                  <div key={section.tone}>
                    <p className="mb-1.5 px-2 text-[11px] font-semibold tracking-wider text-muted uppercase">
                      {section.label}
                    </p>
                    <ul className="grid grid-cols-2 gap-x-2 gap-y-0.5">
                      {section.tools.map((tool) => (
                        <DesktopToolLinkItem
                          key={tool.href}
                          tool={tool}
                          normalizedPathname={normalizedPathname}
                          onSelect={onSelect}
                        />
                      ))}
                    </ul>
                  </div>
                ))}
              </div>

              {/* Flat suites (1 column) */}
              <div className="col-span-1 flex flex-col gap-4 border-l border-border/70 pl-4">
                {FLAT_SUITE_LAYOUTS.map((suite) => (
                  <div key={suite.id}>
                    <p className="mb-1.5 px-2 text-[11px] font-semibold tracking-wider text-muted uppercase">
                      {suite.label}
                    </p>
                    <ul className="flex flex-col gap-0.5">
                      {suite.tools.map((tool) => (
                        <DesktopToolLinkItem
                          key={tool.href}
                          tool={tool}
                          normalizedPathname={normalizedPathname}
                          onSelect={onSelect}
                        />
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {showBottomFade && (
          <div
            aria-hidden="true"
            data-testid="desktop-tools-scroll-fade"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-surface via-surface/85 to-transparent"
          />
        )}
      </div>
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

  const handleSelectResult = useCallback(() => {
    setQuery('')
    onSelect()
  }, [onSelect])

  const handleSelectTool = useCallback(
    (tool: Tool) => {
      handleSelectResult()
      navigateWithGuard(tool.href, (href) => router.push(href))
    },
    [handleSelectResult, router],
  )

  const { activeIndex, setActiveIndex, resetActiveIndex, handleKeyDown } = useToolSearchNavigation({
    results: searchResults,
    isOpen: isSearching,
    onSelect: handleSelectTool,
  })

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
            onChange={(event) => {
              setQuery(event.target.value)
              resetActiveIndex()
            }}
            onKeyDown={handleKeyDown}
            placeholder={`Search ${TOOL_COUNT} tools...`}
            aria-label="Search tools"
            className="h-10 w-full rounded-full border border-input-border bg-surface pr-9 pl-9.5 text-[14px] text-foreground placeholder:text-muted focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none focus-visible:outline-none [&::-webkit-search-cancel-button]:appearance-none"
          />
          {query.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setQuery('')
                resetActiveIndex()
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
              {searchResults.map((tool, index) => {
                const Icon = tool.icon
                const isCurrent = normalizedPathname === tool.href
                const isHighlighted = index === activeIndex
                return (
                  <li key={tool.href}>
                    <AppLink
                      href={tool.href}
                      onClick={handleSelectResult}
                      onMouseEnter={() => setActiveIndex(index)}
                      aria-current={isCurrent ? 'page' : undefined}
                      data-active={isHighlighted ? 'true' : undefined}
                      className={`flex items-center gap-2.5 rounded-lg px-3 py-2 text-[14px] transition-colors duration-150 ${
                        isCurrent
                          ? 'bg-surface-2 font-semibold text-foreground'
                          : isHighlighted
                            ? 'bg-surface-2 text-foreground'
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
                        {getToolSearchBadgeLabel(tool)}
                      </span>
                    </AppLink>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      ) : (
        TOOL_SUITE_LAYOUTS.map((suite) => {
          const isExpanded = expandedSuite === suite.id
          return (
            <div key={suite.id} className="flex flex-col">
              <button
                type="button"
                onClick={() => onToggleSuite(suite.id)}
                aria-expanded={isExpanded}
                aria-controls={isExpanded ? `mobile-suite-${suite.id}` : undefined}
                className={`flex items-center justify-between rounded-lg px-3 py-2.5 text-left transition-colors duration-150 hover:bg-surface-2 hover:text-foreground cursor-pointer ${
                  isExpanded ? 'bg-surface-2/60 text-foreground' : 'text-muted'
                }`}
              >
                <span>{suite.label} tools</span>
                <ChevronDown
                  className={`h-4 w-4 transition-transform duration-150 ${
                    isExpanded ? 'rotate-180 text-foreground' : ''
                  }`}
                  aria-hidden="true"
                />
              </button>
              {isExpanded &&
                (suite.displayMode === 'grouped' ? (
                  <div
                    id={`mobile-suite-${suite.id}`}
                    className="mt-1.5 mb-2 ml-3 flex flex-col gap-3.5 border-l border-border pl-3"
                  >
                    {suite.sections.map((section) => (
                      <div key={section.tone} className="flex flex-col gap-0.5">
                        <div className="flex items-center justify-between px-2 py-1">
                          <span className="text-[11px] font-semibold tracking-wider text-muted uppercase">
                            {section.label}
                          </span>
                          <span className="text-[11px] font-medium text-muted/80">
                            {section.tools.length}
                          </span>
                        </div>
                        <ul className="flex flex-col gap-0.5">
                          {section.tools.map((tool) => {
                            const Icon = tool.icon
                            const isCurrent = normalizedPathname === tool.href
                            return (
                              <li key={tool.href}>
                                <AppLink
                                  href={tool.href}
                                  onClick={onSelect}
                                  aria-current={isCurrent ? 'page' : undefined}
                                  className={`flex items-center gap-2.5 rounded-lg px-2 py-2 text-[14px] transition-colors duration-150 ${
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
                                </AppLink>
                              </li>
                            )
                          })}
                        </ul>
                      </div>
                    ))}
                  </div>
                ) : (
                  <ul
                    id={`mobile-suite-${suite.id}`}
                    className="mt-1 mb-2 ml-3 flex flex-col gap-0.5 border-l border-border pl-3"
                  >
                    {suite.tools.map((tool) => {
                      const Icon = tool.icon
                      const isCurrent = normalizedPathname === tool.href
                      return (
                        <li key={tool.href}>
                          <AppLink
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
                          </AppLink>
                        </li>
                      )
                    })}
                  </ul>
                ))}
            </div>
          )
        })
      )}
    </>
  )
}
