'use client'

import { useEffect, useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, Hash, ZoomIn } from 'lucide-react'
import EncryptedPdfBanner from '@/components/pdf/EncryptedPdfBanner'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import PdfPagePreview from '@/components/pdf/PdfPagePreview'
import { usePdfPageCount } from '@/components/pdf/usePdfDocument'
import ZoomDialog from '@/components/tool/ZoomDialog'
import ToolShell from '@/components/tool/ToolShell'
import FormField from '@/components/tool/FormField'
import SegmentedControl from '@/components/tool/SegmentedControl'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { outputFileName } from '@/lib/filenames'
import { formatPages, pluralize } from '@/lib/format'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { parsePageSpec } from '@/lib/pageRanges'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import { PREVIEW_ZOOM_OVERLAY_CLASS } from '@/components/tool/PreviewTriggerButton'

type PageMode = 'single' | 'facing'

type AddPageNumbersArgs = {
  file: File
  position: string
  page_mode: PageMode
  pages: string
  skip_first: number
  start_number: number
  format_template: string
  font_name: string
  font_size: number
  color: string
  margin: number
}

const addPageNumbersSubmitter = ({
  file,
  position,
  page_mode,
  pages,
  skip_first,
  start_number,
  format_template,
  font_name,
  font_size,
  color,
  margin,
}: AddPageNumbersArgs) =>
  submitJob(
    '/api/v1/add-page-numbers',
    buildSingleFileFormData(file, {
      position,
      page_mode,
      pages,
      skip_first,
      start_number,
      format_template,
      font_name,
      font_size,
      color,
      margin,
    }),
  )

const PAGE_MODE_OPTIONS = [
  { label: 'Single page', value: 'single' },
  { label: 'Facing pages', value: 'facing' },
] as const

const POSITION_GRID_TOP = [
  { value: 'top-left', label: 'Header Left' },
  { value: 'top-center', label: 'Header Center' },
  { value: 'top-right', label: 'Header Right' },
] as const

const POSITION_GRID_BOTTOM = [
  { value: 'bottom-left', label: 'Footer Left' },
  { value: 'bottom-center', label: 'Footer Center' },
  { value: 'bottom-right', label: 'Footer Right' },
] as const

const POSITION_LABELS: Record<string, string> = {
  'bottom-center': 'Footer Center',
  'bottom-left': 'Footer Left',
  'bottom-right': 'Footer Right',
  'top-center': 'Header Center',
  'top-left': 'Header Left',
  'top-right': 'Header Right',
}

const FORMAT_PRESETS = [
  { label: 'Page {n} of {total}', value: 'Page {n} of {total}' },
  { label: '{n} / {total}', value: '{n} / {total}' },
  { label: '{n}', value: '{n}' },
  { label: 'Page {n}', value: 'Page {n}' },
  { label: 'Custom…', value: 'custom' },
] as const

const MARGIN_PRESETS = [
  { label: 'Small', value: 18 },
  { label: 'Recommended', value: 36 },
  { label: 'Large', value: 54 },
  { label: 'Wide', value: 72 },
] as const

const FONT_OPTIONS = [
  {
    label: 'Helvetica',
    value: 'Helvetica',
    cssFamily: 'ui-sans-serif, system-ui, -apple-system, sans-serif',
    cssWeight: 400,
  },
  {
    label: 'Helvetica Bold',
    value: 'Helvetica-Bold',
    cssFamily: 'ui-sans-serif, system-ui, -apple-system, sans-serif',
    cssWeight: 700,
  },
  {
    label: 'Times Roman',
    value: 'Times-Roman',
    cssFamily: 'ui-serif, Georgia, "Times New Roman", serif',
    cssWeight: 400,
  },
  {
    label: 'Times Bold',
    value: 'Times-Bold',
    cssFamily: 'ui-serif, Georgia, "Times New Roman", serif',
    cssWeight: 700,
  },
  {
    label: 'Courier',
    value: 'Courier',
    cssFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    cssWeight: 400,
  },
  {
    label: 'Courier Bold',
    value: 'Courier-Bold',
    cssFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    cssWeight: 700,
  },
] as const

const COLOR_OPTIONS = [
  { label: 'Gray', value: 'gray', hex: '#808080' },
  { label: 'Black', value: 'black', hex: '#000000' },
  { label: 'Dark Blue', value: 'dark-blue', hex: '#1E3A8A' },
  { label: 'Blue', value: 'blue', hex: '#1D4ED8' },
  { label: 'Red', value: 'red', hex: '#B91C1C' },
] as const

const MIN_MARGIN_PT = 6
const MAX_MARGIN_PT = 144

