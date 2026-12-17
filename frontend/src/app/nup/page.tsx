'use client'

import AppLink from '@/components/AppLink'
import { useEffect, useMemo, useState } from 'react'
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  LayoutGrid,
  Workflow,
} from 'lucide-react'
import EncryptedPdfBanner from '@/components/pdf/EncryptedPdfBanner'
import PdfThumbnailCanvas from '@/components/pdf/PdfThumbnailCanvas'
import { usePdfDocument, usePdfPageCount } from '@/components/pdf/usePdfDocument'
import FormField from '@/components/tool/FormField'
import SegmentedControl from '@/components/tool/SegmentedControl'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { formatPages, pluralize } from '@/lib/format'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import {
  NUP_BORDER_COLOR_OPTIONS,
  NUP_MAX_MARGIN_PT,
  NUP_MAX_SPACING_PT,
  NUP_ORDER_OPTIONS,
  NUP_ORIENTATION_OPTIONS,
  NUP_PAGES_PER_SHEET_OPTIONS,
  NUP_PAPER_SIZE_OPTIONS,
  borderColorHex,
  orderSheetCells,
  resolveNupSheetGeometry,
  type NupBorderColor,
  type NupOrder,
  type NupOrientation,
  type NupPagesPerSheet,
  type NupPaperSize,
} from '@/lib/nupLayout'
import { parsePageSpec } from '@/lib/pageRanges'

type NupSubmitArgs = {
  file: File
  pages_per_sheet: NupPagesPerSheet
  paper_size: NupPaperSize
  orientation: NupOrientation
  order: NupOrder
  margin: number
  spacing: number
  border: boolean
  border_color: NupBorderColor
  pages: string
}

const nupSubmitter = ({
  file,
  pages_per_sheet,
  paper_size,
  orientation,
  order,
  margin,
  spacing,
  border,
  border_color,
  pages,
}: NupSubmitArgs) =>
  submitJob(
    '/api/v1/nup',
    buildSingleFileFormData(file, {
      pages_per_sheet,
      paper_size,
      orientation,
      order,
      margin,
      spacing,
      border,
      border_color,
      pages,
    }),
  )

const ORDER_ICONS: Record<NupOrder, typeof ArrowRight> = {
  ltr: ArrowRight,
  rtl: ArrowLeft,
  ttb: ArrowDown,
}

function parseNonNegativePt(raw: string, max: number, label: string): { value: number; error: string | null } {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { value: 0, error: `${label} is required.` }
  }
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num < 0 || num > max) {
    return { value: 0, error: `${label} must be between 0 and ${max} pt.` }
  }
  return { value: num, error: null }
}

