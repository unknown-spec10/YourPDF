'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronLeft, ChevronRight, Plus, Scissors, X, ZoomIn } from 'lucide-react'
import ZoomDialog from '@/components/tool/ZoomDialog'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { outputFileName } from '@/lib/filenames'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import PdfPagePreview from '@/components/pdf/PdfPagePreview'
import { usePdfPageCount } from '@/components/pdf/usePdfDocument'
import { PREVIEW_TILE_LIMIT, ScrollableRegion } from '@/components/tool/PreviewPane'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { formatPages, pluralize } from '@/lib/format'
import { MAX_SPLIT_RANGES, TARGET_KB_MAX, TARGET_KB_MIN } from '@/lib/limits'
import { parsePageSpec } from '@/lib/pageRanges'
import {
  buildFixedChunks,
  createRangeId,
  formatPagesToSpec,
  mergeAdjacentRanges,
  parseMaxSizeKb,
  sliceGroupedPagesWindow,
  splitRangeAtPage,
  validateCustomRanges,
  type SizeUnit,
  type SplitRangeItem,
} from '@/lib/splitUtils'

type SplitTab = 'ranges' | 'pages' | 'size'
type RangeSubMode = 'custom' | 'fixed'

type SplitArgs =
  | { file: File; mode: 'custom'; pages_spec: string }
  | { file: File; mode: 'all' }
  | { file: File; mode: 'ranges'; ranges_json: string; merge_ranges: boolean }
  | { file: File; mode: 'fixed'; fixed_interval: number }
  | { file: File; mode: 'size'; max_size_kb: number }

const splitSubmitter = (args: SplitArgs) => {
  switch (args.mode) {
    case 'custom':
      return submitJob(
        '/api/v1/split',
        buildSingleFileFormData(args.file, { mode: 'custom', pages_spec: args.pages_spec }),
      )
    case 'all':
      return submitJob('/api/v1/split', buildSingleFileFormData(args.file, { mode: 'all' }))
    case 'ranges':
      return submitJob(
        '/api/v1/split',
        buildSingleFileFormData(args.file, {
          mode: 'ranges',
          ranges_json: args.ranges_json,
          merge_ranges: args.merge_ranges,
        }),
      )
    case 'fixed':
      return submitJob(
        '/api/v1/split',
        buildSingleFileFormData(args.file, {
          mode: 'fixed',
          fixed_interval: args.fixed_interval,
        }),
      )
    case 'size':
      return submitJob(
        '/api/v1/split',
        buildSingleFileFormData(args.file, {
          mode: 'size',
          max_size_kb: args.max_size_kb,
        }),
      )
  }
}

const FIXED_PRESETS = [1, 2, 5, 10] as const

const SIZE_PRESETS: ReadonlyArray<{ label: string; value: string; unit: SizeUnit; kb: number }> = [
  { label: '500 KB', value: '500', unit: 'KB', kb: 500 },
  { label: '1 MB', value: '1', unit: 'MB', kb: 1024 },
  { label: '2 MB', value: '2', unit: 'MB', kb: 2048 },
  { label: '5 MB', value: '5', unit: 'MB', kb: 5120 },
  { label: '10 MB', value: '10', unit: 'MB', kb: 10240 },
]

const GROUP_DOT_CLASSES = ['bg-accent', 'bg-success', 'bg-warning'] as const

function formatRangeSpan(from: number, to: number): string {
  return from === to ? `Page ${from}` : `Pages ${from}–${to}`
}

