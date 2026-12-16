'use client'

import { useState } from 'react'
import { FileText } from 'lucide-react'
import DocxPreview from '@/components/mammoth/DocxPreview'
import OcrLanguagePicker from '@/components/ocr/OcrLanguagePicker'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { submitJob, buildSingleFileFormData } from '@/lib/api'
import { BATCH_CONCURRENCY } from '@/lib/limits'
import {
  formatLanguageCodes,
  formatLanguageLabels,
  useOcrLanguages,
} from '@/lib/ocr'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { useObjectUrl } from '@/hooks/useObjectUrl'

type PdfToDocxOcrMode = 'auto' | 'always' | 'off'

const PDF_TO_DOCX_OCR_MODE_OPTIONS: ReadonlyArray<{
  value: PdfToDocxOcrMode
  label: string
}> = [
  { value: 'auto', label: 'Auto' },
  { value: 'always', label: 'Always OCR' },
  { value: 'off', label: 'No OCR' },
]

type PdfToDocxArgs = {
  file: File
  language: string
  ocrMode: PdfToDocxOcrMode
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
  const { languages: availableLanguages, maxLanguages, loadedFromServer } = useOcrLanguages()
  const [file, setFile] = useState<File | null>(null)
  const [selectedLanguages, setSelectedLanguages] = useState<string[]>(['eng'])
  const [ocrMode, setOcrMode] = useState<PdfToDocxOcrMode>('auto')
  const [preprocess, setPreprocess] = useState(true)

  const fileUrl = useObjectUrl(file)

  const job = useFileJob<PdfToDocxArgs>(pdfToDocxSubmitter)

  const ocrDisabled = ocrMode === 'off'
  const preprocessDisabled = ocrDisabled || ocrMode === 'always'
  const languageCode = formatLanguageCodes(selectedLanguages)
  const plusLanguageLabels = formatLanguageLabels(selectedLanguages, availableLanguages, ' + ')
  const missingLanguage = !ocrDisabled && selectedLanguages.length === 0

  const ocrModeSummary =
    ocrMode === 'off'
      ? 'No OCR · converts to .docx'
      : `${ocrMode === 'always' ? 'Always OCR' : 'Auto OCR'} · ${plusLanguageLabels || 'No language'}${preprocess ? ' · Clean scans' : ''}`

  const handleSubmit = async () => {
    if (!file || missingLanguage) return
    await job.submit({
      file,
      language: languageCode || 'eng',
      ocrMode,
      preprocess: preprocessDisabled ? false : preprocess,
    })
  }

  const handleReset = () => {
    setFile(null)
    setSelectedLanguages(['eng'])
    setOcrMode('auto')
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
          endpoint: '/api/v1/pdf-to-docx',
          buildFormData: (forFile) =>
            buildPdfToDocxFormData({
              file: forFile,
              language: languageCode || 'eng',
              ocrMode,
              preprocess: preprocessDisabled ? false : preprocess,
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
        submitDisabled={missingLanguage}
        validationError={
          missingLanguage ? 'Select at least one document language.' : null
        }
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

            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-semibold uppercase tracking-wider text-muted">
                OCR Mode
              </span>
              <div
                role="group"
                aria-label="OCR Mode"
                className="grid grid-cols-3 gap-1 rounded-lg border border-border bg-surface p-1"
              >
                {PDF_TO_DOCX_OCR_MODE_OPTIONS.map((option) => {
                  const active = ocrMode === option.value
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        setOcrMode(option.value)
                        if (option.value === 'always') setPreprocess(false)
                      }}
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
                htmlFor="pdf-to-docx-language-search"
                className="text-xs font-semibold uppercase tracking-wider text-muted"
              >
                Document Language
              </label>
              <OcrLanguagePicker
                languages={availableLanguages}
                selected={selectedLanguages}
                onChange={setSelectedLanguages}
                maxLanguages={maxLanguages}
                inputId="pdf-to-docx-language-search"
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
                  preprocessDisabled ? 'cursor-not-allowed' : 'cursor-pointer'
                }`}
              >
                <input
                  type="checkbox"
                  aria-label="Clean up scans before OCR"
                  checked={preprocessDisabled ? false : preprocess}
                  disabled={preprocessDisabled}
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
