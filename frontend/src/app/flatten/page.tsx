'use client'

import { useState } from 'react'
import { Info, Layers2 } from 'lucide-react'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import SegmentedControl from '@/components/tool/SegmentedControl'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { BATCH_CONCURRENCY } from '@/lib/limits'

type FlattenMode = 'all' | 'custom'

type FlattenArgs = {
  file: File
  flattenForms: boolean
  flattenAnnotations: boolean
}

function buildFlattenFormData({ file, flattenForms, flattenAnnotations }: FlattenArgs) {
  return buildSingleFileFormData(file, {
    flatten_forms: flattenForms,
    flatten_annotations: flattenAnnotations,
  })
}

const flattenSubmitter = (args: FlattenArgs) =>
  submitJob('/api/v1/flatten', buildFlattenFormData(args))

export default function FlattenPage() {
  const [file, setFile] = useState<File | null>(null)
  const [mode, setMode] = useState<FlattenMode>('all')
  const [flattenForms, setFlattenForms] = useState(true)
  const [flattenAnnotations, setFlattenAnnotations] = useState(true)
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)

  const job = useFileJob<FlattenArgs>(flattenSubmitter)
  const hasSelection = flattenForms || flattenAnnotations
  const downloadFileName = outputFileName('flattened', file?.name)

  const fileMeta =
    flattenForms && flattenAnnotations
      ? 'Form fields & annotations'
      : flattenForms
        ? 'Form fields only'
        : flattenAnnotations
          ? 'Annotations & comments only'
          : 'No flatten targets selected'

  const handleModeChange = (nextMode: FlattenMode) => {
    setMode(nextMode)
    if (nextMode === 'all') {
      setFlattenForms(true)
      setFlattenAnnotations(true)
    }
  }

  const handleToggleForms = (checked: boolean) => {
    setFlattenForms(checked)
    setMode(checked && flattenAnnotations ? 'all' : 'custom')
  }

  const handleToggleAnnotations = (checked: boolean) => {
    setFlattenAnnotations(checked)
    setMode(flattenForms && checked ? 'all' : 'custom')
  }

  const handleSubmit = async () => {
    if (!file || !hasSelection) return
    await job.submit({ file, flattenForms, flattenAnnotations })
  }

  const handleReset = () => {
    setFile(null)
    setMode('all')
    setFlattenForms(true)
    setFlattenAnnotations(true)
    setIsPreviewOpen(false)
    job.reset()
  }

  return (
    <>
      <ToolShell
        icon={<Layers2 className="h-5 w-5" />}
        title="Flatten PDF"
        subtitle="Lock filled form fields and annotations into static page content."
        file={file}
        onFileAccepted={setFile}
        supportsBatch
        batch={{
          endpoint: '/api/v1/flatten',
          buildFormData: (forFile) =>
            buildFlattenFormData({ file: forFile, flattenForms, flattenAnnotations }),
          concurrency: BATCH_CONCURRENCY,
          operation: 'flattened',
        }}
        onReset={handleReset}
        onRetry={job.reset}
        fileMeta={fileMeta}
        job={job}
        onSubmit={handleSubmit}
        submitLabel="Flatten PDF"
        submitDisabled={!hasSelection}
        validationError={
          !hasSelection ? 'Select at least one option to flatten (form fields or annotations).' : undefined
        }
        dropzoneHint="Lock interactive AcroForm fields and review annotations into static, searchable vector page content."
        busyMessage="Flattening PDF..."
        doneTitle="PDF Flattened!"
        doneBody="Your selected form fields and annotations are now baked into static page content. Click below to download."
        downloadLabel="Download Flattened PDF"
        doneActions={<PreviewAction onClick={() => setIsPreviewOpen(true)} />}
        errorTitle="Flattening Failed"
        settings={
          <>
            <SegmentedControl
              label="01 — Flatten options"
              options={[
                { value: 'all', label: 'Flatten all' },
                { value: 'custom', label: 'Custom' },
              ]}
              value={mode}
              onChange={handleModeChange}
            />

            <div className="rounded-xl border border-border bg-surface divide-y divide-border">
              <label className="flex items-start gap-3 p-3.5 cursor-pointer select-none">
                <input
                  id="flatten-forms"
                  type="checkbox"
                  checked={flattenForms}
                  onChange={(event) => handleToggleForms(event.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 rounded border border-input-border bg-surface accent-accent cursor-pointer"
                />
                <span className="flex flex-col gap-0.5">
                  <span className="text-[13px] font-semibold text-foreground">Form fields</span>
                  <span className="text-xs text-muted leading-relaxed">
                    Bake filled text boxes, checkboxes, and dropdowns into static page content.
                  </span>
                </span>
              </label>

              <label className="flex items-start gap-3 p-3.5 cursor-pointer select-none">
                <input
                  id="flatten-annotations"
                  type="checkbox"
                  checked={flattenAnnotations}
                  onChange={(event) => handleToggleAnnotations(event.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 rounded border border-input-border bg-surface accent-accent cursor-pointer"
                />
                <span className="flex flex-col gap-0.5">
                  <span className="text-[13px] font-semibold text-foreground">
                    Annotations &amp; comments
                  </span>
                  <span className="text-xs text-muted leading-relaxed">
                    Merge sticky notes, highlights, and markup stamps into the page.
                  </span>
                </span>
              </label>
            </div>

            <div className="flex items-start gap-2.5 rounded-xl border border-border bg-surface/60 px-3.5 py-3">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
              <p className="text-xs text-muted leading-relaxed">
                Keeps text crisp and searchable. Digital signatures will be invalidated if present.
              </p>
            </div>
          </>
        }
        preview={{
          title: '02 — First page preview',
          aside: 'Vector flatten',
          children: (
            <ScrollableRegion variant="pdf" aria-label="First page preview">
              <PdfFirstPage file={file} />
              <p className="mt-2.5 text-center text-xs text-muted">
                Flattening preserves layout and searchable text. Download the result to verify.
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
          fileName={downloadFileName}
        />
      )}
    </>
  )
}
