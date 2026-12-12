'use client'

import { useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { motion, AnimatePresence } from 'framer-motion'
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
import { ArrowRight, File, Image as ImageIcon, Presentation, Search, X } from 'lucide-react'

type Category = 'all' | ToolSuite

const CATEGORY_LABEL: Record<ToolCategory, string> = { pdf: 'PDF', image: 'image', office: 'Office' }

function parseCategoryParam(value: string | null): ToolCategory | null {
  const normalized = value?.trim().toLowerCase()
  if (normalized === 'pdf' || normalized === 'image' || normalized === 'office') {
    return normalized
  }
  return null
}

const CATEGORIES: {
  id: Category
  label: string
  icon?: React.ComponentType<{ className?: string }>
}[] = [
  { id: 'all', label: 'All' },
  { id: 'pdf', label: 'PDF', icon: File },
  { id: 'image', label: 'Image', icon: ImageIcon },
  { id: 'office', label: 'Office', icon: Presentation },
]

const CONTAINER_VARIANTS = {
  hidden: { opacity: 0 },
  show: {
    opacity: 1,
    transition: {
      staggerChildren: 0.015,
    },
  },
}

const ITEM_VARIANTS = {
  hidden: { opacity: 0, y: 10 },
  show: { opacity: 1, y: 0, transition: { duration: 0.22, ease: 'easeOut' as const } },
}

export default function ToolsPage() {
  const [activeCategory, setActiveCategory] = useState<Category>('pdf')
  const [query, setQuery] = useState('')
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const router = useRouter()

  const trimmedQuery = query.trim()
  const isSearching = trimmedQuery.length > 0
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

  // Homepage suite cards deep-link here (?category=image etc.): honor the
  // param on mount and on back/forward navigation.
  useEffect(() => {
    const syncCategoryFromUrl = () => {
      const category = parseCategoryParam(new URLSearchParams(window.location.search).get('category'))
      if (category) {
        setActiveCategory(category)
      }
    }
    syncCategoryFromUrl()
    window.addEventListener('popstate', syncCategoryFromUrl)
    return () => window.removeEventListener('popstate', syncCategoryFromUrl)
  }, [])

  const groupedSections = useMemo(
    () => (isSearching ? [] : groupToolsByTone(displayedTools)),
    [isSearching, displayedTools],
  )

  const handleCategoryChange = (next: Category) => {
    setActiveCategory(next)
    if (query) setQuery('')
  }

  const renderToolCard = (tool: Tool) => {
    const Icon = tool.icon
    const CardHeading = isSearching ? 'h2' : 'h3'
    return (
      <motion.div key={tool.href} variants={ITEM_VARIANTS}>
        <Link
          href={tool.href}
          // Disable eager route prefetching on viewport entry so opening /tools/
          // does not fire concurrent background requests; routes load on click.
          prefetch={false}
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
            router.push(tool.href)
          }}
          className={`group flex h-full flex-col rounded-2xl border bg-surface p-4 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:border-[var(--accent-signal)] hover:shadow-lg ${
            dropTarget === tool.href
              ? 'border-[var(--accent-signal)] ring-2 ring-ring'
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
        </Link>
      </motion.div>
    )
  }

  return (
    <div className="mx-auto w-full max-w-6xl px-5 py-8 sm:px-6 md:py-6">
      {/* The page name lives in the navbar; keep one h1 for the document outline. */}
      <h1 className="sr-only">Tools</h1>

      {/* Filters, left-aligned: tabs + search share one row from md up */}
      <Tabs value={activeCategory} onValueChange={handleCategoryChange}>
        <div className="mb-7 flex flex-col gap-3 md:flex-row md:items-center">
          <TabList
            className="flex flex-wrap gap-1 rounded-2xl border border-border bg-surface p-1 sm:w-fit sm:rounded-full"
            aria-label="Tool categories"
          >
            {CATEGORIES.map((cat) => {
              const Icon = cat.icon
              const isActive = activeCategory === cat.id
              return (
                <Tab
                  key={cat.id}
                  value={cat.id}
                  className={`relative flex min-w-0 flex-auto items-center justify-center gap-1.5 rounded-full px-2.5 py-1.5 text-[13px] font-medium transition-colors duration-150 cursor-pointer sm:flex-none sm:px-3.5 ${
                    isActive ? 'text-foreground' : 'text-muted hover:text-foreground'
                  }`}
                >
                  {isActive && (
                    <motion.div
                      layoutId="activeCategoryPill"
                      className="absolute inset-0 rounded-full bg-surface-2 ring-1 ring-border"
                      transition={{ type: 'spring', stiffness: 400, damping: 34 }}
                    />
                  )}
                  <span className="relative flex items-center gap-1.5">
                    {Icon && <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
                    {cat.label}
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
                onClick={() => setQuery('')}
                aria-label="Clear search"
                className="absolute top-1/2 right-2.5 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-muted transition-colors hover:bg-surface-2 hover:text-foreground cursor-pointer"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {/* Catalog Grid or Grouped Task Sections */}
        <TabPanel value={activeCategory} className="focus:outline-none">
          {/* Live count announcement for screen readers. */}
          <p className="sr-only" role="status" aria-live="polite">
            {isSearching
              ? `${displayedTools.length} ${displayedTools.length === 1 ? 'tool' : 'tools'} matching “${trimmedQuery}” across all suites`
              : activeCategory === 'all'
                ? `${displayedTools.length} tools across all suites`
                : `${displayedTools.length} ${CATEGORY_LABEL[activeCategory]} ${displayedTools.length === 1 ? 'tool' : 'tools'}`}
          </p>

          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={isSearching ? 'search' : activeCategory}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.2, ease: 'easeInOut' }}
            >
              {displayedTools.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-border bg-surface px-6 py-16 text-center">
                  <p className="text-[15px] font-semibold text-foreground">No tools found</p>
                  <p className="mx-auto mt-1 max-w-sm text-sm text-muted">
                    No tools match “{trimmedQuery}”. Try a different keyword or clear search to browse suites.
                  </p>
                  <button
                    type="button"
                    onClick={() => setQuery('')}
                    className="mt-5 inline-flex h-10 items-center rounded-lg border border-border bg-background px-4 text-sm font-semibold text-foreground transition-colors hover:bg-surface-2 cursor-pointer"
                  >
                    Clear search
                  </button>
                </div>
              ) : isSearching ? (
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
                      <motion.div
                        variants={CONTAINER_VARIANTS}
                        initial="hidden"
                        animate="show"
                        className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
                      >
                        {section.tools.map((tool) => renderToolCard(tool))}
                      </motion.div>
                    </section>
                  ))}
                </div>
              )}
            </motion.div>
          </AnimatePresence>
        </TabPanel>
      </Tabs>
    </div>
  )
}
