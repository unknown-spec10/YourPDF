'use client'

import AppLink from '@/components/AppLink'
import { useEffect, useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, Proportions, Workflow } from 'lucide-react'
import PdfThumbnailCanvas from '@/components/pdf/PdfThumbnailCanvas'
import { usePdfDocument, usePdfPageCount } from '@/components/pdf/usePdfDocument'
import FormField from '@/components/tool/FormField'
import SegmentedControl from '@/components/tool/SegmentedControl'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { formatPages } from '@/lib/format'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { parsePageSpec } from '@/lib/pageRanges'
import {
  RESIZE_MAX_MARGIN_PT,
  RESIZE_ORIENTATION_OPTIONS,
  RESIZE_PAPER_PRESETS,
  RESIZE_SCALE_MODE_OPTIONS,
  RESIZE_UNIT_OPTIONS,
  detectPageSizeSummary,
  formatPageDimensions,
  resolveResizePageGeometry,
  validateCustomDimension,
  type ResizeOrientation,
  type ResizePaperSize,
  type ResizeScaleMode,
  type ResizeUnit,
} from '@/lib/resizeLayout'

type ResizeSubmitArgs = {
  file: File
  paper_size: ResizePaperSize
  width?: number
  height?: number
  unit: ResizeUnit
  orientation: ResizeOrientation
  scale_mode: ResizeScaleMode
  margin: number
  pages: string
}

const resizeSubmitter = ({
  file,
  paper_size,
  width,
  height,
  unit,
  orientation,
  scale_mode,
  margin,
  pages,
}: ResizeSubmitArgs) =>
  submitJob(
    '/api/v1/resize-pdf',
    buildSingleFileFormData(file, {
      paper_size,
      ...(paper_size === 'custom' && width !== undefined && height !== undefined
        ? { width, height }
        : {}),
      unit,
      orientation,
      scale_mode,
      margin,
      pages,
    }),
  )

function parseMarginPt(raw: string): { value: number; error: string | null } {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { value: 0, error: 'Margins is required.' }
  }
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num < 0 || num > RESIZE_MAX_MARGIN_PT) {
    return { value: 0, error: `Margins must be between 0 and ${RESIZE_MAX_MARGIN_PT} pt.` }
  }
  return { value: num, error: null }
}

const DEFAULT_PAGE_SIZE = { width: 595.276, height: 841.89 }
const MAX_SAMPLED_PAGES = 24

