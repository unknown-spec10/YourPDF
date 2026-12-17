'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import AppLink from '@/components/AppLink'
import { useRouter } from 'next/navigation'
import {
  ArrowRight,
  ChevronRight,
  Search,
  ShieldCheck,
  Server,
  Trash2,
  FileCheck,
  Lock,
  EyeOff,
  X,
} from 'lucide-react'
import { useToolSearchNavigation } from '@/hooks/useToolSearchNavigation'
import { navigateWithGuard } from '@/lib/navigationGuard'
import { PRIVACY_COPY } from '@/lib/privacyCopy'
import {
  HOMEPAGE_QUICK_TOOLS,
  HOMEPAGE_SUITES,
  TOOL_COUNT,
  getToolSearchBadgeLabel,
  searchTools,
  type Tool,
} from '@/lib/tools'

export default function Home() {
  const router = useRouter()
  const [query, setQuery] = useState('')
  const [isSearchOpen, setIsSearchOpen] = useState(false)
  const searchContainerRef = useRef<HTMLDivElement>(null)

  const trimmedQuery = query.trim()
  const searchResults = useMemo(
    () => (trimmedQuery.length > 0 ? searchTools(trimmedQuery) : []),
    [trimmedQuery],
  )
  const showResults = isSearchOpen && trimmedQuery.length > 0

  useEffect(() => {
    if (!isSearchOpen) return
    const handleClickOutside = (event: MouseEvent) => {
      if (
        searchContainerRef.current &&
        !searchContainerRef.current.contains(event.target as Node)
      ) {
        setIsSearchOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [isSearchOpen])

  const handleSearchSubmit = (event: React.SubmitEvent<HTMLFormElement>) => {
    event.preventDefault()
    setIsSearchOpen(false)
    if (trimmedQuery.length === 0) {
      navigateWithGuard('/tools', (href) => router.push(href))
      return
    }
    navigateWithGuard(`/tools?q=${encodeURIComponent(trimmedQuery)}`, (href) => router.push(href))
  }

  const handleSelectSearchTool = useCallback(
    (tool: Tool) => {
      setIsSearchOpen(false)
      navigateWithGuard(tool.href, (href) => router.push(href))
    },
    [router],
  )

  const handleSearchEscape = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (isSearchOpen) {
        event.preventDefault()
        setIsSearchOpen(false)
      } else if (query.length > 0) {
        event.preventDefault()
        setQuery('')
      }
    },
    [isSearchOpen, query.length],
  )

  // Results render as a plain link list (not a listbox/combobox): links are Tab-reachable,
  // and the sr-only live status announces the match count. Arrow keys only move the visual
  // highlight, which follows the same order Tab would.
  const {
    activeIndex,
    setActiveIndex,
    resetActiveIndex,
    handleKeyDown: handleSearchKeyDown,
  } = useToolSearchNavigation({
    results: searchResults,
    isOpen: showResults,
    onSelect: handleSelectSearchTool,
    onEscape: handleSearchEscape,
  })

  return (
    <div className="mx-auto w-full max-w-6xl px-5 pt-6 pb-14 sm:px-6 md:pt-8 md:pb-20">
      {/* 1. Compact Search-First Hero Section */}
      <section className="mb-10 flex flex-col items-center text-center md:mb-12">
        <div className="mb-4 inline-flex items-center gap-2 rounded-full border border-border bg-surface px-3 py-1 text-xs font-medium text-muted">
          <span className="h-1.5 w-1.5 rounded-full bg-success" />
          <span>Privacy-first · Open source</span>
        </div>

        <h1 className="max-w-3xl text-3xl leading-[1.1] font-extrabold tracking-tight text-foreground sm:text-[2.75rem]">
          Your PDF, Image &amp; Office tools.
          <br />
          <span className="text-muted">Private by default.</span>
        </h1>

        <p className="mt-3 max-w-2xl text-sm leading-relaxed text-muted sm:text-[15px]">
          No account. No subscription. No trackers. Files are processed on our servers and deleted on a best-effort basis the moment your task finishes.
        </p>

        {/* Inline Hero Search Bar */}
        <div ref={searchContainerRef} className="relative mt-5 w-full max-w-2xl">
          <form onSubmit={handleSearchSubmit} role="search">
            <div className="flex items-center rounded-full border border-input-border bg-surface p-1.5 shadow-md transition-all focus-within:border-accent focus-within:ring-2 focus-within:ring-ring">
              <div className="pointer-events-none flex items-center pr-2.5 pl-3 text-muted">
                <Search className="h-4 w-4" aria-hidden="true" />
              </div>
              <input
                type="search"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value)
                  resetActiveIndex()
                  setIsSearchOpen(true)
                }}
                onFocus={() => {
                  if (trimmedQuery.length > 0) setIsSearchOpen(true)
                }}
                onKeyDown={handleSearchKeyDown}
                placeholder={`Search all ${TOOL_COUNT} tools (e.g. Compress PDF, Word to PDF)...`}
                aria-label={`Search all ${TOOL_COUNT} tools`}
                autoComplete="off"
                className="w-full min-w-0 bg-transparent px-1 py-1.5 text-sm text-foreground placeholder:text-muted focus:outline-none [&::-webkit-search-cancel-button]:appearance-none"
              />
              {query.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery('')
                    resetActiveIndex()
                    setIsSearchOpen(false)
                  }}
                  aria-label="Clear search"
                  className="mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-surface-2 hover:text-foreground cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
              <button
                type="submit"
                className="inline-flex shrink-0 items-center justify-center rounded-full bg-accent px-4 py-2 text-xs font-semibold text-accent-foreground transition-colors duration-150 hover:bg-accent-hover cursor-pointer sm:text-sm"
              >
                {trimmedQuery.length > 0 ? 'Search' : 'Browse all'}
              </button>
            </div>
          </form>

          {/* Live screen reader status for hero search */}
          <p className="sr-only" role="status" aria-live="polite">
            {trimmedQuery.length > 0
              ? `${searchResults.length} ${searchResults.length === 1 ? 'tool' : 'tools'} matching “${trimmedQuery}”`
              : ''}
          </p>

          {showResults && (
            <div
              id="hero-search-results"
              className="absolute right-0 left-0 top-full z-30 mt-2 max-h-80 overflow-y-auto rounded-2xl border border-card-border bg-surface p-2 text-left shadow-lg"
            >
              {searchResults.length === 0 ? (
                <div className="px-3 py-5 text-center">
                  <p className="text-sm font-medium text-foreground">
                    No tools match “{trimmedQuery}”
                  </p>
                  <AppLink
                    href="/tools"
                    className="mt-2 inline-flex items-center gap-1 text-xs font-semibold text-accent hover:text-accent-hover"
                  >
                    <span>Browse all {TOOL_COUNT} tools</span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </AppLink>
                </div>
              ) : (
                <ul className="flex flex-col gap-0.5">
                  {searchResults.map((tool, index) => {
                    const Icon = tool.icon
                    const isHighlighted = index === activeIndex
                    return (
                      <li key={tool.href}>
                        <AppLink
                          href={tool.href}
                          onClick={() => setIsSearchOpen(false)}
                          onMouseEnter={() => setActiveIndex(index)}
                          className={`flex items-center gap-3 rounded-xl px-3 py-2 transition-colors ${
                            isHighlighted ? 'bg-surface-2' : 'hover:bg-surface-2'
                          }`}
                        >
                          <span
                            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border tone-${tool.tone}`}
                            aria-hidden="true"
                          >
                            <Icon className="h-4 w-4" aria-hidden="true" />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-semibold text-foreground">
                              {tool.name}
                            </span>
                            <span className="block truncate text-xs text-muted">
                              {tool.description}
                            </span>
                          </span>
                          <span className="shrink-0 rounded-full border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-muted">
                            {getToolSearchBadgeLabel(tool)}
                          </span>
                        </AppLink>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          )}
        </div>

        {/* Six Quick-Task Launch Chips */}
        <nav
          aria-label="Quick tasks"
          className="mt-3.5 flex max-w-3xl flex-wrap items-center justify-center gap-2"
        >
          {HOMEPAGE_QUICK_TOOLS.map((tool) => {
            const Icon = tool.icon
            return (
              <AppLink
                key={tool.href}
                href={tool.href}
                className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface px-3 py-1.5 text-xs font-medium text-foreground/90 transition-colors hover:border-[var(--accent-signal)] hover:bg-surface-2 hover:text-foreground"
              >
                <Icon className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                <span>{tool.name}</span>
              </AppLink>
            )
          })}
        </nav>
      </section>

      {/* 2. Categorized Features Showcase */}
      <section className="mb-16 md:mb-24">
        <div className="mb-6 text-center">
          <h2 className="text-xl font-bold tracking-tight text-foreground sm:text-2xl">
            Complete toolkit for every workflow
          </h2>
          <p className="mx-auto mt-1 max-w-lg text-sm leading-relaxed text-muted">
            Professional utilities grouped into focused, high-signal workflows.
          </p>
        </div>

        {/* Plain elements (no opacity-0 initial variants): SSR markup renders the
            cards visible immediately, matching #23's homepage paint fix. */}
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3 md:gap-5">
          {HOMEPAGE_SUITES.map((suite) => (
            <article
              key={suite.id}
              className="flex flex-col justify-between rounded-2xl border border-border bg-surface p-5 shadow-sm"
            >
              <div>
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-[16px] font-semibold tracking-tight text-foreground">
                    {suite.title}
                  </h3>
                  <span className="shrink-0 rounded-full border border-border bg-background px-2.5 py-0.5 text-[11px] font-medium text-muted">
                    {suite.toolCount} tools
                  </span>
                </div>
                <p className="mt-1 text-[13px] leading-relaxed text-muted">
                  {suite.description}
                </p>

                <ul className="mt-4 divide-y divide-border/60 border-t border-border/60">
                  {suite.featuredTools.map((tool) => {
                    const Icon = tool.icon
                    return (
                      <li key={tool.href}>
                        <AppLink
                          href={tool.href}
                          className="group flex items-center justify-between rounded-md py-2.5 text-[13px] font-medium text-foreground/90 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                        >
                          <span className="flex items-center gap-2.5">
                            <Icon
                              className="h-4 w-4 shrink-0 text-accent/80 transition-colors group-hover:text-accent"
                              aria-hidden="true"
                            />
                            <span>{tool.name}</span>
                          </span>
                          <ChevronRight
                            className="h-3.5 w-3.5 shrink-0 text-muted transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-foreground"
                            aria-hidden="true"
                          />
                        </AppLink>
                      </li>
                    )
                  })}
                </ul>
              </div>

              <div className="mt-3 border-t border-border/60 pt-3">
                <AppLink
                  href={suite.href}
                  className="group inline-flex items-center gap-1.5 text-[12.5px] font-medium text-accent transition-colors hover:text-accent-hover"
                >
                  <span>
                    Explore all {suite.toolCount} {suite.shortLabel} tools
                  </span>
                  <ArrowRight
                    className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </AppLink>
              </div>
            </article>
          ))}
        </div>

        {/* Custom Workflows Callout Strip */}
        <div className="mt-5 flex flex-col items-start justify-between gap-3 rounded-2xl border border-border bg-surface px-5 py-3.5 shadow-sm sm:flex-row sm:items-center">
          <div className="flex flex-col gap-0.5 sm:flex-row sm:items-center sm:gap-3">
            <h3 className="text-[14px] font-semibold tracking-tight text-foreground">
              Custom Workflows
            </h3>
            <span aria-hidden="true" className="hidden text-border sm:inline">
              ·
            </span>
            <p className="text-[13px] text-muted">
              Chain multiple PDF steps once and run the recipe on any file.
            </p>
          </div>
          <AppLink
            href="/workflows"
            className="group inline-flex shrink-0 items-center gap-1.5 text-[13px] font-medium text-accent transition-colors hover:text-accent-hover"
          >
            <span>Open Workflows</span>
            <ArrowRight
              className="h-3.5 w-3.5 transition-transform duration-150 group-hover:translate-x-0.5"
              aria-hidden="true"
            />
          </AppLink>
        </div>
      </section>

      {/* 3. How Privacy Works Section */}
      <section className="mb-16 rounded-2xl border border-border bg-surface p-6 shadow-sm sm:p-8 md:mb-24 md:p-12">
        <div className="mb-10 max-w-2xl">
          <h2 className="text-2xl font-bold tracking-tight text-foreground md:text-[28px]">
            How privacy works
          </h2>
          <p className="mt-2 text-[15px] leading-relaxed text-muted">
            Unlike commercial platforms that capture your documents, YourPDF processes every tool server-side in an isolated, ephemeral space — nothing is stored, and results come straight back to you.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 md:gap-5">
          {/* Server-Side Flow: ephemeral processing */}
          <div className="flex flex-col rounded-xl border border-border bg-background p-6">
            <div>
              <div className="mb-4 inline-flex items-center gap-1.5 rounded-full bg-success-subtle px-3 py-1 text-xs font-semibold text-success">
                <Server className="h-3.5 w-3.5" />
                <span>Server-side ephemeral processing</span>
              </div>
              <h3 className="text-[16px] font-semibold tracking-tight text-foreground">Every tool runs server-side</h3>
              <p className="mb-6 mt-2 text-sm leading-relaxed text-muted">
                Uploads are processed on our servers in an isolated temp space, and the finished file comes straight back in the same response — no queue, no polling.
              </p>
            </div>

            {/* Diagram */}
            <div className="mt-auto flex flex-col items-stretch gap-2 rounded-xl border border-border bg-surface p-3 text-center text-xs font-medium sm:flex-row sm:items-center">
              <div className="w-full rounded-lg border border-border bg-surface-2 px-2 py-2.5">
                <span>Your file</span>
              </div>
              <ArrowRight className="h-4 w-4 shrink-0 rotate-90 self-center text-muted sm:rotate-0" />
              <div className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-success-subtle px-2 py-2.5 text-success">
                <Server className="h-4 w-4" />
                <span>Secure server</span>
              </div>
              <ArrowRight className="h-4 w-4 shrink-0 rotate-90 self-center text-muted sm:rotate-0" />
              <div className="w-full rounded-lg border border-border bg-surface-2 px-2 py-2.5">
                <span>Download</span>
              </div>
            </div>
          </div>

          {/* Server-Side Flow: immediate deletion */}
          <div className="flex flex-col rounded-xl border border-border bg-background p-6">
            <div>
              <div className="mb-4 inline-flex items-center gap-1.5 rounded-full bg-accent-subtle px-3 py-1 text-xs font-semibold text-accent-text">
                <Trash2 className="h-3.5 w-3.5" />
                <span>{PRIVACY_COPY.immediateDeletionBadge}</span>
              </div>
              <h3 className="text-[16px] font-semibold tracking-tight text-foreground">{PRIVACY_COPY.immediateDeletionHeading}</h3>
              <p className="mb-6 mt-2 text-sm leading-relaxed text-muted">
                {PRIVACY_COPY.immediateDeletionSummary}
              </p>
            </div>

            {/* Diagram */}
            <div className="mt-auto flex flex-col items-stretch gap-2 rounded-xl border border-border bg-surface p-3 text-center text-xs font-medium sm:flex-row sm:items-center">
              <div className="w-full rounded-lg border border-border bg-surface-2 px-2 py-2.5">
                <span>Process</span>
              </div>
              <ArrowRight className="h-4 w-4 shrink-0 rotate-90 self-center text-muted sm:rotate-0" />
              <div className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-danger-subtle px-2 py-2.5 text-danger">
                <Trash2 className="h-4 w-4" />
                <span>Immediate delete</span>
              </div>
              <ArrowRight className="h-4 w-4 shrink-0 rotate-90 self-center text-muted sm:rotate-0" />
              <div className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-surface-2 px-2 py-2.5">
                <FileCheck className="h-4 w-4" />
                <span>Nothing left</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 4. Trust Signals Section */}
      <section className="grid grid-cols-1 gap-8 border-t border-border pt-12 text-left md:grid-cols-3 md:pt-16">
        <div className="flex items-start gap-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2 text-foreground">
            <ShieldCheck className="h-5 w-5" strokeWidth={1.8} />
          </div>
          <div>
            <h3 className="text-[15px] font-semibold tracking-tight text-foreground">Open source</h3>
            <p className="mt-1 text-sm leading-relaxed text-muted">
              Every line of code is open-source on GitHub. You can review, contribute, or run it locally yourself.
            </p>
          </div>
        </div>

        <div className="flex items-start gap-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2 text-foreground">
            <EyeOff className="h-5 w-5" strokeWidth={1.8} />
          </div>
          <div>
            <h3 className="text-[15px] font-semibold tracking-tight text-foreground">No account, no subscription</h3>
            <p className="mt-1 text-sm leading-relaxed text-muted">
              Process files immediately - no sign-up, no subscription and zero tracking cookies.
            </p>
          </div>
        </div>

        <div className="flex items-start gap-4">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-2 text-foreground">
            <Lock className="h-5 w-5" strokeWidth={1.8} />
          </div>
          <div>
            <h3 className="text-[15px] font-semibold tracking-tight text-foreground">Zero data persistence</h3>
            <p className="mt-1 text-sm leading-relaxed text-muted">
              We collect nothing. Files processed server-side are permanently wiped from disks as soon as tasks exit.
            </p>
          </div>
        </div>
      </section>
    </div>
  )
}
