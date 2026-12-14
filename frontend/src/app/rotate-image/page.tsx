'use client'

import { useState } from 'react'
import { RotateCw, RotateCcw } from 'lucide-react'
import ImageResultCompare from '@/components/compare/ImageResultCompare'
import ImageSourcePreview from '@/components/tool/ImageSourcePreview'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { submitJob, buildSingleFileFormData } from '@/lib/api'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { IMAGE_ACCEPT } from '@/lib/uploads'

type RotateImageArgs = { file: File; angle: number }

const rotateImageSubmitter = ({ file, angle }: RotateImageArgs) =>
  submitJob('/api/v1/image/rotate', buildSingleFileFormData(file, { angle }))

export default function RotateImagePage() {
  const [file, setFile] = useState<File | null>(null)
  const [angle, setAngle] = useState<0 | 90 | 180 | 270>(0)

  const job = useFileJob<RotateImageArgs>(rotateImageSubmitter)

  const handleRotateLeft = () => {
    setAngle((prev) => {
      if (prev === 0) return 270
      if (prev === 90) return 0
      if (prev === 180) return 90
      return 180
    })
  }

  const handleRotateRight = () => {
    setAngle((prev) => {
      if (prev === 0) return 90
      if (prev === 90) return 180
      if (prev === 180) return 270
      return 0
    })
  }

  const handleSubmit = async () => {
    if (!file || angle === 0) return
    await job.submit({ file, angle })
  }

  const handleReset = () => {
    setFile(null)
    job.reset()
    setAngle(0)
  }

  return (
    <ToolShell
      icon={<RotateCw className="h-5 w-5" />}
      title="Rotate Image"
      subtitle="Rotate images by 90, 180, or 270 degrees with live visual preview."
      accept={IMAGE_ACCEPT}
      dropzoneText="Drop your image file here to rotate"
      dropzoneHint="Use the rotate buttons to preview the result before applying."
      replaceAccept=".jpg,.jpeg,.png,.webp,.heic,.heif,.avif"
      file={file}
      onFileAccepted={setFile}
      supportsBatch
      batch={{
        endpoint: '/api/v1/image/rotate',
        buildFormData: (forFile) => buildSingleFileFormData(forFile, { angle }),
        concurrency: LIGHT_BATCH_CONCURRENCY,
        operation: 'rotated',
      }}
      onReset={handleReset}
      onRetry={job.reset}
      fileMeta={`rotation ${angle}°`}
      job={job}
      onSubmit={handleSubmit}
      submitLabel={angle === 0 ? 'Select a rotation angle' : `Apply ${angle}° rotation`}
      submitDisabled={angle === 0}
      busyMessage="Rotating image..."
      doneTitle="Rotation complete"
      doneBody="Your rotated image is ready. Preview it below, then download."
      downloadLabel="Download image"
      doneCompare={
        <ImageResultCompare
          beforeFile={file}
          afterBlob={job.resultBlob}
          alt="Rotated image"
        />
      }
      errorTitle="Processing failed"
      settings={
        <div className="flex flex-col gap-2">
          <span className="text-[13px] font-semibold">Rotation</span>
          <div className="grid grid-cols-2 lg:grid-cols-1 gap-2">
            <button
              type="button"
              onClick={handleRotateLeft}
              className="rounded-lg border border-border px-3 py-2.5 text-left transition-colors cursor-pointer hover:border-accent/50"
            >
              <span className="flex items-center gap-2 text-[13px] font-semibold">
                <RotateCcw className="h-4 w-4" />
                Rotate left
              </span>
              <span className="block text-xs text-muted font-normal mt-0.5">−90 degrees</span>
            </button>
            <button
              type="button"
              onClick={handleRotateRight}
              className="rounded-lg border border-border px-3 py-2.5 text-left transition-colors cursor-pointer hover:border-accent/50"
            >
              <span className="flex items-center gap-2 text-[13px] font-semibold">
                <RotateCw className="h-4 w-4" />
                Rotate right
              </span>
              <span className="block text-xs text-muted font-normal mt-0.5">+90 degrees</span>
            </button>
          </div>
          <p className="font-mono text-xs tabular-nums text-muted">Current: {angle}°</p>
        </div>
      }
      preview={{
        title: 'Live preview',
        aside: `${angle}°`,
        children: (
          <ImageSourcePreview
            file={file}
            ariaLabel="Rotated image preview"
            alt="Rotation preview"
            imgStyle={{ transform: `rotate(${angle}deg)` }}
            imgClassName="transition-transform duration-300 ease-out rounded-md shadow-sm"
          />
        ),
      }}
    />
  )
}
