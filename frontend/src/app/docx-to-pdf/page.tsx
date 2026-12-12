'use client'

import { useState } from 'react'
import { FileText } from 'lucide-react'
import DocxPreview from '@/components/mammoth/DocxPreview'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { outputFileName } from '@/lib/filenames'
import { submitJob, buildSingleFileFormData } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { BATCH_CONCURRENCY } from '@/lib/limits'

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

const docxToPdfSubmitter = (file: File) =>
  submitJob('/api/v1/docx-to-pdf', buildSingleFileFormData(file))

export default function DocxToPdfPage() {
  const [file, setFile] = useState<File | null>(null)
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)

  const job = useFileJob<File>(docxToPdfSubmitter)

  const handleSubmit = async () => {
    if (!file) return
    await job.submit(file)
  }

  const handleReset = () => {
    setFile(null)
    setIsPreviewOpen(false)
    job.reset()
  }

  return (
    <>
      <ToolShell
        icon={<FileText className="h-5 w-5" />}
        title='Word to PDF'
        subtitle='Convert Microsoft Word (.docx) documents into high-quality PDFs.'
        accept={{ [DOCX_MIME]: ['.docx'] }}
        replaceAccept={`.docx,${DOCX_MIME}`}
        dropzoneText='Drop your Word document (.docx) here'
        file={file}
        onFileAccepted={setFile}
        supportsBatch
        batch={{
          endpoint: '/api/v1/docx-to-pdf',
          buildFormData: (forFile) => buildSingleFileFormData(forFile),
          concurrency: BATCH_CONCURRENCY,
          operation: 'converted',
        }}
        onReset={handleReset}
        onRetry={job.reset}
        fileMeta='.docx'
        job={job}
        onSubmit={handleSubmit}
        submitLabel='Convert to PDF'
        dropzoneHint='Single .docx file converts to a print-ready PDF.'
        busyMessage='Converting document to PDF...'
        doneTitle='Conversion Done!'
        doneBody='Your PDF file is ready. Click the button below to download.'
        downloadLabel='Download PDF'
        doneActions={<PreviewAction onClick={() => setIsPreviewOpen(true)} />}
        errorTitle='Conversion Failed'
        settings={
          <p className="text-xs text-muted leading-relaxed">
            No options to tune. Convert the document as-is into a high-quality PDF.
          </p>
        }
        preview={{
          title: 'Selected document',
          aside: '1 file',
          children: file && (
            <>
              <div className="flex items-center gap-3 min-w-0 rounded-lg border border-border bg-background p-4">
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent-text">
                  <FileText className="h-5 w-5" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className="truncate text-sm font-semibold tracking-tight">{file.name}</p>
                  <p className="mt-0.5 font-mono text-[11px] tabular-nums text-muted">
                    {formatBytes(file.size)} · Word document
                  </p>
                </div>
              </div>
              <DocxPreview
                source={file}
                unavailableText="Live preview unavailable for this file. Verify the name and size above, then convert."
                caption="Live preview rendered from the document text. Formatting may differ slightly from the converted PDF."
              />
            </>
          ),
        }}
      />

      {job.isDone && job.downloadUrl && (
        <PdfPreviewModal
          isOpen={isPreviewOpen}
          onClose={() => setIsPreviewOpen(false)}
          pdfUrl={job.downloadUrl}
          fileName={outputFileName('converted', file?.name)}
        />
      )}
    </>
  )
}
