'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Search } from 'lucide-react'

import { getChainableTools, type Tool, type ToolTone } from '@/lib/tools'

interface ChainBarProps {
  /** Current route, so the tool that produced the file is not offered again. */
  route: string
  /** Result blob MIME type, used to determine compatible catalog tools. */
  mimeType?: string | null
  /** Result filename, used as fallback when MIME type is generic or absent. */
  fileName?: string | null
  busyTarget: string | null
  onChain: (href: string) => void
}

const CATEGORIES: ReadonlyArray<{ tone: ToolTone; label: string }> = [
  { tone: 'organize', label: 'Organize' },
  { tone: 'convert', label: 'Convert' },
  { tone: 'security', label: 'Security' },
]

/**
 * "Continue with this file" — quick-chain buttons for the most frequent next steps plus a
 * searchable, category-grouped popover over all compatible tools in the catalog.
 */
export default function ChainBar({
  route,
  mimeType,
  fileName,
  busyTarget,
  onChain,
}: ChainBarProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const containerRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const toggleButtonRef = useRef<HTMLButtonElement>(null)

  const { recommended, all } = useMemo(
    () => getChainableTools({ route, mimeType, fileName }),
    [route, mimeType, fileName],
  )

  const hasMore = all.length > recommended.length

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return all
    return all.filter(
      (tool) =>
        tool.name.toLowerCase().includes(q) ||
        tool.description.toLowerCase().includes(q) ||
        tool.tone.toLowerCase().includes(q),
    )
  }, [all, query])

  const grouped = useMemo(() => {
    const map: Record<ToolTone, Tool[]> = {
      organize: [],
      convert: [],
      security: [],
    }
    for (const tool of filtered) {
      map[tool.tone].push(tool)
    }
    return CATEGORIES.map((cat) => ({ ...cat, tools: map[cat.tone] })).filter(
      (cat) => cat.tools.length > 0,
    )
  }, [filtered])

  useEffect(() => {
    if (!open) return
    searchRef.current?.focus()

    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setOpen(false)
        toggleButtonRef.current?.focus()
      }
    }

    document.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  if (all.length === 0) return null

  const handleSelect = (href: string) => {
    setOpen(false)
    setQuery('')
    onChain(href)
  }

  return (
    <div ref={containerRef} className="mt-8 w-full border-t border-border/60 pt-6">
      <p className="mb-3.5 text-center text-xs font-medium uppercase tracking-wider text-muted">
        Continue with this file
      </p>

      <div className="flex flex-wrap items-center justify-center gap-2">
        {recommended.map((tool) => (
          <button
            key={tool.href}
            type="button"
            disabled={busyTarget === tool.href}
            onClick={() => handleSelect(tool.href)}
            className="inline-flex h-8 items-center rounded-full border border-border bg-surface px-3.5 text-xs font-medium text-foreground transition-colors hover:border-accent/50 hover:bg-surface-2 disabled:opacity-50 cursor-pointer"
          >
            {tool.name}
          </button>
        ))}

        {hasMore && (
          <button
            ref={toggleButtonRef}
            type="button"
            aria-expanded={open}
            aria-haspopup="dialog"
            onClick={() => {
              setOpen((prev) => {
                const next = !prev
                if (!next) setQuery('')
                return next
              })
            }}
            className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-3.5 text-xs font-medium transition-colors cursor-pointer ${
              open
                ? 'border-accent bg-accent-subtle text-accent'
                : 'border-border bg-surface text-foreground hover:border-accent/50 hover:bg-surface-2'
            }`}
          >
            <span>More tools</span>
            {open ? (
              <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>
        )}
      </div>

      {open && (
        <div
          role="dialog"
          aria-label="More compatible tools"
          data-chain-popover="open"
          className="mx-auto mt-3 w-full max-w-xl rounded-xl border border-card-border bg-surface p-4 text-left shadow-lg"
        >
          <div className="relative mb-4">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted"
              aria-hidden="true"
            />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={`Search ${all.length} compatible tools...`}
              aria-label="Search compatible tools"
              className="w-full rounded-lg border border-border bg-background py-2 pl-9 pr-3 text-xs text-foreground placeholder:text-muted focus:border-accent focus:outline-none"
            />
          </div>

          {grouped.length === 0 ? (
            <p className="py-4 text-center text-xs text-muted">No matching tools.</p>
          ) : (
            <div
              className={`grid grid-cols-1 gap-4 ${
                grouped.length === 1
                  ? 'sm:grid-cols-1'
                  : grouped.length === 2
                    ? 'sm:grid-cols-2'
                    : 'sm:grid-cols-3'
              }`}
            >
              {grouped.map((group) => (
                <div key={group.tone}>
                  <h4 className="mb-2 px-2 text-[11px] font-semibold uppercase tracking-wider text-muted">
                    {group.label}
                  </h4>
                  <ul className="space-y-1 text-xs">
                    {group.tools.map((tool) => (
                      <li key={tool.href}>
                        <button
                          type="button"
                          disabled={busyTarget === tool.href}
                          onClick={() => handleSelect(tool.href)}
                          className="block w-full rounded-md px-2 py-1.5 text-left text-foreground transition-colors hover:bg-surface-2 disabled:opacity-50 cursor-pointer"
                        >
                          {tool.name}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
