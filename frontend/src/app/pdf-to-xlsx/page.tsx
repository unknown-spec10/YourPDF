'use client'

import { useId, useMemo, useState } from 'react'
import { Table2 } from 'lucide-react'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { usePdfPageCount } from '@/components/pdf/usePdfDocument'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { formatPages } from '@/lib/format'
import { BATCH_CONCURRENCY, MAX_SOURCE_PAGES } from '@/lib/limits'
import { parsePageSpec } from '@/lib/pageRanges'

type SheetMode = 'per_page' | 'single_sheet'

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

type PdfToXlsxArgs = {
  file: File
  pages: string
  sheetMode: SheetMode
}

function buildPdfToXlsxFormData({ file, pages, sheetMode }: PdfToXlsxArgs): FormData {
  return buildSingleFileFormData(file, {
    pages,
    sheet_mode: sheetMode,
  })
}

const pdfToXlsxSubmitter = (args: PdfToXlsxArgs) =>
  submitJob('/api/v1/pdf-to-xlsx', buildPdfToXlsxFormData(args))

export default function PdfToXlsxPage() {
  const [file, setFile] = useState<File | null>(null)
  const [pages, setPages] = useState('all')
  const [sheetMode, setSheetMode] = useState<SheetMode>('per_page')

  const fileUrl = useObjectUrl(file)
  const { pageCount, loading: hookCountingPages } = usePdfPageCount(fileUrl, file)
  const countingPages = Boolean(file) && (!fileUrl || hookCountingPages)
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

  const selectedOption =
    SHEET_MODE_OPTIONS.find((opt) => opt.value === sheetMode) ?? SHEET_MODE_OPTIONS[0]
  const isAllPages = effectivePages.toLowerCase() === 'all'

  const handleSubmit = async () => {
    if (!file || pagesError) return
    await job.submit({ file, pages: effectivePages, sheetMode })
  }

  const handleReset = () => {
    setFile(null)
    setPages('all')
    setSheetMode('per_page')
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
          buildPdfToXlsxFormData({ file: forFile, pages: effectivePages, sheetMode }),
        concurrency: BATCH_CONCURRENCY,
        operation: 'converted',
      }}
      onReset={handleReset}
      onRetry={job.reset}
      fileMeta={`${isAllPages ? 'All pages' : `Pages ${effectivePages}`} · ${selectedOption.label} · .xlsx`}
      job={job}
      onSubmit={handleSubmit}
      submitDisabled={Boolean(pagesError)}
      submitLabel="Convert to Excel"
      dropzoneHint="Source first page shown for confirmation. Works best on digital PDFs with tables."
      busyMessage="Extracting tables to Excel..."
      doneTitle="Conversion Done!"
      doneBody="Your Excel workbook is ready. Click the button below to download."
      downloadLabel="Download Excel File"
      errorTitle="Conversion Failed"
      settings={
        <div className="flex flex-col gap-4 min-w-0">
          <span className="text-[13px] font-semibold">01 — Sheet layout</span>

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

          <p className="text-xs text-muted leading-relaxed">
            If your PDF is a scanned image without selectable text, run OCR PDF first for accurate
            table extraction.
          </p>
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
