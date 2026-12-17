'use client'

import { useCallback, useId, useMemo, useState } from 'react'
import { AlertTriangle, ArrowRight, Eye, SlidersHorizontal, Table2 } from 'lucide-react'
import InlineOcrSettings from '@/components/ocr/InlineOcrSettings'
import { usePdfPageCount } from '@/components/pdf/usePdfDocument'
import AlertBanner from '@/components/tool/AlertBanner'
import PdfToOfficePage, {
  type PdfToOfficeDoneOverrideContext,
  type PdfToOfficeModeOption,
} from '@/components/tool/PdfToOfficePage'
import { useInlineOcrOptions } from '@/hooks/useInlineOcrOptions'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { useToolHandoffs } from '@/hooks/useToolHandoffs'
import { buildSingleFileFormData } from '@/lib/api'
import { formatPages } from '@/lib/format'
import { MAX_SOURCE_PAGES } from '@/lib/limits'
import { parsePageSpec } from '@/lib/pageRanges'

type SheetMode = 'per_page' | 'single_sheet'

const SHEET_MODE_OPTIONS: ReadonlyArray<PdfToOfficeModeOption<SheetMode>> = [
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

export default function PdfToXlsxPage() {
  const ocr = useInlineOcrOptions()
  const [file, setFile] = useState<File | null>(null)
  const [pages, setPages] = useState('all')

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

  const { ocrBusy, ocrError, clearOcrError, handoffToOcr } = useToolHandoffs('/pdf-to-xlsx')

  const isAllPages = effectivePages.toLowerCase() === 'all'
  const ocrSummary = ocr.formatSummary()

  const buildPdfToXlsxFormData = useCallback(
    (targetFile: File, sheetMode: SheetMode) =>
      buildSingleFileFormData(targetFile, {
        pages: effectivePages,
        sheet_mode: sheetMode,
        language: ocr.submissionFields.language,
        ocr_mode: ocr.submissionFields.ocrMode,
        preprocess: ocr.submissionFields.preprocess,
      }),
    [effectivePages, ocr.submissionFields],
  )

  const handleFileChange = (nextFile: File | null) => {
    setFile(nextFile)
    setPages('all')
  }

  const handleReset = () => {
    setPages('all')
    ocr.reset()
  }

  const getDoneOverride = ({
    file: doneFile,
    noticeCode,
    onRetry,
    onReset,
  }: PdfToOfficeDoneOverrideContext) => {
    if (noticeCode !== 'SCANNED_NO_TABLES') return undefined
    return {
      doneTitle: 'No Tables Found',
      doneContent: (
        <div className="flex w-full flex-col items-center gap-4 min-w-0">
          <div className="mb-1 flex h-14 w-14 items-center justify-center rounded-full border border-warning/30 bg-warning-subtle text-warning">
            <AlertTriangle className="h-7 w-7" aria-hidden="true" />
          </div>
          <div className="min-w-0 max-w-lg">
            <h2 className="text-2xl font-bold">No Tables Found</h2>
            <p className="mt-1 text-sm text-muted">
              This PDF looks like a scanned image without selectable text. Run OCR PDF first to add
              a text layer, then return here to extract tables.
            </p>
          </div>
          <div className="mt-1 flex w-full max-w-full flex-col items-stretch justify-center gap-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:gap-3">
            <button
              type="button"
              disabled={!doneFile || Boolean(ocrBusy)}
              onClick={() => {
                if (doneFile) void handoffToOcr(doneFile)
              }}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-accent px-6 text-sm font-semibold text-accent-foreground hover:bg-accent-hover disabled:opacity-50 transition-colors cursor-pointer"
            >
              <Eye className="h-4 w-4" aria-hidden="true" />
              <span>{ocrBusy ? 'Opening OCR PDF...' : 'Run OCR PDF'}</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={onRetry}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-xl border border-border bg-surface px-5 text-sm font-semibold transition-colors hover:bg-surface-2 cursor-pointer"
            >
              <SlidersHorizontal className="h-4 w-4 text-muted" aria-hidden="true" />
              <span>Adjust settings</span>
            </button>
            <button
              type="button"
              onClick={onReset}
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
      ),
    }
  }

  return (
    <PdfToOfficePage<SheetMode>
      endpoint="/api/v1/pdf-to-xlsx"
      buildFormData={buildPdfToXlsxFormData}
      extension=".xlsx"
      icon={<Table2 className="h-5 w-5" />}
      options={SHEET_MODE_OPTIONS}
      defaultMode="per_page"
      title="PDF to Excel"
      subtitle="Extract PDF tables into editable Excel spreadsheets (.xlsx)."
      file={file}
      fileUrl={fileUrl}
      onFileChange={handleFileChange}
      onReset={handleReset}
      fileMeta={(selectedOption) =>
        `${isAllPages ? 'All pages' : `Pages ${effectivePages}`} · ${selectedOption.label} · ${ocrSummary}`
      }
      submitDisabled={Boolean(pagesError) || countingPages || ocr.missingLanguage}
      submitLabel="Convert to Excel"
      validationError={ocr.validationError}
      dropzoneHint="Source first page shown for confirmation. Scanned PDFs are OCR'd automatically in Auto mode."
      busyMessage="Extracting tables to Excel..."
      doneBody="Your Excel workbook is ready. Click the button below to download."
      downloadLabel="Download Excel File"
      settingsHeading="01 — Sheet & OCR"
      modeGroupLabel="Worksheet Organization"
      settingsBeforeMode={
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
      }
      settingsAfterMode={
        <InlineOcrSettings
          options={ocr}
          languageInputId="pdf-to-xlsx-language-search"
        />
      }
      previewNote={
        isAllPages
          ? 'Tables from all pages will be written into your downloadable Excel workbook.'
          : `Tables from pages ${effectivePages} will be written into your downloadable Excel workbook.`
      }
      getDoneOverride={getDoneOverride}
      onStateTransition={clearOcrError}
    />
  )
}
