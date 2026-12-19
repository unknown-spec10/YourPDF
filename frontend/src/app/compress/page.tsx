'use client'

import { lazy, Suspense, useState } from 'react'
import { ChevronDown, Settings } from 'lucide-react'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import DisclosureSection from '@/components/tool/DisclosureSection'
import ToolShell from '@/components/tool/ToolShell'
import SegmentedControl from '@/components/tool/SegmentedControl'
import { useFileJob } from '@/hooks/useFileJob'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import {
  COMPRESSION_PRESETS,
  DEFAULT_COMPRESSION_PRESET,
  getCompressionPreset,
  type CompressionPresetId,
} from '@/lib/compressionPresets'
import { formatBytes } from '@/lib/format'
import { outputFileName } from '@/lib/filenames'
import { BATCH_CONCURRENCY, TARGET_KB_MAX, TARGET_KB_MIN } from '@/lib/limits'
import { ScrollableRegion } from '@/components/tool/PreviewPane'

// The comparison slider pulls in PDF.js, so it is fetched when the result appears, not when
// the tool page loads.
const PdfBeforeAfter = lazy(() => import('@/components/compare/PdfBeforeAfter'))

type CompressArgs = {
  file: File
  quality?: string
  targetKb?: number
  grayscale: boolean
  linearize: boolean
}

function buildCompressFormData({ file, quality, targetKb, grayscale, linearize }: CompressArgs) {
  return buildSingleFileFormData(
    file,
    targetKb !== undefined
      ? { target_kb: targetKb, grayscale, linearize }
      : { quality: quality ?? 'medium', grayscale, linearize },
  )
}

const compressSubmitter = (args: CompressArgs) =>
  submitJob('/api/v1/compress', buildCompressFormData(args))

const TARGET_PRESETS_KB = [100, 200, 500, 1024] as const

