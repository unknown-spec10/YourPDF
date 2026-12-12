'use client'

import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronUp, Hash, ZoomIn } from 'lucide-react'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import PdfPagePreview from '@/components/pdf/PdfPagePreview'
import ResultCompare from '@/components/compare/ResultCompare'
import ZoomDialog from '@/components/tool/ZoomDialog'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import DisclosureSection from '@/components/tool/DisclosureSection'
import FormField from '@/components/tool/FormField'
import SegmentedControl from '@/components/tool/SegmentedControl'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { outputFileName } from '@/lib/filenames'
import { formatBytes, formatPages, pluralize } from '@/lib/format'
import { buildSingleFileFormData, pdfPageCount, submitJob } from '@/lib/api'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { parsePageSpec } from '@/lib/pageRanges'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import { PREVIEW_ZOOM_OVERLAY_CLASS } from '@/components/tool/PreviewTriggerButton'

type AddPageNumbersArgs = {
  file: File
  position: string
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
    label: 'Courier',
    value: 'Courier',
    cssFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    cssWeight: 400,
  },
] as const

const COLOR_OPTIONS = [
  { label: 'Gray', value: 'gray', hex: '#808080' },
  { label: 'Black', value: 'black', hex: '#000000' },
  { label: 'Dark Blue', value: 'dark-blue', hex: '#1E3A8A' },
] as const

// Letter dimensions in points, used to keep preview typography and margins proportional.
const LETTER_WIDTH_PT = 612
const LETTER_HEIGHT_PT = 792

function formatPageNumber(template: string, current: number, total: number): string {
  return template.replaceAll('{n}', String(current)).replaceAll('{total}', String(total))
}

