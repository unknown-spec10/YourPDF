'use client'

import { Suspense, useMemo, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import AppLink from '@/components/AppLink'
import { stashFile } from '@/lib/handoff'
import {
  IMAGE_TOOLS,
  OFFICE_TOOLS,
  PDF_TOOLS,
  SUITE_LABELS,
  TOOL_COUNT,
  TOOLS,
  groupToolsByTone,
  searchTools,
  type Tool,
  type ToolCategory,
  type ToolSuite,
} from '@/lib/tools'
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/Tabs'
import { ArrowRight, File, FileUp, Image as ImageIcon, Presentation, Search, X } from 'lucide-react'

type Category = 'all' | ToolSuite

const CATEGORY_LABEL: Record<ToolCategory, string> = { pdf: 'PDF', image: 'image', office: 'Office' }

function parseCategoryParam(value: string | null): Category {
  const normalized = value?.trim().toLowerCase()
  if (normalized === 'pdf' || normalized === 'image' || normalized === 'office') {
    return normalized
  }
  return 'all'
}

const CATEGORIES: {
  id: Category
  label: string
  count: number
  icon?: React.ComponentType<{ className?: string }>
}[] = [
  { id: 'all', label: 'All', count: TOOLS.length },
  { id: 'pdf', label: 'PDF', count: PDF_TOOLS.length, icon: File },
  { id: 'image', label: 'Image', count: IMAGE_TOOLS.length, icon: ImageIcon },
  { id: 'office', label: 'Office', count: OFFICE_TOOLS.length, icon: Presentation },
]

interface ToolsCatalogContentProps {
  activeCategory: Category
  initialQuery: string
  onCategoryChange: (next: Category) => void
  onClearQuery?: () => void
  onDropNavigate?: (href: string) => void
}

function ToolsCatalogContent({
  activeCategory,
  initialQuery,
  onCategoryChange,
  onClearQuery,
  onDropNavigate,
}: ToolsCatalogContentProps) {
  const [prevInitialQuery, setPrevInitialQuery] = useState(initialQuery)
  const [query, setQuery] = useState(initialQuery)
  const [dropTarget, setDropTarget] = useState<string | null>(null)

  if (initialQuery !== prevInitialQuery) {
    setPrevInitialQuery(initialQuery)
    setQuery(initialQuery)
  }

  const trimmedQuery = query.trim()
  const isSearching = trimmedQuery.length > 0
  const effectiveCategory: Category = isSearching ? 'all' : activeCategory
  const showSuiteBadge = isSearching || activeCategory === 'all'

  const activeSuiteTools = useMemo(() => {
    switch (activeCategory) {
      case 'all':
        return TOOLS
      case 'pdf':
        return PDF_TOOLS
      case 'image':
        return IMAGE_TOOLS
      case 'office':
        return OFFICE_TOOLS
    }
  }, [activeCategory])

  const displayedTools = useMemo(
    () => (isSearching ? searchTools(trimmedQuery) : activeSuiteTools),
    [isSearching, trimmedQuery, activeSuiteTools],
  )

  // Small suites (Image/Office ≤ 6 tools) render one flat grid; tone subheaders only
  // earn their keep on the larger PDF/All listings.
  const useFlatGrid = isSearching || displayedTools.length <= 6

  const groupedSections = useMemo(
    () => (useFlatGrid ? [] : groupToolsByTone(displayedTools)),
    [useFlatGrid, displayedTools],
  )

  const relatedOfficePdfExports = useMemo(
    () =>
      !isSearching && activeCategory === 'office'
        ? PDF_TOOLS.filter((tool) => tool.href === '/pdf-to-xlsx' || tool.href === '/pdf-to-pptx')
        : [],
    [isSearching, activeCategory],
  )

  const handleClearSearch = () => {
    setQuery('')
    onClearQuery?.()
  }

  const handleCategoryChange = (next: Category) => {
    if (query) setQuery('')
    onCategoryChange(next)
  }

  const renderToolCard = (tool: Tool) => {
    const Icon = tool.icon
    const CardHeading = useFlatGrid ? 'h2' : 'h3'
    return (
      <div key={tool.href}>
        <AppLink
          href={tool.href}
          // Drop a file straight on the card: it is stashed in IndexedDB and picked up
          // by the destination page, so the user skips the empty upload state.
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return
            event.preventDefault()
            setDropTarget(tool.href)
          }}
          onDragLeave={() => setDropTarget(null)}
          onDrop={async (event) => {
            const dropped = event.dataTransfer.files?.[0]
            if (!dropped) return
            event.preventDefault()
            setDropTarget(null)
            await stashFile(tool.href, dropped)
            onDropNavigate?.(tool.href)
          }}
          className={`group flex h-full flex-col rounded-2xl border bg-surface p-4 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:border-[var(--accent-signal)] hover:shadow-lg ${
            dropTarget === tool.href
              ? 'border-[var(--accent-signal)] bg-surface-2 ring-2 ring-ring'
              : 'border-border'
          }`}
        >
          {/* Icon and name share a line: the stacked version made every card ~45px
              taller, which pushed the fourth row below the fold at 1440x900. */}
          <div className="flex items-center gap-2.5">
            <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors duration-150 tone-${tool.tone}`}>
              <Icon className="h-[18px] w-[18px]" aria-hidden="true" />
            </div>
            <CardHeading className="flex min-w-0 flex-1 items-center gap-1.5 text-[14px] font-semibold tracking-tight text-foreground">
              <span className="truncate">{tool.name}</span>
              {!showSuiteBadge && (
                <ArrowRight className="card-arrow h-3.5 w-3.5 shrink-0 -translate-x-1 text-accent opacity-0 transition-all duration-200 group-hover:translate-x-0 group-hover:opacity-100 motion-reduce:transition-none" aria-hidden="true" />
              )}
            </CardHeading>
            {showSuiteBadge && (
              <span className="shrink-0 rounded-full border border-border bg-surface-2 px-1.5 py-0.5 text-[10.5px] font-medium text-muted">
                {SUITE_LABELS[tool.suite]}
              </span>
            )}
          </div>

          <p className="mt-2 line-clamp-2 text-[13px] leading-snug text-muted">
            {tool.description}
          </p>
        </AppLink>
      </div>
    )
  }

  return (
    <div className="mx-auto w-full max-w-6xl px-5 py-6 sm:px-6 md:py-6">
      {/* Compact visible header with drag-and-drop file handoff tip */}
      <div className="mb-5 flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-baseline gap-2.5">
          <h1 className="text-xl font-bold tracking-tight text-foreground sm:text-2xl">Tools</h1>
          <span className="rounded-full border border-border bg-surface px-2.5 py-0.5 text-[11px] font-medium text-muted">
            {TOOL_COUNT} tools
          </span>
        </div>

        <p className="inline-flex w-fit items-center gap-2 rounded-full border border-border bg-surface px-3 py-1.5 text-xs font-medium text-muted">
          <FileUp className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
          <span>Tip: Drop a file onto any tool card to jump straight in</span>
        </p>
      </div>

      {/* Filters, left-aligned: tabs + search share one row from md up */}
      <Tabs value={effectiveCategory} onValueChange={handleCategoryChange}>
        <div className="mb-3.5 flex flex-col gap-3 md:flex-row md:items-center">
          <TabList
            className="flex flex-wrap gap-1 rounded-2xl border border-border bg-surface p-1 sm:w-fit sm:rounded-full"
            aria-label="Tool categories"
          >
            {CATEGORIES.map((cat) => {
              const Icon = cat.icon
              const isActive = effectiveCategory === cat.id
              return (
                <Tab
                  key={cat.id}
                  value={cat.id}
                  className={`relative flex min-w-0 flex-auto items-center justify-center gap-1.5 rounded-full px-2.5 py-1.5 text-[13px] font-medium transition-colors duration-150 cursor-pointer sm:flex-none sm:px-3.5 ${
                    isActive ? 'text-foreground' : 'text-muted hover:text-foreground'
                  }`}
                >
                  {isActive && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 rounded-full bg-surface-2 ring-1 ring-border transition-opacity duration-150 motion-reduce:transition-none"
                    />
                  )}
                  <span className="relative flex items-center gap-1.5">
                    {Icon && <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                    <span>{cat.label}</span>{' '}
                    <span className="text-[11px] font-normal text-muted">
                      {cat.count}
                    </span>
                  </span>
                </Tab>
              )
            })}
          </TabList>

          <div className="relative w-full md:w-72 lg:w-80">
            <Search className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-muted" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search all ${TOOL_COUNT} tools...`}
              aria-label="Search tools"
              className="h-10 w-full rounded-full border border-input-border bg-surface pr-9 pl-10 text-[13px] text-foreground placeholder:text-muted focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none focus-visible:outline-none [&::-webkit-search-cancel-button]:appearance-none"
            />
            {query.length > 0 && (
              <button
                type="button"
                onClick={handleClearSearch}
                aria-label="Clear search"
                className="absolute top-1/2 right-2.5 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-muted transition-colors hover:bg-surface-2 hover:text-foreground cursor-pointer"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {/* Catalog Grid or Grouped Task Sections */}
        <TabPanel value={effectiveCategory} className="focus:outline-none">
          <p className="mb-5 text-[12px] text-muted" role="status" aria-live="polite">
            {isSearching
              ? `Showing ${displayedTools.length} ${displayedTools.length === 1 ? 'tool' : 'tools'} matching “${trimmedQuery}” across all suites`
              : activeCategory === 'all'
                ? `Showing ${displayedTools.length} tools across all suites`
                : `Showing ${displayedTools.length} ${CATEGORY_LABEL[activeCategory]} ${displayedTools.length === 1 ? 'tool' : 'tools'}`}
          </p>

          <div key={isSearching ? 'search' : activeCategory} className="animate-panel-fade">
            {displayedTools.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-border bg-surface px-6 py-16 text-center">
                <p className="text-[15px] font-semibold text-foreground">No tools found</p>
                <p className="mx-auto mt-1 max-w-sm text-sm text-muted">
                  No tools match “{trimmedQuery}”. Try a different keyword or clear search to browse suites.
                </p>
                <button
                  type="button"
                  onClick={handleClearSearch}
                  className="mt-5 inline-flex h-10 items-center rounded-lg border border-border bg-background px-4 text-sm font-semibold text-foreground transition-colors hover:bg-surface-2 cursor-pointer"
                >
                  Clear search
                </button>
              </div>
            ) : useFlatGrid ? (
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {displayedTools.map((tool) => renderToolCard(tool))}
              </div>
            ) : (
              <div className="space-y-7">
                {groupedSections.map((section) => (
                  <section
                    key={section.tone}
                    aria-labelledby={`tools-section-${section.tone}`}
                  >
                    <div className="mb-3 flex items-baseline gap-2">
                      <h2
                        id={`tools-section-${section.tone}`}
                        className="text-[14px] font-semibold tracking-tight text-foreground"
                      >
                        {section.label}
                      </h2>
                      <span className="text-[12px] font-medium text-muted">
                        {section.tools.length}
                      </span>
                    </div>
                    <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                      {section.tools.map((tool) => renderToolCard(tool))}
                    </div>
                  </section>
                ))}
                {relatedOfficePdfExports.length > 0 && (
                  <section
                    aria-labelledby="tools-section-related-pdf-exports"
                    className="border-t border-border/60 pt-6"
                  >
                    <div className="mb-3 flex items-baseline gap-2">
                      <h2
                        id="tools-section-related-pdf-exports"
                        className="text-[14px] font-semibold tracking-tight text-muted"
                      >
                        Related PDF exports
                      </h2>
                    </div>
                    <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                      {relatedOfficePdfExports.map((tool) => renderToolCard(tool))}
                    </div>
                  </section>
                )}
              </div>
            )}
          </div>
        </TabPanel>
      </Tabs>
    </div>
  )
}

