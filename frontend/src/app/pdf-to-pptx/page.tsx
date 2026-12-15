'use client'

import { useState } from 'react'
import { Presentation } from 'lucide-react'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { BATCH_CONCURRENCY } from '@/lib/limits'

type SlideMode = 'editable' | 'images'

const SLIDE_MODE_OPTIONS: ReadonlyArray<{
  value: SlideMode
  label: string
  hint: string
}> = [
  {
    value: 'editable',
    label: 'Editable text boxes',
    hint: 'Places selectable text boxes and embedded images onto each slide.',
  },
  {
    value: 'images',
    label: 'Slide images',
    hint: 'Renders each PDF page as a pixel-accurate full-slide image.',
  },
]

type PdfToPptxArgs = {
  file: File
  mode: SlideMode
}

function buildPdfToPptxFormData({ file, mode }: PdfToPptxArgs): FormData {
  return buildSingleFileFormData(file, {
    mode,
  })
}

const pdfToPptxSubmitter = (args: PdfToPptxArgs) =>
  submitJob('/api/v1/pdf-to-pptx', buildPdfToPptxFormData(args))

export default function PdfToPptxPage() {
  const [file, setFile] = useState<File | null>(null)
  const [mode, setMode] = useState<SlideMode>('editable')

  const fileUrl = useObjectUrl(file)
  const job = useFileJob<PdfToPptxArgs>(pdfToPptxSubmitter)

  const selectedOption =
    SLIDE_MODE_OPTIONS.find((opt) => opt.value === mode) ?? SLIDE_MODE_OPTIONS[0]

  const handleSubmit = async () => {
    if (!file) return
    await job.submit({ file, mode })
  }

  const handleReset = () => {
    setFile(null)
    setMode('editable')
    job.reset()
  }

  return (
    <ToolShell
      icon={<Presentation className="h-5 w-5" />}
      title="PDF to PPT"
      subtitle="Convert PDF presentations into editable PowerPoint (.pptx) slides."
      file={file}
      onFileAccepted={setFile}
      supportsBatch
      batch={{
        endpoint: '/api/v1/pdf-to-pptx',
        buildFormData: (forFile) =>
          buildPdfToPptxFormData({ file: forFile, mode }),
        concurrency: BATCH_CONCURRENCY,
        operation: 'converted',
      }}
      onReset={handleReset}
      onRetry={job.reset}
      fileMeta={`${selectedOption.label} · .pptx`}
      job={job}
      onSubmit={handleSubmit}
      submitLabel="Convert to PowerPoint"
      dropzoneHint="Source first page shown for confirmation. Every PDF page becomes one slide."
      busyMessage="Building PowerPoint slides..."
      doneTitle="Conversion Done!"
      doneBody="Your PowerPoint presentation is ready. Click the button below to download."
      downloadLabel="Download PowerPoint"
      errorTitle="Conversion Failed"
      settings={
        <div className="flex flex-col gap-4 min-w-0">
          <span className="text-[13px] font-semibold">01 — Slide mode</span>

          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted">
              Output Format
            </span>
            <div
              role="group"
              aria-label="Output Format"
              className="grid grid-cols-1 gap-1.5"
            >
              {SLIDE_MODE_OPTIONS.map((option) => {
                const active = mode === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setMode(option.value)}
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
            Editable mode preserves selectable text and embedded graphics; pages without text
            automatically fall back to crisp slide images.
          </p>
        </div>
      }
      preview={{
        title: '02 — Source preview',
        aside: 'page 1 → .pptx',
        children: (
          <ScrollableRegion variant="pdf" aria-label="Source document preview">
            <PdfFirstPage url={fileUrl} />
            <p className="mt-2.5 text-center text-xs text-muted">
              Slide dimensions match your PDF page size automatically.
            </p>
          </ScrollableRegion>
        ),
      }}
    />
  )
}
