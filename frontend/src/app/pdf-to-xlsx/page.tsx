'use client'

import { useId, useMemo, useState } from 'react'
import { AlertTriangle, ArrowRight, Eye, SlidersHorizontal, Table2 } from 'lucide-react'
import OcrLanguagePicker from '@/components/ocr/OcrLanguagePicker'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { usePdfPageCount } from '@/components/pdf/usePdfDocument'
import AlertBanner from '@/components/tool/AlertBanner'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { useToolHandoffs } from '@/hooks/useToolHandoffs'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { formatPages } from '@/lib/format'
import { BATCH_CONCURRENCY, MAX_SOURCE_PAGES } from '@/lib/limits'
import {
  formatLanguageCodes,
  formatLanguageLabels,
  useOcrLanguages,
} from '@/lib/ocr'
import { parsePageSpec } from '@/lib/pageRanges'

type SheetMode = 'per_page' | 'single_sheet'
type PdfToXlsxOcrMode = 'auto' | 'always' | 'off'

const SHEET_MODE_OPTIONS: ReadonlyArray<{
  value: SheetMode
  label: string
  hint: string
}> = [
  {
    value: 'per_page',
    label: 'One sheet per page',
    hint: 'Creates a separate worksheet for each PDF page that contains tables.',
  },
  {
    value: 'single_sheet',
    label: 'Single combined sheet',
    hint: 'Stacks all extracted tables into one worksheet named Combined.',
  },
]

const PDF_TO_XLSX_OCR_MODE_OPTIONS: ReadonlyArray<{
  value: PdfToXlsxOcrMode
  label: string
}> = [
  { value: 'auto', label: 'Auto' },
  { value: 'always', label: 'Always OCR' },
  { value: 'off', label: 'No OCR' },
]

type PdfToXlsxArgs = {
  file: File
  pages: string
  sheetMode: SheetMode
  language: string
  ocrMode: PdfToXlsxOcrMode
  preprocess: boolean
}

function buildPdfToXlsxFormData({
  file,
  pages,
  sheetMode,
  language,
  ocrMode,
  preprocess,
}: PdfToXlsxArgs): FormData {
  return buildSingleFileFormData(file, {
    pages,
    sheet_mode: sheetMode,
    language,
    ocr_mode: ocrMode,
    preprocess,
  })
}

const pdfToXlsxSubmitter = (args: PdfToXlsxArgs) =>
  submitJob('/api/v1/pdf-to-xlsx', buildPdfToXlsxFormData(args))

