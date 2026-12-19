'use client'

import { useState } from 'react'
import { Image as ImageIcon } from 'lucide-react'
import ImageResultCompare from '@/components/compare/ImageResultCompare'
import ImageSourcePreview from '@/components/tool/ImageSourcePreview'
import MetadataStripBadge from '@/components/tool/MetadataStripBadge'
import SegmentedControl from '@/components/tool/SegmentedControl'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { submitJob, buildSingleFileFormData } from '@/lib/api'
import {
  COMPRESSION_PRESETS,
  DEFAULT_COMPRESSION_PRESET,
  getCompressionPreset,
  type CompressionPresetId,
} from '@/lib/compressionPresets'
import { formatBytes } from '@/lib/format'
import { LIGHT_BATCH_CONCURRENCY, TARGET_KB_MAX, TARGET_KB_MIN } from '@/lib/limits'
import { COMPRESS_IMAGE_ACCEPT } from '@/lib/uploads'

type CompressImageMode = 'preset' | 'custom' | 'target'

type CompressImageArgs = {
  file: File
  quality?: number
  targetKb?: number
  stripMetadata: boolean
}

function buildCompressImageFormData({
  file,
  quality,
  targetKb,
  stripMetadata,
}: CompressImageArgs) {
  return buildSingleFileFormData(file, {
    ...(targetKb !== undefined ? { target_kb: targetKb } : { quality: quality ?? 70 }),
    strip_metadata: stripMetadata,
  })
}

const compressImageSubmitter = (args: CompressImageArgs) =>
  submitJob('/api/v1/image/compress', buildCompressImageFormData(args))

const TARGET_PRESETS_KB = [100, 200, 500, 1024] as const

