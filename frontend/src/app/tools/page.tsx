'use client'

import { Suspense, useCallback, useEffect, useMemo, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import AppLink from '@/components/AppLink'
import AlertBanner from '@/components/tool/AlertBanner'
import { stashFile, stashFiles } from '@/lib/handoff'
import { navigateWithGuard } from '@/lib/navigationGuard'
import {
  MAX_BATCH_FILES,
  MAX_FILE_SIZE_BYTES,
  MAX_FILE_SIZE_MB,
  MAX_TOTAL_UPLOAD_BYTES,
} from '@/lib/limits'
import {
  AGGREGATE_TOOL_HREFS,
  IMAGE_TOOLS,
  OFFICE_RELATED_PDF_EXPORT_HREFS,
  OFFICE_TOOLS,
  PDF_TOOLS,
  TOOL_COUNT,
  TOOLS,
  detectInputFile,
  getToolSearchBadgeLabel,
  groupToolsByTone,
  searchTools,
  type Tool,
  type ToolCategory,
  type ToolSuite,
} from '@/lib/tools'
import { Tab, TabList, TabPanel, Tabs } from '@/components/ui/Tabs'
import { ArrowRight, File, FileUp, Image as ImageIcon, Presentation, Search, X } from 'lucide-react'

type Category = 'all' | ToolSuite

interface DropNotice {
  tone: 'warning' | 'danger'
  message: string
  action?: {
    label: string
    tool: Tool
    files: File[]
  }
}

const CATEGORY_LABEL: Record<ToolCategory, string> = { pdf: 'PDF', image: 'image', office: 'Office' }
const OFFICE_RELATED_PDF_EXPORT_HREF_SET = new Set<string>(OFFICE_RELATED_PDF_EXPORT_HREFS)

function parseCategoryParam(value: string | null): Category {
  const normalized = value?.trim().toLowerCase()
  if (normalized === 'pdf' || normalized === 'image' || normalized === 'office') {
    return normalized
  }
  return 'all'
}

function hasDraggedFiles(dataTransfer: DataTransfer | null | undefined): boolean {
  if (!dataTransfer) return false
  if (Array.from(dataTransfer.types ?? []).includes('Files')) return true
  if (dataTransfer.files && dataTransfer.files.length > 0) return true
  return false
}

function getDragFileCount(dataTransfer: DataTransfer | null | undefined): number {
  if (!dataTransfer) return 0
  const items = dataTransfer.items
  if (items && items.length > 0) {
    let fileItemCount = 0
    for (let index = 0; index < items.length; index += 1) {
      if (items[index]?.kind === 'file') fileItemCount += 1
    }
    return fileItemCount > 0 ? fileItemCount : items.length
  }
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return dataTransfer.files.length
  }
  return hasDraggedFiles(dataTransfer) ? 1 : 0
}

function getToolMaxDropFiles(tool: Tool): number {
  if (tool.accepts.length === 0) return 0
  if (tool.href === '/compare') return 2
  if (tool.supportsMultiFile) return MAX_BATCH_FILES
  return 1
}

/** Catalog-side type gate (same rules as getBatchChainableTools): the dropped file must
 * detect to a category the tool accepts, within any acceptedMimeTypes restriction. */
function toolAcceptsFile(tool: Tool, file: File): boolean {
  const detected = detectInputFile(file.type, file.name)
  if (!detected) return false
  if (!tool.accepts.includes(detected.category)) return false
  if (tool.acceptedMimeTypes && !tool.acceptedMimeTypes.includes(detected.mimeType)) return false
  return true
}

/** Dragover-time approximation from DataTransferItem types only (filenames are not
 * available pre-drop in most browsers). Unknown/empty MIME never blocks hover feedback;
 * the drop handler re-validates against the real files. */
