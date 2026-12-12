'use client'

import { useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { motion, AnimatePresence } from 'framer-motion'
import { stashFile } from '@/lib/handoff'
import { IMAGE_TOOLS, OFFICE_TOOLS, PDF_TOOLS, type ToolCategory } from '@/lib/tools'
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/Tabs'
import { ArrowRight, File, Image as ImageIcon, Presentation, Search } from 'lucide-react'

const CATEGORY_LABEL: Record<ToolCategory, string> = { pdf: 'PDF', image: 'image', office: 'Office' }

function parseCategoryParam(value: string | null): ToolCategory | null {
  const normalized = value?.trim().toLowerCase()
  if (normalized === 'pdf' || normalized === 'image' || normalized === 'office') {
    return normalized
  }
  return null
}

export default function ToolsPage() {
  const [activeCategory, setActiveCategory] = useState<ToolCategory>('pdf')
  const [query, setQuery] = useState('')
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const router = useRouter()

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

  const containerVariants = {
    hidden: { opacity: 1 },
    show: {
      opacity: 1,
      transition: {
        staggerChildren: 0.04,
      },
    },
  }

  const itemVariants = {
    hidden: { opacity: 1, y: 0 },
    show: { opacity: 1, y: 0, transition: { duration: 0.35, ease: 'easeOut' as const } },
  }

  const categories: { id: ToolCategory; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
    { id: 'pdf', label: 'PDF', icon: File },
    { id: 'image', label: 'Image', icon: ImageIcon },
    { id: 'office', label: 'Office', icon: Presentation },
  ]

  const allTools = useMemo(
    () => ({ pdf: PDF_TOOLS, image: IMAGE_TOOLS, office: OFFICE_TOOLS }),
    []
  )

  const displayedTools = useMemo(() => {
    const base = allTools[activeCategory]
    const q = query.trim().toLowerCase()
    if (!q) return base
    return base.filter(
      (t) => t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)
    )
  }, [allTools, activeCategory, query])

  return (
    <div className="mx-auto w-full max-w-6xl px-5 py-8 sm:px-6 md:py-6">
      {/* The page name lives in the navbar; keep one h1 for the document outline. */}
      <h1 className="sr-only">Tools</h1>

      {/* Filters, left-aligned: tabs + search share one row from md up */}
      <Tabs value={activeCategory} onValueChange={setActiveCategory}>
        <div className="mb-5 flex flex-col gap-3 md:flex-row md:items-center">
          <TabList className="flex gap-1 rounded-xl border border-border bg-surface p-1 sm:w-fit" aria-label="Tool categories">
            {categories.map((cat) => {
              const Icon = cat.icon
              const isActive = activeCategory === cat.id
              return (
                <Tab
                  key={cat.id}
                  value={cat.id}
                  className={`relative flex flex-1 items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-medium transition-colors duration-150 cursor-pointer sm:flex-none ${
                    isActive ? 'text-foreground' : 'text-muted hover:text-foreground'
                  }`}
                >
                  {isActive && (
                    <motion.div
                      layoutId="activeCategoryPill"
                      className="absolute inset-0 rounded-lg bg-surface-2 ring-1 ring-border"
                      transition={{ type: 'spring', stiffness: 400, damping: 34 }}
                    />
                  )}
                  <span className="relative flex items-center gap-2">
                    <Icon className="h-4 w-4" aria-hidden="true" />
                    {cat.label}
                  </span>
                </Tab>
              )
            })}
          </TabList>

          <label className="relative block w-full md:w-72 lg:w-80">
            <Search className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-muted" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ${activeCategory} tools…`}
              aria-label="Search tools"
              className="h-10 w-full rounded-lg border border-input-border bg-surface pr-3 pl-10 text-sm text-foreground placeholder:text-muted focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none"
            />
          </label>
        </div>

        {/* Grid of Tools with Animated Transition */}
        <TabPanel value={activeCategory} className="focus:outline-none">
          {/* The count is no longer shown; keep it announced for screen readers. */}
          <p className="sr-only" role="status" aria-live="polite">
            {displayedTools.length} {CATEGORY_LABEL[activeCategory]}{' '}
            {displayedTools.length === 1 ? 'tool' : 'tools'}
            {query.trim() ? ` matching “${query.trim()}”` : ''}
          </p>

          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={activeCategory}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.2, ease: 'easeInOut' }}
            >
          {displayedTools.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-border bg-surface px-6 py-16 text-center">
              <p className="text-[15px] font-semibold text-foreground">No tools found</p>
              <p className="mx-auto mt-1 max-w-sm text-sm text-muted">
                Nothing in {activeCategory} matches “{query.trim()}”. Try a different keyword or browse another suite.
              </p>
              <button
                type="button"
                onClick={() => setQuery('')}
                className="mt-5 inline-flex h-10 items-center rounded-lg border border-border bg-background px-4 text-sm font-semibold text-foreground transition-colors hover:bg-surface-2 cursor-pointer"
              >
                Clear search
              </button>
            </div>
          ) : (
            <motion.div
              variants={containerVariants}
              initial={false}
              animate="show"
              className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
            >
              {displayedTools.map((tool) => {
                const Icon = tool.icon
                return (
                  <motion.div key={tool.name} variants={itemVariants}>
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
                      <div className="flex items-center gap-3">
                        <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors duration-150 tone-${tool.tone}`}>
                          <Icon className="h-[18px] w-[18px]" />
                        </div>
                        <h2 className="flex min-w-0 items-center gap-1.5 text-[14px] font-semibold tracking-tight text-foreground">
                          <span className="truncate">{tool.name}</span>
                          <ArrowRight className="card-arrow h-3.5 w-3.5 shrink-0 -translate-x-1 text-accent opacity-0 transition-all duration-200 group-hover:translate-x-0 group-hover:opacity-100 motion-reduce:transition-none" aria-hidden="true" />
                        </h2>
                      </div>

                      <p className="mt-2 line-clamp-2 text-[13px] leading-snug text-muted">
                        {tool.description}
                      </p>
                    </Link>
                  </motion.div>
                )
              })}
            </motion.div>
          )}
            </motion.div>
          </AnimatePresence>
        </TabPanel>
      </Tabs>
    </div>
  )
}