export default function CompressPage() {
  const [file, setFile] = useState<File | null>(null)
  const [batchActive, setBatchActive] = useState(false)
  const [presetId, setPresetId] = useState<CompressionPresetId>(DEFAULT_COMPRESSION_PRESET)
  const [mode, setMode] = useState<'preset' | 'target'>('preset')
  // Keep the raw text so the field can be cleared. Number('') is 0, which made a leading
  // zero reappear on every delete and prevented typing a new value from scratch.
  const [targetKb, setTargetKb] = useState('200')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [grayscale, setGrayscale] = useState(false)
  const [linearize, setLinearize] = useState(false)

  const job = useFileJob<CompressArgs>(compressSubmitter)
  const preset = getCompressionPreset(presetId)
  const isTarget = mode === 'target'
  const targetKbValue = Number(targetKb)
  const targetValid =
    /^[0-9]+$/.test(targetKb) && targetKbValue >= TARGET_KB_MIN && targetKbValue <= TARGET_KB_MAX
  const estimated = file && !isTarget ? formatBytes(file.size * preset.pdfFactor) : null
  const alreadyOptimized = job.noticeCode === 'ALREADY_OPTIMIZED'
  // Lossless results render pixel-identically, so a comparison slider can only
  // look broken; lossy (Ghostscript) or grayscale results show a visible change.
  const isLosslessResult = job.compressionStrategy?.startsWith('lossless_pypdf') ?? false
  const sizeDelta =
    file && job.resultBlob
      ? `${formatBytes(file.size)} \u2192 ${formatBytes(job.resultBlob.size)}`
      : null

  const fileMetaParts = [
    isTarget ? `Target ≤ ${targetKb} KB` : `${preset.label} · ${preset.pdfSubtitle}`,
    ...(grayscale ? ['Grayscale'] : []),
    ...(linearize ? ['Fast Web View'] : []),
  ]
  const fileMeta = fileMetaParts.join(' · ')

  const handleSubmit = async () => {
    if (!file) return
    if (isTarget && !targetValid) return
    await job.submit(
      isTarget
        ? { file, targetKb: targetKbValue, grayscale, linearize }
        : { file, quality: preset.pdfLevel, grayscale, linearize },
    )
  }

  const handleReset = () => {
    setFile(null)
    setBatchActive(false)
    setPresetId(DEFAULT_COMPRESSION_PRESET)
    setMode('preset')
    setTargetKb('200')
    setShowAdvanced(false)
    setGrayscale(false)
    setLinearize(false)
    job.reset()
  }

  const handleBatchEscalate = () => {
    setFile(null)
    job.reset()
  }
  const hasUnsavedChanges =
    (Boolean(file) || batchActive) &&
    (presetId !== DEFAULT_COMPRESSION_PRESET ||
      mode !== 'preset' ||
      targetKb !== '200' ||
      grayscale ||
      linearize)

  return (
    <ToolShell
        icon={<Settings className="h-5 w-5" />}
        title="Compress PDF"
        subtitle="Reduce file size with balanced quality for sharing and storage."
        file={file}
        onFileAccepted={setFile}
        onBatchModeChange={setBatchActive}
        hasUnsavedChanges={hasUnsavedChanges}
        supportsBatch
        batch={{
          endpoint: '/api/v1/compress',
          buildFormData: (forFile) =>
            buildCompressFormData(
              isTarget
                ? { file: forFile, targetKb: targetKbValue, grayscale, linearize }
                : { file: forFile, quality: preset.pdfLevel, grayscale, linearize },
            ),
          concurrency: BATCH_CONCURRENCY,
          operation: 'compressed',
        }}
        onReset={handleReset}
        onBatchEscalate={handleBatchEscalate}
        onRetry={job.reset}
        fileMeta={fileMeta}
        job={job}
        onSubmit={handleSubmit}
        submitLabel={isTarget ? 'Compress to target' : 'Compress PDF'}
        submitDisabled={isTarget && !targetValid}
        validationError={
          isTarget && !targetValid
            ? `Target size must be between ${TARGET_KB_MIN} and ${TARGET_KB_MAX} KB.`
            : undefined
        }
        dropzoneHint="Pick a compression preset or a target file size. Target mode searches for the best result at or below it."
        busyMessage={isTarget ? 'Compressing to target size...' : 'Compressing PDF...'}
        doneTitle={
          isTarget
            ? job.noticeCode === 'TARGET_NOT_REACHED'
              ? 'Best Effort Result'
              : 'Target Reached!'
            : alreadyOptimized
              ? 'Already Optimized'
              : 'Compression Done!'
        }
        doneBody={
          <>
            {isTarget
              ? job.noticeCode === 'TARGET_NOT_REACHED'
                ? `The PDF could not be reduced to ${targetKb} KB. The smallest result we could produce is below.`
                : `The compressed PDF meets your ${targetKb} KB target.`
              : alreadyOptimized
                ? 'Compression would have made this file larger, so the original PDF was returned.'
                : 'Your compressed PDF is ready. Click the button below to download.'}
            {sizeDelta ? (
              <span className="mt-2 block font-mono text-xs tabular-nums text-muted">
                {sizeDelta}
                {isTarget ? ` · target ${targetKb} KB` : ''}
              </span>
            ) : null}
          </>
        }
        downloadLabel="Download PDF"
        enablePdfPreview
        previewFileName={outputFileName('compressed', file?.name)}
        doneCompare={
          file && job.resultBlob && (grayscale || (!alreadyOptimized && !isLosslessResult)) ? (
            <Suspense
              fallback={
                <div className="flex min-h-[220px] items-center justify-center rounded-xl border border-dashed border-border bg-surface text-xs text-muted">
                  Loading comparison…
                </div>
              }
            >
              <PdfBeforeAfter
                beforeFile={file}
                afterBlob={job.resultBlob}
                initialZoom="200"
                beforeLabel={`Before • ${formatBytes(file.size)}`}
                afterLabel={`After • ${formatBytes(job.resultBlob.size)}`}
              />
            </Suspense>
          ) : null
        }
        errorTitle="Processing Failed"
        settings={
          <>
            <SegmentedControl
              label="01 — Compression"
              options={[
                { value: 'preset', label: 'Preset' },
                { value: 'target', label: 'Target size' },
              ]}
              value={mode}
              onChange={setMode}
            />

            {isTarget ? (
              <div className="flex flex-col gap-2.5 rounded-xl bg-background border border-border p-3">
                <label htmlFor="target-kb" className="text-[13px] font-semibold">
                  Target size (KB)
                </label>
                <input
                  id="target-kb"
                  type="number"
                  min={TARGET_KB_MIN}
                  max={TARGET_KB_MAX}
                  value={targetKb}
                  onChange={(event) => setTargetKb(event.target.value)}
                  className="w-full h-11 px-3.5 rounded-lg border border-input-border bg-surface text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors text-sm tabular-nums"
                />
                <div className="grid grid-cols-4 gap-2">
                  {TARGET_PRESETS_KB.map((kb) => (
                    <button
                      key={kb}
                      type="button"
                      onClick={() => setTargetKb(String(kb))}
                      aria-pressed={targetKbValue === kb}
                      className={`py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                        targetKbValue === kb
                          ? 'bg-accent/10 border-accent text-accent-text'
                          : 'border-border hover:border-accent/50'
                      }`}
                    >
                      {kb >= 1024 ? '1 MB' : `${kb} KB`}
                    </button>
                  ))}
                </div>
                <p className="text-xs text-muted leading-relaxed">
                  We test compression levels from lightest to strongest and stop at the first
                  result at or below your target. If the PDF cannot reach it, the smallest result
                  is returned with a notice. Best for image-heavy PDFs; text-only files can only
                  shrink so far.
                </p>
                {!targetValid && (
                  <p className="text-xs text-danger leading-relaxed">
                    Target must be between {TARGET_KB_MIN} and {TARGET_KB_MAX} KB.
                  </p>
                )}
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                <SegmentedControl
                  label="Compression level"
                  labelClassName="text-xs font-medium text-muted"
                  options={COMPRESSION_PRESETS.map((item) => ({
                    value: item.id,
                    label: item.label,
                    description: `${item.pdfSubtitle} · ${item.pdfReduction} smaller`,
                  }))}
                  value={presetId}
                  onChange={setPresetId}
                  groupClassName="flex flex-col gap-2"
                  optionClassName={(selected) =>
                    `w-full rounded-xl border px-3.5 py-2.5 text-left transition-colors cursor-pointer ${
                      selected
                        ? 'border-accent bg-accent/10 text-foreground'
                        : 'border-border bg-surface hover:border-accent/50'
                    }`
                  }
                  optionLabelClassName="block text-[13px] font-semibold"
                  descriptionClassName="block text-xs text-muted font-normal mt-0.5"
                />
                <div className="flex flex-col gap-1.5 text-xs leading-relaxed">
                  <p className="text-muted">{preset.pdfDescription}</p>
                  {estimated && (
                    <p className="text-accent font-semibold">
                      Estimated size: ~{estimated} ({preset.pdfReduction} smaller)
                    </p>
                  )}
                </div>
              </div>
            )}

            <DisclosureSection
              open={showAdvanced}
              onToggle={() => setShowAdvanced((prev) => !prev)}
              label="Advanced options"
              icon={
                <ChevronDown
                  className={`h-4 w-4 text-muted transition-transform duration-200 ${
                    showAdvanced ? 'rotate-180' : ''
                  }`}
                  aria-hidden="true"
                />
              }
              className="shrink-0 rounded-xl border border-border bg-surface"
              buttonClassName="w-full px-3.5 py-2.5 flex flex-row-reverse items-center justify-between text-left text-[13px] font-semibold text-foreground hover:text-accent transition-colors cursor-pointer"
              panelClassName="px-3.5 pb-3.5 pt-2.5 flex flex-col gap-3 border-t border-border"
            >
              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={grayscale}
                  onChange={(event) => setGrayscale(event.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 rounded border border-input-border bg-surface accent-accent cursor-pointer"
                />
                <span className="flex flex-col gap-0.5">
                  <span className="text-[13px] font-medium text-foreground">
                    Convert to grayscale
                  </span>
                  <span className="text-xs text-muted leading-relaxed">
                    Converts color images and graphics to shades of gray for smaller scans.
                  </span>
                </span>
              </label>

              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={linearize}
                  onChange={(event) => setLinearize(event.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 rounded border border-input-border bg-surface accent-accent cursor-pointer"
                />
                <span className="flex flex-col gap-0.5">
                  <span className="text-[13px] font-medium text-foreground">
                    Optimize for Fast Web View
                  </span>
                  <span className="text-xs text-muted leading-relaxed">
                    Linearizes the PDF so page one renders before the full file downloads.
                  </span>
                </span>
              </label>
            </DisclosureSection>
          </>
        }
        preview={{
          title: '02 — First page preview',
          aside: isTarget ? `Target ≤ ${targetKb} KB` : `${preset.label} · ${preset.pdfSubtitle}`,
          children: (
            <ScrollableRegion variant="pdf" aria-label="First page preview">
              <PdfFirstPage file={file} />
              <p className="mt-2.5 text-center text-xs text-muted">
                Compression preserves layout. Download the result to verify final size and quality.
              </p>
            </ScrollableRegion>
          ),
        }}
      />
  )
}
