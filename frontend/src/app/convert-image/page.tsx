'use client'

import { useState } from 'react'
import { RefreshCw } from 'lucide-react'
import ImageResultCompare from '@/components/compare/ImageResultCompare'
import ImageSourcePreview from '@/components/tool/ImageSourcePreview'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { submitJob, buildSingleFileFormData } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { LIGHT_BATCH_CONCURRENCY, MAX_IMAGE_DIMENSION } from '@/lib/limits'
import { CONVERT_IMAGE_ACCEPT } from '@/lib/uploads'

const MIN_SVG_RENDER_WIDTH = 64

type ConvertImageArgs = { file: File; target_format: ImageFormat; render_width?: string }

const convertImageSubmitter = ({ file, target_format, render_width }: ConvertImageArgs) =>
  submitJob(
    '/api/v1/image/convert',
    buildSingleFileFormData(
      file,
      render_width ? { target_format, render_width } : { target_format },
    ),
  )

type ImageFormat = 'png' | 'jpg' | 'webp' | 'avif' | 'bmp' | 'tiff' | 'svg'

export default function ConvertImagePage() {
  const [file, setFile] = useState<File | null>(null)
  const [targetFormat, setTargetFormat] = useState<ImageFormat>('png')
  const [renderWidth, setRenderWidth] = useState<string>('')

  const job = useFileJob<ConvertImageArgs>(convertImageSubmitter)

  const isSvg = file?.name.toLowerCase().endsWith('.svg') ?? false
  const showSvgRenderWidth = targetFormat !== 'svg' && (!file || isSvg)

  const trimmedWidth = renderWidth.trim()
  let renderWidthError: string | null = null
  if (showSvgRenderWidth && trimmedWidth !== '') {
    if (!/^[0-9]+$/.test(trimmedWidth)) {
      renderWidthError = `Render width must be a whole number between ${MIN_SVG_RENDER_WIDTH} and ${MAX_IMAGE_DIMENSION} px.`
    } else {
      const parsedWidth = Number(trimmedWidth)
      if (parsedWidth < MIN_SVG_RENDER_WIDTH || parsedWidth > MAX_IMAGE_DIMENSION) {
        renderWidthError = `Render width must be between ${MIN_SVG_RENDER_WIDTH} and ${MAX_IMAGE_DIMENSION} px.`
      }
    }
  }

  const handleSubmit = async () => {
    if (!file || renderWidthError) return
    await job.submit(
      targetFormat !== 'svg' && isSvg && trimmedWidth !== ''
        ? { file, target_format: targetFormat, render_width: trimmedWidth }
        : { file, target_format: targetFormat },
    )
  }

  const handleReset = () => {
    setFile(null)
    setRenderWidth('')
    job.reset()
  }

  const formats: { value: ImageFormat; label: string; desc: string }[] = [
    { value: 'png', label: 'PNG', desc: 'Lossless compression, preserves transparency. Best for graphics.' },
    { value: 'jpg', label: 'JPG/JPEG', desc: 'Lossy compression. Best for photos and web pages.' },
    { value: 'webp', label: 'WEBP', desc: 'Modern web format. Exceptional compression and quality.' },
    { value: 'avif', label: 'AVIF', desc: 'Next-gen web format. Smallest file sizes with high visual quality.' },
    { value: 'bmp', label: 'BMP', desc: 'Bitmap image format. Uncompressed raw graphic file.' },
    { value: 'tiff', label: 'TIFF', desc: 'Tagged Image File. High-quality format used in printing/graphics.' },
    { value: 'svg', label: 'SVG', desc: 'Image embedded losslessly inside an SVG wrapper. Editable in vector design tools.' },
  ]

  return (
    <ToolShell
      icon={<RefreshCw className="h-5 w-5" />}
      title="Convert Image"
      subtitle="Convert HEIC, HEIF, AVIF, JPG, PNG, WEBP, BMP, TIFF, GIF, or SVG to PNG, JPG, WEBP, AVIF, BMP, TIFF, or SVG in one click."
      accept={CONVERT_IMAGE_ACCEPT}
      dropzoneText="Drop your image file here to convert"
      dropzoneHint="Pick the output format on the next step. Transparency is preserved for PNG, WEBP, and AVIF."
      replaceAccept=".jpg,.jpeg,.png,.webp,.heic,.heif,.avif,.bmp,.tif,.tiff,.gif,.svg"
      file={file}
      onFileAccepted={setFile}
      supportsBatch
      batch={{
        endpoint: '/api/v1/image/convert',
        buildFormData: (forFile) => {
          const isSvgFile = forFile.name.toLowerCase().endsWith('.svg')
          return buildSingleFileFormData(
            forFile,
            targetFormat !== 'svg' && isSvgFile && trimmedWidth !== ''
              ? { target_format: targetFormat, render_width: trimmedWidth }
              : { target_format: targetFormat },
          )
        },
        concurrency: LIGHT_BATCH_CONCURRENCY,
        operation: 'converted',
      }}
      onReset={handleReset}
      onRetry={job.reset}
      fileMeta={`to ${targetFormat.toUpperCase()}`}
      job={job}
      onSubmit={handleSubmit}
      submitDisabled={Boolean(renderWidthError)}
      submitLabel={`Convert to ${targetFormat.toUpperCase()}`}
      busyMessage="Converting image format..."
      doneTitle="Conversion complete"
      doneBody={
        <>
          {[
            `Your image is ready in ${targetFormat.toUpperCase()}.`,
            file && job.resultBlob && job.resultBlob.size > file.size
              ? targetFormat === 'png'
                ? `This file is larger than the original (${formatBytes(file.size)} → ${formatBytes(job.resultBlob.size)}). Try Compress Image if you need a smaller file.`
                : `This file is larger than the original (${formatBytes(file.size)} → ${formatBytes(job.resultBlob.size)}). Try PNG or Compress Image if you need a smaller file.`
              : null,
            targetFormat === 'tiff'
              ? 'Browsers cannot preview TIFF; download it to inspect the result.'
              : !(file && job.resultBlob && job.resultBlob.size > file.size)
                ? 'Preview it below, then download.'
                : null,
          ]
            .filter(Boolean)
            .join(' ')}
        </>
      }
      downloadLabel="Download image"
      doneCompare={
        <ImageResultCompare
          beforeFile={file}
          afterBlob={job.resultBlob}
          disabled={targetFormat === 'tiff'}
          alt={`${targetFormat.toUpperCase()} conversion`}
        />
      }
      errorTitle="Conversion failed"
      settings={
        <>
          <div className="flex flex-col gap-2">
            <span className="text-[13px] font-semibold">Output format</span>
            <div className="flex flex-col gap-2">
              {formats.map((fmt) => (
                <button
                  key={fmt.value}
                  type="button"
                  onClick={() => setTargetFormat(fmt.value)}
                  aria-pressed={targetFormat === fmt.value}
                  className={`flex flex-col p-3 rounded-lg text-left border transition-colors cursor-pointer ${
                    targetFormat === fmt.value
                      ? 'border-accent bg-accent/10'
                      : 'border-border hover:border-accent/50'
                  }`}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-semibold">{fmt.label}</span>
                    {targetFormat === fmt.value && (
                      <span className="h-2 w-2 rounded-full bg-accent shrink-0" />
                    )}
                  </span>
                  <span className="text-xs text-muted mt-0.5 leading-relaxed">{fmt.desc}</span>
                </button>
              ))}
            </div>
          </div>

          {showSvgRenderWidth && (
            <div className="flex flex-col gap-1.5 min-w-0">
              <label htmlFor="svg-render-width" className="text-[13px] font-semibold">
                Render width (px)
              </label>
              <input
                id="svg-render-width"
                type="number"
                placeholder="natural size"
                min={MIN_SVG_RENDER_WIDTH}
                max={MAX_IMAGE_DIMENSION}
                step={1}
                value={renderWidth}
                onChange={(e) => setRenderWidth(e.target.value)}
                aria-invalid={Boolean(renderWidthError) || undefined}
                aria-describedby={
                  renderWidthError
                    ? 'svg-render-width-error svg-render-width-hint'
                    : 'svg-render-width-hint'
                }
                className={`w-full h-11 px-3.5 rounded-lg border bg-surface text-foreground placeholder:text-muted focus:outline-none transition-colors text-sm ${
                  renderWidthError
                    ? 'border-danger focus:border-danger'
                    : 'border-input-border focus:border-accent'
                }`}
              />
              {renderWidthError && (
                <p id="svg-render-width-error" role="alert" className="text-xs font-medium text-danger">
                  {renderWidthError}
                </p>
              )}
              <p id="svg-render-width-hint" className="text-xs text-muted leading-relaxed">
                {file
                  ? 'SVG is vector — it renders at this width with aspect preserved. Leave empty for the original size.'
                  : 'Applies only to SVG files in the batch — renders at this width with aspect preserved. Leave empty for the original size.'}
              </p>
            </div>
          )}
        </>
      }
      preview={{
        title: 'Source preview',
        aside: `to ${targetFormat.toUpperCase()}`,
        children: <ImageSourcePreview file={file} />,
      }}
    />
  )
}
