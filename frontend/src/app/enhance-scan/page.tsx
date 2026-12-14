'use client'

import { useCallback, useState } from 'react'
import { Wand2 } from 'lucide-react'

import PdfPreviewModal from '@/components/PdfPreviewModal'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { BATCH_CONCURRENCY } from '@/lib/limits'
import {
  CLEANUP_MODE_OPTIONS,
  ENHANCE_DPI_OPTIONS,
  type EnhanceCleanupMode,
  type EnhanceDpi,
} from '@/lib/ocr'

interface EnhanceScanArgs {
  file: File
  mode: EnhanceCleanupMode
  deskew: boolean
  removeShadows: boolean
  onlyScannedPages: boolean
  dpi: EnhanceDpi
}

interface EnhanceSummary {
  pagesProcessed: number
  pagesSkippedDigital: number
  maxDeskewDeg: number
}

const CLEANUP_MODE_DESCRIPTIONS: Record<EnhanceCleanupMode, string> = {
  ocr_clean: 'Crisp gray text on white paper',
  bw_print: 'High-contrast print-ready pages',
  color_clean: 'Keep stamps and highlights, remove shadows',
}

function buildEnhanceScanFormData({
  file,
  mode,
  deskew,
  removeShadows,
  onlyScannedPages,
  dpi,
}: EnhanceScanArgs): FormData {
  return buildSingleFileFormData(file, {
    mode,
    deskew,
    remove_shadows: removeShadows,
    only_scanned_pages: onlyScannedPages,
    dpi,
  })
}

function parseEnhanceSummary(headers: Headers): EnhanceSummary | null {
  const processedRaw = headers.get('x-pages-processed')
  const skippedRaw = headers.get('x-pages-skipped-digital')
  const deskewRaw = headers.get('x-max-deskew-deg')
  if (processedRaw === null && skippedRaw === null && deskewRaw === null) {
    return null
  }
  const pagesProcessed = Number.parseInt(processedRaw ?? '0', 10)
  const pagesSkippedDigital = Number.parseInt(skippedRaw ?? '0', 10)
  const maxDeskewDeg = Number.parseFloat(deskewRaw ?? '0')
  return {
    pagesProcessed: Number.isFinite(pagesProcessed) ? pagesProcessed : 0,
    pagesSkippedDigital: Number.isFinite(pagesSkippedDigital) ? pagesSkippedDigital : 0,
    maxDeskewDeg: Number.isFinite(maxDeskewDeg) ? maxDeskewDeg : 0,
  }
}

