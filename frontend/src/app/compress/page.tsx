'use client'

import { lazy, Suspense, useState } from 'react'
import { motion } from 'framer-motion'
import { Settings } from 'lucide-react'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { outputFileName } from '@/lib/filenames'
import { LIGHT_BATCH_CONCURRENCY, TARGET_KB_MAX, TARGET_KB_MIN } from '@/lib/limits'
import { PREVIEW_PANE_CLASS } from '@/components/tool/PreviewPane'

// The comparison slider pulls in PDF.js, so it is fetched when the result appears, not when
// the tool page loads.
const PdfBeforeAfter = lazy(() => import('@/components/compare/PdfBeforeAfter'))

type CompressArgs = { file: File; quality?: string; targetKb?: number }

const compressSubmitter = ({ file, quality, targetKb }: CompressArgs) =>
  submitJob(
    '/api/compress',
    buildSingleFileFormData(
      file,
      targetKb !== undefined ? { target_kb: targetKb } : { quality: quality ?? 'medium' },
    ),
  )

const TARGET_PRESETS_KB = [100, 200, 500, 1024] as const

const LEVELS = {
  low: { label: 'Low', qualityLabel: 'Print quality', factor: 0.8, reduction: '~20%' },
  medium: { label: 'Medium', qualityLabel: 'Balanced quality', factor: 0.4, reduction: '~60%' },
  high: { label: 'High', qualityLabel: 'Smallest file', factor: 0.2, reduction: '~80%' },
} as const

type Quality = keyof typeof LEVELS

