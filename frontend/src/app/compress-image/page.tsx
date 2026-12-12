'use client'

import { useState } from 'react'
import { Image as ImageIcon } from 'lucide-react'
import ImageResultCompare from '@/components/compare/ImageResultCompare'
import ImageSourcePreview from '@/components/tool/ImageSourcePreview'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { submitJob, buildSingleFileFormData } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { IMAGE_ACCEPT } from '@/lib/uploads'

const QUALITY_MAP = {
  low: 40,
  medium: 70,
  high: 90,
} as const

type CompressImageArgs = { file: File; quality: number }

const compressImageSubmitter = ({ file, quality }: CompressImageArgs) =>
  submitJob('/api/v1/image/compress', buildSingleFileFormData(file, { quality }))

export default function CompressImagePage() {
  const [file, setFile] = useState<File | null>(null)
  const [qualityPreset, setQualityPreset] = useState<'low' | 'medium' | 'high'>('medium')

  const job = useFileJob<CompressImageArgs>(compressImageSubmitter)


  const handleSubmit = async () => {
    if (!file) return

    await job.submit({ file, quality: QUALITY_MAP[qualityPreset] })
  }

  const handleReset = () => {
    setFile(null)
    job.reset()
  }

  return (
    <ToolShell
      icon={<ImageIcon className="h-5 w-5" />}
      title="Compress Image"
      subtitle="Reduce image file size for JPG, PNG, and WEBP while preserving quality."
      accept={IMAGE_ACCEPT}
      dropzoneText="Drop your image here (JPG, PNG, or WEBP)"
      dropzoneHint="Balanced mode keeps visual quality while shrinking the file. Max compression is best for sharing."
      replaceAccept=".jpg,.jpeg,.png,.webp"
      file={file}
      onFileAccepted={setFile}
      supportsBatch
      batch={{
        endpoint: '/api/v1/image/compress',
        buildFormData: (forFile) =>
          buildSingleFileFormData(forFile, { quality: QUALITY_MAP[qualityPreset] }),
        concurrency: LIGHT_BATCH_CONCURRENCY,
        operation: 'compressed',
      }}
      onReset={handleReset}
      onRetry={job.reset}
      job={job}
      onSubmit={handleSubmit}
      submitLabel="Compress image"
      busyMessage="Compressing image..."
      doneTitle="Compression complete"
      doneBody="Your compressed image is ready. Preview it below, then download."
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
        <div className="flex flex-col gap-2">
          <span className="text-[13px] font-semibold">Compression level</span>
          <div className="grid grid-cols-3 lg:grid-cols-1 gap-2">
            {(['low', 'medium', 'high'] as const).map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => setQualityPreset(lvl)}
                aria-pressed={qualityPreset === lvl}
                className={`rounded-lg border px-3 py-2.5 text-left transition-colors cursor-pointer ${
                  qualityPreset === lvl
                    ? 'border-accent bg-accent/10 text-foreground'
                    : 'border-border hover:border-accent/50'
                }`}
              >
                <span className="block text-[13px] font-semibold">
                  {lvl === 'low' && 'Max compression'}
                  {lvl === 'medium' && 'Balanced'}
                  {lvl === 'high' && 'Max quality'}
                </span>
                <span className="block text-xs text-muted font-normal mt-0.5">
                  {lvl === 'low' && 'Smallest file'}
                  {lvl === 'medium' && 'Recommended'}
                  {lvl === 'high' && 'Best fidelity'}
                </span>
              </button>
            ))}
          </div>
          <p className="text-xs text-muted leading-relaxed">
            {qualityPreset === 'low' &&
              'Reduces file size aggressively. Ideal for email sharing or low-bandwidth pages.'}
            {qualityPreset === 'medium' &&
              'Optimizes file size with virtually no visible loss. Recommended.'}
            {qualityPreset === 'high' &&
              'Minimal compression. Best for high-res photography or archives.'}
          </p>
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
