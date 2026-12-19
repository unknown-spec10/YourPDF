'use client'

import { useState } from 'react'
import { FileText } from 'lucide-react'
import DocxPreview from '@/components/mammoth/DocxPreview'
import InlineOcrSettings from '@/components/ocr/InlineOcrSettings'
import PageRangeInput from '@/components/tool/PageRangeInput'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useInlineOcrOptions } from '@/hooks/useInlineOcrOptions'
import { usePdfPageRange } from '@/hooks/usePdfPageRange'
import { submitJob, buildSingleFileFormData } from '@/lib/api'
import { BATCH_CONCURRENCY, MAX_RENDER_PAGES, MAX_SOURCE_PAGES } from '@/lib/limits'
import type { InlineOcrMode } from '@/lib/ocr'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { useObjectUrl } from '@/hooks/useObjectUrl'

type PdfToDocxArgs = {
  file: File
  pages: string
  language: string
  ocrMode: InlineOcrMode
  preprocess: boolean
}

function buildPdfToDocxFormData({
  file,
  pages,
  language,
  ocrMode,
  preprocess,
}: PdfToDocxArgs): FormData {
  return buildSingleFileFormData(file, {
    pages,
    language,
    ocr_mode: ocrMode,
    preprocess,
  })
}

const pdfToDocxSubmitter = (args: PdfToDocxArgs) =>
  submitJob('/api/v1/pdf-to-docx', buildPdfToDocxFormData(args))

export default function PdfToDocxPage() {
  const [file, setFile] = useState<File | null>(null)
  const [pages, setPages] = useState('all')
  const [batchActive, setBatchActive] = useState(false)
  const ocr = useInlineOcrOptions({ enabled: Boolean(file) || batchActive })
  const maxPages = ocr.ocrMode === 'always' ? MAX_RENDER_PAGES : MAX_SOURCE_PAGES
  const pageRangeLimitHint =
    ocr.ocrMode === 'always'
      ? `Always OCR mode is limited to ${MAX_RENDER_PAGES} pages per job.`
      : undefined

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
    maxPages,
    treatNullCountAsCounting: true,
  })

  const job = useFileJob<PdfToDocxArgs>(pdfToDocxSubmitter)

  const isAllPages = effectivePages.toLowerCase() === 'all'
  const ocrModeSummary = ocr.formatSummary('No OCR · converts to .docx')
  const fileMeta = `${isAllPages ? 'All pages' : `Pages ${effectivePages}`} · ${ocrModeSummary}`
  const submitDisabled =
    Boolean(pagesError) ||
    countingPages ||
    (Boolean(file) && pageCount === null) ||
    ocr.missingLanguage

  const handleFileAccepted = (nextFile: File | null) => {
    setFile(nextFile)
    setPages('all')
  }

  const handleSubmit = async () => {
    if (!file || submitDisabled) return
    await job.submit({
      file,
      pages: effectivePages,
      ...ocr.submissionFields,
    })
  }

  const handleReset = () => {
    setFile(null)
    setBatchActive(false)
    setPages('all')
    ocr.reset()
    job.reset()
  }

  const handleBatchEscalate = () => {
    setFile(null)
    job.reset()
  }
  const hasUnsavedChanges =
    (Boolean(file) || batchActive) &&
    (effectivePages.toLowerCase() !== 'all' || ocr.hasChanges)

  return (
    <>
      <ToolShell
        icon={<FileText className="h-5 w-5" />}
        title='PDF to Word'
        subtitle='Convert PDF pages into editable Microsoft Word (.docx) files.'
        file={file}
        onFileAccepted={handleFileAccepted}
        onBatchModeChange={setBatchActive}
        hasUnsavedChanges={hasUnsavedChanges}
        supportsBatch
        batch={{
          endpoint: '/api/v1/pdf-to-docx',
          buildFormData: (forFile) =>
            buildPdfToDocxFormData({
              file: forFile,
              pages: effectivePages,
              ...ocr.submissionFields,
            }),
          concurrency: BATCH_CONCURRENCY,
          operation: 'converted',
        }}
        onReset={handleReset}
        onBatchEscalate={handleBatchEscalate}
        onRetry={job.reset}
        fileMeta={fileMeta}
        job={job}
        onSubmit={handleSubmit}
        submitLabel='Convert to Word'
        submitDisabled={submitDisabled}
        validationError={ocr.validationError ?? (file ? pageCountError : null)}
        dropzoneHint='Source first page shown for confirmation. Text preview appears after conversion.'
        busyMessage='Converting PDF to Word...'
        doneTitle='Conversion Done!'
        doneBody='Your Word document is ready. Click the button below to download.'
        downloadLabel='Download Word File'
        doneMedia={
          job.downloadUrl ? (
            <div className="w-full max-w-3xl min-w-0">
              <DocxPreview
                source={job.downloadUrl}
                loadingLabel="Rendering Word preview…"
                unavailableText="Word preview unavailable for this file. Your download above is still ready."
                caption="Preview rendered from the converted Word text. Formatting may differ slightly from the downloaded file."
              />
            </div>
          ) : undefined
        }
        errorTitle='Conversion Failed'
        settings={
          <div className="flex flex-col gap-4 min-w-0">
            <span className="text-[13px] font-semibold">01 — Convert</span>
            <PageRangeInput
              value={pages}
              onChange={setPages}
              pageCount={pageCount}
              countingPages={countingPages}
              error={pagesError}
              maxPages={maxPages}
              limitHint={pageRangeLimitHint}
            />
            <InlineOcrSettings
              options={ocr}
              languageInputId="pdf-to-docx-language-search"
            />
          </div>
        }
        preview={{
          title: '02 — Source preview',
          aside: 'page 1 → .docx',
          children: (
            <ScrollableRegion variant="pdf" aria-label="Source document preview">
              <PdfFirstPage url={fileUrl} />
              <p className="mt-2.5 text-center text-xs text-muted">
                {isAllPages
                  ? 'Text preview appears after conversion alongside your Word download.'
                  : `Pages ${effectivePages} will be converted. Text preview appears after conversion alongside your Word download.`}
              </p>
            </ScrollableRegion>
          ),
        }}
      />

    </>
  )
}
