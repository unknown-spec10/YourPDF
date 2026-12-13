'use client'

import { useState } from 'react'
import { FileText } from 'lucide-react'
import DocxPreview from '@/components/mammoth/DocxPreview'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { submitJob, buildSingleFileFormData } from '@/lib/api'
import { BATCH_CONCURRENCY } from '@/lib/limits'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { useObjectUrl } from '@/hooks/useObjectUrl'

const pdfToDocxSubmitter = (file: File) =>
  submitJob('/api/v1/pdf-to-docx', buildSingleFileFormData(file, { preprocess: true }))

export default function PdfToDocxPage() {
  const [file, setFile] = useState<File | null>(null)

  const fileUrl = useObjectUrl(file)

  const job = useFileJob<File>(pdfToDocxSubmitter)

  const handleSubmit = async () => {
    if (!file) return
    await job.submit(file)
  }

  const handleReset = () => {
    setFile(null)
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
        supportsBatch
        batch={{
          endpoint: '/api/v1/pdf-to-docx',
          buildFormData: (forFile) =>
            buildSingleFileFormData(forFile, { preprocess: true }),
          concurrency: BATCH_CONCURRENCY,
          operation: 'converted',
        }}
        onReset={handleReset}
        onRetry={job.reset}
        fileMeta='clean scans + converts to .docx'
        job={job}
        onSubmit={handleSubmit}
        submitLabel='Convert to Word'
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
          <>
            <span className="text-[13px] font-semibold">01 — Convert</span>
            <p className="text-xs text-muted leading-relaxed">
              Scans are cleaned automatically before OCR: deskewed, shadow-normalized, and
              denoised. Digital PDFs are left unchanged. Layout and text flow are preserved as
              editable Word content.
            </p>
          </>
        }
        preview={{
          title: '02 — Source preview',
          aside: 'page 1 → .docx',
          children: (
            <ScrollableRegion variant="pdf" aria-label="Source document preview">
              <PdfFirstPage url={fileUrl} />
              <p className="mt-2.5 text-center text-xs text-muted">
                Source first page shown for confirmation. An editable Word text preview appears
                after conversion.
              </p>
            </ScrollableRegion>
          ),
        }}
      />

    </>
  )
}
