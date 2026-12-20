'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  ChevronDown,
  Download,
  FileText,
  GitCompareArrows,
  Loader2,
  MoveHorizontal,
  PanelRightClose,
  PanelRightOpen,
  RotateCcw,
  ScanEye,
  Search,
  TextSearch,
  Wrench,
  X,
} from 'lucide-react'

import PdfBeforeAfter from '@/components/compare/PdfBeforeAfter'
import DropZone from '@/components/DropZone'
import ErrorBoundary from '@/components/ErrorBoundary'
import FilePickerButton from '@/components/FilePickerButton'
import ProgressBar from '@/components/ProgressBar'
import InlinePdfRepairCard from '@/components/pdf/InlinePdfRepairCard'
import InlinePdfUnlockCard from '@/components/pdf/InlinePdfUnlockCard'
import { usePdfDocument } from '@/components/pdf/usePdfDocument'
import { useMediaQuery } from '@/hooks/useMediaQuery'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import AlertBanner from '@/components/tool/AlertBanner'
import ConfirmDialog from '@/components/tool/ConfirmDialog'
import MobileSettingsSheet from '@/components/tool/MobileSettingsSheet'
import ToolPageLayout from '@/components/tool/ToolPageLayout'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import { PreviewTriggerButton } from '@/components/tool/PreviewTriggerButton'
import { networkErrorMessage, parseJobError, type JobError } from '@/lib/job-errors'
import { submitJob } from '@/lib/api'
import {
  buildCompareJson,
  buildCompareMarkdown,
  downloadTextFile,
  triggerBrowserDownload,
  type ChangeKind,
  type ComparePair,
  type CompareResponse,
  type PairStatus,
} from '@/lib/compareExport'
import { outputFileName } from '@/lib/filenames'
import { clearHandoff, takeFiles } from '@/lib/handoff'
import { MAX_SOURCE_PAGES, MAX_TOTAL_UPLOAD_BYTES, MAX_TOTAL_UPLOAD_MB } from '@/lib/limits'
import { formatBytes } from '@/lib/format'
import {
  DEFAULT_VISUAL_CACHE_LIMIT,
  renderClientVisualDiff,
  VisualDiffCache,
  type VisualDiffEntry,
} from '@/lib/visualDiff'

type ViewMode = 'text' | 'visual' | 'slider'
type WindowSelect = 'first' | 'last' | 'first-change' | 'last-change'
type ChangeFilter = 'all' | 'added' | 'removed'
type CompareSlot = 'file_a' | 'file_b'

class JobRequestError extends Error {
  readonly jobError: JobError

  constructor(jobError: JobError) {
    super(jobError.message)
    this.name = 'JobRequestError'
    this.jobError = jobError
  }
}

function errorTargetsSlot(jobError: JobError | null, code: string, slot: CompareSlot): boolean {
  if (!jobError || jobError.code !== code) return false
  return jobError.field === slot
}

interface CachedTextWindow {
  response: CompareResponse
  notice: string | null
}

interface IndexedChange {
  id: string
  pairIndex: number
  kind: ChangeKind
  text: string
  page_a: number | null
  page_b: number | null
  rect_index: number
}

const PAGE_WINDOW = 50
const EMPTY_PAIRS: ComparePair[] = []
// Render cap: the backend can return thousands of changes; mounting them all
// as DOM buttons stalls typing in the search box over live PDF canvases.
const CHANGE_RENDER_LIMIT = 200

// PDF.js and its viewer CSS stay out of the route's first paint: the canvas only mounts once a
// comparison result exists, so the whole viewer chunk loads then.
const PdfPageCanvas = dynamic(
  () => import('@/components/pdf/PdfCanvasViewer').then((module) => module.PdfPageCanvas),
  {
    ssr: false,
    loading: () => (
      <div className="mb-4 flex min-h-[220px] items-center justify-center rounded-md border border-dashed border-border bg-surface px-4 py-8 text-center text-xs text-muted">
        Loading page…
      </div>
    ),
  },
)

function buildTextForm(fileA: File, fileB: File, offset: number): FormData {
  const form = new FormData()
  form.append('file_a', fileA)
  form.append('file_b', fileB)
  form.append('page_offset', String(offset))
  form.append('page_limit', String(PAGE_WINDOW))
  return form
}

function changeIndex(pairs: ComparePair[], start: number, step: 1 | -1): number | null {
  for (let index = start; index >= 0 && index < pairs.length; index += step) {
    if (pairs[index].status !== 'same') return index
  }
  return null
}

function comparableIndex(pairs: ComparePair[], start: number, step: 1 | -1): number | null {
  for (let index = start; index >= 0 && index < pairs.length; index += step) {
    if (pairs[index].page_a != null && pairs[index].page_b != null) return index
  }
  return null
}

function selectedIndex(pairs: ComparePair[], select: WindowSelect): number {
  if (!pairs.length) return 0
  if (select === 'first') return 0
  if (select === 'last') return pairs.length - 1
  if (select === 'first-change') return changeIndex(pairs, 0, 1) ?? 0
  return changeIndex(pairs, pairs.length - 1, -1) ?? pairs.length - 1
}

function rectStyle(rect: number[]) {
  return {
    left: `${rect[0] * 100}%`,
    top: `${rect[1] * 100}%`,
    width: `${(rect[2] - rect[0]) * 100}%`,
    height: `${(rect[3] - rect[1]) * 100}%`,
  }
}

interface ComparePageOverlayData {
  kind: ChangeKind
  rects: number[][]
  activeRectIndex: number | null
}

function renderComparePageOverlay(
  _pageIndex: number,
  _width: number,
  _height: number,
  data: unknown,
) {
  const overlay = data as ComparePageOverlayData | undefined
  if (!overlay || overlay.rects.length === 0) return null
  const baseClass =
    overlay.kind === 'removed' ? 'diff-overlay-removed' : 'diff-overlay-added'
  return (
    <>
      {overlay.rects.map((rect, index) => {
        const isActive = overlay.activeRectIndex === index
        return (
          <div
            key={index}
            aria-hidden="true"
            data-active-diff={isActive ? 'true' : undefined}
            className={`${baseClass} absolute ${isActive ? 'diff-overlay-active' : ''}`}
            style={rectStyle(rect)}
          />
        )
      })}
    </>
  )
}

function pairStatusLabel(status: PairStatus): string {
  switch (status) {
    case 'changed':
      return 'Changed'
    case 'inserted':
      return 'Inserted'
    case 'deleted':
      return 'Deleted'
    default:
      return 'Unchanged'
  }
}

function pairStatusBadgeClass(status: PairStatus): string {
  switch (status) {
    case 'changed':
      return 'border-accent/40 bg-accent-subtle text-accent-text'
    case 'inserted':
      return 'border-success/40 bg-success-subtle text-success'
    case 'deleted':
      return 'border-danger/40 bg-danger-subtle text-danger'
    default:
      return 'border-border bg-surface-2 text-muted'
  }
}

function pairPageLabel(pair: ComparePair): string {
  if (pair.page_a != null && pair.page_b != null) {
    return `Page ${pair.page_a + 1} vs Page ${pair.page_b + 1}`
  }
  if (pair.page_b != null) return `Page ${pair.page_b + 1} (Modified only)`
  if (pair.page_a != null) return `Page ${pair.page_a + 1} (Original only)`
  return 'Unmatched page'
}

function hasUnavailableTextCounts(
  pair: ComparePair,
  truncated: boolean,
  recommendedVisual: boolean,
): boolean {
  if (truncated) return true
  if (recommendedVisual && pair.diffs_a.length === 0 && pair.diffs_b.length === 0) return true
  if (pair.status === 'changed' && pair.diffs_a.length === 0 && pair.diffs_b.length === 0) {
    return true
  }
  return false
}

function visualDiffDescription(
  pair: ComparePair,
  percent: number,
  truncated: boolean,
  recommendedVisual: boolean,
): { alt: string; caption: string } {
  const status = pairStatusLabel(pair.status)
  const insertedOrDeleted =
    pair.status === 'inserted' || pair.status === 'deleted' || pair.page_a == null || pair.page_b == null
  // Never fabricate "page 1" for a missing side: name the sides that exist.
  const pageLabel =
    pair.page_a != null && pair.page_b != null
      ? `page ${pair.page_a + 1} and page ${pair.page_b + 1}`
      : pair.page_b != null
        ? `inserted page ${pair.page_b + 1} (Modified only)`
        : pair.page_a != null
          ? `deleted page ${pair.page_a + 1} (Original only)`
          : 'unmatched page'
  const unavailable =
    !insertedOrDeleted && hasUnavailableTextCounts(pair, truncated, recommendedVisual)
  const textClause = unavailable
    ? truncated
      ? 'text diff counts unavailable because highlights were truncated'
      : 'text diff counts unavailable for this page'
    : `${pair.diffs_a.length} removed, ${pair.diffs_b.length} added`

  return {
    alt: `Visual diff of ${pageLabel}: ${percent.toFixed(2)}% changed, ${status.toLowerCase()}, ${textClause}.`,
    caption: `${status} — ${percent.toFixed(2)}% of pixels changed (${textClause}). Changed regions are outlined in dark charcoal.`,
  }
}