export default function AddPageNumbersPage() {
  const [file, setFile] = useState<File | null>(null)
  const [numPages, setNumPages] = useState<number | null>(null)
  const [position, setPosition] = useState('bottom-center')
  const [skipFirst, setSkipFirst] = useState(0)
  const [lastNonZeroSkip, setLastNonZeroSkip] = useState(1)
  const [pages, setPages] = useState('all')
  const [startNumber, setStartNumber] = useState(1)
  const [formatPreset, setFormatPreset] = useState('Page {n} of {total}')
  const [customTemplate, setCustomTemplate] = useState('Page {n} of {total}')
  const [margin, setMargin] = useState(36)
  const [fontName, setFontName] = useState('Helvetica')
  const [fontSize, setFontSize] = useState(10)
  const [color, setColor] = useState('gray')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)
  const [isZoomOpen, setIsZoomOpen] = useState(false)
  const fileUrl = useObjectUrl(file)

  // Page count is advisory: the server validates the real selection.
  useEffect(() => {
    if (!file) {
      setNumPages(null)
      return
    }
    let alive = true
    void pdfPageCount(file).then((count) => {
      if (alive && count !== null) setNumPages(count)
    })
    return () => {
      alive = false
    }
  }, [file])

  const effectiveTemplate = formatPreset === 'custom' ? customTemplate : formatPreset
  const templateTrimmed = effectiveTemplate.trim()
  const templateError =
    templateTrimmed.length === 0
      ? 'Format template cannot be empty.'
      : effectiveTemplate.length > 80
        ? 'Format template must be 80 characters or fewer.'
        : null

  const pagesTrimmed = pages.trim()
  const parsedPages = useMemo(
    () => parsePageSpec(pagesTrimmed, numPages ?? undefined),
    [pagesTrimmed, numPages],
  )
  const pagesValid = numPages === null ? true : parsedPages.valid

  const effectiveSelectedPages = useMemo(() => {
    if (numPages === null || !parsedPages.valid) return []
    const unique = new Set(parsedPages.pages.filter((p) => p > skipFirst))
    return [...unique].sort((a, b) => a - b)
  }, [numPages, parsedPages, skipFirst])

  const allSkipped = numPages !== null && parsedPages.valid && effectiveSelectedPages.length === 0

  const previewPageNumber =
    effectiveSelectedPages.length > 0
      ? effectiveSelectedPages[0]
      : numPages !== null
        ? Math.min(numPages, Math.max(1, skipFirst + 1))
        : 1

  const numberedCount =
    effectiveSelectedPages.length > 0
      ? effectiveSelectedPages.length
      : numPages !== null
        ? Math.max(1, numPages - skipFirst)
        : 1

  const safeStartNumber = Number.isFinite(startNumber) && startNumber >= 1 ? Math.floor(startNumber) : 1
  const effectiveTotal = safeStartNumber + numberedCount - 1
  const previewText = formatPageNumber(
    templateTrimmed ? effectiveTemplate : 'Page {n} of {total}',
    safeStartNumber,
    effectiveTotal,
  )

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
    await job.submit({
      file,
      position,
      pages: pagesTrimmed || 'all',
      skip_first: skipFirst,
      start_number: safeStartNumber,
      format_template: effectiveTemplate,
      font_name: fontName,
      font_size: fontSize,
      color,
      margin,
    })
  }

  const handleReset = () => {
    setFile(null)
    setNumPages(null)
    setPosition('bottom-center')
    setSkipFirst(0)
    setLastNonZeroSkip(1)
    setPages('all')
    setStartNumber(1)
    setFormatPreset('Page {n} of {total}')
    setCustomTemplate('Page {n} of {total}')
    setMargin(36)
    setFontName('Helvetica')
    setFontSize(10)
    setColor('gray')
    setShowAdvanced(false)
    setFormError(null)
    setIsZoomOpen(false)
    setIsPreviewOpen(false)
    job.reset()
  }

  const overlayStyle = {
    top: position.startsWith('top') ? `${((margin / LETTER_HEIGHT_PT) * 100).toFixed(2)}%` : 'auto',
    bottom: position.startsWith('bottom') ? `${((margin / LETTER_HEIGHT_PT) * 100).toFixed(2)}%` : 'auto',
    left: position.endsWith('left')
      ? `${((margin / LETTER_WIDTH_PT) * 100).toFixed(2)}%`
      : position.endsWith('center')
        ? '50%'
        : 'auto',
    right: position.endsWith('right') ? `${((margin / LETTER_WIDTH_PT) * 100).toFixed(2)}%` : 'auto',
    transform: position.endsWith('center') ? 'translateX(-50%)' : 'none',
    color: selectedColor.hex,
    fontFamily: selectedFont.cssFamily,
    fontWeight: selectedFont.cssWeight,
    fontSize: `clamp(9px, ${((fontSize / LETTER_WIDTH_PT) * 100).toFixed(3)}cqw, 28px)`,
    lineHeight: 1,
  } as const

  const skipSummary =
    skipFirst === 1 ? 'Cover skipped' : skipFirst > 1 ? `First ${skipFirst} skipped` : null

  const fileMetaParts = [
    numPages !== null ? formatPages(numPages) : null,
    POSITION_LABELS[position] ?? position,
    skipSummary,
  ].filter(Boolean)

  const previewCaption = allSkipped
    ? `All selected pages are skipped (skip first ${skipFirst} on ${numPages !== null ? formatPages(numPages) : 'this file'}).`
    : skipFirst === 1
      ? `Page 1 (cover) is skipped. Previewing page ${previewPageNumber} as ${previewText}.`
      : skipFirst > 1
        ? `First ${skipFirst} pages are skipped. Previewing page ${previewPageNumber} as ${previewText}.`
        : `Previewing page ${previewPageNumber} as ${previewText}${
            pagesTrimmed.toLowerCase() !== 'all' && numPages !== null
              ? ` (${pluralize(numberedCount, 'page')} numbered)`
              : ''
          }.`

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
              pages: pagesTrimmed || 'all',
              skip_first: skipFirst,
              start_number: safeStartNumber,
              format_template: effectiveTemplate,
              font_name: fontName,
              font_size: fontSize,
              color,
              margin,
            }),
          concurrency: LIGHT_BATCH_CONCURRENCY,
          operation: 'numbered',
        }}
        onReset={handleReset}
        onRetry={job.reset}
        fileMeta={fileMetaParts.join(' · ')}
        job={job}
        validationError={formError}
        onSubmit={handleSubmit}
        submitLabel="Add Page Numbers"
        submitDisabled={!pagesValid || allSkipped || Boolean(templateError)}
        dropzoneHint="Skip cover pages, pick a page range, and customize format, margins, and typography with a live preview."
        busyMessage="Numbering PDF pages..."
        doneTitle="Page Numbers Added!"
        doneBody="Your numbered PDF is ready. Click below to download."
        downloadLabel="Download PDF"
        doneActions={<PreviewAction onClick={() => setIsPreviewOpen(true)} />}
        doneCompare={
          file && job.resultBlob ? (
            <ResultCompare
              beforeFile={file}
              afterBlob={job.resultBlob}
              beforeLabel={`Before • ${formatBytes(file.size)}`}
              afterLabel={`After • ${formatBytes(job.resultBlob.size)}`}
            />
          ) : null
        }
        errorTitle="Numbering Failed"
        settings={
          <div className="flex flex-col gap-4 min-w-0">
            <div className="border-b border-border pb-2.5">
              <span className="text-xs font-semibold uppercase tracking-wider text-muted">
                01 — Numbering Settings
              </span>
            </div>

            {/* Position */}
            <FormField
              label="Position"
              labelClassName="text-xs font-medium text-foreground"
            >
              {(fieldProps) => (
                <select
                  {...fieldProps}
                  value={position}
                  onChange={(e) => setPosition(e.target.value)}
                  className="w-full h-10 px-3 rounded-lg border border-input-border bg-surface text-sm text-foreground focus:outline-none focus:border-accent transition-colors"
                >
                  <option value="bottom-center">Footer Center</option>
                  <option value="bottom-left">Footer Left</option>
                  <option value="bottom-right">Footer Right</option>
                  <option value="top-center">Header Center</option>
                  <option value="top-left">Header Left</option>
                  <option value="top-right">Header Right</option>
                </select>
              )}
            </FormField>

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
                    <span className="text-[11px] font-mono text-accent truncate max-w-[60%]">
                      {previewText}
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
                      Use <span className="font-mono text-accent">{'{n}'}</span> for the current number and{' '}
                      <span className="font-mono text-accent">{'{total}'}</span> for the last number (max 80 chars).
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

            {/* Collapsible Advanced Options */}
            <DisclosureSection
              label={
                <span className="w-full flex items-center justify-between">
                  <span>Advanced options</span>
                  {showAdvanced ? (
                    <ChevronUp className="h-4 w-4 text-muted" aria-hidden="true" />
                  ) : (
                    <ChevronDown className="h-4 w-4 text-muted" aria-hidden="true" />
                  )}
                </span>
              }
              open={showAdvanced}
              onToggle={() => setShowAdvanced((prev) => !prev)}
              className="rounded-xl bg-background border border-border overflow-hidden"
              buttonClassName="w-full flex items-center justify-between px-3.5 py-2.5 text-xs font-semibold text-foreground hover:text-accent transition-colors cursor-pointer [&>span]:w-full"
              panelClassName="overflow-hidden"
            >
              <div className="px-3.5 pb-3.5 pt-1 flex flex-col gap-3.5 border-t border-border/60">
                {/* Margin segmented control */}
                <SegmentedControl
                  label="Margin"
                  value={String(margin)}
                  onChange={(value) => setMargin(Number(value))}
                  options={MARGIN_PRESETS.map((preset) => ({
                    value: String(preset.value),
                    label: preset.label,
                  }))}
                  className="flex flex-col gap-1.5 pt-2"
                  labelClassName="text-xs font-medium text-muted"
                  groupClassName="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] gap-1 p-1 rounded-lg bg-surface border border-border"
                  optionClassName={(active) =>
                    `py-1.5 px-2.5 text-[11px] font-medium rounded-md whitespace-nowrap transition-colors cursor-pointer ${
                      active
                        ? 'bg-accent/15 text-foreground border border-accent/40 shadow-sm'
                        : 'text-muted hover:text-foreground border border-transparent'
                    }`
                  }
                />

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
                  <FormField
                    label="Text Color"
                    labelClassName="text-xs font-medium text-muted"
                  >
                    {(fieldProps) => (
                      <select
                        {...fieldProps}
                        value={color}
                        onChange={(e) => setColor(e.target.value)}
                        className="w-full h-9 px-2.5 rounded-lg border border-input-border bg-surface text-xs text-foreground focus:outline-none focus:border-accent transition-colors"
                      >
                        {COLOR_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    )}
                  </FormField>
                </div>

                {/* Font Size Slider */}
                <FormField
                  label={`Font Size (${fontSize}pt)`}
                  labelClassName="text-xs font-medium text-muted"
                >
                  {(fieldProps) => (
                    <input
                      {...fieldProps}
                      type="range"
                      min={8}
                      max={18}
                      step={1}
                      value={fontSize}
                      onChange={(e) => setFontSize(parseInt(e.target.value, 10))}
                      className="w-full h-6 cursor-pointer accent-accent"
                    />
                  )}
                </FormField>
              </div>
            </DisclosureSection>
          </div>
        }
        preview={{
          title: '02 — Placement preview',
          aside: `${POSITION_LABELS[position] ?? position} · ${fontSize}pt ${selectedColor.label}`,
          children: (
            <ScrollableRegion
              variant="pdf"
              aria-label="Page number placement preview"
              className="flex flex-col items-center"
            >
              <div
                className="relative mx-auto w-full max-w-[560px]"
                style={{ containerType: 'inline-size' }}
              >
                <PdfFirstPage
                  url={fileUrl}
                  page={previewPageNumber}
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
                {fileUrl && !allSkipped && (
                  <div
                    aria-hidden="true"
                    className="absolute inset-0 pointer-events-none overflow-hidden rounded-lg"
                  >
                    <span
                      className="absolute whitespace-nowrap select-none transition-all duration-200"
                      style={overlayStyle}
                    >
                      {previewText}
                    </span>
                  </div>
                )}
              </div>
              <p
                className={`mt-3 text-center text-xs max-w-[44ch] ${
                  allSkipped ? 'text-danger' : 'text-muted'
                }`}
              >
                {previewCaption}
              </p>
            </ScrollableRegion>
          ),
        }}
      />

      {job.isDone && job.downloadUrl && (
        <PdfPreviewModal
          isOpen={isPreviewOpen}
          onClose={() => setIsPreviewOpen(false)}
          pdfUrl={job.downloadUrl}
          fileName={outputFileName('numbered', file?.name)}
        />
      )}

      {/* Page Number Zoom Preview Modal */}
      <ZoomDialog
        open={isZoomOpen && Boolean(fileUrl)}
        onClose={() => setIsZoomOpen(false)}
        title="Placement Live Zoom"
        subtitle={previewCaption}
      >
        {fileUrl && (
          <div className="relative h-full w-full" style={{ containerType: 'inline-size' }}>
            <PdfPagePreview
              source={fileUrl}
              page={previewPageNumber}
              title="Page Numbering Zoom Preview Frame"
            />
            {!allSkipped && (
              <div className="absolute inset-0 pointer-events-none">
                <span
                  className="absolute whitespace-nowrap select-none transition-all duration-200"
                  style={overlayStyle}
                >
                  {previewText}
                </span>
              </div>
            )}
          </div>
        )}
      </ZoomDialog>
    </>
  )
}