// Letter dimensions in points, used to keep preview typography and margins proportional.
const LETTER_WIDTH_PT = 612
const LETTER_HEIGHT_PT = 792

function formatPageNumber(template: string, current: number, total: number): string {
  return template.replaceAll('{n}', String(current)).replaceAll('{total}', String(total))
}

function resolvePageNumberPosition(position: string, pageNumber: number, pageMode: PageMode): string {
  if (pageMode === 'facing' && pageNumber % 2 === 0) {
    if (position.endsWith('-left')) return `${position.slice(0, -5)}-right`
    if (position.endsWith('-right')) return `${position.slice(0, -6)}-left`
  }
  return position
}

export default function AddPageNumbersPage() {
  const [file, setFile] = useState<File | null>(null)
  const [pageMode, setPageMode] = useState<PageMode>('single')
  const [position, setPosition] = useState('bottom-center')
  const [skipFirst, setSkipFirst] = useState(0)
  const [lastNonZeroSkip, setLastNonZeroSkip] = useState(1)
  const [pages, setPages] = useState('all')
  const [startNumber, setStartNumber] = useState(1)
  const [formatPreset, setFormatPreset] = useState('Page {n} of {total}')
  const [customTemplate, setCustomTemplate] = useState('Page {n} of {total}')
  const [margin, setMargin] = useState(36)
  const [marginInput, setMarginInput] = useState('36')
  const [fontName, setFontName] = useState('Helvetica')
  const [fontSize, setFontSize] = useState(10)
  const [color, setColor] = useState('gray')
  const [viewedPage, setViewedPage] = useState(1)
  const [formError, setFormError] = useState<string | null>(null)
  const [isZoomOpen, setIsZoomOpen] = useState(false)
  const fileUrl = useObjectUrl(file)
  // Page count is advisory: the server validates the real selection.
  const { pageCount: numPages, isEncrypted } = usePdfPageCount(fileUrl, file)

  useEffect(() => {
    setViewedPage(1)
  }, [file])

  const effectiveTemplate = formatPreset === 'custom' ? customTemplate : formatPreset
  const templateTrimmed = effectiveTemplate.trim()
  const templateError =
    templateTrimmed.length === 0
      ? 'Format template cannot be empty.'
      : effectiveTemplate.length > 80
        ? 'Format template must be 80 characters or fewer.'
        : null

  const marginTrimmed = marginInput.trim()
  const parsedMargin = marginTrimmed === '' ? Number.NaN : Number(marginTrimmed)
  const marginError =
    !Number.isFinite(parsedMargin) || parsedMargin < MIN_MARGIN_PT || parsedMargin > MAX_MARGIN_PT
      ? `Margin must be between ${MIN_MARGIN_PT} and ${MAX_MARGIN_PT} pt.`
      : null
  const previewMargin = marginError
    ? Math.min(MAX_MARGIN_PT, Math.max(MIN_MARGIN_PT, margin))
    : parsedMargin

  const pagesTrimmed = pages.trim()
  const parsedPages = useMemo(
    // Page numbers share the watermark parser, which accepts an open start (-3).
    () => parsePageSpec(pagesTrimmed, numPages ?? undefined, { allowOpenStart: true }),
    [pagesTrimmed, numPages],
  )
  const pagesValid = numPages === null ? true : parsedPages.valid

  const effectiveSelectedPages = useMemo(() => {
    if (numPages === null || !parsedPages.valid) return []
    const unique = new Set(parsedPages.pages.filter((p) => p > skipFirst))
    return [...unique].sort((a, b) => a - b)
  }, [numPages, parsedPages, skipFirst])

  const allSkipped = numPages !== null && parsedPages.valid && effectiveSelectedPages.length === 0

  const numberedCount =
    effectiveSelectedPages.length > 0
      ? effectiveSelectedPages.length
      : numPages !== null
        ? Math.max(1, numPages - skipFirst)
        : 1

  const safeStartNumber = Number.isFinite(startNumber) && startNumber >= 1 ? Math.floor(startNumber) : 1
  const effectiveTotal = safeStartNumber + numberedCount - 1

  const numberedIndexByPage = useMemo(() => {
    const map = new Map<number, number>()
    effectiveSelectedPages.forEach((pageNum, seqIdx) => {
      map.set(pageNum, safeStartNumber + seqIdx)
    })
    return map
  }, [effectiveSelectedPages, safeStartNumber])

  const totalPreviewPages = Math.max(1, numPages ?? 1)
  const currentPreviewPage = Math.min(Math.max(1, viewedPage), totalPreviewPages)
  const isCurrentPageEven = currentPreviewPage % 2 === 0
  const currentPageParity = isCurrentPageEven ? 'Even' : 'Odd'

  const isCurrentPageNumbered = allSkipped
    ? false
    : numPages !== null && parsedPages.valid
      ? numberedIndexByPage.has(currentPreviewPage)
      : currentPreviewPage > skipFirst

  const currentStampedNumber = numberedIndexByPage.get(currentPreviewPage) ?? safeStartNumber

  const formatPreviewText = formatPageNumber(
    templateTrimmed ? effectiveTemplate : 'Page {n} of {total}',
    safeStartNumber,
    effectiveTotal,
  )
  const currentOverlayText = formatPageNumber(
    templateTrimmed ? effectiveTemplate : 'Page {n} of {total}',
    currentStampedNumber,
    effectiveTotal,
  )

  const effectivePreviewPosition = resolvePageNumberPosition(position, currentPreviewPage, pageMode)
  const mirroredEvenPosition = resolvePageNumberPosition(position, 2, 'facing')
  const isPositionMirrored = mirroredEvenPosition !== position
  const isMirroredOnCurrentPage =
    pageMode === 'facing' && isCurrentPageEven && effectivePreviewPosition !== position

  const selectedFont = FONT_OPTIONS.find((f) => f.value === fontName) ?? FONT_OPTIONS[0]
  const selectedColor = COLOR_OPTIONS.find((c) => c.value === color) ?? COLOR_OPTIONS[0]

  const job = useFileJob<AddPageNumbersArgs>(addPageNumbersSubmitter)

  const handleToggleSkipCover = () => {
    if (skipFirst > 0) {
      setLastNonZeroSkip(skipFirst)
      setSkipFirst(0)
    } else {
      setSkipFirst(lastNonZeroSkip > 0 ? lastNonZeroSkip : 1)
    }
  }

  const handleSkipFirstChange = (raw: string) => {
    const parsed = parseInt(raw, 10)
    const next = Number.isNaN(parsed) ? 0 : Math.max(0, parsed)
    setSkipFirst(next)
    if (next > 0) setLastNonZeroSkip(next)
  }

  const handleStartNumberChange = (raw: string) => {
    const parsed = parseInt(raw, 10)
    setStartNumber(Number.isNaN(parsed) ? 1 : Math.max(1, Math.min(1_000_000, parsed)))
  }

  const handleMarginPresetChange = (value: string) => {
    const next = Number(value)
    setMargin(next)
    setMarginInput(String(next))
  }

  const handleMarginInputChange = (raw: string) => {
    setMarginInput(raw)
    const parsed = Number(raw.trim())
    if (Number.isFinite(parsed) && parsed >= MIN_MARGIN_PT && parsed <= MAX_MARGIN_PT) {
      setMargin(parsed)
    }
  }

  const handleSubmit = async () => {
    setFormError(null)
    if (!file) return
    if (!pagesTrimmed) {
      setFormError('Please enter pages to number (e.g. all or 2-5).')
      return
    }
    if (numPages !== null && !pagesValid) {
      setFormError(parsedPages.error ?? 'Pages range is invalid or out of range for this file.')
      return
    }
    if (allSkipped) {
      setFormError('All selected pages are skipped. Reduce "Skip first" or adjust the page range.')
      return
    }
    if (templateError) {
      setFormError(templateError)
      return
    }
    if (marginError) {
      setFormError(marginError)
      return
    }
    await job.submit({
      file,
      position,
      page_mode: pageMode,
      pages: pagesTrimmed || 'all',
      skip_first: skipFirst,
      start_number: safeStartNumber,
      format_template: effectiveTemplate,
      font_name: fontName,
      font_size: fontSize,
      color,
      margin: parsedMargin,
    })
  }

  const handleReset = () => {
    setFile(null)
    setPageMode('single')
    setPosition('bottom-center')
    setSkipFirst(0)
    setLastNonZeroSkip(1)
    setPages('all')
    setStartNumber(1)
    setFormatPreset('Page {n} of {total}')
    setCustomTemplate('Page {n} of {total}')
    setMargin(36)
    setMarginInput('36')
    setFontName('Helvetica')
    setFontSize(10)
    setColor('gray')
    setViewedPage(1)
    setFormError(null)
    setIsZoomOpen(false)
    job.reset()
  }

  const overlayStyle = {
    top: effectivePreviewPosition.startsWith('top')
      ? `${((previewMargin / LETTER_HEIGHT_PT) * 100).toFixed(2)}%`
      : 'auto',
    bottom: effectivePreviewPosition.startsWith('bottom')
      ? `${((previewMargin / LETTER_HEIGHT_PT) * 100).toFixed(2)}%`
      : 'auto',
    left: effectivePreviewPosition.endsWith('left')
      ? `${((previewMargin / LETTER_WIDTH_PT) * 100).toFixed(2)}%`
      : effectivePreviewPosition.endsWith('center')
        ? '50%'
        : 'auto',
    right: effectivePreviewPosition.endsWith('right')
      ? `${((previewMargin / LETTER_WIDTH_PT) * 100).toFixed(2)}%`
      : 'auto',
    transform: effectivePreviewPosition.endsWith('center') ? 'translateX(-50%)' : 'none',
    color: selectedColor.hex,
    fontFamily: selectedFont.cssFamily,
    fontWeight: selectedFont.cssWeight,
    fontSize: `clamp(8px, ${((fontSize / LETTER_WIDTH_PT) * 100).toFixed(3)}cqw, 64px)`,
    lineHeight: 1,
  } as const

  const skipSummary =
    skipFirst === 1 ? 'Cover skipped' : skipFirst > 1 ? `First ${skipFirst} skipped` : null

  const fileMetaParts = [
    numPages !== null ? formatPages(numPages) : null,
    pageMode === 'facing' ? 'Facing pages' : POSITION_LABELS[position] ?? position,
    skipSummary,
  ].filter(Boolean)

  const effectivePositionLabel = POSITION_LABELS[effectivePreviewPosition] ?? effectivePreviewPosition

  const stepperBadgeText = !isCurrentPageNumbered
    ? `${currentPageParity} · Skipped`
    : pageMode === 'facing'
      ? `${currentPageParity} · ${isMirroredOnCurrentPage ? 'Mirrored' : 'Primary'}`
      : currentPageParity

  const skipPrefix =
    skipFirst === 1
      ? 'Page 1 (cover) is skipped. '
      : skipFirst > 1
        ? `First ${skipFirst} pages are skipped. `
        : ''

  const previewCaption = allSkipped
    ? `All selected pages are skipped (skip first ${skipFirst} on ${numPages !== null ? formatPages(numPages) : 'this file'}).`
    : !isCurrentPageNumbered
      ? currentPreviewPage <= skipFirst
        ? `${currentPreviewPage === 1 && skipFirst === 1 ? 'Page 1 (cover)' : `Page ${currentPreviewPage}`} is skipped. No page number will be stamped.`
        : `Page ${currentPreviewPage} is outside the selected page range. No page number will be stamped.`
      : `${skipPrefix}Previewing ${currentPageParity.toLowerCase()} page ${currentPreviewPage} as ${currentOverlayText} on ${effectivePositionLabel}${
          pagesTrimmed.toLowerCase() !== 'all' && numPages !== null
            ? ` (${pluralize(numberedCount, 'page')} numbered)`
            : ''
        }.`

  const renderPageStepper = () => (
    <div className="flex items-center justify-center gap-2.5" role="group" aria-label="Preview page navigation">
      <button
        type="button"
        aria-label="Previous page"
        disabled={currentPreviewPage <= 1}
        onClick={() => setViewedPage((prev) => Math.max(1, prev - 1))}
        className="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface text-foreground transition-colors hover:border-accent-border hover:bg-surface-2 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
      >
        <ChevronLeft className="h-4 w-4" aria-hidden="true" />
      </button>
      <div className="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-1.5">
        <span className="text-xs font-mono font-medium text-foreground whitespace-nowrap">
          Page {currentPreviewPage} of {totalPreviewPages}
        </span>
        <span
          className={`rounded border px-1.5 py-0.5 text-[11px] font-mono whitespace-nowrap ${
            !isCurrentPageNumbered
              ? 'border-border bg-surface-2 text-muted'
              : isMirroredOnCurrentPage
                ? 'border-accent-border bg-accent-subtle text-accent-text'
                : 'border-border bg-background text-muted'
          }`}
        >
          {stepperBadgeText}
        </span>
      </div>
      <button
        type="button"
        aria-label="Next page"
        disabled={currentPreviewPage >= totalPreviewPages}
        onClick={() => setViewedPage((prev) => Math.min(totalPreviewPages, prev + 1))}
        className="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface text-foreground transition-colors hover:border-accent-border hover:bg-surface-2 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
      >
        <ChevronRight className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  )

  const marginDirty = marginError ? marginInput !== '36' : parsedMargin !== 36
  const hasUnsavedChanges =
    Boolean(file) &&
    !job.isDone &&
    (pageMode !== 'single' ||
      position !== 'bottom-center' ||
      skipFirst !== 0 ||
      pagesTrimmed.toLowerCase() !== 'all' ||
      startNumber !== 1 ||
      formatPreset !== 'Page {n} of {total}' ||
      customTemplate !== 'Page {n} of {total}' ||
      marginDirty ||
      fontName !== 'Helvetica' ||
      fontSize !== 10 ||
      color !== 'gray')

  return (
    <>
      <ToolShell
        icon={<Hash className="h-5 w-5" />}
        title="Add Page Numbers"
        subtitle="Stamp dynamic page numbers onto headers or footers in your PDF document."
        file={file}
        onFileAccepted={setFile}
        supportsBatch
        batch={{
          endpoint: '/api/v1/add-page-numbers',
          buildFormData: (forFile) =>
            buildSingleFileFormData(forFile, {
              position,
              page_mode: pageMode,
              pages: pagesTrimmed || 'all',
              skip_first: skipFirst,
              start_number: safeStartNumber,
              format_template: effectiveTemplate,
              font_name: fontName,
              font_size: fontSize,
              color,
              margin: marginError ? margin : parsedMargin,
            }),
          concurrency: LIGHT_BATCH_CONCURRENCY,
          operation: 'numbered',
        }}
        onReset={handleReset}
        onRetry={job.reset}
        hasUnsavedChanges={hasUnsavedChanges}
        fileMeta={isEncrypted ? 'Password-protected' : fileMetaParts.join(' · ')}
        job={job}
        validationError={formError}
        onSubmit={handleSubmit}
        submitLabel="Add Page Numbers"
        submitDisabled={
          isEncrypted ||
          !pagesValid ||
          allSkipped ||
          Boolean(templateError) ||
          Boolean(marginError)
        }
        submitHint={
          isEncrypted ? 'Unlock this PDF first before adding page numbers.' : undefined
        }
        dropzoneHint="Mirror facing pages, pick a position on the visual grid, and customize format, margins, and typography with a live page-by-page preview."
        busyMessage="Numbering PDF pages..."
        doneTitle="Page Numbers Added!"
        doneBody="Your numbered PDF is ready. Click below to download."
        downloadLabel="Download PDF"
        enablePdfPreview
        previewFileName={outputFileName('numbered', file?.name)}
        enableResultCompare
        errorTitle="Numbering Failed"
        settings={
          <div className="flex flex-col gap-4 min-w-0">
            <div className="border-b border-border pb-2.5">
              <span className="text-xs font-semibold uppercase tracking-wider text-muted">
                01 — Numbering Settings
              </span>
            </div>

            {/* Page mode */}
            <SegmentedControl
              label="Page mode"
              value={pageMode}
              onChange={setPageMode}
              options={PAGE_MODE_OPTIONS}
              className="flex flex-col gap-1.5"
              labelClassName="text-xs font-medium text-foreground"
              groupClassName="grid grid-cols-2 gap-1 p-1 rounded-lg bg-background border border-border"
              optionClassName={(active) =>
                `py-1.5 px-2.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                  active
                    ? 'bg-surface text-foreground border border-accent shadow-sm'
                    : 'text-muted hover:text-foreground border border-transparent'
                }`
              }
            />

            {/* Visual 2x3 Position Grid */}
            <div className="flex flex-col gap-1.5 min-w-0">
              <span className="text-xs font-medium text-foreground">Position</span>
              <div className="flex items-center gap-3.5 p-3 rounded-lg bg-background border border-border">
                <div
                  role="group"
                  aria-label="Page number position grid"
                  className="w-24 aspect-[3/4] rounded-md bg-surface border border-border p-1.5 flex flex-col justify-between shrink-0"
                >
                  <div className="grid grid-cols-3 gap-1">
                    {POSITION_GRID_TOP.map((opt) => {
                      const active = position === opt.value
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          aria-label={opt.label}
                          aria-pressed={active}
                          title={opt.label}
                          onClick={() => setPosition(opt.value)}
                          className={`h-4 rounded-sm border transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                            active
                              ? 'bg-accent border-accent'
                              : 'bg-background border-input-border hover:border-accent-border'
                          }`}
                        />
                      )
                    })}
                  </div>
                  <div aria-hidden="true" className="space-y-1 px-1 opacity-30">
                    <div className="h-1 bg-muted rounded-full w-3/4" />
                    <div className="h-1 bg-muted rounded-full w-full" />
                    <div className="h-1 bg-muted rounded-full w-5/6" />
                    <div className="h-1 bg-muted rounded-full w-2/3" />
                  </div>
                  <div className="grid grid-cols-3 gap-1">
                    {POSITION_GRID_BOTTOM.map((opt) => {
                      const active = position === opt.value
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          aria-label={opt.label}
                          aria-pressed={active}
                          title={opt.label}
                          onClick={() => setPosition(opt.value)}
                          className={`h-4 rounded-sm border transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                            active
                              ? 'bg-accent border-accent'
                              : 'bg-background border-input-border hover:border-accent-border'
                          }`}
                        />
                      )
                    })}
                  </div>
                </div>

                <div className="min-w-0 space-y-1">
                  {pageMode === 'facing' ? (
                    <>
                      <p className="text-xs font-mono font-medium text-foreground leading-snug">
                        Odd: {POSITION_LABELS[position]} · Even: {POSITION_LABELS[mirroredEvenPosition]}
                      </p>
                      <p className="text-[11px] text-muted leading-relaxed">
                        {isPositionMirrored
                          ? 'Mirrored horizontally on even pages for bound spreads.'
                          : 'Centered positions stay centered on odd and even pages.'}
                      </p>
                    </>
                  ) : (
                    <>
                      <p className="text-xs font-mono font-medium text-foreground leading-snug">
                        {POSITION_LABELS[position]}
                      </p>
                      <p className="text-[11px] text-muted leading-relaxed">
                        Same position on every numbered page.
                      </p>
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Skip Cover Page Row */}
            <div className="flex items-center justify-between gap-2 py-2 px-2.5 rounded-lg bg-background border border-border">
              <div className="flex items-center gap-2 min-w-0">
                <button
                  id="skip-cover-toggle"
                  type="button"
                  role="switch"
                  aria-checked={skipFirst > 0}
                  onClick={handleToggleSkipCover}
                  className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    skipFirst > 0 ? 'bg-accent' : 'bg-border'
                  }`}
                >
                  <span className="sr-only">Skip cover page</span>
                  <span
                    aria-hidden="true"
                    className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow transition duration-200 ${
                      skipFirst > 0 ? 'translate-x-4' : 'translate-x-0'
                    }`}
                  />
                </button>
                <label
                  htmlFor="skip-cover-toggle"
                  className="text-xs font-medium text-foreground cursor-pointer select-none whitespace-nowrap"
                >
                  Skip cover
                </label>
              </div>
              <FormField
                label="Skip first"
                layout="inline"
                className="flex items-center gap-1.5 shrink-0"
                labelClassName="text-[11px] text-muted whitespace-nowrap"
              >
                {(fieldProps) => (
                  <input
                    {...fieldProps}
                    type="number"
                    min={0}
                    max={numPages !== null ? Math.max(0, numPages) : 999}
                    value={skipFirst}
                    onChange={(e) => handleSkipFirstChange(e.target.value)}
                    className="w-12 h-8 rounded-md border border-input-border bg-surface px-1.5 text-xs text-center text-foreground focus:outline-none focus:border-accent transition-colors"
                  />
                )}
              </FormField>
            </div>

            {/* Pages to number & Start numbering at */}
            <div className="grid grid-cols-2 gap-3">
              <FormField
                label="Pages to number"
                labelClassName="text-xs font-medium text-foreground"
                invalid={numPages !== null && pagesTrimmed !== '' && !pagesValid}
              >
                {(fieldProps) => (
                  <input
                    {...fieldProps}
                    type="text"
                    value={pages}
                    onChange={(e) => setPages(e.target.value)}
                    placeholder="all or 2-5, 8"
                    className="w-full h-10 px-3 rounded-lg border border-input-border bg-surface text-xs font-mono text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors"
                  />
                )}
              </FormField>
              <FormField
                label="Start numbering at"
                labelClassName="text-xs font-medium text-foreground"
              >
                {(fieldProps) => (
                  <input
                    {...fieldProps}
                    type="number"
                    min={1}
                    max={1000000}
                    value={startNumber}
                    onChange={(e) => handleStartNumberChange(e.target.value)}
                    className="w-full h-10 px-3 rounded-lg border border-input-border bg-surface text-xs text-foreground focus:outline-none focus:border-accent transition-colors"
                  />
                )}
              </FormField>
            </div>

            {numPages !== null && pagesTrimmed !== '' && !pagesValid && (
              <p className="text-xs text-danger leading-relaxed -mt-2">
                {parsedPages.error ??
                  `No valid pages selected. Check the range against this file's ${pluralize(numPages, 'page')}.`}
              </p>
            )}
            {allSkipped && (
              <p className="text-xs text-danger leading-relaxed -mt-2">
                Skip first ({skipFirst}) skips every selected page. Lower the skip count or expand the page range.
              </p>
            )}

            {/* Format selector + live token preview */}
            <div className="flex flex-col gap-1.5 min-w-0">
              <FormField
                label={
                  <>
                    <span>Format</span>
                    <span className="text-[11px] font-mono text-accent-text truncate max-w-[60%]">
                      {formatPreviewText}
                    </span>
                  </>
                }
                labelClassName="flex items-center justify-between gap-2 text-xs font-medium text-foreground"
                error={formatPreset !== 'custom' ? templateError ?? undefined : undefined}
              >
                {(fieldProps) => (
                  <select
                    {...fieldProps}
                    value={formatPreset}
                    onChange={(e) => {
                      const next = e.target.value
                      setFormatPreset(next)
                      if (next !== 'custom') setCustomTemplate(next)
                    }}
                    className="w-full h-10 px-3 rounded-lg border border-input-border bg-surface text-sm text-foreground focus:outline-none focus:border-accent transition-colors"
                  >
                    {FORMAT_PRESETS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                )}
              </FormField>

              {formatPreset === 'custom' && (
                <FormField
                  label="Custom format template"
                  srOnlyLabel
                  className="mt-1 flex flex-col gap-1"
                  hint={
                    <>
                      Use <span className="font-mono text-accent-text">{'{n}'}</span> for the current number and{' '}
                      <span className="font-mono text-accent-text">{'{total}'}</span> for the last number (max 80 chars).
                    </>
                  }
                  hintClassName="text-[11px] text-muted"
                  error={templateError ?? undefined}
                >
                  {(fieldProps) => (
                    <input
                      {...fieldProps}
                      type="text"
                      maxLength={80}
                      value={customTemplate}
                      onChange={(e) => setCustomTemplate(e.target.value)}
                      placeholder="e.g. Page {n} of {total}"
                      className="w-full h-9 px-3 rounded-lg border border-input-border bg-surface text-xs font-mono text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors"
                    />
                  )}
                </FormField>
              )}
            </div>

            {/* Typography & Margins (visible by default) */}
            <div className="border-t border-border pt-3.5 flex flex-col gap-3.5">
              <span className="text-xs font-semibold text-foreground">Typography &amp; Margins</span>

              {/* Margin presets + custom numeric input */}
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted">Margin</span>
                  <FormField
                    label="Margin (pt)"
                    srOnlyLabel
                    layout="inline"
                    className="flex items-center gap-1"
                    invalid={Boolean(marginError)}
                  >
                    {(fieldProps) => (
                      <div className="flex items-center gap-1">
                        <input
                          {...fieldProps}
                          type="number"
                          min={MIN_MARGIN_PT}
                          max={MAX_MARGIN_PT}
                          step={1}
                          value={marginInput}
                          onChange={(e) => handleMarginInputChange(e.target.value)}
                          className="w-16 h-7 rounded-md border border-input-border bg-surface px-2 text-xs font-mono text-right text-foreground focus:outline-none focus:border-accent transition-colors"
                        />
                        <span className="text-[11px] font-mono text-muted">pt</span>
                      </div>
                    )}
                  </FormField>
                </div>

                <SegmentedControl
                  ariaLabel="Margin presets"
                  value={marginError ? '' : String(parsedMargin)}
                  onChange={handleMarginPresetChange}
                  options={MARGIN_PRESETS.map((preset) => ({
                    value: String(preset.value),
                    label: preset.label,
                  }))}
                  groupClassName="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_minmax(0,1fr)] gap-1 p-1 rounded-lg bg-background border border-border"
                  optionClassName={(active) =>
                    `py-1.5 px-2 text-[11px] font-medium rounded-md whitespace-nowrap transition-colors cursor-pointer ${
                      active
                        ? 'bg-surface text-foreground border border-accent shadow-sm'
                        : 'text-muted hover:text-foreground border border-transparent'
                    }`
                  }
                />

                {marginError && <p className="text-xs text-danger">{marginError}</p>}
              </div>

              {/* Font & Text Color */}
              <div className="grid grid-cols-2 gap-3">
                <FormField
                  label="Font"
                  labelClassName="text-xs font-medium text-muted"
                >
                  {(fieldProps) => (
                    <select
                      {...fieldProps}
                      value={fontName}
                      onChange={(e) => setFontName(e.target.value)}
                      className="w-full h-9 px-2.5 rounded-lg border border-input-border bg-surface text-xs text-foreground focus:outline-none focus:border-accent transition-colors"
                    >
                      {FONT_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  )}
                </FormField>

                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-muted">Text Color</span>
                  <div
                    role="group"
                    aria-label="Text Color"
                    className="flex h-9 items-center justify-between gap-1.5 rounded-lg border border-input-border bg-surface px-2.5"
                  >
                    {COLOR_OPTIONS.map((opt) => {
                      const active = color === opt.value
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          aria-label={opt.label}
                          aria-pressed={active}
                          title={opt.label}
                          onClick={() => setColor(opt.value)}
                          style={{ backgroundColor: opt.hex }}
                          className={`h-4 w-4 rounded-full transition-shadow cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface ${
                            active
                              ? 'ring-2 ring-accent ring-offset-2 ring-offset-surface'
                              : 'border border-border hover:scale-110'
                          }`}
                        />
                      )
                    })}
                  </div>
                </div>
              </div>

              {/* Font Size Slider */}
              <FormField
                label={
                  <>
                    <span>Font Size ({fontSize}pt)</span>
                    <span className="text-[11px] font-mono text-muted">6pt – 72pt</span>
                  </>
                }
                labelClassName="flex items-center justify-between gap-2 text-xs font-medium text-muted"
              >
                {(fieldProps) => (
                  <input
                    {...fieldProps}
                    type="range"
                    min={6}
                    max={72}
                    step={1}
                    value={fontSize}
                    onChange={(e) => setFontSize(parseInt(e.target.value, 10))}
                    className="w-full h-6 cursor-pointer accent-accent"
                  />
                )}
              </FormField>
            </div>
          </div>
        }
        preview={{
          title: '02 — Placement preview',
          aside: `${pageMode === 'facing' ? 'Facing' : POSITION_LABELS[position] ?? position} · ${fontSize}pt ${selectedColor.label}`,
          children: (
            <ScrollableRegion
              variant="pdf"
              aria-label="Page number placement preview"
              className="flex flex-col items-center"
            >
              {isEncrypted && file ? (
                <EncryptedPdfBanner
                  file={file}
                  returnRoute="/add-page-numbers"
                  onReset={handleReset}
                  message="This PDF is password-protected. Unlock it first before adding page numbers."
                />
              ) : (
                <>
                  <div
                    className="relative mx-auto w-full max-w-[560px]"
                    style={{ containerType: 'inline-size' }}
                  >
                    <PdfFirstPage
                      url={fileUrl}
                      page={currentPreviewPage}
                      title="Page Numbering Preview Viewport"
                      buttonAriaLabel="Zoom page number placement preview"
                      onClick={fileUrl ? () => setIsZoomOpen(true) : undefined}
                      className={`transition-colors ${fileUrl ? 'hover:border-accent' : ''}`}
                    >
                      {fileUrl && (
                        <div aria-hidden="true" className={PREVIEW_ZOOM_OVERLAY_CLASS}>
                          <div className="p-2 rounded-full bg-accent text-accent-foreground">
                            <ZoomIn className="h-4 w-4" />
                          </div>
                        </div>
                      )}
                    </PdfFirstPage>
                    {fileUrl && !allSkipped && isCurrentPageNumbered && (
                      <div
                        aria-hidden="true"
                        data-testid="page-number-preview-overlay"
                        data-position={effectivePreviewPosition}
                        className="absolute inset-0 pointer-events-none overflow-hidden rounded-lg"
                      >
                        <span
                          className="absolute whitespace-nowrap select-none transition-all duration-200"
                          style={overlayStyle}
                        >
                          {currentOverlayText}
                        </span>
                      </div>
                    )}
                  </div>

                  <div className="mt-4 flex flex-col items-center gap-2">
                    {renderPageStepper()}
                    <p
                      className={`text-center text-xs max-w-[48ch] ${
                        allSkipped ? 'text-danger' : 'text-muted'
                      }`}
                    >
                      {previewCaption}
                    </p>
                  </div>
                </>
              )}
            </ScrollableRegion>
          ),
        }}
      />

      {/* Page Number Zoom Preview Modal */}
      <ZoomDialog
        open={isZoomOpen && Boolean(fileUrl)}
        onClose={() => setIsZoomOpen(false)}
        title="Placement Live Zoom"
        subtitle={previewCaption}
      >
        {fileUrl && (
          <div className="flex h-full w-full flex-col">
            <div className="relative min-h-0 flex-1 w-full" style={{ containerType: 'inline-size' }}>
              <PdfPagePreview
                source={fileUrl}
                page={currentPreviewPage}
                title="Page Numbering Zoom Preview Frame"
              />
              {!allSkipped && isCurrentPageNumbered && (
                <div
                  data-testid="page-number-zoom-overlay"
                  data-position={effectivePreviewPosition}
                  className="absolute inset-0 pointer-events-none"
                >
                  <span
                    className="absolute whitespace-nowrap select-none transition-all duration-200"
                    style={overlayStyle}
                  >
                    {currentOverlayText}
                  </span>
                </div>
              )}
            </div>
            <div className="shrink-0 border-t border-border bg-background/95 px-4 py-2.5">
              {renderPageStepper()}
            </div>
          </div>
        )}
      </ZoomDialog>
    </>
  )
}