export default function CompressPage() {
  const [file, setFile] = useState<File | null>(null)
  const [quality, setQuality] = useState<Quality>('medium')
  const [mode, setMode] = useState<'preset' | 'target'>('preset')
  // Keep the raw text so the field can be cleared. Number('') is 0, which made a leading
  // zero reappear on every delete and prevented typing a new value from scratch.
  const [targetKb, setTargetKb] = useState('200')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)

  const job = useFileJob<CompressArgs>(compressSubmitter)
  const level = LEVELS[quality]
  const isTarget = mode === 'target'
  const targetKbValue = Number(targetKb)
  const targetValid =
    /^[0-9]+$/.test(targetKb) && targetKbValue >= TARGET_KB_MIN && targetKbValue <= TARGET_KB_MAX
  const estimated = file && !isTarget ? formatBytes(file.size * level.factor) : null
  const alreadyOptimized = job.noticeCode === 'ALREADY_OPTIMIZED'
  const sizeDelta =
    file && job.resultBlob
      ? `${formatBytes(file.size)} \u2192 ${formatBytes(job.resultBlob.size)}`
      : null

  const handleSubmit = async () => {
    if (!file) return
    if (isTarget && !targetValid) return
    await job.submit(isTarget ? { file, targetKb: targetKbValue } : { file, quality })
  }

  const handleReset = () => {
    setFile(null)
    setIsPreviewOpen(false)
    job.reset()
  }

  return (
    <>
      <ToolShell
        icon={<Settings className="h-5 w-5" />}
        title="Compress PDF"
        subtitle="Reduce file size with balanced quality for sharing and storage."
        file={file}
        onFileAccepted={setFile}
        supportsBatch
        batch={{
          endpoint: '/api/compress',
          buildFormData: (forFile) =>
            buildSingleFileFormData(
              forFile,
              isTarget ? { target_kb: targetKbValue } : { quality },
            ),
          concurrency: LIGHT_BATCH_CONCURRENCY,
          operation: 'compressed',
        }}
        onReset={handleReset}
        onRetry={job.reset}
        fileMeta={isTarget ? `Target ≤ ${targetKb} KB` : `${level.label} · ${level.qualityLabel}`}
        job={job}
        onSubmit={handleSubmit}
        submitLabel={isTarget ? 'Compress to target' : 'Compress PDF'}
        submitDisabled={isTarget && !targetValid}
        validationError={
          isTarget && !targetValid
            ? `Target size must be between ${TARGET_KB_MIN} and ${TARGET_KB_MAX} KB.`
            : undefined
        }
        dropzoneHint="Pick a quality preset or a target file size. Target mode searches for the best result at or below it."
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
        doneActions={<PreviewAction onClick={() => setIsPreviewOpen(true)} />}
        doneCompare={
          file && job.resultBlob && !alreadyOptimized ? (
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
                beforeLabel={`Before • ${formatBytes(file.size)}`}
                afterLabel={`After • ${formatBytes(job.resultBlob.size)}`}
              />
            </Suspense>
          ) : null
        }
        errorTitle="Processing Failed"
        settings={
          <>
            <span className="text-[13px] font-semibold">01 — Compression</span>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setMode('preset')}
                aria-pressed={!isTarget}
                className={`py-2 px-2 rounded-lg text-[13px] font-semibold border transition-colors cursor-pointer ${
                  !isTarget ? 'bg-accent/10 border-accent text-accent' : 'border-border hover:border-accent/50'
                }`}
              >
                Quality preset
              </button>
              <button
                type="button"
                onClick={() => setMode('target')}
                aria-pressed={isTarget}
                className={`py-2 px-2 rounded-lg text-[13px] font-semibold border transition-colors cursor-pointer ${
                  isTarget ? 'bg-accent/10 border-accent text-accent' : 'border-border hover:border-accent/50'
                }`}
              >
                Target size
              </button>
            </div>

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
                  className="w-full h-11 px-3.5 rounded-lg border border-border bg-surface text-foreground placeholder-muted focus:outline-none focus:border-accent transition-colors text-sm tabular-nums"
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
                          ? 'bg-accent/10 border-accent text-accent'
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
              <div>
                <button
                  type="button"
                  onClick={() => setShowAdvanced(!showAdvanced)}
                  className="inline-flex items-center gap-2 text-[13px] font-semibold text-muted hover:text-foreground transition-colors cursor-pointer"
                >
                  <Settings className="h-4 w-4" />
                  <span>Advanced options</span>
                </button>

                {showAdvanced ? (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    className="mt-2.5 flex flex-col gap-2.5 rounded-xl bg-background border border-border p-3"
                  >
                    <span className="text-[13px] font-semibold">Compression Level</span>
                    <div className="grid grid-cols-3 gap-2">
                      {(Object.keys(LEVELS) as Quality[]).map((key) => (
                        <button
                          key={key}
                          type="button"
                          onClick={() => setQuality(key)}
                          className={`py-2 px-2 rounded-lg text-[13px] font-semibold border transition-colors cursor-pointer ${
                            quality === key
                              ? 'bg-accent/10 border-accent text-accent'
                              : 'border-border hover:border-accent/50'
                          }`}
                        >
                          {LEVELS[key].label}
                        </button>
                      ))}
                    </div>
                    <span className="text-xs text-muted leading-relaxed flex flex-col gap-1.5">
                      <span>
                        <strong>
                          {level.label} Compression ({level.qualityLabel})
                        </strong>
                        :{' '}
                        {quality === 'low'
                          ? 'Minimal compression, highest print quality. Recommended for printing.'
                          : quality === 'medium'
                            ? 'Balanced compression and quality. Recommended for e-books and general use.'
                            : 'Maximum file size reduction. Recommended for web and screens.'}
                      </span>
                      {estimated && (
                        <span className="text-accent font-semibold">
                          Estimated size: ~{estimated} ({level.reduction} reduction)
                        </span>
                      )}
                    </span>
                  </motion.div>
                ) : (
                  <p className="mt-1.5 text-xs text-muted leading-relaxed">
                    {level.label} ({level.qualityLabel}){estimated ? ` \u00b7 ~${estimated} estimated.` : '.'}
                  </p>
                )}
              </div>
            )}
          </>
        }
        preview={{
          title: '02 — First page preview',
          aside: isTarget ? `Target ≤ ${targetKb} KB` : `${level.label} · ${level.qualityLabel}`,
          children: (
            <div className={PREVIEW_PANE_CLASS}>
              <PdfFirstPage file={file} />
              <p className="mt-2.5 text-center text-xs text-muted">
                Compression preserves layout. Download the result to verify final size and quality.
              </p>
            </div>
          ),
        }}
      />

      {job.isDone && job.downloadUrl && (
        <PdfPreviewModal
          isOpen={isPreviewOpen}
          onClose={() => setIsPreviewOpen(false)}
          pdfUrl={job.downloadUrl}
          fileName={outputFileName('compressed', file?.name)}
        />
      )}
    </>
  )
}
