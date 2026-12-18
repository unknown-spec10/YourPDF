'use client'

import { useState } from 'react'
import { FileText } from 'lucide-react'
import DocxPreview from '@/components/mammoth/DocxPreview'
import InlineOcrSettings from '@/components/ocr/InlineOcrSettings'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useInlineOcrOptions } from '@/hooks/useInlineOcrOptions'
import { submitJob, buildSingleFileFormData } from '@/lib/api'
import { BATCH_CONCURRENCY } from '@/lib/limits'
import type { InlineOcrMode } from '@/lib/ocr'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { useObjectUrl } from '@/hooks/useObjectUrl'

type PdfToDocxArgs = {
  file: File
  language: string
  ocrMode: InlineOcrMode
  preprocess: boolean
}

function buildPdfToDocxFormData({
  file,
  language,
  ocrMode,
  preprocess,
}: PdfToDocxArgs): FormData {
  return buildSingleFileFormData(file, {
    language,
    ocr_mode: ocrMode,
    preprocess,
  })
}

const pdfToDocxSubmitter = (args: PdfToDocxArgs) =>
  submitJob('/api/v1/pdf-to-docx', buildPdfToDocxFormData(args))

export default function PdfToDocxPage() {
  const [file, setFile] = useState<File | null>(null)
  const [batchActive, setBatchActive] = useState(false)
  const ocr = useInlineOcrOptions({ enabled: Boolean(file) || batchActive })

  const fileUrl = useObjectUrl(file)

  const job = useFileJob<PdfToDocxArgs>(pdfToDocxSubmitter)

  const ocrModeSummary = ocr.formatSummary('No OCR · converts to .docx')

  const handleSubmit = async () => {
    if (!file || ocr.missingLanguage) return
    await job.submit({
      file,
      ...ocr.submissionFields,
    })
  }

  const handleReset = () => {
    setFile(null)
    ocr.reset()
    job.reset()
  }

  return (
    <>
      <ToolShell
        icon={<FileText className="h-5 w-5" />}
        title='PDF to Word'
        subtitle='Convert PDF pages into editable Microsoft Word (.docx) files.'
        file={file}
        onFileAccepted={setFile}
        onBatchModeChange={setBatchActive}
        supportsBatch
        batch={{
          endpoint: '/api/v1/pdf-to-docx',
          buildFormData: (forFile) =>
            buildPdfToDocxFormData({
              file: forFile,
              ...ocr.submissionFields,
            }),
          concurrency: BATCH_CONCURRENCY,
          operation: 'converted',
        }}
        onReset={handleReset}
        onRetry={job.reset}
        fileMeta={ocrModeSummary}
        job={job}
        onSubmit={handleSubmit}
        submitLabel='Convert to Word'
        submitDisabled={ocr.missingLanguage}
        validationError={ocr.validationError}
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
                Text preview appears after conversion alongside your Word download.
              </p>
            </ScrollableRegion>
          ),
        }}
      />

    </>
  )
}
