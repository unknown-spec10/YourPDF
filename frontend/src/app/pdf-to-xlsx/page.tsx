'use client'

import { AlertTriangle, ArrowRight, Eye, SlidersHorizontal, Table2 } from 'lucide-react'
import AlertBanner from '@/components/tool/AlertBanner'
import PdfToOfficePage, {
  type PdfToOfficeDoneOverrideContext,
  type PdfToOfficeModeOption,
} from '@/components/tool/PdfToOfficePage'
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

const buildPdfToXlsxFormData = (file: File, sheetMode: SheetMode) =>
  buildSingleFileFormData(file, { sheet_mode: sheetMode })

export default function PdfToXlsxPage() {
  const { ocrBusy, ocrError, clearOcrError, handoffToOcr } = useToolHandoffs('/pdf-to-xlsx')

  const getDoneOverride = ({
    file,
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
      submitLabel="Convert to Excel"
      dropzoneHint="Source first page shown for confirmation. Works best on digital PDFs with tables."
      busyMessage="Extracting tables to Excel..."
      doneBody="Your Excel workbook is ready. Click the button below to download."
      downloadLabel="Download Excel File"
      settingsHeading="01 — Sheet layout"
      modeGroupLabel="Worksheet Organization"
      settingsNote="If your PDF is a scanned image without selectable text, run OCR PDF first for accurate table extraction."
      previewNote="Tables from every page will be written into your downloadable Excel workbook."
      getDoneOverride={getDoneOverride}
      onStateTransition={clearOcrError}
    />
  )
}