function toolAcceptsMime(tool: Tool, mimeType: string): boolean {
  if (!mimeType) return true
  const detected = detectInputFile(mimeType, '')
  if (!detected) return true
  if (!tool.accepts.includes(detected.category)) return false
  if (tool.acceptedMimeTypes && !tool.acceptedMimeTypes.includes(detected.mimeType)) return false
  return true
}

function getToolLimitBadge(tool: Tool): string {
  const maxFiles = getToolMaxDropFiles(tool)
  if (maxFiles === 0) return 'Paste text only'
  if (maxFiles === 1) return '1 file max'
  if (maxFiles === 2) return 'Up to 2 files'
  return `Max ${maxFiles} files`
}

function getHoverDropLabel(tool: Tool, fileCount: number): string {
  const count = Math.max(1, fileCount)
  if (tool.href === '/compare' && count === 2) {
    return 'Drop 2 files to compare'
  }
  return count === 1 ? 'Drop 1 file to open' : `Drop ${count} files to open`
}

function findOversizedFiles(files: File[]): File[] {
  return files.filter((file) => file.size > MAX_FILE_SIZE_BYTES)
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
  const [dragFileCount, setDragFileCount] = useState(0)
  const [dragIncompatible, setDragIncompatible] = useState(false)
  const [dropNotice, setDropNotice] = useState<DropNotice | null>(null)

  if (initialQuery !== prevInitialQuery) {
    setPrevInitialQuery(initialQuery)
    setQuery(initialQuery)
  }

  // Track active file drags across the page so constrained cards show limit tags
  // during drag-over and reset cleanly if the user cancels or drags outside the window.
  useEffect(() => {
    const clearDrag = () => {
      setDropTarget(null)
      setDragFileCount(0)
      setDragIncompatible(false)
    }

    const onWindowDragOver = (event: DragEvent) => {
      if (!hasDraggedFiles(event.dataTransfer)) return
      const count = getDragFileCount(event.dataTransfer)
      if (count > 0) setDragFileCount(count)
    }

    const onWindowDragLeave = (event: DragEvent) => {
      if (event.relatedTarget === null || (event.clientX === 0 && event.clientY === 0)) {
        clearDrag()
      }
    }

    window.addEventListener('dragover', onWindowDragOver)
    window.addEventListener('dragleave', onWindowDragLeave)
    window.addEventListener('drop', clearDrag)
    window.addEventListener('dragend', clearDrag)
    return () => {
      window.removeEventListener('dragover', onWindowDragOver)
      window.removeEventListener('dragleave', onWindowDragLeave)
      window.removeEventListener('drop', clearDrag)
      window.removeEventListener('dragend', clearDrag)
    }
  }, [])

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
        ? PDF_TOOLS.filter((tool) => OFFICE_RELATED_PDF_EXPORT_HREF_SET.has(tool.href))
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

  const stashAndNavigate = useCallback(
    async (tool: Tool, files: File[]) => {
      const oversized = findOversizedFiles(files)
      if (oversized.length > 0) {
        const previewNames = oversized
          .slice(0, 2)
          .map((file) => `“${file.name}”`)
          .join(', ')
        const extraCount = oversized.length > 2 ? ` and ${oversized.length - 2} more` : ''
        setDropNotice({
          tone: 'danger',
          message:
            oversized.length === 1
              ? `${previewNames} exceeds the ${MAX_FILE_SIZE_MB} MB per-file limit for ${tool.name}.`
              : `${previewNames}${extraCount} exceed the ${MAX_FILE_SIZE_MB} MB per-file limit for ${tool.name}.`,
        })
        return
      }

      // Aggregate-cap tools share one 30 MB request budget at the destination;
      // checked after the per-file limit so a single oversized file reports that first.
      if (AGGREGATE_TOOL_HREFS.has(tool.href)) {
        const totalBytes = files.reduce((sum, file) => sum + file.size, 0)
        if (totalBytes > MAX_TOTAL_UPLOAD_BYTES) {
          setDropNotice({
            tone: 'danger',
            message: `These files total ${Math.ceil(totalBytes / (1024 * 1024))} MB, over the 30 MB limit for a single ${tool.name} request. Drop fewer or smaller files.`,
          })
          return
        }
      }

      try {
        if (tool.supportsMultiFile || tool.href === '/compare') {
          await stashFiles(tool.href, files)
        } else {
          await stashFile(tool.href, files[0])
        }
        setDropNotice(null)
        onDropNavigate?.(tool.href)
      } catch {
        setDropNotice({
          tone: 'danger',
          message: `Could not hand off your ${files.length === 1 ? 'file' : 'files'} to ${tool.name}. Browser storage may be full or unavailable — open the tool and add them directly.`,
        })
      }
    },
    [onDropNavigate],
  )

  const handleCardDrop = useCallback(
    async (tool: Tool, files: File[]) => {
      if (files.length === 0) return

      const maxFiles = getToolMaxDropFiles(tool)

      if (maxFiles === 0) {
        setDropNotice({
          tone: 'warning',
          message: `${tool.name} accepts pasted or typed content instead of file drops.`,
        })
        return
      }

      if (maxFiles === 1 && files.length > 1) {
        setDropNotice({
          tone: 'warning',
          message: `${tool.name} accepts 1 file at a time — you dropped ${files.length} files.`,
          action: {
            label: 'Open first file',
            tool,
            files: [files[0]],
          },
        })
        return
      }

      if (maxFiles === 2 && files.length > 2) {
        setDropNotice({
          tone: 'warning',
          message: `${tool.name} compares up to 2 files at a time — you dropped ${files.length} files.`,
          action: {
            label: 'Open first 2 files',
            tool,
            files: files.slice(0, 2),
          },
        })
        return
      }

      if (files.length > maxFiles) {
        setDropNotice({
          tone: 'danger',
          message: `You dropped ${files.length} files, which exceeds the ${MAX_BATCH_FILES}-file limit for ${tool.name}. Drop ${MAX_BATCH_FILES} or fewer files to continue.`,
        })
        return
      }

      // Type gate at the catalog: never stash+navigate files the destination would
      // reject (the single-use handoff would otherwise be consumed by the attempt).
      const incompatible = files.filter((file) => !toolAcceptsFile(tool, file))
      if (incompatible.length > 0) {
        const previewNames = incompatible
          .slice(0, 2)
          .map((file) => `“${file.name}”`)
          .join(', ')
        const extraCount = incompatible.length > 2 ? ` and ${incompatible.length - 2} more` : ''
        setDropNotice({
          tone: 'warning',
          message: `${previewNames}${extraCount} can't be opened by ${tool.name}. Nothing was handed off — drop a file type ${tool.name} accepts.`,
        })
        return
      }

      await stashAndNavigate(tool, files)
    },
    [stashAndNavigate],
  )

  const renderToolCard = (tool: Tool) => {
    const Icon = tool.icon
    const CardHeading = useFlatGrid ? 'h2' : 'h3'
    const maxFiles = getToolMaxDropFiles(tool)
    const isHovered = dropTarget === tool.href
    const activeCount = dragFileCount > 0 ? dragFileCount : isHovered ? 1 : 0
    const isDragging = activeCount > 0
    const exceedsLimit = isDragging && (maxFiles === 0 || activeCount > maxFiles)
    const showIncompatibleBadge = isHovered && dragIncompatible
    const blocked = exceedsLimit || showIncompatibleBadge
    const showHoverAcceptBadge = isHovered && !blocked
    const showLimitBadge = blocked

    const cardStateClass = isHovered
      ? blocked
        ? 'border-warning bg-surface-2 ring-2 ring-warning/60'
        : 'border-[var(--accent-signal)] bg-surface-2 ring-2 ring-ring'
      : 'border-border'

    return (
      <div key={tool.href}>
        <AppLink
          href={tool.href}
          // Drop files straight on the card: they are stashed in IndexedDB and picked up
          // by the destination page, so the user skips the empty upload state.
          onDragOver={(event) => {
            if (!hasDraggedFiles(event.dataTransfer)) return
            event.preventDefault()
            const count = getDragFileCount(event.dataTransfer)
            if (count > 0) setDragFileCount(count)
            const items = event.dataTransfer.items
            if (items && items.length > 0) {
              const fileTypes: string[] = []
              for (let index = 0; index < items.length; index += 1) {
                const item = items[index]
                if (item?.kind === 'file') fileTypes.push(item.type)
              }
              setDragIncompatible(
                fileTypes.length > 0 && fileTypes.some((type) => !toolAcceptsMime(tool, type)),
              )
            }
            setDropTarget(tool.href)
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setDropTarget((current) => (current === tool.href ? null : current))
              setDragIncompatible(false)
            }
          }}
          onDrop={async (event) => {
            const droppedFiles = Array.from(event.dataTransfer.files ?? [])
            if (droppedFiles.length === 0) return
            event.preventDefault()
            setDropTarget(null)
            setDragFileCount(0)
            setDragIncompatible(false)
            await handleCardDrop(tool, droppedFiles)
          }}
          className={`group flex h-full min-h-[132px] flex-col justify-between rounded-2xl border bg-surface p-4 shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:border-[var(--accent-signal)] hover:shadow-lg motion-reduce:transition-none motion-reduce:hover:translate-y-0 ${cardStateClass}`}
        >
          <div>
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
                  {getToolSearchBadgeLabel(tool)}
                </span>
              )}
            </div>

            <p className="mt-2 line-clamp-2 text-[13px] leading-snug text-muted">
              {tool.description}
            </p>
          </div>

          <div className="mt-2 flex min-h-6 items-center">
            {showHoverAcceptBadge ? (
              <span className="mx-auto inline-flex items-center gap-1.5 rounded-full bg-accent px-3 py-0.5 text-[11.5px] font-semibold text-accent-foreground shadow-sm">
                <FileUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{getHoverDropLabel(tool, activeCount)}</span>
              </span>
            ) : showLimitBadge ? (
              <span className="inline-flex items-center rounded-full border border-warning/30 bg-warning-subtle px-2.5 py-0.5 text-[11px] font-medium text-warning">
                {showIncompatibleBadge && !exceedsLimit
                  ? 'Not compatible'
                  : getToolLimitBadge(tool)}
              </span>
            ) : null}
          </div>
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
          <span>Tip: Drop one or more files onto any tool card to jump straight in</span>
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

          {dropNotice && (
            <AlertBanner
              tone={dropNotice.tone}
              className="mb-5 items-center"
              onDismiss={() => setDropNotice(null)}
            >
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span>{dropNotice.message}</span>
                {dropNotice.action && (
                  <button
                    type="button"
                    onClick={() => {
                      const action = dropNotice.action
                      if (!action) return
                      void stashAndNavigate(action.tool, action.files)
                    }}
                    className="inline-flex items-center rounded-md border border-current/30 bg-surface px-2.5 py-1 text-xs font-semibold text-foreground transition-colors hover:bg-surface-2 cursor-pointer"
                  >
                    {dropNotice.action.label}
                  </button>
                )}
              </span>
            </AlertBanner>
          )}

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
      navigateWithGuard(nextHref, (href) => router.push(href, { scroll: false }))
    }
  }

  const handleClearQuery = () => {
    if (rawQuery === null) return
    const nextHref = activeCategory === 'all' ? '/tools' : `/tools?category=${activeCategory}`
    navigateWithGuard(nextHref, (href) => router.push(href, { scroll: false }))
  }

  return (
    <ToolsCatalogContent
      activeCategory={activeCategory}
      initialQuery={initialQuery}
      onCategoryChange={handleCategoryChange}
      onClearQuery={handleClearQuery}
      onDropNavigate={(href) => navigateWithGuard(href, (path) => router.push(path))}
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