export default function EnhanceScanPage() {
  const [file, setFile] = useState<File | null>(null)
  const [mode, setMode] = useState<EnhanceCleanupMode>('ocr_clean')
  const [deskew, setDeskew] = useState(true)
  const [removeShadows, setRemoveShadows] = useState(true)
  const [onlyScannedPages, setOnlyScannedPages] = useState(true)
  const [dpi, setDpi] = useState<EnhanceDpi>(300)
  const [summary, setSummary] = useState<EnhanceSummary | null>(null)
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)

  const fileUrl = useObjectUrl(file)

  const enhanceSubmitter = useCallback(async (args: EnhanceScanArgs) => {
    setSummary(null)
    const response = await submitJob('/api/v1/enhance-scan', buildEnhanceScanFormData(args))
    if (response.ok) {
      setSummary(parseEnhanceSummary(response.headers))
    }
    return response
  }, [])

  const job = useFileJob<EnhanceScanArgs>(enhanceSubmitter)

  const activeMode =
    CLEANUP_MODE_OPTIONS.find((option) => option.value === mode) ?? CLEANUP_MODE_OPTIONS[0]

  const handleSubmit = async () => {
    if (!file) return
    await job.submit({
      file,
      mode,
      deskew,
      removeShadows,
      onlyScannedPages,
      dpi,
    })
  }

  const handleReset = () => {
    setFile(null)
    setMode('ocr_clean')
    setDeskew(true)
    setRemoveShadows(true)
    setOnlyScannedPages(true)
    setDpi(300)
    setSummary(null)
    setIsPreviewOpen(false)
    job.reset()
  }

  const handleRetry = () => {
    setSummary(null)
    job.reset()
  }

  const doneBody = (() => {
    if (!summary) {
      return 'Your scanned PDF has been cleaned and straightened without running OCR. Click below to download.'
    }
    const processedLabel = `${summary.pagesProcessed} scanned ${summary.pagesProcessed === 1 ? 'page' : 'pages'}`
    const skippedPart =
      summary.pagesSkippedDigital > 0
        ? `, kept ${summary.pagesSkippedDigital} digital ${summary.pagesSkippedDigital === 1 ? 'page' : 'pages'} untouched`
        : ''
    const deskewPart =
      summary.maxDeskewDeg > 0 ? ` (max deskew ${summary.maxDeskewDeg.toFixed(2)}°)` : ''
    return `Cleaned ${processedLabel}${skippedPart}${deskewPart}. Click below to download.`
  })()

  return (
    <>
      <ToolShell
        icon={<Wand2 className="h-5 w-5" />}
        title="Clean Scans"
        subtitle="Straighten crooked scans, remove phone-camera shadows, and keep digital pages crisp without running OCR."
        file={file}
        onFileAccepted={setFile}
        supportsBatch
        batch={{
          endpoint: '/api/v1/enhance-scan',
          buildFormData: (forFile) =>
            buildEnhanceScanFormData({
              file: forFile,
              mode,
              deskew,
              removeShadows,
              onlyScannedPages,
              dpi,
            }),
          concurrency: BATCH_CONCURRENCY,
          operation: 'enhanced',
        }}
        onReset={handleReset}
        onRetry={handleRetry}
        fileMeta={`${activeMode.label} · ${dpi} DPI`}
        job={job}
        onSubmit={handleSubmit}
        submitLabel="Clean Scan"
        dropzoneHint="Deskew crooked scans and remove camera shadows without waiting for OCR."
        busyMessage="Cleaning scanned pages..."
        doneTitle="Scan Cleaned!"
        doneBody={doneBody}
        downloadLabel="Download Cleaned PDF"
        doneActions={<PreviewAction onClick={() => setIsPreviewOpen(true)} />}
        errorTitle="Scan Cleanup Failed"
        settings={
          <div className="flex flex-col gap-5 min-w-0">
            <div className="border-b border-border pb-3">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-muted">
                01 — Cleanup Settings
              </h2>
            </div>

            <div className="flex flex-col gap-2">
              <span className="text-xs font-medium text-muted">Cleanup mode</span>
              <div
                role="group"
                aria-label="Cleanup mode"
                className="flex flex-col gap-2"
              >
                {CLEANUP_MODE_OPTIONS.map((option) => {
                  const active = mode === option.value
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setMode(option.value)}
                      className={`w-full rounded-lg border p-3 text-left transition-colors focus:outline-none focus:ring-2 focus:ring-ring ${
                        active
                          ? 'border-accent-border bg-accent-subtle'
                          : 'border-border bg-surface hover:border-foreground/30'
                      }`}
                    >
                      <div
                        className={`text-sm font-medium ${
                          active ? 'text-accent-text' : 'text-foreground'
                        }`}
                      >
                        {option.label}
                      </div>
                      <div className="mt-0.5 text-xs text-muted">
                        {CLEANUP_MODE_DESCRIPTIONS[option.value]}
                      </div>
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="space-y-2.5 pt-0.5">
              <label className="flex items-center gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  aria-label="Straighten crooked pages"
                  checked={deskew}
                  onChange={(event) => setDeskew(event.target.checked)}
                  className="h-4 w-4 rounded accent-accent"
                />
                <span className="text-sm text-foreground">Straighten crooked pages</span>
              </label>

              <label className="flex items-center gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  aria-label="Remove shadows"
                  checked={removeShadows}
                  onChange={(event) => setRemoveShadows(event.target.checked)}
                  className="h-4 w-4 rounded accent-accent"
                />
                <span className="text-sm text-foreground">Remove shadows</span>
              </label>

              <label className="flex items-center gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  aria-label="Scanned pages only"
                  checked={onlyScannedPages}
                  onChange={(event) => setOnlyScannedPages(event.target.checked)}
                  className="h-4 w-4 rounded accent-accent"
                />
                <span className="text-sm text-foreground">Scanned pages only</span>
              </label>
            </div>

            <div className="flex flex-col gap-2 pt-0.5">
              <span className="text-xs font-medium text-muted">Resolution</span>
              <div
                role="group"
                aria-label="Resolution"
                className="grid grid-cols-3 gap-2"
              >
                {ENHANCE_DPI_OPTIONS.map((value) => {
                  const active = dpi === value
                  return (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setDpi(value)}
                      className={`rounded-lg border px-2 py-2 text-xs transition-colors focus:outline-none focus:ring-2 focus:ring-ring ${
                        active
                          ? 'border-accent-border bg-accent-subtle font-semibold text-accent-text'
                          : 'border-border bg-surface font-medium text-muted hover:text-foreground'
                      }`}
                    >
                      {`${value} DPI`}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        }
        preview={{
          title: '02 — Scanned page preview',
          aside: `${activeMode.label} · ${dpi} DPI`,
          children: (
            <ScrollableRegion variant="pdf" aria-label="Scanned page preview">
              <PdfFirstPage url={fileUrl} />
              <p className="mt-2.5 text-center text-xs text-muted">
                Digital pages stay untouched when Scanned pages only is enabled.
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
          fileName={job.fileName ?? outputFileName('enhanced', file?.name)}
        />
      )}
    </>
  )
}