export default function CompressImagePage() {
  const [file, setFile] = useState<File | null>(null)
  const [batchActive, setBatchActive] = useState(false)
  const [mode, setMode] = useState<CompressImageMode>('preset')
  const [presetId, setPresetId] = useState<CompressionPresetId>(DEFAULT_COMPRESSION_PRESET)
  const [customQuality, setCustomQuality] = useState(75)
  const [targetKb, setTargetKb] = useState('100')
  const [stripMetadata, setStripMetadata] = useState(true)

  const job = useFileJob<CompressImageArgs>(compressImageSubmitter)
  const preset = getCompressionPreset(presetId)
  const isTarget = mode === 'target'
  const isCustom = mode === 'custom'
  const targetKbValue = Number(targetKb)
  const targetValid =
    /^[0-9]+$/.test(targetKb) && targetKbValue >= TARGET_KB_MIN && targetKbValue <= TARGET_KB_MAX

  const alreadyOptimized = job.noticeCode === 'IMAGE_ALREADY_OPTIMIZED'
  const metadataStrippedOnly = job.noticeCode === 'IMAGE_METADATA_STRIPPED_ONLY'
  const targetNotReached = job.noticeCode === 'TARGET_NOT_REACHED'
  const targetAlreadyMet = job.noticeCode === 'TARGET_ALREADY_MET'
  const targetMetMetadataStripped = job.noticeCode === 'TARGET_MET_METADATA_STRIPPED'

  const sizeDelta =
    file && job.resultBlob
      ? `${formatBytes(file.size)} \u2192 ${formatBytes(job.resultBlob.size)}`
      : null

  const fileMeta = isTarget
    ? targetValid
      ? `Target ≤ ${targetKbValue >= 1024 && targetKbValue % 1024 === 0 ? `${targetKbValue / 1024} MB` : `${targetKb} KB`}`
      : 'Target size'
    : isCustom
      ? `Quality ${customQuality}%`
      : `${preset.label} · ${preset.imageSubtitle}`

  const buildRequestArgs = (forFile: File): CompressImageArgs => {
    if (isTarget) return { file: forFile, targetKb: targetKbValue, stripMetadata }
    if (isCustom) return { file: forFile, quality: customQuality, stripMetadata }
    return { file: forFile, quality: preset.imageQuality, stripMetadata }
  }

  const handleSubmit = async () => {
    if (!file) return
    if (isTarget && !targetValid) return

    await job.submit(buildRequestArgs(file))
  }

  const handleReset = () => {
    setFile(null)
    setBatchActive(false)
    setMode('preset')
    setPresetId(DEFAULT_COMPRESSION_PRESET)
    setCustomQuality(75)
    setTargetKb('100')
    setStripMetadata(true)
    job.reset()
  }

  const handleBatchEscalate = () => {
    setFile(null)
    job.reset()
  }
  const hasUnsavedChanges =
    (Boolean(file) || batchActive) &&
    (mode !== 'preset' ||
      presetId !== DEFAULT_COMPRESSION_PRESET ||
      customQuality !== 75 ||
      targetKb !== '100' ||
      !stripMetadata)

  return (
    <ToolShell
      icon={<ImageIcon className="h-5 w-5" />}
      title="Compress Image"
      subtitle="Reduce image file size for JPG, PNG, WEBP, HEIC, AVIF, and GIF while preserving quality."
      accept={COMPRESS_IMAGE_ACCEPT}
      dropzoneText="Drop your image here (JPG, PNG, WEBP, HEIC, AVIF, or GIF)"
      dropzoneHint="Pick a preset, dial in a custom quality from 1 to 100, or set a target file size in KB."
      replaceAccept=".jpg,.jpeg,.png,.webp,.heic,.heif,.avif,.gif"
      file={file}
      onFileAccepted={setFile}
      onBatchModeChange={setBatchActive}
      hasUnsavedChanges={hasUnsavedChanges}
      fileMeta={fileMeta}
      supportsBatch
      batch={{
        endpoint: '/api/v1/image/compress',
        buildFormData: (forFile) => buildCompressImageFormData(buildRequestArgs(forFile)),
        concurrency: LIGHT_BATCH_CONCURRENCY,
        operation: 'compressed',
      }}
      onReset={handleReset}
      onBatchEscalate={handleBatchEscalate}
      onRetry={job.reset}
      job={job}
      onSubmit={handleSubmit}
      submitLabel={isTarget ? 'Compress to target' : 'Compress image'}
      submitDisabled={isTarget && !targetValid}
      validationError={
        isTarget && !targetValid
          ? `Target size must be between ${TARGET_KB_MIN} and ${TARGET_KB_MAX} KB.`
          : undefined
      }
      busyMessage={isTarget ? 'Compressing to target size...' : 'Compressing image...'}
      doneTitle={
        isTarget
          ? targetNotReached
            ? 'Best Effort Result'
            : targetMetMetadataStripped
              ? 'Metadata Stripped'
              : targetAlreadyMet
                ? 'Already Under Target'
                : 'Target Reached!'
          : metadataStrippedOnly
            ? 'Metadata Stripped'
            : alreadyOptimized
              ? 'Already Optimized'
              : 'Compression complete'
      }
      doneBody={
        <>
          {isTarget
            ? targetNotReached
              ? `The image could not be reduced to ${targetKb} KB. The smallest result we could produce is below.`
              : targetMetMetadataStripped
                ? `This image was already at or below ${targetKb} KB, so it was re-encoded only to strip metadata.`
                : targetAlreadyMet
                  ? `This image is already at or below ${targetKb} KB, so it was not compressed further.`
                  : `The compressed image meets your ${targetKb} KB target.`
            : metadataStrippedOnly
              ? 'This image was already optimized, so it was re-encoded only to strip metadata.'
              : alreadyOptimized
                ? 'Compression would have made this image larger, so it was not compressed further.'
                : 'Your compressed image is ready. Preview it below, then download.'}
          {sizeDelta ? (
            <span className="mt-2 block font-mono text-xs tabular-nums text-muted">
              {sizeDelta}
              {isTarget ? ` · target ${targetKb} KB` : ''}
            </span>
          ) : null}
          {job.metadataStripped !== null ? (
            <span className="mt-2 flex justify-center">
              <MetadataStripBadge
                metadataStripped={job.metadataStripped}
                metadataPresent={job.metadataPresent}
              />
            </span>
          ) : null}
        </>
      }
      downloadLabel="Download image"
      doneCompare={
        <ImageResultCompare
          beforeFile={file}
          afterBlob={job.resultBlob}
          alt="Compressed image"
        />
      }
      errorTitle="Processing failed"
      settings={
        <div className="flex flex-col gap-3">
          <SegmentedControl
            label="Compression mode"
            options={[
              { value: 'preset', label: 'Preset' },
              { value: 'custom', label: 'Custom quality' },
              { value: 'target', label: 'Target size' },
            ]}
            value={mode}
            onChange={setMode}
            groupClassName="grid grid-cols-3 gap-1.5"
            optionClassName={(selected) =>
              `py-2 px-2 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                selected
                  ? 'bg-accent/10 border-accent text-accent-text'
                  : 'border-border hover:border-accent/50'
              }`
            }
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
                    className={`py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer tabular-nums ${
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
                We search quality levels to produce the sharpest image at or below your target size.
              </p>
              {!targetValid && (
                <p className="text-xs text-danger leading-relaxed">
                  Target must be between {TARGET_KB_MIN} and {TARGET_KB_MAX} KB.
                </p>
              )}
            </div>
          ) : isCustom ? (
            <div className="flex flex-col gap-2.5 rounded-xl bg-background border border-border p-3">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="custom-quality" className="text-[13px] font-semibold">
                  Quality
                </label>
                <span className="font-mono text-xs font-semibold tabular-nums text-accent-text">
                  {customQuality}%
                </span>
              </div>
              <input
                id="custom-quality"
                type="range"
                min={1}
                max={100}
                step={1}
                value={customQuality}
                onChange={(event) => setCustomQuality(Number(event.target.value))}
                className="w-full accent-accent cursor-pointer"
              />
              <div className="flex items-center justify-between text-[11px] text-muted tabular-nums">
                <span>1 · Smallest</span>
                <span>50</span>
                <span>100 · Highest</span>
              </div>
              <p className="text-xs text-muted leading-relaxed">
                Higher values preserve more detail; lower values shrink the file further. PNG and
                GIF images use palette optimization at lower quality levels.
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              <SegmentedControl
                label="Compression level"
                options={COMPRESSION_PRESETS.map((item) => ({
                  value: item.id,
                  label: item.label,
                  description: item.imageSubtitle,
                }))}
                value={presetId}
                onChange={setPresetId}
                groupClassName="grid grid-cols-3 lg:grid-cols-1 gap-2"
                optionClassName={(selected) =>
                  `rounded-lg border px-3 py-2.5 text-left transition-colors cursor-pointer ${
                    selected
                      ? 'border-accent bg-accent/10 text-foreground'
                      : 'border-border hover:border-accent/50'
                  }`
                }
                optionLabelClassName="block text-[13px] font-semibold"
                descriptionClassName="block text-xs text-muted font-normal mt-0.5"
              />
              <p className="text-xs text-muted leading-relaxed">{preset.imageDescription}</p>
            </div>
          )}

          <div className="border-t border-border pt-3">
            <label className="flex items-start gap-2.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={stripMetadata}
                onChange={(e) => setStripMetadata(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 rounded border border-input-border bg-surface accent-accent cursor-pointer"
              />
              <span className="flex flex-col gap-0.5">
                <span className="text-xs font-medium text-foreground">Strip metadata</span>
                <span className="text-[11px] text-muted leading-relaxed">
                  Remove EXIF, GPS location, and camera tags while keeping visual orientation
                  and color profile when the output format supports it.
                </span>
              </span>
            </label>
          </div>
        </div>
      }
      preview={{
        title: 'Source preview',
        aside: file ? `${formatBytes(file.size)}` : undefined,
        children: <ImageSourcePreview file={file} />,
      }}
    />
  )
}
