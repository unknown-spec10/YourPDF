'use client'

import { useEffect, useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, Proportions } from 'lucide-react'
import PdfThumbnailCanvas from '@/components/pdf/PdfThumbnailCanvas'
import { usePdfDocument, usePdfPageCount } from '@/components/pdf/usePdfDocument'
import FormField from '@/components/tool/FormField'
import {
  CompactSegmentedControl,
  CustomWorkflowsNotice,
  LayoutPageRangeField,
  PointNumberField,
} from '@/components/tool/PageLayoutControls'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { formatPages } from '@/lib/format'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { DEFAULT_PAGE_SIZE_PT, parseNonNegativePt } from '@/lib/pageGeometry'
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

  const parsedMargin = useMemo(
    () => parseNonNegativePt(marginInput, RESIZE_MAX_MARGIN_PT, 'Margins'),
    [marginInput],
  )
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
  const currentSourceSize = pageSizes[clampedPage] ?? DEFAULT_PAGE_SIZE_PT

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
    setPagesInput('all')
    setFormError(null)
    job.reset()
  }

  const handleBatchEscalate = () => {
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
      onBatchEscalate={handleBatchEscalate}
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
          <CompactSegmentedControl
            label="Orientation"
            value={orientation}
            onChange={setOrientation}
            options={RESIZE_ORIENTATION_OPTIONS}
          />

          {/* Scaling mode 3-segment control */}
          <CompactSegmentedControl
            label="Scaling mode"
            value={scaleMode}
            onChange={setScaleMode}
            options={RESIZE_SCALE_MODE_OPTIONS}
            optionPaddingClassName="px-1.5"
            nowrap
          />

          {/* Margins & Units */}
          <div className="grid grid-cols-2 gap-2.5 min-w-0">
            <PointNumberField
              label="Margins (pt)"
              value={marginInput}
              onChange={setMarginInput}
              max={RESIZE_MAX_MARGIN_PT}
              error={parsedMargin.error}
            />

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
          <LayoutPageRangeField
            value={pagesInput}
            onChange={(val) => {
              setPagesInput(val)
              setCurrentPage(1)
            }}
            hint="Unselected pages keep original size."
            placeholder="e.g. 2-5 or all"
            className="flex flex-col gap-1 min-w-0"
            error={!parsedPages.valid ? parsedPages.error : null}
          />

          {/* Custom Workflows note */}
          <CustomWorkflowsNotice />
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