function sliderSideDescription(
  pair: ComparePair,
  side: 'before' | 'after',
  truncated: boolean,
  recommendedVisual: boolean,
): string {
  const status = pairStatusLabel(pair.status)
  // Inserted/deleted identity outranks unavailable counts: a truncated inserted
  // page is still an inserted page, and that is what the slider side must say.
  if (pair.status === 'inserted') {
    return side === 'before' ? 'Inserted page, no original page' : 'Inserted page in Modified PDF'
  }
  if (pair.status === 'deleted') {
    return side === 'before' ? 'Deleted page from Original PDF' : 'Deleted page, no modified page'
  }
  if (hasUnavailableTextCounts(pair, truncated, recommendedVisual)) {
    return `${status}, text diff counts unavailable`
  }
  const count = side === 'before' ? pair.diffs_a.length : pair.diffs_b.length
  const verb = side === 'before' ? 'removed' : 'added'
  return `${status}, ${count} ${verb}`
}

function UploadSlot({
  label,
  hint,
  file,
  onFile,
  onClear,
}: {
  label: string
  hint: string
  file: File | null
  onFile: (file: File) => void
  onClear: () => void
}) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div>
        <p className="text-[13px] font-semibold">{label}</p>
        <p className="mt-0.5 text-[11px] text-muted">{hint}</p>
      </div>
      {file ? (
        <div className="flex h-full min-h-[132px] items-center gap-3 rounded-xl border border-card-border bg-surface px-3 py-3 shadow-sm">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent-text">
            <FileText className="h-5 w-5" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{file.name}</p>
            <p className="mt-0.5 font-mono text-[11px] tabular-nums text-muted">
              {formatBytes(file.size)}
            </p>
          </div>
          <FilePickerButton
            accept="application/pdf,.pdf"
            ariaLabel={`Replace ${label}`}
            className="inline-flex h-8 shrink-0 cursor-pointer items-center rounded-lg border border-border px-2.5 text-[11px] font-semibold text-muted hover:bg-surface-2 hover:text-foreground"
            onFilesSelected={(next) => {
              if (next[0]) onFile(next[0])
            }}
          >
            Replace
          </FilePickerButton>
          <button
            type="button"
            onClick={onClear}
            aria-label={`Remove ${label}`}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-danger-subtle hover:text-danger"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      ) : (
        <DropZone
          onFileAccepted={onFile}
          accept={{ 'application/pdf': ['.pdf'] }}
          placeholderText={`Drop ${label.toLowerCase()} here`}
        />
      )}
    </div>
  )
}