export default function SplitPage() {
  const [file, setFile] = useState<File | null>(null)
  const [activeTab, setActiveTab] = useState<SplitTab>('ranges')
  const [rangeSubMode, setRangeSubMode] = useState<RangeSubMode>('custom')

  // Ranges -> Custom
  const [customRangesOverride, setCustomRangesOverride] = useState<{
    file: File | null
    ranges: SplitRangeItem[]
  } | null>(null)
  const [mergeRanges, setMergeRanges] = useState(false)

  // Ranges -> Fixed
  const [fixedInterval, setFixedInterval] = useState('2')

  // Pages tab
  const [pagesSpec, setPagesSpec] = useState('')
  const [mergeSelectedPages, setMergeSelectedPages] = useState(true)

  // Size tab
  const [sizeValue, setSizeValue] = useState('2')
  const [sizeUnit, setSizeUnit] = useState<SizeUnit>('MB')

  // Shared preview & modal state
  const fileUrl = useObjectUrl(file)
  const {
    pageCount: numPages,
    loading: hookPageCountLoading,
    isEncrypted,
  } = usePdfPageCount(fileUrl, file)
  const pageCountLoading = Boolean(file) && (!fileUrl || hookPageCountLoading)
  // An override captured before the page count resolved seeds its initial range with the
  // placeholder `to: '1'`. Once the count lands, that untouched placeholder re-seeds to the
  // full range (the pre-unification behavior) instead of silently submitting page 1 only;
  // any real edit made before the count arrived is not placeholder-shaped and is kept.
  const resolveCustomRanges = (
    override: { file: File | null; ranges: SplitRangeItem[] } | null,
  ): SplitRangeItem[] => {
    if (override && override.file === file) {
      const ranges = override.ranges
      const onlyInitialPlaceholder =
        ranges.length === 1 &&
        ranges[0].id === 'range-initial' &&
        ranges[0].from === '1' &&
        ranges[0].to === '1'
      if (onlyInitialPlaceholder && numPages && numPages > 1) {
        return [{ id: 'range-initial', from: '1', to: String(numPages) }]
      }
      return ranges
    }
    return [{ id: 'range-initial', from: '1', to: String(numPages ?? 1) }]
  }
  const customRanges = useMemo<SplitRangeItem[]>(
    () => resolveCustomRanges(customRangesOverride),
    // resolveCustomRanges reads customRangesOverride/file/numPages from the render scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [customRangesOverride, file, numPages],
  )
  const setCustomRanges = (
    updater: SplitRangeItem[] | ((prev: SplitRangeItem[]) => SplitRangeItem[]),
  ) => {
    setCustomRangesOverride((prev) => {
      const base = resolveCustomRanges(prev)
      const next = typeof updater === 'function' ? updater(base) : updater
      return { file, ranges: next }
    })
  }
  const [windowIndex, setWindowIndex] = useState(0)
  const [zoomPage, setZoomPage] = useState<number | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const previewPaneRef = useRef<HTMLDivElement | null>(null)

  const job = useFileJob<SplitArgs>(splitSubmitter)
  const { isDone, submit, reset, downloadUrl, fileName, resultBlob } = job

  // Clear stale submit errors when the user changes tabs or inputs.
  useEffect(() => {
    setFormError(null)
  }, [activeTab, rangeSubMode, customRanges, mergeRanges, fixedInterval, pagesSpec, mergeSelectedPages, sizeValue, sizeUnit])

  // Derived validations for each mode
  const customValidation = useMemo(
    () => validateCustomRanges(customRanges, numPages),
    [customRanges, numPages],
  )

  const fixedValidation = useMemo(
    () => buildFixedChunks(numPages, fixedInterval),
    [numPages, fixedInterval],
  )

  const customPreviewGroups = useMemo(() => {
    if (numPages === null) return []
    return customValidation.valid
      ? customValidation.parsed
      : [
          {
            id: 'fallback',
            from: 1,
            to: numPages,
            pages: Array.from({ length: numPages }, (_, i) => i + 1),
          },
        ]
  }, [customValidation.valid, customValidation.parsed, numPages])

  const fixedPreviewChunks = useMemo(() => {
    if (numPages === null) return []
    return fixedValidation.valid
      ? fixedValidation.chunks
      : [
          {
            index: 1,
            from: 1,
            to: numPages,
            pages: Array.from({ length: numPages }, (_, i) => i + 1),
          },
        ]
  }, [fixedValidation.valid, fixedValidation.chunks, numPages])

  const customWindow = useMemo(
    () => sliceGroupedPagesWindow(customPreviewGroups, windowIndex, PREVIEW_TILE_LIMIT),
    [customPreviewGroups, windowIndex],
  )

  const fixedWindow = useMemo(
    () => sliceGroupedPagesWindow(fixedPreviewChunks, windowIndex, PREVIEW_TILE_LIMIT),
    [fixedPreviewChunks, windowIndex],
  )

  const flatTotalItems = numPages ?? 0
  const flatTotalWindows = Math.max(1, Math.ceil(flatTotalItems / PREVIEW_TILE_LIMIT))
  const flatSafeWindow = Math.max(0, Math.min(windowIndex, flatTotalWindows - 1))
  const flatWindowStart = flatTotalItems > 0 ? flatSafeWindow * PREVIEW_TILE_LIMIT + 1 : 0
  const flatWindowEnd =
    flatTotalItems > 0 ? Math.min(flatTotalItems, flatWindowStart + PREVIEW_TILE_LIMIT - 1) : 0

  const activeSafeWindow =
    activeTab === 'ranges'
      ? rangeSubMode === 'custom'
        ? customWindow.safeWindow
        : fixedWindow.safeWindow
      : flatSafeWindow

  // Reset preview scroll position when switching tabs, range sub-modes, or preview windows.
  useEffect(() => {
    if (previewPaneRef.current) {
      previewPaneRef.current.scrollTop = 0
    }
  }, [activeTab, rangeSubMode, activeSafeWindow])

  const parsedPagesSpec = useMemo(() => {
    if (!pagesSpec.trim()) {
      return { pages: [] as number[], valid: false, error: null as string | null }
    }
    return parsePageSpec(pagesSpec, numPages ?? undefined)
  }, [pagesSpec, numPages])

  const selectedPageSet = useMemo(() => new Set(parsedPagesSpec.pages), [parsedPagesSpec.pages])

  const sizeValidation = useMemo(() => parseMaxSizeKb(sizeValue, sizeUnit), [sizeValue, sizeUnit])

  // Active validation error (live)
  const activeValidationError = useMemo(() => {
    if (activeTab === 'ranges') {
      return rangeSubMode === 'custom' ? customValidation.error : fixedValidation.error
    }
    if (activeTab === 'pages') {
      if (!pagesSpec.trim()) return null
      return parsedPagesSpec.error
    }
    return sizeValidation.error
  }, [
    activeTab,
    rangeSubMode,
    customValidation.error,
    fixedValidation.error,
    pagesSpec,
    parsedPagesSpec.error,
    sizeValidation.error,
  ])

  // Expected output file count (for labels & metadata)
  const expectedOutputCount = useMemo(() => {
    if (activeTab === 'ranges') {
      if (rangeSubMode === 'custom') {
        if (!customValidation.valid) return 0
        return mergeRanges ? 1 : customValidation.parsed.length
      }
      if (!fixedValidation.valid) return 0
      return fixedValidation.chunks.length
    }
    if (activeTab === 'pages') {
      if (!parsedPagesSpec.valid || parsedPagesSpec.pages.length === 0) return 0
      return mergeSelectedPages ? 1 : parsedPagesSpec.pages.length
    }
    return null
  }, [
    activeTab,
    rangeSubMode,
    customValidation.valid,
    customValidation.parsed.length,
    mergeRanges,
    fixedValidation.valid,
    fixedValidation.chunks.length,
    parsedPagesSpec.valid,
    parsedPagesSpec.pages.length,
    mergeSelectedPages,
  ])

  const submitDisabled = useMemo(() => {
    if (isEncrypted) return true
    if (activeTab === 'ranges') {
      return rangeSubMode === 'custom' ? !customValidation.valid : !fixedValidation.valid
    }
    if (activeTab === 'pages') {
      return !pagesSpec.trim() || !parsedPagesSpec.valid
    }
    return !sizeValidation.valid
  }, [
    isEncrypted,
    activeTab,
    rangeSubMode,
    customValidation.valid,
    fixedValidation.valid,
    pagesSpec,
    parsedPagesSpec.valid,
    sizeValidation.valid,
  ])

  const submitLabel = useMemo(() => {
    if (activeTab === 'ranges') {
      if (expectedOutputCount && expectedOutputCount > 0) {
        return `Split PDF (${pluralize(expectedOutputCount, 'file')})`
      }
      return 'Split PDF'
    }
    if (activeTab === 'pages') {
      if (parsedPagesSpec.valid && parsedPagesSpec.pages.length > 0) {
        if (mergeSelectedPages) {
          return `Extract ${formatPages(parsedPagesSpec.pages.length)}`
        }
        return `Extract (${pluralize(parsedPagesSpec.pages.length, 'file')})`
      }
      return 'Extract pages'
    }
    if (sizeValidation.valid && sizeValidation.kb !== null) {
      const display = sizeUnit === 'MB' ? `${sizeValue.trim()} MB` : `${sizeValidation.kb} KB`
      return `Split by size (≤ ${display})`
    }
    return 'Split by size'
  }, [
    activeTab,
    expectedOutputCount,
    parsedPagesSpec.valid,
    parsedPagesSpec.pages.length,
    mergeSelectedPages,
    sizeValidation.valid,
    sizeValidation.kb,
    sizeUnit,
    sizeValue,
  ])

  const fileMeta = useMemo(() => {
    if (isEncrypted) return 'Password-protected'
    const pagesLabel =
      numPages !== null ? formatPages(numPages) : pageCountLoading ? 'reading…' : 'page count unavailable'
    if (activeTab === 'ranges' && expectedOutputCount && expectedOutputCount > 0) {
      return `${pagesLabel} · ${pluralize(expectedOutputCount, 'output file')}`
    }
    if (activeTab === 'pages' && selectedPageSet.size > 0) {
      return `${pagesLabel} · ${selectedPageSet.size} selected`
    }
    if (activeTab === 'size' && sizeValidation.valid && sizeValidation.kb !== null) {
      const display = sizeUnit === 'MB' ? `${sizeValue.trim()} MB` : `${sizeValidation.kb} KB`
      return `${pagesLabel} · ≤ ${display}/file`
    }
    return pagesLabel
  }, [
    isEncrypted,
    numPages,
    pageCountLoading,
    activeTab,
    expectedOutputCount,
    selectedPageSet.size,
    sizeValidation.valid,
    sizeValidation.kb,
    sizeUnit,
    sizeValue,
  ])

  const previewAside = useMemo(() => {
    if (numPages === null) return undefined
    if (activeTab === 'ranges') {
      if (rangeSubMode === 'custom' && customValidation.valid) {
        const filesCount = mergeRanges ? 1 : customValidation.parsed.length
        return `${pluralize(filesCount, 'PDF')} · ${formatPages(customValidation.totalOutputPages)}`
      }
      if (rangeSubMode === 'fixed' && fixedValidation.valid) {
        return `${pluralize(fixedValidation.chunks.length, 'PDF')} · ${formatPages(numPages)}`
      }
      return formatPages(numPages)
    }
    if (activeTab === 'pages') {
      return selectedPageSet.size > 0
        ? `${formatPages(selectedPageSet.size)} selected`
        : `${formatPages(numPages)} total`
    }
    if (sizeValidation.valid && sizeValidation.kb !== null) {
      const display = sizeUnit === 'MB' ? `${sizeValue.trim()} MB` : `${sizeValidation.kb} KB`
      return `${formatPages(numPages)} · ≤ ${display}/file`
    }
    return formatPages(numPages)
  }, [
    numPages,
    activeTab,
    rangeSubMode,
    customValidation.valid,
    customValidation.parsed.length,
    customValidation.totalOutputPages,
    mergeRanges,
    fixedValidation.valid,
    fixedValidation.chunks.length,
    selectedPageSet.size,
    sizeValidation.valid,
    sizeValidation.kb,
    sizeUnit,
    sizeValue,
  ])

  // Range list mutations
  const handleAddRange = () => {
    if (customRanges.length >= MAX_SPLIT_RANGES) return
    const last = customRanges[customRanges.length - 1]
    const lastTo = last ? Number(last.to) : 0
    const maxPage = numPages ?? Math.max(1, lastTo || 1)
    const nextFrom = Number.isInteger(lastTo) && lastTo >= 1 && lastTo < maxPage ? lastTo + 1 : 1
    setCustomRanges((prev) => [
      ...prev,
      { id: createRangeId(), from: String(nextFrom), to: String(maxPage) },
    ])
  }

  const handleRemoveRange = (id: string) => {
    setCustomRanges((prev) => (prev.length <= 1 ? prev : prev.filter((item) => item.id !== id)))
  }

  const handleRangeFieldChange = (id: string, field: 'from' | 'to', value: string) => {
    setCustomRanges((prev) =>
      prev.map((item) => (item.id === id ? { ...item, [field]: value } : item)),
    )
  }

  const handleSplitAtPage = (rangeIndex: number, afterPage: number) => {
    setCustomRanges((prev) => splitRangeAtPage(prev, rangeIndex, afterPage))
  }

  const handleMergeCut = (leftIndex: number) => {
    setCustomRanges((prev) => mergeAdjacentRanges(prev, leftIndex))
  }

  // Pages tab thumbnail click toggle
  const handleTogglePage = (pageNum: number) => {
    const next = new Set(selectedPageSet)
    if (next.has(pageNum)) {
      next.delete(pageNum)
    } else {
      next.add(pageNum)
    }
    setPagesSpec(formatPagesToSpec(next))
  }

  const handleSelectAllPages = () => {
    if (numPages === null) {
      setPagesSpec('all')
      return
    }
    setPagesSpec(numPages === 1 ? '1' : `1-${numPages}`)
  }

  const handleSelectOddPages = () => {
    if (numPages === null || numPages < 1) return
    const oddPages: number[] = []
    for (let p = 1; p <= numPages; p += 2) {
      oddPages.push(p)
    }
    setPagesSpec(formatPagesToSpec(oddPages))
  }

  const handleSelectEvenPages = () => {
    if (numPages === null || numPages < 2) return
    const evenPages: number[] = []
    for (let p = 2; p <= numPages; p += 2) {
      evenPages.push(p)
    }
    setPagesSpec(formatPagesToSpec(evenPages))
  }

  const handleInvertPages = () => {
    if (numPages === null || numPages < 1) return
    const invertedPages: number[] = []
    for (let p = 1; p <= numPages; p += 1) {
      if (!selectedPageSet.has(p)) {
        invertedPages.push(p)
      }
    }
    setPagesSpec(formatPagesToSpec(invertedPages))
  }

  const handleClearPages = () => {
    setPagesSpec('')
  }

  const handleFileAccepted = (nextFile: File) => {
    setFile(nextFile)
    setFormError(null)
    setPagesSpec('')
    setWindowIndex(0)
    setZoomPage(null)
  }

  const handleReset = () => {
    setFile(null)
    reset()
    setWindowIndex(0)
    setCustomRangesOverride(null)
    setMergeRanges(false)
    setFixedInterval('2')
    setPagesSpec('')
    setMergeSelectedPages(true)
    setSizeValue('2')
    setSizeUnit('MB')
    setZoomPage(null)
    setFormError(null)
  }

  const handleSubmit = async () => {
    setFormError(null)
    if (!file) return

    if (activeTab === 'ranges') {
      if (rangeSubMode === 'custom') {
        if (!customValidation.valid) {
          setFormError(customValidation.error ?? 'Check your page ranges before splitting.')
          return
        }
        const payload = customValidation.parsed.map((r) => ({ from: r.from, to: r.to }))
        await submit({
          file,
          mode: 'ranges',
          ranges_json: JSON.stringify(payload),
          merge_ranges: mergeRanges,
        })
        return
      }

      if (!fixedValidation.valid) {
        setFormError(fixedValidation.error ?? 'Enter a valid fixed page interval.')
        return
      }
      await submit({
        file,
        mode: 'fixed',
        fixed_interval: fixedValidation.interval,
      })
      return
    }

    if (activeTab === 'pages') {
      const trimmed = pagesSpec.trim()
      if (!trimmed) {
        setFormError('Select at least one page or enter a range like 1-3, 5, 8-.')
        return
      }
      if (!parsedPagesSpec.valid) {
        setFormError(parsedPagesSpec.error ?? 'Enter a valid page selection.')
        return
      }
      if (mergeSelectedPages) {
        await submit({ file, mode: 'custom', pages_spec: trimmed })
        return
      }
      if (trimmed.toLowerCase() === 'all') {
        await submit({ file, mode: 'all' })
        return
      }
      const perPageRanges = parsedPagesSpec.pages.map((p) => ({ from: p, to: p }))
      await submit({
        file,
        mode: 'ranges',
        ranges_json: JSON.stringify(perPageRanges),
        merge_ranges: false,
      })
      return
    }

    // Size tab
    if (!sizeValidation.valid || sizeValidation.kb === null) {
      setFormError(
        sizeValidation.error ??
          `Maximum file size must be between ${TARGET_KB_MIN} KB and ${TARGET_KB_MAX / 1024} MB.`,
      )
      return
    }
    await submit({
      file,
      mode: 'size',
      max_size_kb: sizeValidation.kb,
    })
  }

  const isSinglePdfResult = Boolean(
    isDone &&
      downloadUrl &&
      ((fileName ?? '').toLowerCase().endsWith('.pdf') ||
        resultBlob?.type === 'application/pdf'),
  )

  // Preview tile rendering helpers (strictly capped at PREVIEW_TILE_LIMIT mounted viewers)
  const renderThumbnailTile = (options: {
    key: string
    pageNum: number
    selected?: boolean
    interactive?: boolean
    onTileClick?: () => void
    onSplitAfter?: () => void
    splitAfterLabel?: string
  }) => {
    const { key, pageNum, selected, interactive, onTileClick, onSplitAfter, splitAfterLabel } =
      options

    return (
      <div
        key={key}
        onClick={interactive ? onTileClick : undefined}
        role={interactive ? 'button' : undefined}
        tabIndex={interactive ? 0 : undefined}
        aria-pressed={interactive ? Boolean(selected) : undefined}
        onKeyDown={
          interactive
            ? (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  onTileClick?.()
                }
              }
            : undefined
        }
        className={`group relative rounded-lg border p-2 flex flex-col transition-colors min-w-0 ${
          interactive ? 'cursor-pointer' : ''
        } ${
          selected
            ? 'border-accent bg-accent/10'
            : interactive
              ? 'border-border bg-background/70 opacity-75 hover:opacity-100 hover:border-accent/50'
              : 'border-border bg-background hover:border-accent/40'
        }`}
      >
        {/* Top-left selection badge (Pages mode) */}
        {interactive && (
          <span
            aria-hidden="true"
            className={`absolute top-2.5 left-2.5 z-10 flex h-5 w-5 items-center justify-center rounded-md border text-[10px] transition-colors ${
              selected
                ? 'border-accent bg-accent text-accent-foreground'
                : 'border-border bg-surface/90 text-transparent'
            }`}
          >
            <Check className="h-3 w-3" />
          </span>
        )}

        {/* Dedicated top-right zoom button (never triggers tile click / selection) */}
        <button
          type="button"
          aria-label={`Zoom Page ${pageNum}`}
          onClick={(e) => {
            e.stopPropagation()
            setZoomPage(pageNum)
          }}
          className="absolute top-2 right-2 z-10 flex h-9 w-9 items-center justify-center rounded-lg bg-surface/95 border border-border text-muted opacity-90 group-hover:opacity-100 hover:text-foreground hover:border-accent/60 transition-all cursor-pointer"
        >
          <ZoomIn className="h-4 w-4" aria-hidden="true" />
        </button>

        {/* Page thumbnail */}
        <div className="relative aspect-[3/4] w-full rounded border border-card-border bg-surface overflow-hidden mb-1.5">
          {fileUrl ? (
            <PdfPagePreview source={fileUrl} page={pageNum} title={`Page ${pageNum}`} />
          ) : (
            <div className="w-full h-full flex items-center justify-center text-[10px] text-muted">
              Page {pageNum}
            </div>
          )}
        </div>

        {/* Footer row: page label + optional inline scissor split button */}
        <div className="flex items-center justify-between gap-1.5 px-0.5">
          <span className="text-[11px] font-mono tabular-nums text-foreground/90 truncate">
            Page {pageNum}
          </span>
          {onSplitAfter && (
            <button
              type="button"
              aria-label={splitAfterLabel ?? `Split between page ${pageNum} and page ${pageNum + 1}`}
              title={`Split after page ${pageNum}`}
              onClick={(e) => {
                e.stopPropagation()
                onSplitAfter()
              }}
              className="inline-flex min-h-9 min-w-9 items-center justify-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium text-muted hover:text-accent-text hover:bg-accent/10 border border-border/70 sm:border-transparent hover:border-accent/40 transition-colors cursor-pointer shrink-0"
            >
              <Scissors className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Split</span>
            </button>
          )}
        </div>
      </div>
    )
  }

  const renderPaginationBar = (
    windowStart: number,
    windowEnd: number,
    totalItems: number,
    safeWindow: number,
    totalWindows: number,
    firstVisiblePage?: number,
    lastVisiblePage?: number,
  ) => {
    if (totalWindows <= 1) return null
    // Grouped windows can start past page 1 (e.g. a single 20–40 range): ordinal
    // offsets would mislabel tiles, so show actual page numbers there.
    const grouped = firstVisiblePage !== undefined && lastVisiblePage !== undefined
    const label =
      grouped && (firstVisiblePage !== windowStart || lastVisiblePage !== windowEnd)
        ? `Pages ${firstVisiblePage}–${lastVisiblePage} of ${totalItems} selected`
        : `Pages ${windowStart}–${windowEnd} of ${totalItems}`
    return (
      <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2 text-xs">
        <span className="font-mono tabular-nums text-muted">{label}</span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setWindowIndex(Math.max(0, safeWindow - 1))}
            disabled={safeWindow === 0}
            aria-label="Previous pages"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-border bg-surface text-foreground hover:bg-surface-2 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors"
          >
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Prev</span>
          </button>
          <button
            type="button"
            onClick={() => setWindowIndex(Math.min(totalWindows - 1, safeWindow + 1))}
            disabled={safeWindow >= totalWindows - 1}
            aria-label="Next pages"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-border bg-surface text-foreground hover:bg-surface-2 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors"
          >
            <span>Next</span>
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
    )
  }

  // Render preview body according to active tab
  const renderPreviewContent = () => {
    if (pageCountLoading) {
      return (
        <div className="h-full min-h-[260px] flex items-center justify-center text-xs text-muted">
          Reading document…
        </div>
      )
    }
    if (numPages === null) {
      return (
        <div className="h-full min-h-[260px] flex flex-col items-center justify-center text-center text-xs text-muted p-6">
          <Scissors className="h-7 w-7 text-muted/40 mb-2" />
          <span className="max-w-[30ch]">
            Page thumbnails are unavailable for this file, but you can still configure and submit
            your split settings.
          </span>
        </div>
      )
    }

    // 1. Ranges -> Custom ranges (grouped sections with scissor cut dividers)
    if (activeTab === 'ranges' && rangeSubMode === 'custom') {
      return (
        <div className="flex flex-col gap-3">
          {renderPaginationBar(
            customWindow.windowStart,
            customWindow.windowEnd,
            customWindow.totalItems,
            customWindow.safeWindow,
            customWindow.totalWindows,
            customWindow.firstVisiblePage,
            customWindow.lastVisiblePage,
          )}
          {customWindow.groups.map((slice) => {
            const { group, groupIndex, visiblePages, showsGroupEnd } = slice
            const nextGroup = customPreviewGroups[groupIndex + 1]
            const isContiguousWithNext =
              customValidation.valid &&
              showsGroupEnd &&
              Boolean(nextGroup) &&
              group.to + 1 === nextGroup.from
            const dotClass = GROUP_DOT_CLASSES[groupIndex % GROUP_DOT_CLASSES.length]

            return (
              <div key={group.id} className="flex flex-col gap-3">
                <div className="rounded-lg bg-surface-2/50 border border-border p-3">
                  <div className="flex items-center justify-between gap-2 mb-2.5">
                    <span className="inline-flex items-center gap-2 text-xs font-semibold text-foreground">
                      <span className={`h-2 w-2 rounded-full ${dotClass}`} aria-hidden="true" />
                      <span>
                        Range {groupIndex + 1} · {formatRangeSpan(group.from, group.to)}
                      </span>
                    </span>
                    <span className="text-[11px] font-mono tabular-nums text-muted">
                      {formatPages(group.pages.length)}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    {visiblePages.map((pageNum) =>
                      renderThumbnailTile({
                        key: `${group.id}-p-${pageNum}`,
                        pageNum,
                        onSplitAfter:
                          customValidation.valid &&
                          pageNum < group.to &&
                          customRanges.length < MAX_SPLIT_RANGES
                            ? () => handleSplitAtPage(groupIndex, pageNum)
                            : undefined,
                        splitAfterLabel: `Split between page ${pageNum} and page ${pageNum + 1}`,
                      }),
                    )}
                  </div>
                </div>

                {/* Clickable scissor cut divider between contiguous ranges */}
                {isContiguousWithNext && nextGroup && (
                  <div className="relative flex items-center justify-center py-1">
                    <div className="w-full border-t border-dashed border-accent/50" />
                    <button
                      type="button"
                      onClick={() => handleMergeCut(groupIndex)}
                      aria-label={`Remove split cut between page ${group.to} and page ${nextGroup.from}`}
                      title={`Click to merge Range ${groupIndex + 1} and Range ${groupIndex + 2}`}
                      className="absolute inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-surface border border-accent/60 text-[11px] font-semibold text-accent hover:bg-accent hover:text-accent-foreground transition-colors shadow-sm cursor-pointer"
                    >
                      <Scissors className="h-3 w-3" />
                      <span>Cut</span>
                    </button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )
    }

    // 2. Ranges -> Fixed ranges
    if (activeTab === 'ranges' && rangeSubMode === 'fixed') {
      return (
        <div className="flex flex-col gap-3">
          {renderPaginationBar(
            fixedWindow.windowStart,
            fixedWindow.windowEnd,
            fixedWindow.totalItems,
            fixedWindow.safeWindow,
            fixedWindow.totalWindows,
            fixedWindow.firstVisiblePage,
            fixedWindow.lastVisiblePage,
          )}
          {fixedWindow.groups.map((slice) => {
            const { group: chunk, groupIndex, visiblePages, hasNextVisibleAdjacent } = slice
            const dotClass = GROUP_DOT_CLASSES[groupIndex % GROUP_DOT_CLASSES.length]

            return (
              <div key={chunk.index} className="flex flex-col gap-3">
                <div className="rounded-lg bg-surface-2/50 border border-border p-3">
                  <div className="flex items-center justify-between gap-2 mb-2.5">
                    <span className="inline-flex items-center gap-2 text-xs font-semibold text-foreground">
                      <span className={`h-2 w-2 rounded-full ${dotClass}`} aria-hidden="true" />
                      <span>
                        Part {chunk.index} · {formatRangeSpan(chunk.from, chunk.to)}
                      </span>
                    </span>
                    <span className="text-[11px] font-mono tabular-nums text-muted">
                      {formatPages(chunk.pages.length)}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    {visiblePages.map((pageNum) =>
                      renderThumbnailTile({
                        key: `fixed-${chunk.index}-p-${pageNum}`,
                        pageNum,
                      }),
                    )}
                  </div>
                </div>

                {hasNextVisibleAdjacent && (
                  <div className="relative flex items-center justify-center py-0.5" aria-hidden="true">
                    <div className="w-full border-t border-dashed border-accent/40" />
                    <span className="absolute inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-surface border border-border text-[10px] font-medium text-muted">
                      <Scissors className="h-2.5 w-2.5 text-accent" />
                      <span>Split</span>
                    </span>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )
    }

    // 3. Pages tab (clickable source thumbnails synced with pagesSpec)
    if (activeTab === 'pages') {
      const visiblePages = Array.from(
        { length: flatWindowEnd - flatWindowStart + 1 },
        (_, i) => flatWindowStart + i,
      )

      return (
        <div className="flex flex-col gap-3">
          {renderPaginationBar(
            flatWindowStart,
            flatWindowEnd,
            flatTotalItems,
            flatSafeWindow,
            flatTotalWindows,
          )}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {visiblePages.map((pageNum) =>
              renderThumbnailTile({
                key: `select-p-${pageNum}`,
                pageNum,
                interactive: true,
                selected: selectedPageSet.has(pageNum),
                onTileClick: () => handleTogglePage(pageNum),
              }),
            )}
          </div>
        </div>
      )
    }

    // 4. Size tab (source thumbnails + size-packing summary)
    const visiblePages = Array.from(
      { length: flatWindowEnd - flatWindowStart + 1 },
      (_, i) => flatWindowStart + i,
    )
    const sizeLabel =
      sizeValidation.valid && sizeValidation.kb !== null
        ? sizeUnit === 'MB'
          ? `${sizeValue.trim()} MB`
          : `${sizeValidation.kb} KB`
        : 'your target size'

    return (
      <div className="flex flex-col gap-3">
        <div className="rounded-lg border border-border bg-surface-2/60 px-3 py-2.5 text-xs text-muted">
          Pages will be packed in order into PDFs of at most{' '}
          <span className="font-mono font-semibold text-foreground">{sizeLabel}</span> each. Exact
          split points are computed on the server from each page&apos;s serialized size.
        </div>
        {renderPaginationBar(
          flatWindowStart,
          flatWindowEnd,
          flatTotalItems,
          flatSafeWindow,
          flatTotalWindows,
        )}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          {visiblePages.map((pageNum) =>
            renderThumbnailTile({
              key: `size-p-${pageNum}`,
              pageNum,
            }),
          )}
        </div>
      </div>
    )
  }

  const hasUnsavedChanges =
    customRanges.length > 1 ||
    (numPages !== null &&
      customRanges.length === 1 &&
      (customRanges[0].from !== '1' || customRanges[0].to !== String(numPages))) ||
    mergeRanges ||
    pagesSpec.trim().length > 0 ||
    fixedInterval !== '2' ||
    sizeValue !== '2' ||
    sizeUnit !== 'MB'

  return (
    <>
      <ToolShell
        icon={<Scissors className="h-5 w-5" />}
        title="Split PDF"
        subtitle="Extract page ranges, split by fixed intervals, or cap output file size."
        file={file}
        onFileAccepted={handleFileAccepted}
        onReset={handleReset}
        onRetry={reset}
        hasUnsavedChanges={hasUnsavedChanges}
        fileMeta={fileMeta}
        job={job}
        validationError={formError ?? activeValidationError}
        onSubmit={handleSubmit}
        submitDisabled={submitDisabled}
        submitHint={isEncrypted ? 'Unlock this PDF first before splitting.' : undefined}
        submitLabel={submitLabel}
        dropzoneHint="Thumbnails load immediately after upload. Split by custom ranges, fixed chunks, page clicks, or max file size."
        busyMessage="Splitting PDF..."
        doneTitle="PDF split done"
        doneBody="Your files are ready. Download or preview them below."
        downloadLabel={isSinglePdfResult ? 'Download PDF' : 'Download ZIP'}
        enablePdfPreview={isSinglePdfResult}
        previewFileName={fileName ?? outputFileName('split', file?.name)}
        mobileLayout="canvas-first"
        mobileSettingsLabel="Split settings"
        mobileQuickBar={
          <div
            data-testid="split-mobile-quick-bar"
            className="flex flex-wrap items-center justify-between gap-2 py-0.5"
          >
            <div
              role="tablist"
              aria-label="Split mode"
              className="flex flex-wrap items-center gap-1.5"
            >
              {(
                [
                  { id: 'ranges', label: 'Ranges' },
                  { id: 'pages', label: 'Pages' },
                  { id: 'size', label: 'Size' },
                ] as const
              ).map((tab) => {
                const isActive = activeTab === tab.id
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => {
                      setActiveTab(tab.id)
                      setWindowIndex(0)
                    }}
                    className={`inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border px-3 py-1 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      isActive
                        ? 'border-accent bg-accent/15 text-accent-text'
                        : 'border-border bg-surface text-muted hover:border-accent/50 hover:text-foreground'
                    }`}
                  >
                    {tab.label}
                  </button>
                )
              })}
            </div>
            <span
              data-testid="split-mobile-summary"
              className="font-mono text-xs tabular-nums text-muted"
            >
              {activeTab === 'ranges'
                ? rangeSubMode === 'custom'
                  ? pluralize(customRanges.length, 'range')
                  : `Every ${fixedInterval.trim() || '—'} pg`
                : activeTab === 'pages'
                  ? `${pluralize(selectedPageSet.size, 'page')} selected`
                  : `Max ${sizeValue.trim() || '—'} ${sizeUnit}`}
            </span>
          </div>
        }
        errorTitle="Split failed"
        settings={
          <div className="flex flex-col gap-4">
            {/* Top 3-tab segmented control: Ranges | Pages | Size */}
            <div
              role="tablist"
              aria-label="Split mode"
              className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-background border border-border"
            >
              {(
                [
                  { id: 'ranges', label: 'Ranges' },
                  { id: 'pages', label: 'Pages' },
                  { id: 'size', label: 'Size' },
                ] as const
              ).map((tab) => {
                const isActive = activeTab === tab.id
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    onClick={() => {
                      setActiveTab(tab.id)
                      setWindowIndex(0)
                    }}
                    className={`py-1.5 px-2 rounded-md text-xs cursor-pointer ${
                      isActive
                        ? 'bg-accent text-accent-foreground font-semibold shadow-sm'
                        : 'text-muted hover:text-foreground font-medium'
                    }`}
                  >
                    {tab.label}
                  </button>
                )
              })}
            </div>

            {/* RANGES TAB */}
            {activeTab === 'ranges' && (
              <div className="flex flex-col gap-3.5">
                {/* Sub-toggle: Custom ranges | Fixed ranges */}
                <div role="group" aria-label="Range type" className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    aria-pressed={rangeSubMode === 'custom'}
                    onClick={() => {
                      setRangeSubMode('custom')
                      setWindowIndex(0)
                    }}
                    className={`py-2 px-3 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                      rangeSubMode === 'custom'
                        ? 'bg-accent/10 border-accent text-foreground'
                        : 'bg-background border-border text-muted hover:text-foreground hover:border-accent/40'
                    }`}
                  >
                    Custom ranges
                  </button>
                  <button
                    type="button"
                    aria-pressed={rangeSubMode === 'fixed'}
                    onClick={() => {
                      setRangeSubMode('fixed')
                      setWindowIndex(0)
                    }}
                    className={`py-2 px-3 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                      rangeSubMode === 'fixed'
                        ? 'bg-accent/10 border-accent text-foreground'
                        : 'bg-background border-border text-muted hover:text-foreground hover:border-accent/40'
                    }`}
                  >
                    Fixed ranges
                  </button>
                </div>

                {rangeSubMode === 'custom' ? (
                  <>
                    <div className="flex flex-col gap-2.5">
                      {customRanges.map((range, index) => {
                        const dotClass = GROUP_DOT_CLASSES[index % GROUP_DOT_CLASSES.length]
                        return (
                          <div
                            key={range.id}
                            className="rounded-lg bg-background border border-border p-3"
                          >
                            <div className="flex items-center justify-between mb-2">
                              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                                <span
                                  className={`h-2 w-2 rounded-full ${dotClass}`}
                                  aria-hidden="true"
                                />
                                <span>Range {index + 1}</span>
                              </span>
                              <button
                                type="button"
                                aria-label={`Remove Range ${index + 1}`}
                                disabled={customRanges.length <= 1}
                                onClick={() => handleRemoveRange(range.id)}
                                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-danger-subtle hover:text-danger disabled:opacity-30 disabled:cursor-not-allowed transition-colors cursor-pointer"
                              >
                                <X className="h-4 w-4" aria-hidden="true" />
                              </button>
                            </div>
                            <div className="grid grid-cols-2 gap-2.5">
                              <div>
                                <label
                                  htmlFor={`range-${index + 1}-from`}
                                  className="block text-[11px] text-muted mb-1"
                                >
                                  From
                                </label>
                                <input
                                  id={`range-${index + 1}-from`}
                                  type="number"
                                  min={1}
                                  max={numPages ?? undefined}
                                  value={range.from}
                                  onChange={(e) =>
                                    handleRangeFieldChange(range.id, 'from', e.target.value)
                                  }
                                  className="w-full h-9 rounded-md bg-surface border border-input-border text-xs font-mono tabular-nums text-foreground px-2.5 focus:outline-none focus:border-accent transition-colors"
                                />
                              </div>
                              <div>
                                <label
                                  htmlFor={`range-${index + 1}-to`}
                                  className="block text-[11px] text-muted mb-1"
                                >
                                  To
                                </label>
                                <input
                                  id={`range-${index + 1}-to`}
                                  type="number"
                                  min={1}
                                  max={numPages ?? undefined}
                                  value={range.to}
                                  onChange={(e) =>
                                    handleRangeFieldChange(range.id, 'to', e.target.value)
                                  }
                                  className="w-full h-9 rounded-md bg-surface border border-input-border text-xs font-mono tabular-nums text-foreground px-2.5 focus:outline-none focus:border-accent transition-colors"
                                />
                              </div>
                            </div>
                          </div>
                        )
                      })}
                    </div>

                    <button
                      type="button"
                      onClick={handleAddRange}
                      disabled={customRanges.length >= MAX_SPLIT_RANGES}
                      className="w-full py-2 px-3 rounded-lg text-xs font-semibold text-foreground bg-surface-2 hover:bg-surface border border-border hover:border-accent/50 disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>Add range</span>
                    </button>

                    <div className="pt-3 border-t border-border">
                      <label className="flex items-start gap-2.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={mergeRanges}
                          onChange={(e) => setMergeRanges(e.target.checked)}
                          className="mt-0.5 h-4 w-4 rounded border-border accent-accent cursor-pointer"
                        />
                        <span className="min-w-0">
                          <span className="block text-xs font-semibold text-foreground">
                            Merge all ranges into one PDF
                          </span>
                          <span className="block text-[11px] text-muted mt-0.5 leading-relaxed">
                            {mergeRanges
                              ? 'Combines all ranges in order into a single PDF file.'
                              : customRanges.length > 1
                                ? `Unchecked exports ${customRanges.length} PDFs in one .zip archive.`
                                : 'Single range exports one PDF. Add more ranges or click Split in the preview.'}
                          </span>
                        </span>
                      </label>
                    </div>
                  </>
                ) : (
                  <div className="flex flex-col gap-3 rounded-xl bg-background border border-border p-3">
                    <div className="flex flex-col gap-1.5">
                      <label htmlFor="fixed-interval" className="text-xs font-semibold text-foreground">
                        Split into ranges of (pages)
                      </label>
                      <input
                        id="fixed-interval"
                        type="number"
                        min={1}
                        max={numPages ?? undefined}
                        value={fixedInterval}
                        onChange={(e) => setFixedInterval(e.target.value)}
                        className="w-full h-10 px-3 rounded-lg border border-input-border bg-surface text-foreground text-sm font-mono tabular-nums focus:outline-none focus:border-accent transition-colors"
                      />
                    </div>
                    <div className="grid grid-cols-4 gap-1.5">
                      {FIXED_PRESETS.map((n) => (
                        <button
                          key={n}
                          type="button"
                          onClick={() => setFixedInterval(String(n))}
                          aria-pressed={fixedInterval === String(n)}
                          className={`py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                            fixedInterval === String(n)
                              ? 'bg-accent/10 border-accent text-accent-text'
                              : 'border-border text-muted hover:text-foreground hover:border-accent/50'
                          }`}
                        >
                          {n === 1 ? '1 pg' : `${n} pgs`}
                        </button>
                      ))}
                    </div>
                    <p className="text-xs text-muted leading-relaxed">
                      {fixedValidation.valid && numPages !== null
                        ? fixedValidation.chunks.length === 1
                          ? `Produces 1 PDF containing all ${formatPages(numPages)}.`
                          : `Produces ${pluralize(fixedValidation.chunks.length, 'PDF')} in one .zip archive (final file has ${formatPages(fixedValidation.chunks[fixedValidation.chunks.length - 1].pages.length)}).`
                        : 'Each output PDF contains up to N consecutive pages, keeping any remainder intact.'}
                    </p>
                  </div>
                )}
              </div>
            )}

            {/* PAGES TAB */}
            {activeTab === 'pages' && (
              <div className="flex flex-col gap-3.5">
                <div className="flex flex-col gap-2">
                  <span className="text-xs font-semibold text-foreground">Quick select</span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={handleSelectAllPages}
                      className="px-2.5 py-1 rounded-md text-xs font-semibold border border-border bg-background hover:border-accent/50 text-foreground transition-colors cursor-pointer"
                    >
                      Select all
                    </button>
                    <button
                      type="button"
                      onClick={handleSelectOddPages}
                      disabled={numPages === null || numPages < 1}
                      className="px-2.5 py-1 rounded-md text-xs font-semibold border border-border bg-background hover:border-accent/50 text-foreground disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer"
                    >
                      Odd
                    </button>
                    <button
                      type="button"
                      onClick={handleSelectEvenPages}
                      disabled={numPages === null || numPages < 2}
                      className="px-2.5 py-1 rounded-md text-xs font-semibold border border-border bg-background hover:border-accent/50 text-foreground disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer"
                    >
                      Even
                    </button>
                    <button
                      type="button"
                      onClick={handleInvertPages}
                      disabled={numPages === null || numPages < 1}
                      className="px-2.5 py-1 rounded-md text-xs font-semibold border border-border bg-background hover:border-accent/50 text-foreground disabled:opacity-40 disabled:cursor-not-allowed transition-colors cursor-pointer"
                    >
                      Invert
                    </button>
                    <button
                      type="button"
                      onClick={handleClearPages}
                      className="px-2.5 py-1 rounded-md text-xs font-medium text-muted hover:text-foreground hover:bg-surface-2 transition-colors cursor-pointer"
                    >
                      Clear
                    </button>
                  </div>
                </div>

                <div className="flex flex-col gap-1.5 min-w-0">
                  <label
                    htmlFor="split-pages-spec"
                    className="flex items-baseline justify-between gap-2 text-xs font-semibold text-foreground"
                  >
                    <span>Pages to extract</span>
                    <span className="text-[11px] text-muted font-normal">e.g. 1-3, 5, 8-</span>
                  </label>
                  <input
                    id="split-pages-spec"
                    type="text"
                    value={pagesSpec}
                    onChange={(e) => setPagesSpec(e.target.value)}
                    placeholder="e.g. 1-3, 5, 8-"
                    className="w-full h-10 px-3 rounded-lg border border-input-border bg-surface text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors text-sm font-mono"
                  />
                  <p className="text-xs text-muted leading-relaxed">
                    Click thumbnails to toggle pages, or type specs like{' '}
                    <span className="font-mono text-accent">1-3, 5</span> or open-ended{' '}
                    <span className="font-mono text-accent">3-</span>.
                  </p>
                </div>

                <div className="pt-3 border-t border-border">
                  <label className="flex items-start gap-2.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={mergeSelectedPages}
                      onChange={(e) => setMergeSelectedPages(e.target.checked)}
                      className="mt-0.5 h-4 w-4 rounded border-border accent-accent cursor-pointer"
                    />
                    <span className="min-w-0">
                      <span className="block text-xs font-semibold text-foreground">
                        Merge extracted pages into one PDF
                      </span>
                      <span className="block text-[11px] text-muted mt-0.5 leading-relaxed">
                        {mergeSelectedPages
                          ? 'Selected pages are combined into a single PDF.'
                          : 'Unchecked exports each selected page as its own PDF in a .zip archive.'}
                      </span>
                    </span>
                  </label>
                </div>
              </div>
            )}

            {/* SIZE TAB */}
            {activeTab === 'size' && (
              <div className="flex flex-col gap-3 rounded-xl bg-background border border-border p-3">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="split-max-size" className="text-xs font-semibold text-foreground">
                    Maximum size per file
                  </label>
                  <div
                    role="group"
                    aria-label="Size unit"
                    className="inline-flex rounded-md border border-border bg-surface p-0.5"
                  >
                    {(['KB', 'MB'] as const).map((unit) => (
                      <button
                        key={unit}
                        type="button"
                        aria-pressed={sizeUnit === unit}
                        onClick={() => setSizeUnit(unit)}
                        className={`px-2 py-0.5 rounded text-[11px] font-semibold transition-colors cursor-pointer ${
                          sizeUnit === unit
                            ? 'bg-accent text-accent-foreground'
                            : 'text-muted hover:text-foreground'
                        }`}
                      >
                        {unit}
                      </button>
                    ))}
                  </div>
                </div>

                <input
                  id="split-max-size"
                  type="number"
                  step={sizeUnit === 'MB' ? '0.5' : '10'}
                  min={sizeUnit === 'MB' ? 0.01 : TARGET_KB_MIN}
                  max={sizeUnit === 'MB' ? TARGET_KB_MAX / 1024 : TARGET_KB_MAX}
                  value={sizeValue}
                  onChange={(e) => setSizeValue(e.target.value)}
                  className="w-full h-10 px-3 rounded-lg border border-input-border bg-surface text-foreground text-sm font-mono tabular-nums focus:outline-none focus:border-accent transition-colors"
                />

                <div className="grid grid-cols-3 gap-1.5">
                  {SIZE_PRESETS.map((preset) => {
                    const isSelected = sizeValidation.kb === preset.kb
                    return (
                      <button
                        key={preset.label}
                        type="button"
                        aria-pressed={isSelected}
                        onClick={() => {
                          setSizeUnit(preset.unit)
                          setSizeValue(preset.value)
                        }}
                        className={`py-1.5 px-2 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                          isSelected
                            ? 'bg-accent/10 border-accent text-accent-text'
                            : 'border-border text-muted hover:text-foreground hover:border-accent/50'
                        }`}
                      >
                        {preset.label}
                      </button>
                    )
                  })}
                </div>

                <p className="text-xs text-muted leading-relaxed">
                  Accepts {TARGET_KB_MIN} KB to {TARGET_KB_MAX / 1024} MB. Sequential pages are
                  grouped to stay under the limit and returned in a{' '}
                  <span className="font-mono text-accent">.zip</span> archive.
                </p>
              </div>
            )}
          </div>
        }
        preview={{
          title: 'Result preview',
          aside: previewAside,
          children: (
            <ScrollableRegion ref={previewPaneRef} variant="pdf" aria-label="Split result preview">
              {renderPreviewContent()}
            </ScrollableRegion>
          ),
        }}
      />

      <ZoomDialog
        open={zoomPage !== null && Boolean(fileUrl)}
        onClose={() => setZoomPage(null)}
        title={`Page ${zoomPage} preview`}
        subtitle="Inspect layout and content in high resolution."
      >
        {fileUrl && (
          <PdfPagePreview
            source={fileUrl}
            page={zoomPage ?? 1}
            title={`Page ${zoomPage} Zoom Preview`}
          />
        )}
      </ZoomDialog>
    </>
  )
}