export default function PdfToXlsxPage() {
  const { languages: availableLanguages, maxLanguages, loadedFromServer } = useOcrLanguages()
  const [file, setFile] = useState<File | null>(null)
  const [pages, setPages] = useState('all')
  const [sheetMode, setSheetMode] = useState<SheetMode>('per_page')
  const [selectedLanguages, setSelectedLanguages] = useState<string[]>(['eng'])
  const [ocrMode, setOcrMode] = useState<PdfToXlsxOcrMode>('auto')
  const [preprocess, setPreprocess] = useState(true)

  const fileUrl = useObjectUrl(file)
  const { pageCount, loading: hookCountingPages } = usePdfPageCount(fileUrl, file)
  const countingPages = Boolean(file) && (!fileUrl || hookCountingPages || pageCount === null)
  const pagesHintId = useId()
  const pagesErrorId = useId()

  const effectivePages = pages.trim() || 'all'
  const parsedPages = useMemo(
    () => parsePageSpec(effectivePages, countingPages ? null : pageCount),
    [effectivePages, countingPages, pageCount],
  )
  const overSourceBudget = parsedPages.valid && parsedPages.pages.length > MAX_SOURCE_PAGES
  const pagesError = !parsedPages.valid
    ? parsedPages.error
    : overSourceBudget
      ? effectivePages.toLowerCase() === 'all' && pageCount !== null
        ? `This PDF has ${pageCount} pages. Pick a range of ${MAX_SOURCE_PAGES} or fewer.`
        : `Selected ${parsedPages.pages.length} pages. Pick a range of ${MAX_SOURCE_PAGES} or fewer.`
      : null

  const job = useFileJob<PdfToXlsxArgs>(pdfToXlsxSubmitter)
  const { ocrBusy, ocrError, clearOcrError, handoffToOcr } = useToolHandoffs('/pdf-to-xlsx')

  const selectedOption =
    SHEET_MODE_OPTIONS.find((opt) => opt.value === sheetMode) ?? SHEET_MODE_OPTIONS[0]
  const isAllPages = effectivePages.toLowerCase() === 'all'
  const isScannedNoTables = job.noticeCode === 'SCANNED_NO_TABLES'

  const handleFileAccepted = (nextFile: File | null) => {
    clearOcrError()
    setFile(nextFile)
    setPages('all')
  }

  const ocrDisabled = ocrMode === 'off'
  const preprocessDisabled = ocrDisabled || ocrMode === 'always'
  const languageCode = formatLanguageCodes(selectedLanguages)
  const plusLanguageLabels = formatLanguageLabels(selectedLanguages, availableLanguages, ' + ')
  const missingLanguage = !ocrDisabled && selectedLanguages.length === 0

  const ocrSummary =
    ocrMode === 'off'
      ? 'No OCR'
      : `${ocrMode === 'always' ? 'Always OCR' : 'Auto OCR'} · ${plusLanguageLabels || 'No language'}${preprocess ? ' · Clean scans' : ''}`

  const fileMeta = `${isAllPages ? 'All pages' : `Pages ${effectivePages}`} · ${selectedOption.label} · ${ocrSummary}`

  const handleSubmit = async () => {
    if (!file || pagesError || missingLanguage) return
    clearOcrError()
    await job.submit({
      file,
      pages: effectivePages,
      sheetMode,
      language: languageCode || 'eng',
      ocrMode,
      preprocess: preprocessDisabled ? false : preprocess,
    })
  }

  const handleRetry = () => {
    clearOcrError()
    job.reset()
  }

  const handleReset = () => {
    setFile(null)
    setPages('all')
    setSheetMode('per_page')
    setSelectedLanguages(['eng'])
    setOcrMode('auto')
    setPreprocess(true)
    clearOcrError()
    job.reset()
  }

  const scannedDoneContent = isScannedNoTables ? (
    <div className="flex w-full flex-col items-center gap-4 min-w-0">
      <div className="mb-1 flex h-14 w-14 items-center justify-center rounded-full border border-warning/30 bg-warning-subtle text-warning">
        <AlertTriangle className="h-7 w-7" aria-hidden="true" />
      </div>
      <div className="min-w-0 max-w-lg">
        <h2 className="text-2xl font-bold">No Tables Found</h2>
        <p className="mt-1 text-sm text-muted">
          This PDF looks like a scanned image without selectable text. Run OCR PDF first to add a
          text layer, then return here to extract tables.
        </p>
      </div>
      <div className="mt-1 flex w-full max-w-full flex-col items-stretch justify-center gap-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:gap-3">
        <button
          type="button"
          disabled={!file || Boolean(ocrBusy)}
          onClick={() => {
            if (file) void handoffToOcr(file)
          }}
          className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-accent px-6 text-sm font-semibold text-accent-foreground hover:bg-accent-hover disabled:opacity-50 transition-colors cursor-pointer"
        >
          <Eye className="h-4 w-4" aria-hidden="true" />
          <span>{ocrBusy ? 'Opening OCR PDF...' : 'Run OCR PDF'}</span>
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={handleRetry}
          className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-border bg-surface px-5 text-sm font-semibold transition-colors hover:bg-surface-2 cursor-pointer"
        >
          <SlidersHorizontal className="h-4 w-4 text-muted" aria-hidden="true" />
          <span>Adjust settings</span>
        </button>
        <button
          type="button"
          onClick={handleReset}
          className="inline-flex h-11 items-center justify-center gap-2 rounded-xl px-4 text-sm font-medium text-muted hover:text-foreground hover:bg-surface-2 transition-colors cursor-pointer"
        >
          <span>Start over</span>
        </button>
      </div>
      {ocrError ? (
        <AlertBanner tone="danger" className="mt-1 w-full max-w-md" onDismiss={clearOcrError}>
          {ocrError}
        </AlertBanner>
      ) : null}
    </div>
  ) : undefined

  return (
    <ToolShell
      icon={<Table2 className="h-5 w-5" />}
      title="PDF to Excel"
      subtitle="Extract PDF tables into editable Excel spreadsheets (.xlsx)."
      file={file}
      onFileAccepted={handleFileAccepted}
      supportsBatch
      batch={{
        endpoint: '/api/v1/pdf-to-xlsx',
        buildFormData: (forFile) =>
          buildPdfToXlsxFormData({
            file: forFile,
            pages: effectivePages,
            sheetMode,
            language: languageCode || 'eng',
            ocrMode,
            preprocess: preprocessDisabled ? false : preprocess,
          }),
        concurrency: BATCH_CONCURRENCY,
        operation: 'converted',
      }}
      onReset={handleReset}
      onRetry={handleRetry}
      fileMeta={fileMeta}
      job={job}
      onSubmit={handleSubmit}
      submitDisabled={Boolean(pagesError) || countingPages || missingLanguage}
      submitLabel="Convert to Excel"
      validationError={
        missingLanguage ? 'Select at least one document language.' : null
      }
      dropzoneHint="Source first page shown for confirmation. Scanned PDFs are OCR'd automatically in Auto mode."
      busyMessage="Extracting tables to Excel..."
      doneTitle={isScannedNoTables ? 'No Tables Found' : 'Conversion Done!'}
      doneBody="Your Excel workbook is ready. Click the button below to download."
      doneContent={scannedDoneContent}
      downloadLabel="Download Excel File"
      errorTitle="Conversion Failed"
      settings={
        <div className="flex flex-col gap-4 min-w-0">
          <span className="text-[13px] font-semibold">01 — Sheet & OCR</span>

          <label className="flex flex-col gap-1.5 text-xs font-medium text-muted">
            <span className="flex items-center justify-between gap-2">
              <span>Page range</span>
              <span className="font-mono text-[11px] tabular-nums text-muted">
                {countingPages
                  ? 'counting…'
                  : pageCount !== null
                    ? formatPages(pageCount)
                    : `up to ${MAX_SOURCE_PAGES} per job`}
              </span>
            </span>
            <input
              type="text"
              value={pages}
              onChange={(event) => setPages(event.target.value)}
              placeholder="all, or 1-3, 5"
              aria-invalid={Boolean(pagesError) || undefined}
              aria-describedby={pagesError ? `${pagesErrorId} ${pagesHintId}` : pagesHintId}
              className={`h-10 rounded-lg border bg-background px-3 text-sm text-foreground placeholder:text-muted focus:ring-2 focus:ring-ring focus:outline-none ${
                pagesError
                  ? 'border-danger focus:border-danger'
                  : 'border-input-border focus:border-accent'
              }`}
            />
            {pagesError && (
              <span id={pagesErrorId} role="alert" className="text-xs font-semibold text-danger">
                {pagesError}
              </span>
            )}
            <span id={pagesHintId} className="text-[11px] font-normal text-muted">
              <code>all</code>, or a range like <code>1-3, 5</code>. Up to {MAX_SOURCE_PAGES} pages
              per job.
            </span>
          </label>

          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted">
              Worksheet Organization
            </span>
            <div
              role="group"
              aria-label="Worksheet Organization"
              className="grid grid-cols-1 gap-1.5"
            >
              {SHEET_MODE_OPTIONS.map((option) => {
                const active = sheetMode === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSheetMode(option.value)}
                    className={`rounded-lg border px-3 py-2.5 text-left transition-colors focus:outline-none focus:ring-2 focus:ring-ring cursor-pointer ${
                      active
                        ? 'border-accent bg-accent-subtle text-foreground'
                        : 'border-border bg-surface text-muted hover:text-foreground'
                    }`}
                  >
                    <span className="block text-xs font-semibold text-foreground">
                      {option.label}
                    </span>
                    <span className="mt-0.5 block text-[11px] leading-snug text-muted">
                      {option.hint}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted">
              OCR Mode
            </span>
            <div
              role="group"
              aria-label="OCR Mode"
              className="grid grid-cols-3 gap-1 rounded-lg border border-border bg-surface p-1"
            >
              {PDF_TO_XLSX_OCR_MODE_OPTIONS.map((option) => {
                const active = ocrMode === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      setOcrMode(option.value)
                      if (option.value === 'always') setPreprocess(false)
                    }}
                    className={`rounded-md px-2 py-1.5 text-xs transition-colors focus:outline-none focus:ring-2 focus:ring-ring ${
                      active
                        ? 'bg-accent font-semibold text-accent-foreground shadow-sm'
                        : 'font-medium text-muted hover:text-foreground'
                    }`}
                  >
                    {option.label}
                  </button>
                )
              })}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <label
              htmlFor="pdf-to-xlsx-language-search"
              className="text-xs font-semibold uppercase tracking-wider text-muted"
            >
              Document Language
            </label>
            <OcrLanguagePicker
              languages={availableLanguages}
              selected={selectedLanguages}
              onChange={setSelectedLanguages}
              maxLanguages={maxLanguages}
              inputId="pdf-to-xlsx-language-search"
              ariaLabel="Document language"
              showServerCount={loadedFromServer}
              disabled={ocrDisabled}
            />
          </div>

          <div
            className={`rounded-lg border border-border bg-surface p-3.5 space-y-1.5 ${
              ocrDisabled ? 'opacity-50' : ''
            }`}
          >
            <label
              className={`flex items-center gap-2.5 ${
                preprocessDisabled ? 'cursor-not-allowed' : 'cursor-pointer'
              }`}
            >
              <input
                type="checkbox"
                aria-label="Clean up scans before OCR"
                checked={preprocessDisabled ? false : preprocess}
                disabled={preprocessDisabled}
                onChange={(event) => setPreprocess(event.target.checked)}
                className="h-4 w-4 rounded accent-accent disabled:cursor-not-allowed"
              />
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                Clean up scans before OCR
                <span
                  role="img"
                  aria-label="Deskews scans and removes shadows. Digital pages stay untouched."
                  title="Deskews scans and removes shadows. Digital pages stay untouched."
                  className="inline-flex h-4 w-4 cursor-help items-center justify-center rounded-full border border-border text-[10px] font-bold text-muted"
                >
                  ?
                </span>
              </span>
            </label>
            <p className="pl-6 text-xs text-muted leading-relaxed">
              Deskews scans and removes shadows. Digital pages stay untouched.
            </p>
          </div>
        </div>
      }
      preview={{
        title: '02 — Source preview',
        aside: 'page 1 → .xlsx',
        children: (
          <ScrollableRegion variant="pdf" aria-label="Source document preview">
            <PdfFirstPage url={fileUrl} />
            <p className="mt-2.5 text-center text-xs text-muted">
              {isAllPages
                ? 'Tables from all pages will be written into your downloadable Excel workbook.'
                : `Tables from pages ${effectivePages} will be written into your downloadable Excel workbook.`}
            </p>
          </ScrollableRegion>
        ),
      }}
    />
  )
}
