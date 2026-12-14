'use client'

import { useState } from 'react'
import { Image as ImageIcon } from 'lucide-react'
import ImageResultCompare from '@/components/compare/ImageResultCompare'
import ImageSourcePreview from '@/components/tool/ImageSourcePreview'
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
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { IMAGE_ACCEPT } from '@/lib/uploads'

type CompressImageArgs = { file: File; quality: number }

const compressImageSubmitter = ({ file, quality }: CompressImageArgs) =>
  submitJob('/api/v1/image/compress', buildSingleFileFormData(file, { quality }))

export default function CompressImagePage() {
  const [file, setFile] = useState<File | null>(null)
  const [presetId, setPresetId] = useState<CompressionPresetId>(DEFAULT_COMPRESSION_PRESET)

  const job = useFileJob<CompressImageArgs>(compressImageSubmitter)
  const preset = getCompressionPreset(presetId)

  const handleSubmit = async () => {
    if (!file) return

    await job.submit({ file, quality: preset.imageQuality })
  }

  const handleReset = () => {
    setFile(null)
    job.reset()
  }

  return (
    <ToolShell
      icon={<ImageIcon className="h-5 w-5" />}
      title="Compress Image"
      subtitle="Reduce image file size for JPG, PNG, WEBP, HEIC, and AVIF while preserving quality."
      accept={IMAGE_ACCEPT}
      dropzoneText="Drop your image here (JPG, PNG, WEBP, HEIC, or AVIF)"
      dropzoneHint="Balanced mode keeps visual quality while shrinking the file. Max compression is best for sharing."
      replaceAccept=".jpg,.jpeg,.png,.webp,.heic,.heif,.avif"
      file={file}
      onFileAccepted={setFile}
      supportsBatch
      batch={{
        endpoint: '/api/v1/image/compress',
        buildFormData: (forFile) =>
          buildSingleFileFormData(forFile, { quality: preset.imageQuality }),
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
      }
      preview={{
        title: 'Source preview',
        aside: file ? `${formatBytes(file.size)}` : undefined,
        children: <ImageSourcePreview file={file} />,
      }}
    />
  )
}
