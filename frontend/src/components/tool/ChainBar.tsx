'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, Search } from 'lucide-react'

import {
  CHAIN_TARGETS,
  QUICK_CHAIN_HREFS,
  TONE_SECTIONS,
  detectInputFile,
  getChainableTools,
  type ChainTarget,
  type InputCategory,
} from '@/lib/tools'

const CATEGORY_COPY_LABEL: Record<InputCategory, string> = {
  pdf: 'PDF',
  image: 'image',
  docx: 'Word',
  pptx: 'PowerPoint',
}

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

/**
 * "Continue with this file" — the usual next step on the result the user just made.
 *
 * Renders the top 4 quick-action buttons plus a searchable "More tools" popover listing every
 * other compatible tool grouped by Organize, Optimize, Convert, and Security.
 */
export default function ChainBar({ route, mimeType, fileName, busyTarget, onChain }: ChainBarProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const containerRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const toggleButtonRef = useRef<HTMLButtonElement>(null)

  const current = route.replace(/\/+$/, '')

  const categoryLabel = useMemo(() => {
    const detected = mimeType || fileName ? detectInputFile(mimeType, fileName)?.category ?? null : 'pdf'
    return detected ? CATEGORY_COPY_LABEL[detected] : 'compatible'
  }, [mimeType, fileName])

  const { quickTargets, moreTargets } = useMemo(() => {
    // MIME-aware when the caller supplies the result type/name (#72): image
    // results chain to image tools, ZIP results offer nothing. Without them
    // (older callers) fall back to the PDF chain targets.
    const available: ChainTarget[] =
      mimeType || fileName
        ? getChainableTools({ route, mimeType, fileName }).all.map((tool) => ({
            label:
              CHAIN_TARGETS.find((target) => target.href === tool.href)?.label ?? tool.name,
            name: tool.name,
            href: tool.href,
            tone: tool.tone,
            description: tool.description,
            keywords: tool.keywords,
            icon: tool.icon,
          }))
        : CHAIN_TARGETS.filter((option) => option.href !== current)
    const byHref = new Map(available.map((item) => [item.href, item]))
    const quick: ChainTarget[] = []
    for (const href of QUICK_CHAIN_HREFS) {
      if (quick.length >= 4) break
      const found = byHref.get(href)
      if (found) quick.push(found)
    }
    const quickSet = new Set(quick.map((item) => item.href))
    for (const item of available) {
      if (quick.length >= 4) break
      if (!quickSet.has(item.href)) {
        quick.push(item)
        quickSet.add(item.href)
      }
    }
    const more = available.filter((item) => !quickSet.has(item.href))
    return { quickTargets: quick, moreTargets: more }
  }, [current, route, mimeType, fileName])

  const groupedMore = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const filtered =
      tokens.length > 0
        ? moreTargets.filter((item) => {
            const fields = [
              item.name,
              item.label,
              item.description,
              ...(item.keywords ?? []),
            ].map((field) => field.toLowerCase())
            return tokens.every((token) => fields.some((field) => field.includes(token)))
          })
        : moreTargets

    return TONE_SECTIONS.map((group) => ({
      ...group,
      items: filtered.filter((item) => item.tone === group.tone),
    })).filter((group) => group.items.length > 0)
  }, [moreTargets, query])

  useEffect(() => {
    if (!open) return
    searchInputRef.current?.focus()

    const onMouseDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setOpen(false)
        toggleButtonRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  if (quickTargets.length === 0 && moreTargets.length === 0) return null

  const handleSelect = (href: string) => {
    setOpen(false)
    setQuery('')
    onChain(href)
  }

  return (
    <div
      ref={containerRef}
      className="relative mt-5 flex flex-wrap items-center justify-center gap-2"
    >
      <span className="text-xs font-medium text-muted">Continue with this file</span>
      {quickTargets.map((option) => (
        <button
          key={option.href}
          type="button"
          disabled={busyTarget !== null}
          onClick={() => handleSelect(option.href)}
          className="inline-flex h-8 items-center rounded-full border border-border bg-surface px-3 text-xs font-semibold transition-colors hover:border-accent/50 hover:bg-surface-2 disabled:opacity-50 cursor-pointer"
        >
          {option.label}
        </button>
      ))}
      {moreTargets.length > 0 && (
        <div className="sm:relative">
          <button
            ref={toggleButtonRef}
            type="button"
            disabled={busyTarget !== null}
            aria-expanded={open}
            aria-haspopup="dialog"
            onClick={() => {
              setOpen((prev) => {
                if (prev) setQuery('')
                return !prev
              })
            }}
            className="inline-flex h-8 items-center gap-1 rounded-full border border-border bg-surface px-3 text-xs font-semibold text-muted transition-colors hover:border-accent/50 hover:bg-surface-2 hover:text-foreground disabled:opacity-50 cursor-pointer"
          >
            <span>More tools ({moreTargets.length})</span>
            <ChevronDown
              className={`h-3.5 w-3.5 transition-transform ${open ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          </button>

          {open && (
            <div
              role="dialog"
              aria-label={`More ${categoryLabel} tools`}
              data-chain-popover="open"
              className="absolute left-1/2 top-full z-40 mt-2 w-[min(20rem,calc(100vw-2rem))] -translate-x-1/2 rounded-xl border border-card-border bg-surface p-2.5 text-left shadow-lg sm:left-auto sm:right-0 sm:w-80 sm:translate-x-0"
            >
              <div className="relative mb-2">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted"
                  aria-hidden="true"
                />
                <input
                  ref={searchInputRef}
                  type="search"
                  aria-label={`Search ${categoryLabel} tools`}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={`Search ${categoryLabel} tools...`}
                  className="h-8 w-full rounded-lg border border-border bg-background pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted focus:border-accent focus:outline-none"
                />
              </div>

              <div className="max-h-72 overflow-y-auto pr-0.5">
                {groupedMore.length === 0 ? (
                  <p className="px-2 py-4 text-center text-xs text-muted">
                    No matching {categoryLabel} tools.
                  </p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {groupedMore.map((group) => (
                      <div key={group.tone}>
                        <p className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted">
                          {group.label}
                        </p>
                        <div className="flex flex-col gap-0.5">
                          {group.items.map((item) => {
                            const Icon = item.icon
                            return (
                              <button
                                key={item.href}
                                type="button"
                                disabled={busyTarget !== null}
                                onClick={() => handleSelect(item.href)}
                                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-surface-2 disabled:opacity-50 cursor-pointer"
                              >
                                <Icon className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                                <span className="truncate">{item.name}</span>
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
