'use client'

import { useState, useEffect, useRef } from 'react'
import { Crop as CropIcon } from 'lucide-react'
import ReactCrop, { type Crop } from 'react-image-crop'
import ImageBeforeAfter from '@/components/compare/ImageBeforeAfter'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { submitJob, buildSingleFileFormData } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { IMAGE_ACCEPT } from '@/lib/uploads'
import { IMAGE_PREVIEW_PANE_CLASS } from '@/components/tool/PreviewPane'

import 'react-image-crop/dist/ReactCrop.css'

type CropImageArgs = { file: File; x: number; y: number; width: number; height: number }

const cropImageSubmitter = ({ file, x, y, width, height }: CropImageArgs) =>
  submitJob('/api/image/crop', buildSingleFileFormData(file, { x, y, width, height }))

export default function CropImagePage() {
  const [file, setFile] = useState<File | null>(null)
  const imgSrc = useObjectUrl(file)
  const [crop, setCrop] = useState<Crop>({
    unit: '%',
    x: 10,
    y: 10,
    width: 80,
    height: 80
  })

  const imgRef = useRef<HTMLImageElement | null>(null)
  const [naturalDimensions, setNaturalDimensions] = useState({ width: 0, height: 0 })

  const job = useFileJob<CropImageArgs>(cropImageSubmitter)

  // Create local Object URL when file is selected

  const handleImageLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const { naturalWidth, naturalHeight } = e.currentTarget
    setNaturalDimensions({ width: naturalWidth, height: naturalHeight })
    imgRef.current = e.currentTarget

    // Reset initial crop
    setCrop({
      unit: '%',
      x: 10,
      y: 10,
      width: 80,
      height: 80
    })
  }

  // react-image-crop can report pixel units or drag beyond the image. Keep one '%' model and
  // constrain every selection to the image; the server now refuses out-of-bounds rectangles.
  const normalizeCrop = (c: Crop, prevCrop: Crop = crop): Crop => {
    let pct = c
    if (c.unit === 'px') {
      const img = imgRef.current
      const rect = img?.getBoundingClientRect()
      const renderedWidth = rect?.width || img?.width || img?.clientWidth || 0
      const renderedHeight = rect?.height || img?.height || img?.clientHeight || 0
      if (
        !Number.isFinite(renderedWidth) ||
        !Number.isFinite(renderedHeight) ||
        renderedWidth <= 0 ||
        renderedHeight <= 0
      ) {
        return prevCrop
      }
      pct = {
        unit: '%',
        x: ((c.x ?? 0) / renderedWidth) * 100,
        y: ((c.y ?? 0) / renderedHeight) * 100,
        width: ((c.width ?? 0) / renderedWidth) * 100,
        height: ((c.height ?? 0) / renderedHeight) * 100,
      }
    } else if (c.unit !== '%') {
      return prevCrop
    }

    const rawWidth = pct.width ?? 0
    const rawHeight = pct.height ?? 0
    const rawX = pct.x ?? 0
    const rawY = pct.y ?? 0
    if (
      !Number.isFinite(rawWidth) ||
      !Number.isFinite(rawHeight) ||
      !Number.isFinite(rawX) ||
      !Number.isFinite(rawY)
    ) {
      return prevCrop
    }

    const width = Math.max(0, Math.min(100, rawWidth))
    const height = Math.max(0, Math.min(100, rawHeight))
    return {
      unit: '%',
      x: Math.max(0, Math.min(100 - width, rawX)),
      y: Math.max(0, Math.min(100 - height, rawY)),
      width,
      height,
    }
  }

  const handleSubmit = async () => {
    if (!file || !imgRef.current || !crop.width || !crop.height) return
    if (!naturalDimensions.width || !naturalDimensions.height) return

    // Crop state uses '%' units, so convert percentages to natural pixels
    const scaledX = Math.max(
      0,
      Math.min(naturalDimensions.width - 1, Math.round((crop.x / 100) * naturalDimensions.width)),
    )
    const scaledY = Math.max(
      0,
      Math.min(naturalDimensions.height - 1, Math.round((crop.y / 100) * naturalDimensions.height)),
    )
    const scaledW = Math.min(
      naturalDimensions.width - scaledX,
      Math.round((crop.width / 100) * naturalDimensions.width),
    )
    const scaledH = Math.min(
      naturalDimensions.height - scaledY,
      Math.round((crop.height / 100) * naturalDimensions.height),
    )

    if (scaledX < 0 || scaledY < 0 || scaledW < 1 || scaledH < 1 ||
        scaledX + scaledW > naturalDimensions.width || scaledY + scaledH > naturalDimensions.height) {
      return
    }

    await job.submit({ file, x: scaledX, y: scaledY, width: scaledW, height: scaledH })
  }

  const handleReset = () => {
    setFile(null)
    job.reset()
    imgRef.current = null
  }

  return (
    <ToolShell
      icon={<CropIcon className="h-5 w-5" />}
      title="Crop Image"
      subtitle="Drag on the image to select the area to keep."
      accept={IMAGE_ACCEPT}
      dropzoneText="Drop your image here to crop"
      dropzoneHint="Drag a box on the full-size preview. The crop is applied at original resolution."
      replaceAccept=".jpg,.jpeg,.png,.webp"
      file={file}
      onFileAccepted={setFile}
      onReset={handleReset}
      onRetry={job.reset}
      fileMeta={
        naturalDimensions.width
          ? `${naturalDimensions.width} × ${naturalDimensions.height} px`
          : 'reading…'
      }
      job={job}
      onSubmit={handleSubmit}
      submitLabel="Crop and save image"
      submitDisabled={!crop.width || !crop.height}
      busyMessage="Cropping image on server..."
      doneTitle="Cropping complete"
      doneBody="Your cropped image is ready. Preview it below, then download."
      downloadLabel="Download image"
      doneCompare={
        file && job.resultBlob ? (
          <ImageBeforeAfter
            beforeFile={file}
            afterBlob={job.resultBlob}
            beforeLabel={`Before • ${formatBytes(file.size)}`}
            afterLabel={`After • ${formatBytes(job.resultBlob.size)}`}
            alt="Cropped image"
          />
        ) : null
      }
      errorTitle="Processing failed"
      settings={
        <div className="flex flex-col gap-1.5">
          <span className="text-[13px] font-semibold">Selection</span>
          <p className="font-mono text-xs tabular-nums text-muted">
            {naturalDimensions.width
              ? `${naturalDimensions.width} × ${naturalDimensions.height} px source`
              : 'Reading dimensions…'}
          </p>
          <p className="text-xs text-muted leading-relaxed">
            Drag the corners to resize. The output keeps full-resolution detail.
          </p>
        </div>
      }
      preview={{
        title: 'Crop preview',
        aside:
          naturalDimensions.width && crop.width && crop.height
            ? `${Math.round((crop.width / 100) * naturalDimensions.width)} × ${Math.round(
                (crop.height / 100) * naturalDimensions.height,
              )} px`
            : '—',
        children: (
          <div className={`${IMAGE_PREVIEW_PANE_CLASS} flex justify-center items-start bg-background rounded-lg border border-border p-3`}>
            {imgSrc ? (
              <ReactCrop
                crop={crop}
                onChange={(pixelCrop, percentCrop) =>
                  setCrop((prev) => normalizeCrop(percentCrop ?? pixelCrop, prev))
                }
                className="max-w-full"
              >
                <img
                  src={imgSrc}
                  onLoad={handleImageLoad}
                  alt="Source image to crop"
                  className="max-h-[48vh] lg:max-h-[62vh] object-contain select-none"
                />
              </ReactCrop>
            ) : (
              <div className="flex flex-col items-center self-center text-xs text-muted p-6">
                <span>Loading preview…</span>
              </div>
            )}
          </div>
        ),
      }}
    />
  )
}