function CompareChangesSidebar({
  allChanges,
  activeChangeId,
  onSelectChange,
  onClose,
  embedded = false,
}: {
  allChanges: IndexedChange[]
  activeChangeId: string | null
  onSelectChange: (item: IndexedChange) => void
  onClose: () => void
  embedded?: boolean
}) {
  const [changeFilter, setChangeFilter] = useState<ChangeFilter>('all')
  const [changeQuery, setChangeQuery] = useState('')

  const addedChangeCount = useMemo(
    () => allChanges.filter((item) => item.kind === 'added').length,
    [allChanges],
  )

  const removedChangeCount = useMemo(
    () => allChanges.filter((item) => item.kind === 'removed').length,
    [allChanges],
  )

  const filteredChanges = useMemo(() => {
    const query = changeQuery.trim().toLowerCase()
    return allChanges.filter((item) => {
      if (changeFilter !== 'all' && item.kind !== changeFilter) return false
      if (query && !item.text.toLowerCase().includes(query)) return false
      return true
    })
  }, [allChanges, changeFilter, changeQuery])

  const controls = (
    <>
      <div className="relative mb-2.5">
        <Search
          className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-muted"
          aria-hidden="true"
        />
        <input
          type="search"
          value={changeQuery}
          onChange={(event) => setChangeQuery(event.target.value)}
          aria-label="Search changes"
          placeholder="Search changes..."
          className="h-8 w-full rounded-lg border border-input-border bg-background pr-3 pl-8 text-xs text-foreground placeholder:text-muted focus:border-accent focus:outline-none"
        />
      </div>

      <div
        role="group"
        aria-label="Filter changes by type"
        className="grid grid-cols-3 gap-0.5 rounded-lg border border-border bg-background p-0.5"
      >
        <button
          type="button"
          aria-pressed={changeFilter === 'all'}
          onClick={() => setChangeFilter('all')}
          className={`rounded-md py-1 text-[11px] font-semibold tabular-nums transition-colors ${
            changeFilter === 'all'
              ? 'bg-surface-2 text-foreground'
              : 'text-muted hover:text-foreground'
          }`}
        >
          All {allChanges.length}
        </button>
        <button
          type="button"
          aria-pressed={changeFilter === 'added'}
          onClick={() => setChangeFilter('added')}
          className={`rounded-md py-1 text-[11px] font-semibold tabular-nums transition-colors ${
            changeFilter === 'added'
              ? 'bg-surface-2 text-foreground'
              : 'text-muted hover:text-foreground'
          }`}
        >
          Additions {addedChangeCount}
        </button>
        <button
          type="button"
          aria-pressed={changeFilter === 'removed'}
          onClick={() => setChangeFilter('removed')}
          className={`rounded-md py-1 text-[11px] font-semibold tabular-nums transition-colors ${
            changeFilter === 'removed'
              ? 'bg-surface-2 text-foreground'
              : 'text-muted hover:text-foreground'
          }`}
        >
          Deletions {removedChangeCount}
        </button>
      </div>
    </>
  )

  const changeList =
    allChanges.length === 0 ? (
      <p className="px-2 py-6 text-center text-xs text-muted">
        No text changes in this page window.
      </p>
    ) : filteredChanges.length === 0 ? (
      <div className="flex flex-col items-center gap-2 px-2 py-6 text-center">
        <p className="text-xs text-muted">No matching changes.</p>
        <button
          type="button"
          onClick={() => {
            setChangeQuery('')
            setChangeFilter('all')
          }}
          className="rounded-lg border border-border px-2.5 py-1 text-[11px] font-semibold text-foreground hover:bg-surface-2"
        >
          Clear filter
        </button>
      </div>
    ) : (
      <>
        {filteredChanges.slice(0, CHANGE_RENDER_LIMIT).map((item) => {
          const isSelected = activeChangeId === item.id
          const pageNum =
            item.kind === 'removed'
              ? item.page_a ?? item.page_b
              : item.page_b ?? item.page_a
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={isSelected}
              onClick={() => onSelectChange(item)}
              className={`relative w-full overflow-hidden rounded-lg border p-2.5 pl-3.5 text-left transition-colors ${
                isSelected
                  ? 'border-accent bg-surface-2 ring-1 ring-accent/50'
                  : 'border-border bg-background/60 hover:bg-surface-2'
              }`}
            >
              <span
                aria-hidden="true"
                className={`absolute top-0 bottom-0 left-0 w-[3px] ${
                  item.kind === 'added' ? 'bg-success' : 'bg-danger'
                }`}
              />
              <div className="mb-1 flex items-center justify-between gap-2">
                <span
                  className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                    item.kind === 'added'
                      ? 'bg-success-subtle text-success'
                      : 'bg-danger-subtle text-danger'
                  }`}
                >
                  {item.kind === 'added' ? '+ Added' : '- Removed'}
                </span>
                {pageNum != null && (
                  <span
                    className={`font-mono text-[10px] tabular-nums ${
                      isSelected ? 'font-semibold text-accent-text' : 'text-muted'
                    }`}
                  >
                    p{pageNum + 1}
                  </span>
                )}
              </div>
              <p className="line-clamp-2 text-xs text-foreground">
                {item.text || '(formatting change)'}
              </p>
            </button>
          )
        })}
        {filteredChanges.length > CHANGE_RENDER_LIMIT ? (
          <p className="px-2 py-3 text-center text-[11px] text-muted">
            Showing first {CHANGE_RENDER_LIMIT} of {filteredChanges.length} changes —
            refine your search to narrow the list.
          </p>
        ) : null}
      </>
    )

  if (embedded) {
    return (
      <div className="flex flex-col gap-3">
        <div>{controls}</div>
        <div className="space-y-2">{changeList}</div>
      </div>
    )
  }

  return (
    <aside
      aria-label="Changes panel"
      className="flex min-h-0 w-full shrink-0 flex-col rounded-xl border border-card-border bg-surface shadow-sm lg:w-[320px] xl:w-[350px]"
    >
      <div className="border-b border-border px-3.5 pt-3 pb-2.5">
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Changes</h2>
          <div className="flex items-center gap-2">
            <span className="font-mono text-[11px] tabular-nums text-muted">
              {allChanges.length} total
            </span>
            <button
              type="button"
              aria-label="Hide changes panel"
              onClick={onClose}
              className="flex h-6 w-6 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
        {controls}
      </div>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5">{changeList}</div>
    </aside>
  )
}

export default function ComparePage() {
  const [fileA, setFileA] = useState<File | null>(null)
  const [fileB, setFileB] = useState<File | null>(null)
  const [result, setResult] = useState<CompareResponse | null>(null)
  const [activePair, setActivePair] = useState(0)
  const [mode, setMode] = useState<ViewMode>('text')
  const [recommendedVisual, setRecommendedVisual] = useState(false)
  const [zoom, setZoom] = useState(0.85)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<JobError | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [visual, setVisual] = useState<VisualDiffEntry | null>(null)
  const [visualLoading, setVisualLoading] = useState(false)
  const [visualError, setVisualError] = useState<JobError | null>(null)
  const [visualRetryCount, setVisualRetryCount] = useState(0)
  const [docAReloadKey, setDocAReloadKey] = useState(0)
  const [docBReloadKey, setDocBReloadKey] = useState(0)
  const [previewRepairCardKey, setPreviewRepairCardKey] = useState<string | null>(null)
  // Tri-state shared hook: null until first client measurement; `?? false` renders
  // the mobile (sheet) branch as the safe default while unresolved.
  const desktopQuery = useMediaQuery('(min-width: 1024px)')
  const isDesktop = desktopQuery ?? false
  const [changesOpen, setChangesOpen] = useState(false)
  const [activeChange, setActiveChange] = useState<IndexedChange | null>(null)
  const [exportMenuOpen, setExportMenuOpen] = useState(false)
  const scrollerRef = useRef<HTMLDivElement>(null)
  const visualCacheRef = useRef<VisualDiffCache | null>(null)
  const textCacheRef = useRef<Map<number, CachedTextWindow>>(new Map())
  const compareAbortRef = useRef<AbortController | null>(null)
  const sessionIdRef = useRef(0)
  const exportMenuRef = useRef<HTMLDivElement>(null)
  const changesTriggerRef = useRef<HTMLButtonElement>(null)
  const changesInitializedRef = useRef(false)

  const getVisualCache = useCallback(() => {
    visualCacheRef.current ??= new VisualDiffCache(DEFAULT_VISUAL_CACHE_LIMIT)
    return visualCacheRef.current
  }, [])

  const documentA = usePdfDocument(fileA, undefined, docAReloadKey)
  const documentB = usePdfDocument(fileB, undefined, docBReloadKey)

  const pairs = result?.pairs ?? EMPTY_PAIRS
  const active = pairs[activePair] ?? null
  const activePageA = active?.page_a ?? null
  const activePageB = active?.page_b ?? null
  const totalSize = (fileA?.size ?? 0) + (fileB?.size ?? 0)
  const overBudget = totalSize > MAX_TOTAL_UPLOAD_BYTES
  const canCompare = Boolean(
    fileA && fileB && !overBudget && !loading && !documentA.isEncrypted && !documentB.isEncrypted,
  )

  const allChanges = useMemo<IndexedChange[]>(() => {
    const items: IndexedChange[] = []
    pairs.forEach((pair, pairIndex) => {
      for (const change of pair.changes ?? []) {
        items.push({
          id: `${pairIndex}-${change.kind}-${change.rect_index}`,
          pairIndex,
          kind: change.kind,
          text: change.text,
          page_a: change.page_a ?? pair.page_a,
          page_b: change.page_b ?? pair.page_b,
          rect_index: change.rect_index,
        })
      }
    })
    return items
  }, [pairs])

  const baseOverlaysA = useMemo(() => {
    const map = new Map<number, ComparePageOverlayData>()
    for (const pair of pairs) {
      if (pair.page_a != null && pair.diffs_a.length > 0) {
        map.set(pair.page_a, {
          kind: 'removed',
          rects: pair.diffs_a,
          activeRectIndex: null,
        })
      }
    }
    return map
  }, [pairs])

  const baseOverlaysB = useMemo(() => {
    const map = new Map<number, ComparePageOverlayData>()
    for (const pair of pairs) {
      if (pair.page_b != null && pair.diffs_b.length > 0) {
        map.set(pair.page_b, {
          kind: 'added',
          rects: pair.diffs_b,
          activeRectIndex: null,
        })
      }
    }
    return map
  }, [pairs])

  const activeOverlayA = useMemo(() => {
    if (activeChange?.kind !== 'removed' || activeChange.page_a == null) return null
    const base = baseOverlaysA.get(activeChange.page_a)
    if (!base) return null
    return {
      pageIndex: activeChange.page_a,
      data: { ...base, activeRectIndex: activeChange.rect_index },
    }
  }, [activeChange, baseOverlaysA])

  const activeOverlayB = useMemo(() => {
    if (activeChange?.kind !== 'added' || activeChange.page_b == null) return null
    const base = baseOverlaysB.get(activeChange.page_b)
    if (!base) return null
    return {
      pageIndex: activeChange.page_b,
      data: { ...base, activeRectIndex: activeChange.rect_index },
    }
  }, [activeChange, baseOverlaysB])

  const resetComparison = useCallback(() => {
    sessionIdRef.current += 1
    compareAbortRef.current?.abort()
    compareAbortRef.current = null
    visualCacheRef.current?.clear()
    textCacheRef.current.clear()
    setLoading(false)
    setResult(null)
    setActivePair(0)
    setMode('text')
    setRecommendedVisual(false)
    setError(null)
    setNotice(null)
    setVisual(null)
    setVisualLoading(false)
    setVisualError(null)
    setPreviewRepairCardKey(null)
    setActiveChange(null)
    setExportMenuOpen(false)
  }, [])

  const handleCancelCompare = useCallback(() => {
    compareAbortRef.current?.abort()
    compareAbortRef.current = null
    setLoading(false)
  }, [])

  const handleCloseChanges = useCallback(() => {
    setChangesOpen(false)
  }, [])

  const handleSwapFiles = useCallback(() => {
    if (!fileA && !fileB) return
    setFileA(fileB)
    setFileB(fileA)
    resetComparison()
  }, [fileA, fileB, resetComparison])

  const handleSelectChange = useCallback(
    (item: IndexedChange) => {
      setActiveChange(item)
      setActivePair(item.pairIndex)
      setMode((current) => (current === 'text' ? current : 'text'))
      if (!isDesktop) {
        setChangesOpen(false)
      }
    },
    [isDesktop],
  )

  const handleDownloadVisualPng = useCallback(() => {
    if (!visual || !active || active.page_a == null || active.page_b == null) return
    const filename = outputFileName(
      `compared_p${active.page_a + 1}p${active.page_b + 1}`,
      fileA?.name,
      '.png',
    )
    triggerBrowserDownload(visual.url, filename)
  }, [visual, active, fileA])

  const handleExportSummary = useCallback(
    (format: 'markdown' | 'json') => {
      if (!result) return
      const nameA = fileA?.name ?? 'original.pdf'
      const nameB = fileB?.name ?? 'modified.pdf'
      if (format === 'markdown') {
        downloadTextFile(
          buildCompareMarkdown(result, nameA, nameB),
          'text/markdown;charset=utf-8',
          outputFileName('compare_summary', fileA?.name, '.md'),
        )
      } else {
        downloadTextFile(
          buildCompareJson(result, nameA, nameB),
          'application/json;charset=utf-8',
          outputFileName('compare_summary', fileA?.name, '.json'),
        )
      }
      setExportMenuOpen(false)
    },
    [result, fileA, fileB],
  )

  const isDirty = Boolean(fileA || fileB || result || loading)
  const {
    guardAction,
    dismiss: dismissDirtyGuard,
    dialogProps: dirtyDialogProps,
  } = useDirtyGuard({
    isDirty,
    route: '/compare',
    toolTitle: 'Compare PDF',
    fileName:
      fileA && fileB
        ? `${fileA.name} and ${fileB.name}`
        : (fileA?.name ?? fileB?.name ?? null),
    description: result
      ? 'Leaving Compare PDF will discard the active comparison results.'
      : undefined,
  })

  const chooseFileA = useCallback(
    (file: File) => {
      setFileA(file)
      resetComparison()
    },
    [resetComparison],
  )

  const chooseFileB = useCallback(
    (file: File) => {
      setFileB(file)
      resetComparison()
    },
    [resetComparison],
  )

  const requestFileA = useCallback(
    (nextFile: File) => {
      if (!fileA) {
        chooseFileA(nextFile)
        return
      }
      guardAction(
        {
          title: 'Replace Original PDF?',
          description: `Replacing ${fileA.name} with ${nextFile.name} will clear the current comparison state in Compare PDF.`,
          confirmLabel: 'Replace file',
          cancelLabel: 'Keep current file',
        },
        () => chooseFileA(nextFile),
      )
    },
    [fileA, guardAction, chooseFileA],
  )

  const requestFileB = useCallback(
    (nextFile: File) => {
      if (!fileB) {
        chooseFileB(nextFile)
        return
      }
      guardAction(
        {
          title: 'Replace Modified PDF?',
          description: `Replacing ${fileB.name} with ${nextFile.name} will clear the current comparison state in Compare PDF.`,
          confirmLabel: 'Replace file',
          cancelLabel: 'Keep current file',
        },
        () => chooseFileB(nextFile),
      )
    },
    [fileB, guardAction, chooseFileB],
  )

  const requestClearFileA = useCallback(() => {
    if (!fileA) return
    guardAction(
      {
        title: 'Remove Original PDF?',
        description: `Removing ${fileA.name} will clear the current comparison setup in Compare PDF.`,
        confirmLabel: 'Remove file',
        cancelLabel: 'Keep file',
      },
      () => {
        setFileA(null)
        resetComparison()
      },
    )
  }, [fileA, guardAction, resetComparison])

  const requestClearFileB = useCallback(() => {
    if (!fileB) return
    guardAction(
      {
        title: 'Remove Modified PDF?',
        description: `Removing ${fileB.name} will clear the current comparison setup in Compare PDF.`,
        confirmLabel: 'Remove file',
        cancelLabel: 'Keep file',
      },
      () => {
        setFileB(null)
        resetComparison()
      },
    )
  }, [fileB, guardAction, resetComparison])

  const handleReset = useCallback(() => {
    dismissDirtyGuard()
    setFileA(null)
    setFileB(null)
    resetComparison()
    void clearHandoff('/compare')
  }, [dismissDirtyGuard, resetComparison])

  const requestReset = useCallback(() => {
    guardAction(
      {
        title: 'Start a new comparison?',
        description:
          'Starting over will clear the loaded PDFs and current comparison results in Compare PDF. You cannot undo this action.',
        confirmLabel: 'Start over',
        cancelLabel: 'Keep comparing',
      },
      handleReset,
    )
  }, [guardAction, handleReset])

  const runCompare = useCallback(
    async (
      offset: number,
      select: WindowSelect,
      applyRecommendation = false,
    ): Promise<CompareResponse | null> => {
      if (!fileA || !fileB) return null

      const cached = textCacheRef.current.get(offset)
      if (cached) {
        setError(null)
        setResult(cached.response)
        setActivePair(selectedIndex(cached.response.pairs, select))
        setActiveChange(null)
        setRecommendedVisual(cached.response.recommended_mode === 'visual')
        setNotice(cached.notice)
        if (applyRecommendation) {
          setMode(cached.response.recommended_mode === 'visual' ? 'visual' : 'text')
        }
        return cached.response
      }

      const requestSessionId = sessionIdRef.current
      compareAbortRef.current?.abort()
      const controller = new AbortController()
      compareAbortRef.current = controller
      setLoading(true)
      setError(null)
      setNotice(null)
      try {
        const response = await submitJob(
          '/api/v1/compare/text',
          buildTextForm(fileA, fileB, offset),
          controller.signal,
        )
        if (controller.signal.aborted || sessionIdRef.current !== requestSessionId) return null
        if (!response.ok) {
          setError(await parseJobError(response))
          return null
        }
        const body = (await response.json()) as CompareResponse
        if (controller.signal.aborted || sessionIdRef.current !== requestSessionId) return null
        const headerNotice = response.headers.get('x-job-notice')
        textCacheRef.current.set(offset, { response: body, notice: headerNotice })
        setResult(body)
        setActivePair(selectedIndex(body.pairs, select))
        setActiveChange(null)
        setRecommendedVisual(body.recommended_mode === 'visual')
        setNotice(headerNotice)
        if (applyRecommendation) {
          setMode(body.recommended_mode === 'visual' ? 'visual' : 'text')
        }
        return body
      } catch (err) {
        const isAbort =
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError') ||
          (err instanceof Error && err.name === 'AbortError')
        if (!isAbort && sessionIdRef.current === requestSessionId) {
          setError({ message: networkErrorMessage(), code: null })
        }
        return null
      } finally {
        const isCurrentController = compareAbortRef.current === controller
        if (isCurrentController) {
          compareAbortRef.current = null
        }
        // Identity check prevents a superseded request's finally from clearing the
        // loading state of a restarted request (stop -> Compare within one session).
        if (isCurrentController && sessionIdRef.current === requestSessionId) {
          setLoading(false)
        }
      }
    },
    [fileA, fileB],
  )

  const handleCompare = useCallback(() => {
    void runCompare(0, 'first', true)
  }, [runCompare])

  const goChange = useCallback(
    async (direction: 1 | -1) => {
      if (!result || loading) return
      const found = changeIndex(result.pairs, activePair + direction, direction)
      if (found !== null) {
        setActivePair(found)
        return
      }
      if (result.timed_out || !result.pairs.length) return
      if (direction > 0 && !result.has_more) return
      if (direction < 0 && result.page_offset <= 0) return
      const nextOffset =
        direction > 0
          ? result.page_offset + result.pairs.length
          : Math.max(0, result.page_offset - PAGE_WINDOW)
      await runCompare(nextOffset, direction > 0 ? 'first-change' : 'last-change')
    },
    [activePair, loading, result, runCompare],
  )

  const goPage = useCallback(
    async (direction: 1 | -1) => {
      if (!result || loading) return
      const nextIndex = activePair + direction
      if (nextIndex >= 0 && nextIndex < result.pairs.length) {
        setActivePair(nextIndex)
        return
      }
      if (result.timed_out || !result.pairs.length) return
      if (direction > 0 && !result.has_more) return
      if (direction < 0 && result.page_offset <= 0) return
      const nextOffset =
        direction > 0
          ? result.page_offset + result.pairs.length
          : Math.max(0, result.page_offset - PAGE_WINDOW)
      await runCompare(nextOffset, direction > 0 ? 'first' : 'last')
    },
    [activePair, loading, result, runCompare],
  )

  const goComparable = useCallback(() => {
    if (!result) return
    const next =
      comparableIndex(result.pairs, activePair + 1, 1) ??
      comparableIndex(result.pairs, activePair - 1, -1)
    if (next !== null) setActivePair(next)
  }, [activePair, result])

  // Initialize the changes sidebar from the first resolved breakpoint; crossing
  // down to mobile closes the sheet (crossing back up does not reopen it).
  useEffect(() => {
    if (desktopQuery === null) return
    if (!changesInitializedRef.current) {
      changesInitializedRef.current = true
      setChangesOpen(desktopQuery)
      return
    }
    if (!desktopQuery) {
      setChangesOpen(false)
    }
  }, [desktopQuery])

  // Files dropped on the Compare card are stashed before navigation; put the first
  // in the Original slot and the second (when provided) in the Modified slot.
  useEffect(() => {
    let cancelled = false
    void takeFiles('/compare').then((handed) => {
      if (cancelled || handed.length === 0) return
      setFileA(handed[0])
      if (handed[1]) {
        setFileB(handed[1])
      }
      resetComparison()
    })
    return () => {
      cancelled = true
    }
  }, [resetComparison])

  // Keep the active pair in view. One scroll container holds both columns, so the panes
  // cannot drift apart the way two independent scrollports would.
  useEffect(() => {
    if (mode !== 'text') return
    const container = scrollerRef.current
    if (!container || !result) return
    const row = container.querySelector<HTMLElement>(`[data-pair-index="${activePair}"]`)
    if (!row) return
    const top =
      row.getBoundingClientRect().top -
      container.getBoundingClientRect().top +
      container.scrollTop
    container.scrollTop = Math.max(0, top - 8)
  }, [activePair, result, mode, activeChange])

  // Close the Export summary dropdown on outside click or Escape.
  useEffect(() => {
    if (!exportMenuOpen) return
    const onMouseDown = (event: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(event.target as Node)) {
        setExportMenuOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExportMenuOpen(false)
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [exportMenuOpen])

  // Revoke every cached Visual Diff object URL, abort in-flight requests, and clear caches on unmount.
  useEffect(() => {
    const textCache = textCacheRef.current
    return () => {
      sessionIdRef.current += 1
      compareAbortRef.current?.abort()
      compareAbortRef.current = null
      visualCacheRef.current?.clear()
      textCache.clear()
    }
  }, [])

  // Visual mode compares one page pair at a time. Results are cached in a bounded LRU cache
  // owned by this session so mode toggles and page revisits do not re-render or re-upload.
  useEffect(() => {
    const pageA = activePageA
    const pageB = activePageB
    if (mode !== 'visual' || !fileA || !fileB || pageA == null || pageB == null) {
      setVisualLoading(false)
      setVisualError(null)
      return
    }

    const cache = getVisualCache()
    const cacheKey = `${pageA}:${pageB}`
    const cached = cache.get(cacheKey)
    if (cached) {
      setVisual(cached)
      setVisualError(null)
      setVisualLoading(false)
      return
    }

    setVisual(null)
    setVisualError(null)
    setVisualLoading(true)

    const hasDocumentError = Boolean(documentA.error || documentB.error)
    const waitingForDocuments =
      !hasDocumentError && (documentA.loading || documentB.loading)
    if (waitingForDocuments) {
      return
    }

    let cancelled = false
    const requestSessionId = sessionIdRef.current
    // This effect supersedes its own previous request; it must never abort a job another part
    // of the page (or another page) started, which the module-level `cancelActiveJob` did.
    const controller = new AbortController()

    const fetchServerVisualDiff = async (): Promise<{ blob: Blob; percent: number }> => {
      const form = new FormData()
      form.append('file_a', fileA)
      form.append('file_b', fileB)
      form.append('page_a', String(pageA))
      form.append('page_b', String(pageB))

      const response = await submitJob('/api/v1/compare/visual', form, controller.signal)
      if (!response.ok) throw new JobRequestError(await parseJobError(response))
      const blob = await response.blob()
      return {
        blob,
        percent: Number(response.headers.get('x-changed-percent') ?? '0'),
      }
    }

    const computeVisualDiff = async (): Promise<{ blob: Blob; percent: number }> => {
      if (!hasDocumentError && documentA.doc && documentB.doc) {
        try {
          return await renderClientVisualDiff(
            documentA.doc,
            documentB.doc,
            pageA,
            pageB,
            controller.signal,
          )
        } catch (clientError) {
          if (cancelled || controller.signal.aborted) {
            throw clientError
          }
          // Fall back automatically to the backend if PDF.js rendering fails or exceeds canvas limits.
        }
      }
      return fetchServerVisualDiff()
    }

    void computeVisualDiff()
      .then(({ blob, percent }) => {
        if (cancelled || sessionIdRef.current !== requestSessionId) return
        const url = URL.createObjectURL(blob)
        const entry: VisualDiffEntry = { url, percent, size: blob.size }
        cache.set(cacheKey, entry)
        setVisual(entry)
      })
      .catch((reason: unknown) => {
        if (!cancelled && sessionIdRef.current === requestSessionId) {
          setVisualError(
            reason instanceof JobRequestError
              ? reason.jobError
              : {
                  message:
                    reason instanceof Error ? reason.message : 'Could not render the visual diff.',
                  code: null,
                },
          )
        }
      })
      .finally(() => {
        if (!cancelled && sessionIdRef.current === requestSessionId) {
          setVisualLoading(false)
        }
      })

    return () => {
      cancelled = true
      // A page change supersedes the diff still in flight. Abort only *this* request: the
      // backend is single-request, so a stale render must not be queued, but a different job
      // must not be cancelled by another component's cleanup.
      controller.abort()
    }
  }, [
    mode,
    fileA,
    fileB,
    activePageA,
    activePageB,
    documentA.doc,
    documentA.error,
    documentA.loading,
    documentB.doc,
    documentB.error,
    documentB.loading,
    getVisualCache,
    visualRetryCount,
  ])

  // A visual diff needs a page on both sides. If the user lands on an inserted/deleted
  // page, move to the nearest comparable pair instead of showing an empty canvas.
  useEffect(() => {
    if (mode !== 'visual' || !active) return
    if (active.page_a != null && active.page_b != null) return
    const next =
      comparableIndex(pairs, activePair + 1, 1) ??
      comparableIndex(pairs, activePair - 1, -1)
    if (next !== null) setActivePair(next)
  }, [mode, active, activePair, pairs])

  const hasPreviousChange = Boolean(
    result &&
      (changeIndex(pairs, activePair - 1, -1) !== null ||
        (!result.timed_out && pairs.length > 0 && result.page_offset > 0)),
  )

  const hasNextChange = Boolean(
    result &&
      (changeIndex(pairs, activePair + 1, 1) !== null ||
        (!result.timed_out && pairs.length > 0 && result.has_more)),
  )

  const jobNotice =
    notice ??
    (result?.timed_out
      ? 'Comparison stopped early; showing partial results.'
      : result?.truncated
        ? 'Some change highlights were omitted because there were too many.'
        : null)

  const windowLabel = result
    ? result.total_pairs > result.pairs.length
      ? `Pairs ${result.page_offset + 1}–${result.page_offset + result.pairs.length} of ${result.total_pairs}`
      : `${result.total_pairs} page pair${result.total_pairs === 1 ? '' : 's'}`
    : ''

  const showUploadUnlockA = Boolean(
    fileA && (documentA.isEncrypted || errorTargetsSlot(error, 'ENCRYPTED_PDF', 'file_a')),
  )
  const showUploadUnlockB = Boolean(
    fileB && (documentB.isEncrypted || errorTargetsSlot(error, 'ENCRYPTED_PDF', 'file_b')),
  )
  const showUploadRepairA = Boolean(
    fileA &&
      !showUploadUnlockA &&
      ((documentA.error && !documentA.isEncrypted) ||
        errorTargetsSlot(error, 'CORRUPT_PDF', 'file_a')),
  )
  const showUploadRepairB = Boolean(
    fileB &&
      !showUploadUnlockB &&
      ((documentB.error && !documentB.isEncrypted) ||
        errorTargetsSlot(error, 'CORRUPT_PDF', 'file_b')),
  )
  const hasUploadSlotARecovery = showUploadUnlockA || showUploadRepairA
  const hasUploadSlotBRecovery = showUploadUnlockB || showUploadRepairB

  const showVisualUnlockA = Boolean(
    fileA && errorTargetsSlot(visualError, 'ENCRYPTED_PDF', 'file_a'),
  )
  const showVisualUnlockB = Boolean(
    fileB && errorTargetsSlot(visualError, 'ENCRYPTED_PDF', 'file_b'),
  )
  const showVisualRepairA = Boolean(
    fileA && errorTargetsSlot(visualError, 'CORRUPT_PDF', 'file_a'),
  )
  const showVisualRepairB = Boolean(
    fileB && errorTargetsSlot(visualError, 'CORRUPT_PDF', 'file_b'),
  )
  const hasVisualSlotARecovery = showVisualUnlockA || showVisualRepairA
  const hasVisualSlotBRecovery = showVisualUnlockB || showVisualRepairB

  return (
    <ToolPageLayout
      icon={<GitCompareArrows className="h-5 w-5" />}
      title="Compare PDF"
      subtitle="See exactly which words and pixels changed between two versions of a PDF."
      active={Boolean(result)}
      idleMaxWidth="max-w-3xl"
    >

      {!result && (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-[1fr_auto_1fr]">
            <UploadSlot
              label="Original PDF"
              hint="The version before the edits"
              file={fileA}
              onFile={requestFileA}
              onClear={requestClearFileA}
            />
            <div className="flex justify-center sm:pt-6">
              <button
                type="button"
                onClick={handleSwapFiles}
                disabled={!fileA && !fileB}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-xs font-semibold text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
                Swap files
              </button>
            </div>
            <UploadSlot
              label="Modified PDF"
              hint="The version after the edits"
              file={fileB}
              onFile={requestFileB}
              onClear={requestClearFileB}
            />
          </div>

          <div className="rounded-xl border border-border bg-surface px-3 py-2.5 text-[11px] leading-relaxed text-muted">
            Both files together must stay under {MAX_TOTAL_UPLOAD_MB} MB (about 15 MB each),
            with up to {MAX_SOURCE_PAGES} pages per document. The Modified file is never
            written to disk in the browser.
          </div>

          {fileA && fileB && (
            <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface px-3 py-2 text-[11px]">
              <span className="font-mono tabular-nums text-muted">
                {formatBytes(fileA.size)} + {formatBytes(fileB.size)} ={' '}
                <span className={overBudget ? 'font-semibold text-danger' : 'text-foreground'}>
                  {formatBytes(totalSize)}
                </span>
              </span>
              <span className="text-muted">of {MAX_TOTAL_UPLOAD_MB} MB</span>
            </div>
          )}

          {overBudget && (
            <AlertBanner tone="danger">
              These files total {formatBytes(totalSize)}, over the {MAX_TOTAL_UPLOAD_MB} MB
              limit for one request. Use smaller versions or split the documents.
            </AlertBanner>
          )}

          {error && <AlertBanner tone="danger">{error.message}</AlertBanner>}

          {(hasUploadSlotARecovery || hasUploadSlotBRecovery) && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {fileA && showUploadUnlockA && (
                <InlinePdfUnlockCard
                  file={fileA}
                  route="/compare"
                  actionVerb="comparing"
                  fileLabel={`Original PDF · ${fileA.name}`}
                  chooseAnotherLabel="Remove file"
                  compact
                  onUnlocked={chooseFileA}
                  onChooseAnotherFile={requestClearFileA}
                  className={hasUploadSlotBRecovery ? '' : 'sm:col-span-2 sm:mx-auto sm:max-w-[440px]'}
                />
              )}
              {fileA && showUploadRepairA && (
                <InlinePdfRepairCard
                  file={fileA}
                  route="/compare"
                  actionVerb="comparing"
                  fileLabel={`Original PDF · ${fileA.name}`}
                  chooseAnotherLabel="Remove file"
                  compact
                  onRepaired={chooseFileA}
                  onChooseAnotherFile={requestClearFileA}
                  className={hasUploadSlotBRecovery ? '' : 'sm:col-span-2 sm:mx-auto sm:max-w-[440px]'}
                />
              )}
              {fileB && showUploadUnlockB && (
                <InlinePdfUnlockCard
                  file={fileB}
                  route="/compare"
                  actionVerb="comparing"
                  fileLabel={`Modified PDF · ${fileB.name}`}
                  chooseAnotherLabel="Remove file"
                  compact
                  onUnlocked={chooseFileB}
                  onChooseAnotherFile={requestClearFileB}
                  className={hasUploadSlotARecovery ? '' : 'sm:col-span-2 sm:mx-auto sm:max-w-[440px]'}
                />
              )}
              {fileB && showUploadRepairB && (
                <InlinePdfRepairCard
                  file={fileB}
                  route="/compare"
                  actionVerb="comparing"
                  fileLabel={`Modified PDF · ${fileB.name}`}
                  chooseAnotherLabel="Remove file"
                  compact
                  onRepaired={chooseFileB}
                  onChooseAnotherFile={requestClearFileB}
                  className={hasUploadSlotARecovery ? '' : 'sm:col-span-2 sm:mx-auto sm:max-w-[440px]'}
                />
              )}
            </div>
          )}

          {loading ? (
            <div className="rounded-xl border border-card-border bg-surface px-4 shadow-sm">
              <ProgressBar message="Comparing PDFs…" onCancel={handleCancelCompare} />
            </div>
          ) : (
            <button
              type="button"
              onClick={handleCompare}
              disabled={!canCompare}
              className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-accent px-5 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              <GitCompareArrows className="h-4 w-4" />
              Compare PDFs
            </button>
          )}
          <p className="text-center text-[11px] text-muted">
            Text Diff compares words and page order. Visual Diff highlights visual changes on
            each page. Slider compares the same page side by side in your browser.
          </p>
        </div>
      )}

      {result && (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-xl border border-card-border bg-surface px-3 py-2 shadow-sm">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <span className="inline-flex items-center gap-1.5 font-semibold text-success">
                <span
                  aria-hidden="true"
                  className="diff-overlay-added inline-block h-2.5 w-3.5 shrink-0"
                />
                +{result.summary.added} added
              </span>
              <span className="inline-flex items-center gap-1.5 font-semibold text-danger">
                <span
                  aria-hidden="true"
                  className="diff-overlay-removed inline-block h-2.5 w-3.5 shrink-0"
                />
                -{result.summary.removed} removed
              </span>
              {result.summary.inserted_pages > 0 && (
                <span className="text-muted">
                  {result.summary.inserted_pages} inserted page
                  {result.summary.inserted_pages === 1 ? '' : 's'}
                </span>
              )}
              {result.summary.deleted_pages > 0 && (
                <span className="text-muted">
                  {result.summary.deleted_pages} deleted page
                  {result.summary.deleted_pages === 1 ? '' : 's'}
                </span>
              )}
              <span className="font-mono text-[10px] text-muted">{windowLabel}</span>
            </div>

            <div className="ml-auto flex items-center gap-1.5">
              {mode === 'text' ? (
                <>
                  <button
                    type="button"
                    aria-label="Previous change"
                    title="Previous change"
                    onClick={() => void goChange(-1)}
                    disabled={loading || !hasPreviousChange}
                    className="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface-2/60 text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                  </button>
                  <span className="min-w-[84px] text-center font-mono text-xs tabular-nums text-foreground">
                    Page {pairs.length ? result.page_offset + activePair + 1 : 0} /{' '}
                    {result.total_pairs}
                  </span>
                  <button
                    type="button"
                    aria-label="Next change"
                    title="Next change"
                    onClick={() => void goChange(1)}
                    disabled={loading || !hasNextChange}
                    className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent text-accent-foreground transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    aria-label="Previous page"
                    title="Previous page"
                    onClick={() => void goPage(-1)}
                    disabled={loading || (result.page_offset <= 0 && activePair <= 0)}
                    className="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface-2/60 text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                  </button>
                  <span className="min-w-[84px] text-center font-mono text-xs tabular-nums text-foreground">
                    Page {pairs.length ? result.page_offset + activePair + 1 : 0} /{' '}
                    {result.total_pairs}
                  </span>
                  <button
                    type="button"
                    aria-label="Next page"
                    title="Next page"
                    onClick={() => void goPage(1)}
                    disabled={loading || (!result.has_more && activePair >= pairs.length - 1)}
                    className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent text-accent-foreground transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </>
              )}
            </div>
          </div>

          {loading && (
            <div className="shrink-0 rounded-xl border border-card-border bg-surface px-4 shadow-sm">
              <ProgressBar message="Loading page window…" onCancel={handleCancelCompare} />
            </div>
          )}

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <div className="flex gap-1 rounded-xl border border-border bg-surface p-1">
              <button
                type="button"
                aria-pressed={mode === 'text'}
                onClick={() => setMode('text')}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold ${
                  mode === 'text' ? 'bg-surface-2 text-foreground' : 'text-muted hover:text-foreground'
                }`}
              >
                <TextSearch className="h-3.5 w-3.5" />
                Text Diff
              </button>
              <button
                type="button"
                aria-pressed={mode === 'visual'}
                onClick={() => setMode('visual')}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold ${
                  mode === 'visual' ? 'bg-surface-2 text-foreground' : 'text-muted hover:text-foreground'
                }`}
              >
                <ScanEye className="h-3.5 w-3.5" />
                Visual Diff
              </button>
              <button
                type="button"
                aria-pressed={mode === 'slider'}
                onClick={() => setMode('slider')}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs font-semibold ${
                  mode === 'slider' ? 'bg-surface-2 text-foreground' : 'text-muted hover:text-foreground'
                }`}
              >
                <MoveHorizontal className="h-3.5 w-3.5" />
                Slider
              </button>
            </div>

            {mode === 'text' && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-label="Zoom out"
                  onClick={() => setZoom((value) => Math.max(0.5, Number((value - 0.1).toFixed(2))))}
                  className="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface text-sm font-semibold"
                >
                  −
                </button>
                <span className="inline-flex h-8 min-w-12 items-center justify-center rounded-lg border border-border bg-surface px-2 font-mono text-xs">
                  {Math.round(zoom * 100)}%
                </span>
                <button
                  type="button"
                  aria-label="Zoom in"
                  onClick={() => setZoom((value) => Math.min(1.5, Number((value + 0.1).toFixed(2))))}
                  className="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface text-sm font-semibold"
                >
                  +
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={handleSwapFiles}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 text-[11px] font-semibold text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
            >
              <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
              Swap files
            </button>

            <span className="font-mono text-[10px] tabular-nums text-muted">
              {active?.page_a != null ? `p${active.page_a + 1}` : '—'} vs{' '}
              {active?.page_b != null ? `p${active.page_b + 1}` : '—'}
            </span>

            <div className="ml-auto flex flex-wrap items-center gap-2">
              <button
                ref={changesTriggerRef}
                type="button"
                aria-expanded={changesOpen}
                onClick={() => setChangesOpen((open) => !open)}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 text-[11px] font-semibold text-muted transition-colors hover:bg-surface-2 hover:text-foreground"
              >
                {changesOpen ? (
                  <PanelRightClose className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <PanelRightOpen className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                Changes ({allChanges.length})
              </button>

              <div ref={exportMenuRef} className="relative">
                <button
                  type="button"
                  aria-haspopup="menu"
                  aria-expanded={exportMenuOpen}
                  onClick={() => setExportMenuOpen((open) => !open)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 text-[11px] font-semibold text-foreground transition-colors hover:bg-surface-2"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  Export summary
                  <ChevronDown className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
                </button>
                {exportMenuOpen && (
                  <div
                    role="menu"
                    aria-label="Export summary format"
                    className="absolute right-0 z-30 mt-1.5 w-44 rounded-lg border border-card-border bg-surface py-1 shadow-lg"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => handleExportSummary('markdown')}
                      className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-surface-2"
                    >
                      <span>Markdown</span>
                      <span className="font-mono text-[10px] text-muted">.md</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => handleExportSummary('json')}
                      className="flex w-full items-center justify-between px-3 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-surface-2"
                    >
                      <span>JSON</span>
                      <span className="font-mono text-[10px] text-muted">.json</span>
                    </button>
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={requestReset}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border px-2.5 text-[11px] font-semibold text-muted hover:bg-surface-2 hover:text-foreground"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                Start over
              </button>
            </div>
          </div>

          {recommendedVisual && mode === 'visual' && (
            <AlertBanner tone="warning" className="shrink-0">
              Scanned PDF detected — switched to Visual Diff.
            </AlertBanner>
          )}

          {jobNotice && (
            <AlertBanner tone="warning" className="shrink-0">
              {jobNotice}
            </AlertBanner>
          )}

          <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 lg:flex-row">
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              {mode === 'text' ? (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <div className="mb-2 hidden shrink-0 grid-cols-2 gap-2 text-[11px] font-semibold sm:grid">
                <span className="truncate text-muted">Original · {fileA?.name}</span>
                <span className="truncate text-muted">Modified · {fileB?.name}</span>
              </div>
              <ScrollableRegion
                ref={scrollerRef}
                variant="custom"
                aria-label="Side-by-side text diff pages"
                className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto rounded-xl border border-card-border bg-surface-2/40 p-2"
              >
                <div className="flex flex-col gap-3">
                  {pairs.map((pair, index) => {
                    const unavailable = hasUnavailableTextCounts(
                      pair,
                      result.truncated,
                      recommendedVisual,
                    )
                    const pairLabel =
                      pair.page_a != null && pair.page_b != null
                        ? `Page pair ${index + 1}: Original page ${pair.page_a + 1} and Modified page ${pair.page_b + 1}`
                        : pair.page_a != null
                          ? `Page pair ${index + 1}: Original page ${pair.page_a + 1} only`
                          : pair.page_b != null
                            ? `Page pair ${index + 1}: Modified page ${pair.page_b + 1} only`
                            : `Page pair ${index + 1}`

                    return (
                      <ErrorBoundary
                        key={`${index}-${pair.page_a}-${pair.page_b}`}
                        resetKeys={[fileA, fileB, zoom]}
                        fallbackTitle="Preview could not render"
                        fallbackDescription="This page pair could not be previewed in your browser."
                        fallbackNote="Retry this pair, or switch to Visual Diff for server-rendered pages."
                        fallbackClassName="min-h-[220px]"
                      >
                        <article
                          data-pair-index={index}
                          className={`space-y-3 rounded-xl border bg-surface p-3 transition-shadow ${
                            index === activePair
                              ? 'border-accent ring-1 ring-ring'
                              : 'border-border'
                          }`}
                        >
                          <PreviewTriggerButton
                            aria-label={pairLabel}
                            aria-pressed={index === activePair}
                            onClick={() => setActivePair(index)}
                            className="flex w-full flex-wrap items-center justify-between gap-2 rounded-lg border-b border-border/60 pb-2 text-xs transition-colors hover:bg-surface-2/50"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={`inline-flex items-center rounded border px-2 py-0.5 text-[11px] font-semibold ${pairStatusBadgeClass(
                                  pair.status,
                                )}`}
                              >
                                {pairStatusLabel(pair.status)}
                              </span>
                              <span className="font-medium tabular-nums text-foreground">
                                {pairPageLabel(pair)}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {pair.status === 'inserted' ? (
                                <span className="font-medium text-success">
                                  Page added in Modified PDF
                                </span>
                              ) : pair.status === 'deleted' ? (
                                <span className="font-medium text-danger">
                                  Page removed from Original PDF
                                </span>
                              ) : unavailable ? (
                                <span className="text-muted">
                                  {result.truncated
                                    ? 'Text diff counts unavailable (truncated)'
                                    : 'Text diff counts unavailable'}
                                </span>
                              ) : (
                                <>
                                  <span className="rounded bg-danger-subtle px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-danger">
                                    {pair.diffs_a.length} removed
                                  </span>
                                  <span className="rounded bg-success-subtle px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-success">
                                    {pair.diffs_b.length} added
                                  </span>
                                </>
                              )}
                            </div>
                          </PreviewTriggerButton>
                          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-2">
                            <div className="min-w-0 space-y-1.5">
                              <p className="truncate font-mono text-[11px] font-semibold text-muted sm:hidden">
                                Original{fileA?.name ? ` · ${fileA.name}` : ''}
                              </p>
                              <div className="min-w-0 overflow-x-auto">
                                {pair.page_a != null ? (
                                  documentA.doc ? (
                                    <PdfPageCanvas
                                      doc={documentA.doc}
                                      pageIndex={pair.page_a}
                                      scale={zoom}
                                      mode="idle"
                                      overlayData={
                                        activeOverlayA?.pageIndex === pair.page_a
                                          ? activeOverlayA.data
                                          : baseOverlaysA.get(pair.page_a)
                                      }
                                      renderPageOverlay={renderComparePageOverlay}
                                    />
                                  ) : documentA.error ? (
                                    <div
                                      data-testid="text-diff-preview-error-a"
                                      className="mb-4 flex min-h-[220px] flex-col items-center justify-center gap-3 rounded-md border border-danger/30 bg-danger-subtle/40 px-4 py-6 text-center"
                                    >
                                      <p className="text-xs font-semibold text-danger">
                                        Original PDF preview unavailable
                                      </p>
                                      <p className="max-w-xs text-xs text-muted">
                                        {documentA.error}
                                      </p>
                                      <div className="flex flex-wrap items-center justify-center gap-2">
                                        <button
                                          type="button"
                                          onClick={() => setDocAReloadKey((count) => count + 1)}
                                          className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-xs font-semibold text-foreground transition-colors hover:bg-surface-2"
                                        >
                                          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                                          Retry preview
                                        </button>
                                        {fileA && !documentA.isEncrypted && (
                                          <button
                                            type="button"
                                            onClick={() =>
                                              setPreviewRepairCardKey((current) =>
                                                current === `${index}:a` ? null : `${index}:a`,
                                              )
                                            }
                                            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent-hover"
                                          >
                                            <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
                                            Repair Original PDF
                                          </button>
                                        )}
                                      </div>
                                      {fileA &&
                                        !documentA.isEncrypted &&
                                        previewRepairCardKey === `${index}:a` && (
                                          <InlinePdfRepairCard
                                            file={fileA}
                                            route="/compare"
                                            actionVerb="comparing"
                                            fileLabel={`Original PDF · ${fileA.name}`}
                                            chooseAnotherLabel="Remove file"
                                            compact
                                            onRepaired={chooseFileA}
                                            onChooseAnotherFile={requestClearFileA}
                                            className="mt-1 max-w-sm"
                                          />
                                        )}
                                    </div>
                                  ) : (
                                    <div className="mb-4 flex min-h-[220px] items-center justify-center rounded-md border border-dashed border-border bg-surface px-4 py-8 text-center text-xs text-muted">
                                      Loading original PDF…
                                    </div>
                                  )
                                ) : (
                                  <div className="mb-4 flex h-full min-h-[220px] items-center justify-center rounded-md border border-dashed border-border bg-surface px-4 py-8 text-center text-xs text-muted">
                                    Page exists only in the Modified PDF
                                  </div>
                                )}
                              </div>
                            </div>
                            <div className="min-w-0 space-y-1.5">
                              <p className="truncate font-mono text-[11px] font-semibold text-muted sm:hidden">
                                Modified{fileB?.name ? ` · ${fileB.name}` : ''}
                              </p>
                              <div className="min-w-0 overflow-x-auto">
                                {pair.page_b != null ? (
                                  documentB.doc ? (
                                    <PdfPageCanvas
                                      doc={documentB.doc}
                                      pageIndex={pair.page_b}
                                      scale={zoom}
                                      mode="idle"
                                      overlayData={
                                        activeOverlayB?.pageIndex === pair.page_b
                                          ? activeOverlayB.data
                                          : baseOverlaysB.get(pair.page_b)
                                      }
                                      renderPageOverlay={renderComparePageOverlay}
                                    />
                                  ) : documentB.error ? (
                                    <div
                                      data-testid="text-diff-preview-error-b"
                                      className="mb-4 flex min-h-[220px] flex-col items-center justify-center gap-3 rounded-md border border-danger/30 bg-danger-subtle/40 px-4 py-6 text-center"
                                    >
                                      <p className="text-xs font-semibold text-danger">
                                        Modified PDF preview unavailable
                                      </p>
                                      <p className="max-w-xs text-xs text-muted">
                                        {documentB.error}
                                      </p>
                                      <div className="flex flex-wrap items-center justify-center gap-2">
                                        <button
                                          type="button"
                                          onClick={() => setDocBReloadKey((count) => count + 1)}
                                          className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface px-3 text-xs font-semibold text-foreground transition-colors hover:bg-surface-2"
                                        >
                                          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                                          Retry preview
                                        </button>
                                        {fileB && !documentB.isEncrypted && (
                                          <button
                                            type="button"
                                            onClick={() =>
                                              setPreviewRepairCardKey((current) =>
                                                current === `${index}:b` ? null : `${index}:b`,
                                              )
                                            }
                                            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent-hover"
                                          >
                                            <Wrench className="h-3.5 w-3.5" aria-hidden="true" />
                                            Repair Modified PDF
                                          </button>
                                        )}
                                      </div>
                                      {fileB &&
                                        !documentB.isEncrypted &&
                                        previewRepairCardKey === `${index}:b` && (
                                          <InlinePdfRepairCard
                                            file={fileB}
                                            route="/compare"
                                            actionVerb="comparing"
                                            fileLabel={`Modified PDF · ${fileB.name}`}
                                            chooseAnotherLabel="Remove file"
                                            compact
                                            onRepaired={chooseFileB}
                                            onChooseAnotherFile={requestClearFileB}
                                            className="mt-1 max-w-sm"
                                          />
                                        )}
                                    </div>
                                  ) : (
                                    <div className="mb-4 flex min-h-[220px] items-center justify-center rounded-md border border-dashed border-border bg-surface px-4 py-8 text-center text-xs text-muted">
                                      Loading modified PDF…
                                    </div>
                                  )
                                ) : (
                                  <div className="mb-4 flex h-full min-h-[220px] items-center justify-center rounded-md border border-dashed border-border bg-surface px-4 py-8 text-center text-xs text-muted">
                                    Page exists only in the Original PDF
                                  </div>
                                )}
                              </div>
                            </div>
                          </div>
                        </article>
                      </ErrorBoundary>
                    )
                  })}
                </div>
              </ScrollableRegion>
              {documentA.error && (
                <p className="mt-2 shrink-0 text-xs text-danger">
                  Original PDF: {documentA.error}
                </p>
              )}
              {documentB.error && (
                <p className="mt-2 shrink-0 text-xs text-danger">
                  Modified PDF: {documentB.error}
                </p>
              )}
            </div>
          ) : mode === 'visual' ? (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col rounded-xl border border-card-border bg-surface p-3 shadow-sm">
              {active == null || active.page_a == null || active.page_b == null ? (
                <div className="flex flex-col items-center gap-3 px-4 py-12 text-center">
                  <p className="text-sm font-semibold">Visual Diff needs a page on both sides</p>
                  <p className="max-w-md text-xs text-muted">
                    This aligned pair exists in only one document. Text Diff shows which side
                    the page belongs to.
                  </p>
                  <button
                    type="button"
                    onClick={goComparable}
                    className="inline-flex h-9 items-center rounded-lg bg-accent px-3 text-xs font-semibold text-accent-foreground"
                  >
                    Next comparable page
                  </button>
                </div>
              ) : visualLoading ? (
                <div className="flex min-h-[240px] items-center justify-center gap-2 text-xs text-muted">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Comparing page {active.page_a + 1} visually…
                </div>
              ) : visualError ? (
                <div className="flex flex-col items-center gap-4 px-4 py-10 text-center">
                  <div className="space-y-1.5">
                    <p className="text-sm font-semibold text-danger">Visual diff failed</p>
                    <p className="max-w-md text-xs text-muted">{visualError.message}</p>
                  </div>
                  {(hasVisualSlotARecovery || hasVisualSlotBRecovery) && (
                    <div className="grid w-full max-w-2xl grid-cols-1 gap-3 sm:grid-cols-2">
                      {fileA && showVisualUnlockA && (
                        <InlinePdfUnlockCard
                          file={fileA}
                          route="/compare"
                          actionVerb="comparing"
                          fileLabel={`Original PDF · ${fileA.name}`}
                          chooseAnotherLabel="Remove file"
                          compact
                          onUnlocked={chooseFileA}
                          onChooseAnotherFile={requestClearFileA}
                          className={
                            hasVisualSlotBRecovery ? '' : 'sm:col-span-2 sm:mx-auto sm:max-w-[440px]'
                          }
                        />
                      )}
                      {fileA && showVisualRepairA && (
                        <InlinePdfRepairCard
                          file={fileA}
                          route="/compare"
                          actionVerb="comparing"
                          fileLabel={`Original PDF · ${fileA.name}`}
                          chooseAnotherLabel="Remove file"
                          compact
                          onRepaired={chooseFileA}
                          onChooseAnotherFile={requestClearFileA}
                          className={
                            hasVisualSlotBRecovery ? '' : 'sm:col-span-2 sm:mx-auto sm:max-w-[440px]'
                          }
                        />
                      )}
                      {fileB && showVisualUnlockB && (
                        <InlinePdfUnlockCard
                          file={fileB}
                          route="/compare"
                          actionVerb="comparing"
                          fileLabel={`Modified PDF · ${fileB.name}`}
                          chooseAnotherLabel="Remove file"
                          compact
                          onUnlocked={chooseFileB}
                          onChooseAnotherFile={requestClearFileB}
                          className={
                            hasVisualSlotARecovery ? '' : 'sm:col-span-2 sm:mx-auto sm:max-w-[440px]'
                          }
                        />
                      )}
                      {fileB && showVisualRepairB && (
                        <InlinePdfRepairCard
                          file={fileB}
                          route="/compare"
                          actionVerb="comparing"
                          fileLabel={`Modified PDF · ${fileB.name}`}
                          chooseAnotherLabel="Remove file"
                          compact
                          onRepaired={chooseFileB}
                          onChooseAnotherFile={requestClearFileB}
                          className={
                            hasVisualSlotARecovery ? '' : 'sm:col-span-2 sm:mx-auto sm:max-w-[440px]'
                          }
                        />
                      )}
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setVisualError(null)
                      setVisualRetryCount((count) => count + 1)
                    }}
                    className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent-hover cursor-pointer"
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    Retry
                  </button>
                </div>
              ) : visual ? (() => {
                const description = visualDiffDescription(
                  active,
                  visual.percent,
                  result.truncated,
                  recommendedVisual,
                )
                return (
                  <figure className="flex min-h-0 flex-1 flex-col">
                    <div className="mb-2 flex shrink-0 flex-wrap items-center justify-between gap-2 text-[11px]">
                      <span className="text-muted">
                        Original p{active.page_a + 1} vs Modified p{active.page_b + 1}
                      </span>
                      <div className="flex items-center gap-2">
                        <span className="rounded-full bg-accent-subtle px-2 py-0.5 font-mono text-[10px] font-semibold text-accent-text">
                          {visual.percent.toFixed(2)}% changed
                        </span>
                        <button
                          type="button"
                          onClick={handleDownloadVisualPng}
                          className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 text-[11px] font-semibold text-foreground transition-colors hover:bg-surface-2"
                        >
                          <Download className="h-3.5 w-3.5" aria-hidden="true" />
                          Download PNG
                        </button>
                      </div>
                    </div>
                    <ScrollableRegion
                      variant="custom"
                      aria-label={`Visual diff of page ${active.page_a + 1} and page ${active.page_b + 1}`}
                      className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-white"
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={visual.url}
                        alt={description.alt}
                        className="mx-auto block max-w-full"
                      />
                    </ScrollableRegion>
                    <figcaption className="mt-2 text-xs text-muted">
                      {description.caption}
                    </figcaption>
                  </figure>
                )
              })() : null}
            </div>
          ) : (
            <div className="min-h-0 min-w-0 flex-1 overflow-y-auto rounded-xl border border-card-border bg-surface p-3 shadow-sm">
              {fileA && fileB && active ? (
                <ErrorBoundary
                  resetKeys={[fileA, fileB, activePair, mode]}
                  fallbackTitle="Slider preview could not render"
                  fallbackDescription="This page comparison could not render in your browser."
                  fallbackNote="You can retry the preview or switch to Visual Diff for server-rendered pages."
                >
                  <PdfBeforeAfter
                    beforeFile={fileA}
                    afterBlob={fileB}
                    beforeLabel="Original"
                    afterLabel="Modified"
                    beforeDescription={sliderSideDescription(
                      active,
                      'before',
                      result.truncated,
                      recommendedVisual,
                    )}
                    afterDescription={sliderSideDescription(
                      active,
                      'after',
                      result.truncated,
                      recommendedVisual,
                    )}
                    ariaLabel="Original and modified page comparison"
                    pageA={active.page_a}
                    pageB={active.page_b}
                  />
                </ErrorBoundary>
              ) : (
                <p className="px-4 py-10 text-center text-xs text-muted">
                  Choose a page pair to compare.
                </p>
              )}
            </div>
          )}
            </div>

            {isDesktop ? (
              changesOpen && (
                <CompareChangesSidebar
                  allChanges={allChanges}
                  activeChangeId={activeChange?.id ?? null}
                  onSelectChange={handleSelectChange}
                  onClose={handleCloseChanges}
                />
              )
            ) : (
              <MobileSettingsSheet
                open={changesOpen}
                onClose={handleCloseChanges}
                title={`Changes (${allChanges.length})`}
                returnFocusRef={changesTriggerRef}
              >
                <CompareChangesSidebar
                  allChanges={allChanges}
                  activeChangeId={activeChange?.id ?? null}
                  onSelectChange={handleSelectChange}
                  onClose={handleCloseChanges}
                  embedded
                />
              </MobileSettingsSheet>
            )}
          </div>
        </div>
      )}
      <ConfirmDialog {...dirtyDialogProps} />
    </ToolPageLayout>
  )
}
