'use client'

import { useState } from 'react'
import { FileText } from 'lucide-react'
import DocxPreview from '@/components/mammoth/DocxPreview'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { submitJob, buildSingleFileFormData } from '@/lib/api'
import { BATCH_CONCURRENCY } from '@/lib/limits'
import { PREVIEW_PANE_CLASS } from '@/components/tool/PreviewPane'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { useObjectUrl } from '@/hooks/useObjectUrl'

type PdfToDocxArgs = { file: File; preprocess: boolean }

const pdfToDocxSubmitter = ({ file, preprocess }: PdfToDocxArgs) =>
  submitJob('/api/pdf-to-docx', buildSingleFileFormData(file, { preprocess }))

export default function PdfToDocxPage() {
  const [file, setFile] = useState<File | null>(null)
  const [preprocess, setPreprocess] = useState(true)

  const fileUrl = useObjectUrl(file)

  const job = useFileJob<PdfToDocxArgs>(pdfToDocxSubmitter)

  const handleSubmit = async () => {
    if (!file) return
    await job.submit({ file, preprocess })
  }

  const handleReset = () => {
    setFile(null)
    setPreprocess(true)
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
          endpoint: '/api/pdf-to-docx',
          buildFormData: (forFile) =>
            buildSingleFileFormData(forFile, { preprocess }),
          concurrency: BATCH_CONCURRENCY,
          operation: 'converted',
        }}
        onReset={handleReset}
        onRetry={job.reset}
        fileMeta={`${preprocess ? 'Clean scans + ' : ''}converts to .docx`}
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
          <div className="flex flex-col gap-2">
            <span className="text-[13px] font-semibold">01 — Convert</span>
            <label className="flex items-start gap-2 rounded-lg border border-border bg-surface px-3 py-2.5 text-[13px] font-semibold">
              <input
                type="checkbox"
                aria-label="Clean up scans before PDF to Word"
                checked={preprocess}
                onChange={(event) => setPreprocess(event.target.checked)}
                className="mt-0.5 h-4 w-4 accent-accent"
              />
              <span>
                Clean up scans before OCR
                <span className="mt-0.5 block text-xs font-normal text-muted leading-relaxed">
                  Deskews crooked pages and removes phone-camera shadows before the automatic
                  OCR pass. Digital PDFs are unchanged.
                </span>
              </span>
            </label>
            <p className="text-xs text-muted leading-relaxed">
              Layout and text flow are preserved as editable Word content.
            </p>
          </div>
        }
        preview={{
          title: '02 — Source preview',
          aside: 'page 1 → .docx',
          children: (
            <div className={PREVIEW_PANE_CLASS}>

              <PdfFirstPage url={fileUrl} />
              <p className="mt-2.5 text-center text-xs text-muted">
                Result is a Word file — download only, no in-browser preview.
              </p>
            </div>
          ),
        }}
      />

    </>
  )
}