function ToolsCatalog() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const rawCategory = searchParams.get('category')
  const rawQuery = searchParams.get('q')
  const activeCategory = parseCategoryParam(rawCategory)
  const initialQuery = rawQuery ?? ''

  const handleCategoryChange = (next: Category) => {
    const nextHref = next === 'all' ? '/tools' : `/tools?category=${next}`
    if (
      next !== activeCategory ||
      (next === 'all' && rawCategory !== null) ||
      rawQuery !== null
    ) {
      router.push(nextHref, { scroll: false })
    }
  }

  const handleClearQuery = () => {
    if (rawQuery === null) return
    const nextHref = activeCategory === 'all' ? '/tools' : `/tools?category=${activeCategory}`
    router.push(nextHref, { scroll: false })
  }

  return (
    <ToolsCatalogContent
      activeCategory={activeCategory}
      initialQuery={initialQuery}
      onCategoryChange={handleCategoryChange}
      onClearQuery={handleClearQuery}
      onDropNavigate={(href) => router.push(href)}
    />
  )
}

export default function ToolsPage() {
  return (
    <Suspense
      fallback={
        <>
          <p className="sr-only" role="status">
            Loading tools…
          </p>
          <div aria-hidden="true" className="mx-auto w-full max-w-6xl px-5 py-8 sm:px-6 md:py-6">
            <div className="h-10 w-full animate-pulse rounded-full bg-surface-2 motion-reduce:animate-none" />
            <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {Array.from({ length: 6 }).map((_, index) => (
                <div
                  key={index}
                  className="h-24 animate-pulse rounded-2xl border border-border bg-surface motion-reduce:animate-none"
                />
              ))}
            </div>
          </div>
        </>
      }
    >
      <ToolsCatalog />
    </Suspense>
  )
}