export default function ResizePdfPage() {
  const [file, setFile] = useState<File | null>(null)
  const [paperSize, setPaperSize] = useState<ResizePaperSize>('a4')
  const [customWidthInput, setCustomWidthInput] = useState('210')
  const [customHeightInput, setCustomHeightInput] = useState('297')
  const [unit, setUnit] = useState<ResizeUnit>('mm')
  const [orientation, setOrientation] = useState<ResizeOrientation>('portrait')
  const [scaleMode, setScaleMode] = useState<ResizeScaleMode>('fit')
  const [marginInput, setMarginInput] = useState('0')
  const [pagesInput, setPagesInput] = useState('all')
  const [currentPage, setCurrentPage] = useState(1)
  const [formError, setFormError] = useState<string | null>(null)
  const [pageSizes, setPageSizes] = useState<Record<number, { width: number; height: number }>>({})

  const fileUrl = useObjectUrl(file)
  const { doc } = usePdfDocument(fileUrl)
  const {
    pageCount,
    loading: pageCountLoading,
    error: pageCountError,
  } = usePdfPageCount(fileUrl, file)

  const job = useFileJob(resizeSubmitter)

  // Sample page sizes for mixed-size detection and live preview dimensions
  useEffect(() => {
    let cancelled = false
    if (!doc) return
    const limit = Math.min(doc.numPages, MAX_SAMPLED_PAGES)
    void Promise.all(
      Array.from({ length: limit }, (_, idx) =>
        doc
          .getPage(idx + 1)
          .then((page) => {
            const vp = page.getViewport({ scale: 1 })
            return [idx + 1, { width: vp.width, height: vp.height }] as const
          })
          .catch(() => null),
      ),
    ).then((entries) => {
      if (cancelled) return
      const next: Record<number, { width: number; height: number }> = {}
      for (const entry of entries) {
        if (entry && entry[1].width > 0 && entry[1].height > 0) {
          next[entry[0]] = entry[1]
        }
      }
      setPageSizes(next)
    })
    return () => {
      cancelled = true
    }
  }, [doc])

  const totalPages = pageCount ?? doc?.numPages ?? 1
  const clampedPage = Math.min(Math.max(1, currentPage), Math.max(1, totalPages))

  // Load current page dimensions on demand if beyond initial sample window
  useEffect(() => {
    let cancelled = false
    if (!doc || clampedPage < 1 || clampedPage > doc.numPages || pageSizes[clampedPage]) return
    void doc
      .getPage(clampedPage)
      .then((page) => {
        if (cancelled) return
        const vp = page.getViewport({ scale: 1 })
        if (vp.width > 0 && vp.height > 0) {
          setPageSizes((prev) => ({
            ...prev,
            [clampedPage]: { width: vp.width, height: vp.height },
          }))
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [doc, clampedPage, pageSizes])

  const parsedMargin = useMemo(() => parseMarginPt(marginInput), [marginInput])
  const parsedCustomWidth = useMemo(
    () =>
      paperSize === 'custom'
        ? validateCustomDimension(customWidthInput, unit, 'Width')
        : { value: null, error: null },
    [paperSize, customWidthInput, unit],
  )
  const parsedCustomHeight = useMemo(
    () =>
      paperSize === 'custom'
        ? validateCustomDimension(customHeightInput, unit, 'Height')
        : { value: null, error: null },
    [paperSize, customHeightInput, unit],
  )

  const pagesTrimmed = pagesInput.trim()
  const effectiveTotalPages = pageCount ?? (pageCountError ? null : undefined)
  const parsedPages = useMemo(
    () =>
      parsePageSpec(
        pagesTrimmed || 'all',
        effectiveTotalPages === undefined ? null : effectiveTotalPages,
        { allowOpenStart: false },
      ),
    [pagesTrimmed, effectiveTotalPages],
  )

  const selectedPageSet = useMemo(() => {
    if (!parsedPages.valid) return null
    if (parsedPages.pages.length > 0) return new Set(parsedPages.pages)
    return null // 'all'
  }, [parsedPages])

  const isCurrentPageSelected = selectedPageSet === null || selectedPageSet.has(clampedPage)
  const currentSourceSize = pageSizes[clampedPage] ?? DEFAULT_PAGE_SIZE

  const geometry = useMemo(
    () =>
      resolveResizePageGeometry({
        paperSize,
        customWidth: parsedCustomWidth.value,
        customHeight: parsedCustomHeight.value,
        unit,
        orientation,
        scaleMode,
        margin: parsedMargin.error ? 0 : parsedMargin.value,
        srcWidth: currentSourceSize.width,
        srcHeight: currentSourceSize.height,
      }),
    [
      paperSize,
      parsedCustomWidth.value,
      parsedCustomHeight.value,
      unit,
      orientation,
      scaleMode,
      parsedMargin.error,
      parsedMargin.value,
      currentSourceSize.width,
      currentSourceSize.height,
    ],
  )

  const customDimError = parsedCustomWidth.error || parsedCustomHeight.error
  const geometryError =
    !parsedMargin.error && !customDimError && !geometry.valid
      ? 'Margins leave no drawable area on the target page. Reduce margins or choose a larger paper size.'
      : null

  const pageCountPending = Boolean(file) && pageCount === null && !pageCountError

  const detectedSizeSummary = useMemo(
    () => detectPageSizeSummary(Object.values(pageSizes)),
    [pageSizes],
  )

  const targetPaperLabel =
    RESIZE_PAPER_PRESETS.find((preset) => preset.value === paperSize)?.label ?? paperSize.toUpperCase()
  const targetOrientLabel =
    orientation === 'auto'
      ? 'Auto'
      : orientation === 'landscape'
        ? 'Landscape'
        : 'Portrait'

  const fileMetaParts: string[] = []
  if (pageCount !== null) {
    fileMetaParts.push(formatPages(pageCount))
  }
  if (detectedSizeSummary) {
    fileMetaParts.push(detectedSizeSummary)
  }
  fileMetaParts.push(`Target: ${targetPaperLabel} ${targetOrientLabel}`)

  const handleReset = () => {
    setFile(null)
    setPageSizes({})
    setCurrentPage(1)
    setFormError(null)
    job.reset()
  }

  const handleSubmit = () => {
    if (!file) return
    if (customDimError) {
      setFormError(customDimError)
      return
    }
    if (parsedMargin.error) {
      setFormError(parsedMargin.error)
      return
    }
    if (geometryError) {
      setFormError(geometryError)
      return
    }
    if (!parsedPages.valid) {
      setFormError(parsedPages.error || 'Enter a valid page range or "all".')
      return
    }
    setFormError(null)
    void job.submit({
      file,
      paper_size: paperSize,
      width: paperSize === 'custom' ? (parsedCustomWidth.value ?? undefined) : undefined,
      height: paperSize === 'custom' ? (parsedCustomHeight.value ?? undefined) : undefined,
      unit,
      orientation,
      scale_mode: scaleMode,
      margin: parsedMargin.value,
      pages: pagesTrimmed || 'all',
    })
  }

  const hasUnsavedChanges =
    Boolean(file) &&
    !job.isDone &&
    (paperSize !== 'a4' ||
      orientation !== 'portrait' ||
      scaleMode !== 'fit' ||
      marginInput !== '0' ||
      unit !== 'mm' ||
      pagesTrimmed.toLowerCase() !== 'all')

  const sourceDimsText = formatPageDimensions(currentSourceSize.width, currentSourceSize.height, unit)
  const targetDimsText = geometry.valid
    ? formatPageDimensions(geometry.targetWidth, geometry.targetHeight, unit)
    : '—'

  const previewAspectW = isCurrentPageSelected && geometry.valid ? geometry.targetWidth : currentSourceSize.width
  const previewAspectH = isCurrentPageSelected && geometry.valid ? geometry.targetHeight : currentSourceSize.height
  const previewIsLandscape = previewAspectW > previewAspectH
  const activeMarginPt = isCurrentPageSelected && !parsedMargin.error ? parsedMargin.value : 0

  return (
    <ToolShell
      icon={<Proportions className="h-5 w-5" />}
      title="Resize PDF Pages"
      subtitle="Standardize mixed-size PDF pages to A4, Letter, Legal, or custom dimensions."
      file={file}
      onFileAccepted={(next) => {
        setFile(next)
        setPageSizes({})
        setCurrentPage(1)
        setFormError(null)
      }}
      supportsBatch
      batch={{
        endpoint: '/api/v1/resize-pdf',
        buildFormData: (forFile) =>
          buildSingleFileFormData(forFile, {
            paper_size: paperSize,
            ...(paperSize === 'custom' &&
            parsedCustomWidth.value !== null &&
            parsedCustomHeight.value !== null
              ? { width: parsedCustomWidth.value, height: parsedCustomHeight.value }
              : {}),
            unit,
            orientation,
            scale_mode: scaleMode,
            margin: parsedMargin.error ? 0 : parsedMargin.value,
            pages: pagesTrimmed || 'all',
          }),
        concurrency: LIGHT_BATCH_CONCURRENCY,
        operation: 'resized',
      }}
      onReset={handleReset}
      onRetry={job.reset}
      hasUnsavedChanges={hasUnsavedChanges}
      fileMeta={fileMetaParts.join(' · ')}
      job={job}
      validationError={formError || geometryError}
      onSubmit={handleSubmit}
      submitLabel="Resize PDF"
      submitDisabled={
        pageCountLoading ||
        pageCountPending ||
        Boolean(customDimError) ||
        Boolean(parsedMargin.error) ||
        Boolean(geometryError) ||
        !parsedPages.valid
      }
      dropzoneHint="Standardize mixed-size PDFs to A4, Letter, Legal, A3, A5, or custom dimensions with crisp vector text, margins, and selective page targeting."
      busyMessage="Resizing PDF pages..."
      doneTitle="Resized PDF Ready!"
      doneBody="Your resized PDF is ready with preserved vector text and graphics."
      downloadLabel="Download PDF"
      enablePdfPreview
      previewFileName={outputFileName('resized', file?.name)}
      enableResultCompare
      mobileLayout="canvas-first"
      mobileSettingsLabel="Page size settings"
      mobileQuickBar={
        <div
          data-testid="resize-pdf-mobile-quick-bar"
          className="flex flex-wrap items-center justify-between gap-2 py-0.5"
        >
          <div
            role="group"
            aria-label="Paper size presets"
            className="flex flex-wrap items-center gap-1.5"
          >
            {(
              [
                { value: 'a4', label: 'A4' },
                { value: 'letter', label: 'Letter' },
                { value: 'legal', label: 'Legal' },
                { value: 'custom', label: 'Custom' },
              ] as const
            ).map((preset) => {
              const isActive = paperSize === preset.value
              return (
                <button
                  key={preset.value}
                  type="button"
                  aria-pressed={isActive}
                  onClick={() => {
                    setPaperSize(preset.value)
                    setFormError(null)
                  }}
                  className={`inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border px-3 py-1 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    isActive
                      ? 'border-accent bg-accent/15 text-accent-text'
                      : 'border-border bg-surface text-muted hover:border-accent/50 hover:text-foreground'
                  }`}
                >
                  {preset.label}
                </button>
              )
            })}
          </div>
          <span
            data-testid="resize-pdf-mobile-dimensions"
            className="font-mono text-xs tabular-nums text-muted"
          >
            {targetDimsText}
          </span>
        </div>
      }
      errorTitle="Resize PDF Failed"
      settings={
        <div className="flex flex-col gap-3 min-w-0 pb-1">
          <div className="flex items-center justify-between border-b border-border pb-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted">
              01 — Page Size Settings
            </span>
            <span className="font-mono text-[11px] font-medium text-accent-text px-2 py-0.5 rounded-md bg-background border border-border">
              RESIZE
            </span>
          </div>

          {/* Paper size 2x3 preset tile grid */}
          <div className="flex flex-col gap-1.5 min-w-0">
            <span className="text-xs font-medium text-foreground">Paper size</span>
            <div
              role="group"
              aria-label="Paper size"
              className="grid grid-cols-2 gap-2"
            >
              {RESIZE_PAPER_PRESETS.map((preset) => {
                const active = paperSize === preset.value
                return (
                  <button
                    key={preset.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setPaperSize(preset.value)
                      setFormError(null)
                    }}
                    className={`flex flex-col items-start gap-0.5 px-3 py-2 rounded-lg border text-left transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      active
                        ? 'bg-surface border-2 border-accent text-foreground shadow-sm'
                        : 'bg-background border-border text-muted hover:text-foreground hover:border-accent-border'
                    }`}
                  >
                    <span className="text-xs font-medium text-foreground">{preset.label}</span>
                    <span className="font-mono text-[11px] tabular-nums text-muted">
                      {preset.subtitle}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Custom dimensions (shown when Custom tile is active) */}
          {paperSize === 'custom' && (
            <div className="grid grid-cols-2 gap-2.5 min-w-0">
              <FormField
                label={`Width (${unit})`}
                error={parsedCustomWidth.error ?? undefined}
                className="flex flex-col gap-1.5 min-w-0"
                labelClassName="text-xs font-medium text-foreground"
              >
                {(fieldProps) => (
                  <input
                    {...fieldProps}
                    type="number"
                    min={0}
                    step="any"
                    value={customWidthInput}
                    onChange={(e) => setCustomWidthInput(e.target.value)}
                    className="w-full rounded-lg border border-input-border bg-background px-3 py-2 font-mono text-xs tabular-nums text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  />
                )}
              </FormField>

              <FormField
                label={`Height (${unit})`}
                error={parsedCustomHeight.error ?? undefined}
                className="flex flex-col gap-1.5 min-w-0"
                labelClassName="text-xs font-medium text-foreground"
              >
                {(fieldProps) => (
                  <input
                    {...fieldProps}
                    type="number"
                    min={0}
                    step="any"
                    value={customHeightInput}
                    onChange={(e) => setCustomHeightInput(e.target.value)}
                    className="w-full rounded-lg border border-input-border bg-background px-3 py-2 font-mono text-xs tabular-nums text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                  />
                )}
              </FormField>
            </div>
          )}

          {/* Orientation 3-segment control */}
          <SegmentedControl
            label="Orientation"
            value={orientation}
            onChange={(val) => setOrientation(val as ResizeOrientation)}
            options={RESIZE_ORIENTATION_OPTIONS.map((opt) => ({
              value: opt.value,
              label: opt.label,
            }))}
            className="flex flex-col gap-1.5"
            labelClassName="text-xs font-medium text-foreground"
            groupClassName="grid grid-cols-3 gap-1 p-1 rounded-lg bg-background border border-border"
            optionClassName={(active) =>
              `py-1.5 px-2 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                active
                  ? 'bg-surface text-foreground border border-accent shadow-sm'
                  : 'text-muted hover:text-foreground border border-transparent'
              }`
            }
          />

          {/* Scaling mode 3-segment control */}
          <SegmentedControl
            label="Scaling mode"
            value={scaleMode}
            onChange={(val) => setScaleMode(val as ResizeScaleMode)}
            options={RESIZE_SCALE_MODE_OPTIONS.map((opt) => ({
              value: opt.value,
              label: opt.label,
            }))}
            className="flex flex-col gap-1.5"
            labelClassName="text-xs font-medium text-foreground"
            groupClassName="grid grid-cols-3 gap-1 p-1 rounded-lg bg-background border border-border"
            optionClassName={(active) =>
              `py-1.5 px-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                active
                  ? 'bg-surface text-foreground border border-accent shadow-sm'
                  : 'text-muted hover:text-foreground border border-transparent'
              }`
            }
          />

          {/* Margins & Units */}
          <div className="grid grid-cols-2 gap-2.5 min-w-0">
            <FormField
              label="Margins (pt)"
              error={parsedMargin.error ?? undefined}
              className="flex flex-col gap-1.5 min-w-0"
              labelClassName="text-xs font-medium text-foreground"
            >
              {(fieldProps) => (
                <input
                  {...fieldProps}
                  type="number"
                  min={0}
                  max={RESIZE_MAX_MARGIN_PT}
                  step={1}
                  value={marginInput}
                  onChange={(e) => setMarginInput(e.target.value)}
                  className="w-full rounded-lg border border-input-border bg-background px-3 py-2 font-mono text-xs tabular-nums text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                />
              )}
            </FormField>

            <FormField
              label="Units"
              className="flex flex-col gap-1.5 min-w-0"
              labelClassName="text-xs font-medium text-foreground"
            >
              {(fieldProps) => (
                <select
                  {...fieldProps}
                  value={unit}
                  onChange={(e) => setUnit(e.target.value as ResizeUnit)}
                  className="w-full h-[34px] rounded-lg border border-input-border bg-background px-2.5 font-mono text-xs font-medium text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer"
                >
                  {RESIZE_UNIT_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              )}
            </FormField>
          </div>

          {/* Pages range */}
          <FormField
            label="Pages"
            hint="Unselected pages keep original size."
            error={!parsedPages.valid ? (parsedPages.error ?? undefined) : undefined}
            className="flex flex-col gap-1 min-w-0"
            labelClassName="text-xs font-medium text-foreground"
          >
            {(fieldProps) => (
              <input
                {...fieldProps}
                type="text"
                value={pagesInput}
                onChange={(e) => {
                  setPagesInput(e.target.value)
                  setCurrentPage(1)
                }}
                placeholder="e.g. 2-5 or all"
                className="w-full rounded-lg border border-input-border bg-background px-3 py-2 font-mono text-xs text-foreground placeholder:text-muted/70 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              />
            )}
          </FormField>

          {/* Custom Workflows note */}
          <p className="flex items-center gap-1.5 text-xs text-muted pt-1">
            <Workflow className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>
              Also available as a step in{' '}
              <AppLink
                href="/workflows"
                className="text-foreground underline decoration-border hover:decoration-accent transition-colors"
              >
                Custom Workflows
              </AppLink>
              .
            </span>
          </p>
        </div>
      }
      preview={{
        title: 'Live Page Preview',
        aside: (
          <span
            data-testid="resize-preview-readout"
            className="font-mono text-xs text-muted tabular-nums"
          >
            Page {clampedPage} of {totalPages} ·{' '}
            {isCurrentPageSelected
              ? `${sourceDimsText} -> ${targetDimsText}`
              : `${sourceDimsText} (unchanged)`}
          </span>
        ),
        children: (
          <div className="flex flex-col gap-4">
            {/* Recessed inset canvas */}
            <div className="flex items-center justify-center rounded-xl border border-border bg-background p-4 sm:p-6 min-h-[380px]">
              <div
                data-testid="resize-page-canvas"
                className="relative w-full bg-white rounded-sm shadow-lg transition-all"
                style={{
                  maxWidth: previewIsLandscape ? '480px' : '320px',
                  aspectRatio: `${previewAspectW} / ${previewAspectH}`,
                }}
              >
                <div
                  data-testid="resize-drawable-box"
                  className={`absolute flex items-center justify-center overflow-hidden ${
                    activeMarginPt > 0 ? 'border border-dashed border-neutral-300' : ''
                  }`}
                  style={
                    isCurrentPageSelected && geometry.valid
                      ? {
                          left: `${geometry.marginPctX}%`,
                          right: `${geometry.marginPctX}%`,
                          top: `${geometry.marginPctY}%`,
                          bottom: `${geometry.marginPctY}%`,
                        }
                      : { inset: '0%' }
                  }
                >
                  <div
                    data-testid="resize-content-frame"
                    className="flex items-center justify-center shrink-0"
                    style={
                      isCurrentPageSelected && geometry.valid
                        ? {
                            width: `${geometry.contentWidthPct}%`,
                            height: `${geometry.contentHeightPct}%`,
                          }
                        : { width: '100%', height: '100%' }
                    }
                  >
                    <PdfThumbnailCanvas
                      doc={doc}
                      page={clampedPage}
                      title={`Page ${clampedPage}`}
                      eager
                    />
                  </div>
                  {activeMarginPt > 0 && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute bottom-1 right-1.5 rounded bg-white/85 px-1 font-mono text-[10px] tabular-nums text-neutral-500"
                    >
                      {activeMarginPt} pt margin
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Centered page stepper */}
            <div className="flex items-center justify-center gap-2">
              <button
                type="button"
                aria-label="Previous page"
                disabled={clampedPage <= 1}
                onClick={() => setCurrentPage((prev) => Math.max(1, prev - 1))}
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface text-foreground transition-colors hover:border-accent-border hover:bg-surface-2 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </button>
              <span
                data-testid="resize-page-pill"
                className="rounded-full border border-border bg-background px-3 py-1 font-mono text-xs font-medium tabular-nums text-foreground"
              >
                Page {clampedPage} of {totalPages}
              </span>
              <button
                type="button"
                aria-label="Next page"
                disabled={clampedPage >= totalPages}
                onClick={() => setCurrentPage((prev) => Math.min(totalPages, prev + 1))}
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface text-foreground transition-colors hover:border-accent-border hover:bg-surface-2 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          </div>
        ),
      }}
    />
  )
}
