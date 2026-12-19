'use client'

import { useCallback, useState } from 'react'
import { AlertTriangle, ArrowRight, Eye, SlidersHorizontal, Table2 } from 'lucide-react'
import InlineOcrSettings from '@/components/ocr/InlineOcrSettings'
import AlertBanner from '@/components/tool/AlertBanner'
import PageRangeInput from '@/components/tool/PageRangeInput'
import PdfToOfficePage, {
  type PdfToOfficeDoneOverrideContext,
  type PdfToOfficeModeOption,
} from '@/components/tool/PdfToOfficePage'
import { useInlineOcrOptions } from '@/hooks/useInlineOcrOptions'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { usePdfPageRange } from '@/hooks/usePdfPageRange'
import { useToolHandoffs } from '@/hooks/useToolHandoffs'
import { buildSingleFileFormData } from '@/lib/api'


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
  const [file, setFile] = useState<File | null>(null)
  const [batchActive, setBatchActive] = useState(false)
  const ocr = useInlineOcrOptions({ enabled: Boolean(file) || batchActive })
  const [pages, setPages] = useState('all')

  const fileUrl = useObjectUrl(file)
  const {
    pageCount,
    countingPages,
    effectivePages,
    pagesError,
    pageCountError,
  } = usePdfPageRange({
    file,
    fileUrl,
    pages,
    treatNullCountAsCounting: true,
  })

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

  const handleBatchEscalate = () => {
    setFile(null)
    clearOcrError()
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
      onBatchEscalate={handleBatchEscalate}
      onBatchModeChange={setBatchActive}
      hasUnsavedChanges={effectivePages.toLowerCase() !== 'all' || ocr.hasChanges}
      fileMeta={(selectedOption) =>
        `${isAllPages ? 'All pages' : `Pages ${effectivePages}`} · ${selectedOption.label} · ${ocrSummary}`
      }
      submitDisabled={
        Boolean(pagesError) ||
        countingPages ||
        (Boolean(file) && pageCount === null) ||
        ocr.missingLanguage
      }
      submitLabel="Convert to Excel"
      validationError={ocr.validationError ?? (file ? pageCountError : null)}
      dropzoneHint="Source first page shown for confirmation. Scanned PDFs are OCR'd automatically in Auto mode."
      busyMessage="Extracting tables to Excel..."
      doneBody="Your Excel workbook is ready. Click the button below to download."
      downloadLabel="Download Excel File"
      settingsHeading="01 — Sheet & OCR"
      modeGroupLabel="Worksheet Organization"
      settingsBeforeMode={
        <PageRangeInput
          value={pages}
          onChange={setPages}
          pageCount={pageCount}
          countingPages={countingPages}
          error={pagesError}
        />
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
