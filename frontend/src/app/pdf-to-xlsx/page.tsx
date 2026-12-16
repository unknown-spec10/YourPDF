'use client'

import { useState } from 'react'
import { Table2 } from 'lucide-react'
import OcrLanguagePicker from '@/components/ocr/OcrLanguagePicker'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { BATCH_CONCURRENCY } from '@/lib/limits'
import {
  formatLanguageCodes,
  formatLanguageLabels,
  useOcrLanguages,
} from '@/lib/ocr'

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
  sheetMode: SheetMode
  language: string
  ocrMode: PdfToXlsxOcrMode
  preprocess: boolean
}

function buildPdfToXlsxFormData({
  file,
  sheetMode,
  language,
  ocrMode,
  preprocess,
}: PdfToXlsxArgs): FormData {
  return buildSingleFileFormData(file, {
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
  const [sheetMode, setSheetMode] = useState<SheetMode>('per_page')
  const [selectedLanguages, setSelectedLanguages] = useState<string[]>(['eng'])
  const [ocrMode, setOcrMode] = useState<PdfToXlsxOcrMode>('auto')
  const [preprocess, setPreprocess] = useState(true)

  const fileUrl = useObjectUrl(file)
  const job = useFileJob<PdfToXlsxArgs>(pdfToXlsxSubmitter)

  const selectedOption =
    SHEET_MODE_OPTIONS.find((opt) => opt.value === sheetMode) ?? SHEET_MODE_OPTIONS[0]

  const ocrDisabled = ocrMode === 'off'
  const languageCode = formatLanguageCodes(selectedLanguages)
  const plusLanguageLabels = formatLanguageLabels(selectedLanguages, availableLanguages, ' + ')
  const missingLanguage = !ocrDisabled && selectedLanguages.length === 0

  const ocrSummary =
    ocrMode === 'off'
      ? 'No OCR'
      : `${ocrMode === 'always' ? 'Always OCR' : 'Auto OCR'} · ${plusLanguageLabels || 'No language'}${preprocess ? ' · Clean scans' : ''}`

  const fileMeta = `${selectedOption.label} · ${ocrSummary}`

  const handleSubmit = async () => {
    if (!file || missingLanguage) return
    await job.submit({
      file,
      sheetMode,
      language: languageCode || 'eng',
      ocrMode,
      preprocess: ocrDisabled ? false : preprocess,
    })
  }

  const handleReset = () => {
    setFile(null)
    setSheetMode('per_page')
    setSelectedLanguages(['eng'])
    setOcrMode('auto')
    setPreprocess(true)
    job.reset()
  }

  return (
    <ToolShell
      icon={<Table2 className="h-5 w-5" />}
      title="PDF to Excel"
      subtitle="Extract PDF tables into editable Excel spreadsheets (.xlsx)."
      file={file}
      onFileAccepted={setFile}
      supportsBatch
      batch={{
        endpoint: '/api/v1/pdf-to-xlsx',
        buildFormData: (forFile) =>
          buildPdfToXlsxFormData({
            file: forFile,
            sheetMode,
            language: languageCode || 'eng',
            ocrMode,
            preprocess: ocrDisabled ? false : preprocess,
          }),
        concurrency: BATCH_CONCURRENCY,
        operation: 'converted',
      }}
      onReset={handleReset}
      onRetry={job.reset}
      fileMeta={fileMeta}
      job={job}
      onSubmit={handleSubmit}
      submitLabel="Convert to Excel"
      submitDisabled={missingLanguage}
      validationError={
        missingLanguage ? 'Select at least one document language.' : null
      }
      dropzoneHint="Source first page shown for confirmation. Scanned PDFs are OCR'd automatically in Auto mode."
      busyMessage="Extracting tables to Excel..."
      doneTitle="Conversion Done!"
      doneBody="Your Excel workbook is ready. Click the button below to download."
      downloadLabel="Download Excel File"
      errorTitle="Conversion Failed"
      settings={
        <div className="flex flex-col gap-4 min-w-0">
          <span className="text-[13px] font-semibold">01 — Sheet & OCR</span>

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
                    onClick={() => setOcrMode(option.value)}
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
                ocrDisabled ? 'cursor-not-allowed' : 'cursor-pointer'
              }`}
            >
              <input
                type="checkbox"
                aria-label="Clean up scans before OCR"
                checked={preprocess}
                disabled={ocrDisabled}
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
              Tables from every page will be written into your downloadable Excel workbook.
            </p>
          </ScrollableRegion>
        ),
      }}
    />
  )
}
