'use client'

import { useState } from 'react'
import { Eye } from 'lucide-react'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { outputFileName } from '@/lib/filenames'
import { submitJob, buildSingleFileFormData } from '@/lib/api'
import { BATCH_CONCURRENCY } from '@/lib/limits'
import { OCR_LANGUAGE_LABELS, OCR_LANGUAGE_OPTIONS } from '@/lib/ocr'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { useObjectUrl } from '@/hooks/useObjectUrl'

type OcrArgs = { file: File; language: string; preprocess: boolean }

const ocrSubmitter = ({ file, language, preprocess }: OcrArgs) =>
  submitJob('/api/ocr', buildSingleFileFormData(file, { language, preprocess }))

export default function OcrPage() {
  const [file, setFile] = useState<File | null>(null)
  const [language, setLanguage] = useState('eng')
  const [preprocess, setPreprocess] = useState(true)
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)

  const fileUrl = useObjectUrl(file)

  const job = useFileJob<OcrArgs>(ocrSubmitter)

  const handleSubmit = async () => {
    if (!file) return
    await job.submit({ file, language, preprocess })
  }

  const handleReset = () => {
    setFile(null)
    setLanguage('eng')
    setPreprocess(true)
    setIsPreviewOpen(false)
    job.reset()
  }

  return (
    <>
      <ToolShell
        icon={<Eye className="h-5 w-5" />}
        title='OCR PDF'
        subtitle='Convert scanned PDFs into searchable documents in English, Hindi, or Bengali.'
        file={file}
        onFileAccepted={setFile}
        supportsBatch
        batch={{
          endpoint: '/api/ocr',
          buildFormData: (forFile) =>
            buildSingleFileFormData(forFile, { language, preprocess }),
          concurrency: BATCH_CONCURRENCY,
          operation: 'ocr',
        }}
        onReset={handleReset}
        onRetry={job.reset}
        fileMeta={`${preprocess ? 'Clean + ' : ''}${OCR_LANGUAGE_LABELS[language] ?? language}`}
        job={job}
        onSubmit={handleSubmit}
        submitLabel='Make Searchable'
        dropzoneHint='OCR adds a searchable text layer to scanned pages.'
        busyMessage='Processing scanned layout... (this can take a few minutes for larger files)'
        doneTitle='OCR Finished!'
        doneBody='Your document now has a copy-pasteable searchable text layer. Click below to download.'
        downloadLabel='Download Searchable PDF'
        doneActions={<PreviewAction onClick={() => setIsPreviewOpen(true)} />}
        errorTitle='OCR Failed'
        settings={
          <div className='flex flex-col gap-1.5 min-w-0'>
            <label className='flex flex-col gap-1.5 text-[13px] font-semibold'>
              <span>01 — Document Language</span>
              <select
                aria-label='Document language'
                value={language}
                onChange={(event) => setLanguage(event.target.value)}
                className='h-11 w-full rounded-lg border border-border bg-surface px-3 text-sm text-foreground focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none'
              >
                {OCR_LANGUAGE_OPTIONS.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className='flex items-start gap-2 rounded-lg border border-border bg-surface px-3 py-2.5 text-[13px] font-semibold'>
              <input
                type='checkbox'
                aria-label='Clean up scans before OCR'
                checked={preprocess}
                onChange={(event) => setPreprocess(event.target.checked)}
                className='mt-0.5 h-4 w-4 accent-accent'
              />
              <span>
                <span className='inline-flex items-center gap-1.5'>
                  Clean up scans before OCR
                  <span
                    role='img'
                    aria-label='Scan cleanup deskews crooked pages, removes phone-camera shadows, and leaves digital pages untouched. It changes scanned pages to clean grayscale, so turn it off if you need the original scan appearance.'
                    title='Deskews crooked pages, removes phone-camera shadows, and leaves digital pages untouched. It changes scanned pages to clean grayscale, so turn it off if you need the original scan appearance.'
                    className='inline-flex h-4 w-4 cursor-help items-center justify-center rounded-full border border-border text-[10px] font-bold text-muted'
                  >
                    ?
                  </span>
                </span>
                <span className='mt-0.5 block text-xs font-normal text-muted leading-relaxed'>
                  Deskews crooked pages, removes phone-camera shadows, and keeps digital pages
                  untouched. Turn it off to keep the original scan appearance.
                </span>
              </span>
            </label>
            <p className='text-xs text-muted leading-relaxed'>
              Choose the language of the scanned text. English is always available; Hindi and
              Bengali require those packs on the server. If a pack is missing, the job returns an
              error naming it. Mixed English documents work best with an English + … option.
            </p>
          </div>
        }
        preview={{
          title: '02 — Scanned page preview',
          aside: OCR_LANGUAGE_LABELS[language] ?? language,
          children: (
            <ScrollableRegion variant="pdf" aria-label="Scanned page preview">
              <PdfFirstPage url={fileUrl} />
              <p className='mt-2.5 text-center text-xs text-muted'>
                Output keeps the same layout with selectable, copy-pasteable text.
              </p>
            </ScrollableRegion>
          ),
        }}
      />

      {job.isDone && job.downloadUrl && (
        <PdfPreviewModal
          isOpen={isPreviewOpen}
          onClose={() => setIsPreviewOpen(false)}
          pdfUrl={job.downloadUrl}
          fileName={outputFileName('ocr', file?.name)}
        />
      )}
    </>
  )
}