export default function NupPage() {
  const [file, setFile] = useState<File | null>(null)
  const [pagesPerSheet, setPagesPerSheet] = useState<NupPagesPerSheet>(4)
  const [paperSize, setPaperSize] = useState<NupPaperSize>('a4')
  const [orientation, setOrientation] = useState<NupOrientation>('auto')
  const [order, setOrder] = useState<NupOrder>('ltr')
  const [marginInput, setMarginInput] = useState('18')
  const [spacingInput, setSpacingInput] = useState('12')
  const [border, setBorder] = useState(false)
  const [borderColor, setBorderColor] = useState<NupBorderColor>('gray')
  const [pagesInput, setPagesInput] = useState('all')
  const [currentSheet, setCurrentSheet] = useState(1)
  const [formError, setFormError] = useState<string | null>(null)
  const [sampleSize, setSampleSize] = useState<{ width: number; height: number }>({
    width: 595.276,
    height: 841.89,
  })

  const fileUrl = useObjectUrl(file)
  const { doc, isEncrypted: docEncrypted } = usePdfDocument(fileUrl)
  const {
    pageCount,
    loading: pageCountLoading,
    error: pageCountError,
    isEncrypted: countEncrypted,
  } = usePdfPageCount(fileUrl, file)

  const isEncrypted = docEncrypted || countEncrypted
  const job = useFileJob(nupSubmitter)

  const parsedMargin = useMemo(
    () => parseNonNegativePt(marginInput, NUP_MAX_MARGIN_PT, 'Margins'),
    [marginInput],
  )
  const parsedSpacing = useMemo(
    () => parseNonNegativePt(spacingInput, NUP_MAX_SPACING_PT, 'Spacing'),
    [spacingInput],
  )

  const pagesTrimmed = pagesInput.trim()
  const effectiveTotalPages = pageCount ?? (pageCountError ? null : undefined)
  const parsedPages = useMemo(
    () =>
      parsePageSpec(pagesTrimmed || 'all', effectiveTotalPages === undefined ? null : effectiveTotalPages, {
        allowOpenStart: false,
      }),
    [pagesTrimmed, effectiveTotalPages],
  )

  const selectedPages = useMemo(() => {
    if (!parsedPages.valid) return []
    if (parsedPages.pages.length > 0) return parsedPages.pages
    if (pageCount && pageCount > 0) {
      return Array.from({ length: pageCount }, (_, i) => i + 1)
    }
    return []
  }, [parsedPages, pageCount])

  const firstSelectedPage = selectedPages[0] ?? 1

  useEffect(() => {
    let cancelled = false
    if (!doc || firstSelectedPage < 1 || firstSelectedPage > doc.numPages) return
    void doc
      .getPage(firstSelectedPage)
      .then((page) => {
        if (cancelled) return
        const viewport = page.getViewport({ scale: 1 })
        if (viewport.width > 0 && viewport.height > 0) {
          setSampleSize({ width: viewport.width, height: viewport.height })
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [doc, firstSelectedPage])

  const geometry = useMemo(
    () =>
      resolveNupSheetGeometry({
        pagesPerSheet,
        paperSize,
        orientation,
        margin: parsedMargin.error ? 0 : parsedMargin.value,
        spacing: parsedSpacing.error ? 0 : parsedSpacing.value,
        sampleWidth: sampleSize.width,
        sampleHeight: sampleSize.height,
      }),
    [
      pagesPerSheet,
      paperSize,
      orientation,
      parsedMargin.error,
      parsedMargin.value,
      parsedSpacing.error,
      parsedSpacing.value,
      sampleSize.width,
      sampleSize.height,
    ],
  )

  const totalSheets = useMemo(() => {
    if (selectedPages.length === 0) return 1
    return Math.max(1, Math.ceil(selectedPages.length / pagesPerSheet))
  }, [selectedPages.length, pagesPerSheet])

  const clampedSheet = Math.min(Math.max(1, currentSheet), totalSheets)

  const activeSheetCells = useMemo(() => {
    const start = (clampedSheet - 1) * pagesPerSheet
    const slice = selectedPages.slice(start, start + pagesPerSheet)
    return orderSheetCells(slice, geometry.cols, geometry.rows, order)
  }, [clampedSheet, pagesPerSheet, selectedPages, geometry.cols, geometry.rows, order])

  const geometryError =
    !parsedMargin.error && !parsedSpacing.error && !geometry.valid
      ? 'Margins and spacing leave no space for pages on the sheet.'
      : null

  const pageCountPending = Boolean(file) && pageCount === null && !pageCountError && !isEncrypted

  const paperLabel =
    NUP_PAPER_SIZE_OPTIONS.find((opt) => opt.value === paperSize)?.label ?? paperSize.toUpperCase()
  const orientationLabel = geometry.isLandscape ? 'Landscape' : 'Portrait'

  const fileMetaParts: string[] = []
  if (pageCount !== null) {
    fileMetaParts.push(formatPages(pageCount))
  }
  fileMetaParts.push(`${pagesPerSheet}-up`)
  fileMetaParts.push(`${paperLabel} ${orientationLabel}`)
  if (selectedPages.length > 0) {
    fileMetaParts.push(pluralize(totalSheets, 'sheet'))
  }

  const handleReset = () => {
    setFile(null)
    setCurrentSheet(1)
    setFormError(null)
    job.reset()
  }

  const handleSubmit = () => {
    if (!file) return
    if (parsedMargin.error) {
      setFormError(parsedMargin.error)
      return
    }
    if (parsedSpacing.error) {
      setFormError(parsedSpacing.error)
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
      pages_per_sheet: pagesPerSheet,
      paper_size: paperSize,
      orientation,
      order,
      margin: parsedMargin.value,
      spacing: parsedSpacing.value,
      border,
      border_color: borderColor,
      pages: pagesTrimmed || 'all',
    })
  }

  const hasUnsavedChanges =
    Boolean(file) &&
    !job.isDone &&
    (pagesPerSheet !== 4 ||
      paperSize !== 'a4' ||
      orientation !== 'auto' ||
      order !== 'ltr' ||
      marginInput !== '18' ||
      spacingInput !== '12' ||
      border ||
      borderColor !== 'gray' ||
      pagesTrimmed.toLowerCase() !== 'all')

  const sheetPaddingPctX = Math.min(20, (Math.max(0, parsedMargin.value) / geometry.sheetWidth) * 100)
  const sheetPaddingPctY = Math.min(20, (Math.max(0, parsedMargin.value) / geometry.sheetHeight) * 100)
  const gridGapPx = Math.max(0, Math.min(28, Math.round(parsedSpacing.value * 0.65)))
  const strokeHex = borderColorHex(borderColor)

  return (
    <ToolShell
      icon={<LayoutGrid className="h-5 w-5" />}
      title="Multiple Pages per Sheet"
      subtitle="Arrange multiple PDF pages onto one sheet for handouts or printing."
      file={file}
      onFileAccepted={(next) => {
        setFile(next)
        setCurrentSheet(1)
        setFormError(null)
      }}
      supportsBatch
      batch={{
        endpoint: '/api/v1/nup',
        buildFormData: (forFile) =>
          buildSingleFileFormData(forFile, {
            pages_per_sheet: pagesPerSheet,
            paper_size: paperSize,
            orientation,
            order,
            margin: parsedMargin.error ? 18 : parsedMargin.value,
            spacing: parsedSpacing.error ? 12 : parsedSpacing.value,
            border,
            border_color: borderColor,
            pages: pagesTrimmed || 'all',
          }),
        concurrency: LIGHT_BATCH_CONCURRENCY,
        operation: 'nup',
      }}
      onReset={handleReset}
      onRetry={job.reset}
      hasUnsavedChanges={hasUnsavedChanges}
      fileMeta={isEncrypted ? 'Password-protected' : fileMetaParts.join(' · ')}
      job={job}
      validationError={formError || geometryError}
      onSubmit={handleSubmit}
      submitLabel="Create N-up PDF"
      submitDisabled={
        isEncrypted ||
        pageCountLoading ||
        pageCountPending ||
        Boolean(parsedMargin.error) ||
        Boolean(parsedSpacing.error) ||
        Boolean(geometryError) ||
        !parsedPages.valid
      }
      submitHint={
        isEncrypted ? 'Unlock this PDF first before creating an N-up layout.' : undefined
      }
      dropzoneHint="Place 2, 4, 6, 9, or 16 pages per sheet on A4, Letter, A3, or matched paper sizes with crisp text, custom margins, and optional borders."
      busyMessage="Creating N-up PDF..."
      doneTitle="N-up PDF Ready!"
      doneBody="Your multi-page sheet layout is ready. Click below to download."
      downloadLabel="Download PDF"
      enablePdfPreview
      previewFileName={outputFileName('nup', file?.name)}
      enableResultCompare
      errorTitle="N-up Layout Failed"
      settings={
        <div className="flex flex-col gap-3 min-w-0 pb-1">
          <div className="flex items-center justify-between border-b border-border pb-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted">
              01 — Layout Settings
            </span>
            <span className="font-mono text-[11px] font-medium text-muted px-2 py-0.5 rounded-md bg-background border border-border">
              N-UP
            </span>
          </div>

          {/* Pages per sheet: 5 compact tiles */}
          <div className="flex flex-col gap-1.5 min-w-0">
            <span className="text-xs font-medium text-foreground">Pages per sheet</span>
            <div
              role="group"
              aria-label="Pages per sheet"
              className="grid grid-cols-5 gap-2"
            >
              {NUP_PAGES_PER_SHEET_OPTIONS.map((count) => {
                const active = pagesPerSheet === count
                return (
                  <button
                    key={count}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setPagesPerSheet(count)
                      setCurrentSheet(1)
                    }}
                    className={`flex flex-col items-center justify-center gap-0.5 py-2 rounded-lg border font-mono text-xs font-medium tabular-nums transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      active
                        ? 'bg-surface border-2 border-accent text-foreground shadow-sm'
                        : 'bg-background border-border text-muted hover:text-foreground hover:border-accent-border'
                    }`}
                  >
                    {active && <LayoutGrid className="h-3.5 w-3.5 text-accent-text" aria-hidden="true" />}
                    <span>{count}</span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Paper size & Orientation */}
          <FormField
            label="Paper size"
            className="flex flex-col gap-1.5 min-w-0"
            labelClassName="text-xs font-medium text-foreground"
          >
            {(fieldProps) => (
              <select
                {...fieldProps}
                value={paperSize}
                onChange={(e) => setPaperSize(e.target.value as NupPaperSize)}
                className="w-full h-9 rounded-lg border border-input-border bg-background px-2.5 text-xs font-medium text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer"
              >
                {NUP_PAPER_SIZE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            )}
          </FormField>

          <SegmentedControl
            label="Orientation"
            value={orientation}
            onChange={(val) => setOrientation(val as NupOrientation)}
            options={NUP_ORIENTATION_OPTIONS.map((opt) => ({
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

          {/* Page order segmented control */}
          <div className="flex flex-col gap-1.5 min-w-0">
            <span className="text-xs font-medium text-foreground">Page order</span>
            <div
              role="group"
              aria-label="Page order"
              className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-background border border-border"
            >
              {NUP_ORDER_OPTIONS.map((opt) => {
                const active = order === opt.value
                const Icon = ORDER_ICONS[opt.value]
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={active}
                    title={opt.label}
                    onClick={() => setOrder(opt.value)}
                    className={`flex flex-col items-center justify-center gap-0.5 py-1.5 px-1 text-[11px] leading-tight font-medium rounded-md transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      active
                        ? 'bg-surface text-foreground border border-accent shadow-sm'
                        : 'text-muted hover:text-foreground border border-transparent'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span className="whitespace-nowrap">{opt.label}</span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Margins & Spacing */}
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
                  max={NUP_MAX_MARGIN_PT}
                  step={1}
                  value={marginInput}
                  onChange={(e) => setMarginInput(e.target.value)}
                  className="w-full rounded-lg border border-input-border bg-background px-3 py-2 font-mono text-xs tabular-nums text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                />
              )}
            </FormField>

            <FormField
              label="Spacing (pt)"
              error={parsedSpacing.error ?? undefined}
              className="flex flex-col gap-1.5 min-w-0"
              labelClassName="text-xs font-medium text-foreground"
            >
              {(fieldProps) => (
                <input
                  {...fieldProps}
                  type="number"
                  min={0}
                  max={NUP_MAX_SPACING_PT}
                  step={1}
                  value={spacingInput}
                  onChange={(e) => setSpacingInput(e.target.value)}
                  className="w-full rounded-lg border border-input-border bg-background px-3 py-2 font-mono text-xs tabular-nums text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                />
              )}
            </FormField>
          </div>

          {/* Draw page borders toggle + color swatches */}
          <div className="flex items-center justify-between gap-2 py-1">
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                role="switch"
                aria-checked={border}
                aria-label="Draw page borders"
                onClick={() => setBorder((prev) => !prev)}
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  border
                    ? 'bg-accent border-accent'
                    : 'bg-background border-input-border'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform motion-reduce:transition-none ${
                    border ? 'translate-x-4' : 'translate-x-0.5'
                  }`}
                />
              </button>
              <span className="text-xs font-medium text-foreground">Draw page borders</span>
            </div>

            <div
              role="group"
              aria-label="Border color"
              className="flex items-center gap-1.5"
            >
              {NUP_BORDER_COLOR_OPTIONS.map((swatch) => {
                const active = borderColor === swatch.value
                return (
                  <button
                    key={swatch.value}
                    type="button"
                    aria-label={`${swatch.label} border`}
                    aria-pressed={active}
                    title={swatch.label}
                    onClick={() => {
                      setBorderColor(swatch.value)
                      if (!border) setBorder(true)
                    }}
                    className={`h-5 w-5 rounded-full transition-all cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                      active && border
                        ? 'ring-2 ring-accent ring-offset-2 ring-offset-surface'
                        : 'border border-border opacity-80 hover:opacity-100'
                    }`}
                    style={{ backgroundColor: swatch.hex }}
                  />
                )
              })}
            </div>
          </div>

          {/* Pages range */}
          <FormField
            label="Pages"
            error={!parsedPages.valid ? (parsedPages.error ?? undefined) : undefined}
            className="flex flex-col gap-1.5 min-w-0"
            labelClassName="text-xs font-medium text-foreground"
          >
            {(fieldProps) => (
              <input
                {...fieldProps}
                type="text"
                value={pagesInput}
                onChange={(e) => {
                  setPagesInput(e.target.value)
                  setCurrentSheet(1)
                }}
                placeholder="e.g. 1-4, 7, 9-12 or all"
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
        title: 'Live Sheet Preview',
        aside: (
          <span className="font-mono text-xs text-muted tabular-nums">
            Sheet {clampedSheet} of {totalSheets}
            {selectedPages.length > 0
              ? ` · ${formatPages(selectedPages.length)} to ${pluralize(totalSheets, 'sheet')}`
              : ''}
          </span>
        ),
        children: isEncrypted && file ? (
          <div className="p-4">
            <EncryptedPdfBanner file={file} returnRoute="/nup" />
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            {/* Recessed inset canvas */}
            <div className="flex items-center justify-center rounded-xl border border-border bg-background p-4 sm:p-6 min-h-[360px]">
              <div
                data-testid="nup-sheet-preview"
                className="w-full bg-white rounded-md shadow-lg transition-all"
                style={{
                  maxWidth: geometry.isLandscape ? '620px' : '420px',
                  aspectRatio: `${geometry.sheetWidth} / ${geometry.sheetHeight}`,
                  padding: `${sheetPaddingPctY}% ${sheetPaddingPctX}%`,
                }}
              >
                <div
                  data-testid="nup-sheet-grid"
                  className="grid w-full h-full"
                  style={{
                    gridTemplateColumns: `repeat(${geometry.cols}, minmax(0, 1fr))`,
                    gridTemplateRows: `repeat(${geometry.rows}, minmax(0, 1fr))`,
                    gap: `${gridGapPx}px`,
                  }}
                >
                  {activeSheetCells.map((pageNum, cellIdx) => (
                    <div
                      key={`${clampedSheet}-${cellIdx}-${pageNum ?? 'empty'}`}
                      data-testid={pageNum !== null ? `nup-cell-page-${pageNum}` : `nup-cell-empty-${cellIdx}`}
                      className="relative flex items-center justify-center overflow-hidden rounded-[2px] bg-neutral-50"
                      style={{
                        border:
                          border && pageNum !== null
                            ? `1.5px solid ${strokeHex}`
                            : '1px dashed rgba(148, 148, 148, 0.28)',
                      }}
                    >
                      {pageNum !== null ? (
                        <>
                          <PdfThumbnailCanvas
                            doc={doc}
                            page={pageNum}
                            title={`Page ${pageNum}`}
                            eager
                          />
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute top-1 right-1.5 rounded bg-white/85 px-1 font-mono text-[10px] font-medium tabular-nums text-neutral-600 shadow-xs"
                          >
                            {pageNum}
                          </span>
                        </>
                      ) : (
                        <span className="font-mono text-[10px] text-neutral-400">Empty</span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Centered sheet stepper */}
            <div className="flex items-center justify-center gap-2">
              <button
                type="button"
                aria-label="Previous sheet"
                disabled={clampedSheet <= 1}
                onClick={() => setCurrentSheet((prev) => Math.max(1, prev - 1))}
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface text-foreground transition-colors hover:border-accent-border hover:bg-surface-2 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </button>
              <span className="rounded-lg border border-border bg-background px-3 py-1 font-mono text-xs font-medium tabular-nums text-foreground">
                Sheet {clampedSheet} of {totalSheets}
              </span>
              <button
                type="button"
                aria-label="Next sheet"
                disabled={clampedSheet >= totalSheets}
                onClick={() => setCurrentSheet((prev) => Math.min(totalSheets, prev + 1))}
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
