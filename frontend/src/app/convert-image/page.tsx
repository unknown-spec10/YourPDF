'use client'

import { useState } from 'react'
import { Pipette, RefreshCw } from 'lucide-react'
import ImageResultCompare from '@/components/compare/ImageResultCompare'
import ImageSourcePreview from '@/components/tool/ImageSourcePreview'
import MetadataStripBadge from '@/components/tool/MetadataStripBadge'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { submitJob, buildSingleFileFormData } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { LIGHT_BATCH_CONCURRENCY, MAX_IMAGE_DIMENSION } from '@/lib/limits'
import { CONVERT_IMAGE_ACCEPT } from '@/lib/uploads'

const MIN_SVG_RENDER_WIDTH = 64
const DEFAULT_QUALITY = 85
const DEFAULT_BACKGROUND_COLOR = '#FFFFFF'
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

const BACKGROUND_PRESETS = [
  { label: 'White', value: '#FFFFFF' },
  { label: 'Black', value: '#000000' },
  { label: 'Light gray', value: '#E5E5E5' },
] as const

const QUALITY_PRESETS = [
  { label: 'Normal (75)', value: 75 },
  { label: 'High (90)', value: 90 },
] as const

function expandHexColor(hex: string): string {
  const trimmed = hex.trim()
  if (trimmed.length === 4) {
    const [, r, g, b] = trimmed
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase()
  }
  return trimmed.toUpperCase()
}

type ConvertImageArgs = {
  file: File
  target_format: ImageFormat
  render_width?: string
  quality?: string
  background_color?: string
  strip_metadata: boolean
}

const convertImageSubmitter = ({
  file,
  target_format,
  render_width,
  quality,
  background_color,
  strip_metadata,
}: ConvertImageArgs) => {
  const fields: Record<string, string | boolean> = { target_format, strip_metadata }
  if (render_width) fields.render_width = render_width
  if (quality) fields.quality = quality
  if (background_color) fields.background_color = background_color
  return submitJob('/api/v1/image/convert', buildSingleFileFormData(file, fields))
}

type ImageFormat = 'png' | 'jpg' | 'webp' | 'avif' | 'bmp' | 'tiff' | 'gif' | 'ico' | 'svg'

export default function ConvertImagePage() {
  const [file, setFile] = useState<File | null>(null)
  const [batchActive, setBatchActive] = useState(false)
  const [targetFormat, setTargetFormat] = useState<ImageFormat>('png')
  const [renderWidth, setRenderWidth] = useState<string>('')
  const [backgroundColor, setBackgroundColor] = useState<string>(DEFAULT_BACKGROUND_COLOR)
  const [quality, setQuality] = useState<number>(DEFAULT_QUALITY)
  const [stripMetadata, setStripMetadata] = useState<boolean>(true)

  const job = useFileJob<ConvertImageArgs>(convertImageSubmitter)

  const isSvg = file?.name.toLowerCase().endsWith('.svg') ?? false
  const hideMetadataBadge = isSvg || targetFormat === 'svg'
  const showSvgRenderWidth = targetFormat !== 'svg' && (!file || isSvg)
  const showBackgroundColor = targetFormat === 'jpg' || targetFormat === 'bmp'
  const showQuality = targetFormat === 'jpg' || targetFormat === 'webp' || targetFormat === 'avif'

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

  const trimmedBg = backgroundColor.trim()
  const isBgValid = HEX_COLOR_RE.test(trimmedBg)
  const backgroundColorError =
    showBackgroundColor && !isBgValid ? 'Enter a valid #RGB or #RRGGBB hex color.' : null
  const normalizedBgHex = isBgValid ? expandHexColor(trimmedBg) : DEFAULT_BACKGROUND_COLOR

  const handleSubmit = async () => {
    if (!file || renderWidthError || backgroundColorError) return
    await job.submit({
      file,
      target_format: targetFormat,
      strip_metadata: stripMetadata,
      ...(targetFormat !== 'svg' && isSvg && trimmedWidth !== ''
        ? { render_width: trimmedWidth }
        : {}),
      ...(showQuality ? { quality: String(quality) } : {}),
      ...(showBackgroundColor ? { background_color: normalizedBgHex } : {}),
    })
  }

  const handleReset = () => {
    setFile(null)
    setBatchActive(false)
    setTargetFormat('png')
    setRenderWidth('')
    setBackgroundColor(DEFAULT_BACKGROUND_COLOR)
    setQuality(DEFAULT_QUALITY)
    setStripMetadata(true)
    job.reset()
  }

  const handleBatchEscalate = () => {
    setFile(null)
    job.reset()
  }
  const hasUnsavedChanges =
    (Boolean(file) || batchActive) &&
    (targetFormat !== 'png' ||
      trimmedWidth !== '' ||
      backgroundColor.trim().toUpperCase() !== DEFAULT_BACKGROUND_COLOR ||
      quality !== DEFAULT_QUALITY ||
      !stripMetadata)

  const formats: { value: ImageFormat; label: string; desc: string }[] = [
    { value: 'png', label: 'PNG', desc: 'Lossless' },
    { value: 'jpg', label: 'JPG/JPEG', desc: 'Compact' },
    { value: 'webp', label: 'WEBP', desc: 'Modern web' },
    { value: 'avif', label: 'AVIF', desc: 'Smallest' },
    { value: 'bmp', label: 'BMP', desc: 'Uncompressed' },
    { value: 'tiff', label: 'TIFF', desc: 'Print ready' },
    { value: 'gif', label: 'GIF', desc: '256 colors' },
    { value: 'ico', label: 'ICO', desc: 'App icon' },
    { value: 'svg', label: 'SVG', desc: 'Vector' },
  ]

  return (
    <ToolShell
      icon={<RefreshCw className="h-5 w-5" />}
      title="Convert Image"
      subtitle="Convert HEIC, HEIF, AVIF, JPG, PNG, WEBP, BMP, TIFF, GIF, or SVG to PNG, JPG, WEBP, AVIF, BMP, TIFF, GIF, ICO, or SVG in one click."
      accept={CONVERT_IMAGE_ACCEPT}
      dropzoneText="Drop your image file here to convert"
      dropzoneHint="Pick the output format on the next step. Transparency is preserved for PNG, WEBP, AVIF, GIF, and ICO, or filled with a background color for JPG and BMP."
      replaceAccept=".jpg,.jpeg,.png,.webp,.heic,.heif,.avif,.bmp,.tif,.tiff,.gif,.svg"
      file={file}
      onFileAccepted={setFile}
      onBatchModeChange={setBatchActive}
      hasUnsavedChanges={hasUnsavedChanges}
      supportsBatch
      batch={{
        endpoint: '/api/v1/image/convert',
        buildFormData: (forFile) => {
          const isSvgFile = forFile.name.toLowerCase().endsWith('.svg')
          const fields: Record<string, string | boolean> = {
            target_format: targetFormat,
            strip_metadata: stripMetadata,
          }
          if (targetFormat !== 'svg' && isSvgFile && trimmedWidth !== '') {
            fields.render_width = trimmedWidth
          }
          if (showQuality) {
            fields.quality = String(quality)
          }
          if (showBackgroundColor) {
            fields.background_color = normalizedBgHex
          }
          return buildSingleFileFormData(forFile, fields)
        },
        concurrency: LIGHT_BATCH_CONCURRENCY,
        operation: 'converted',
      }}
      onReset={handleReset}
      onBatchEscalate={handleBatchEscalate}
      onRetry={job.reset}
      fileMeta={`to ${targetFormat.toUpperCase()}`}
      job={job}
      onSubmit={handleSubmit}
      submitDisabled={Boolean(renderWidthError || backgroundColorError)}
      submitLabel={`Convert to ${targetFormat.toUpperCase()}`}
      busyMessage="Converting image format..."
      doneTitle="Conversion complete"
      doneBody={
        <>
          {[
            `Your image is ready in ${targetFormat.toUpperCase()}.`,
            file && job.resultBlob && job.resultBlob.size > file.size
              ? targetFormat === 'jpg' || targetFormat === 'webp' || targetFormat === 'avif'
                ? `This file is larger than the original (${formatBytes(file.size)} → ${formatBytes(job.resultBlob.size)}). Lower the quality or try Compress Image if you need a smaller file.`
                : `This file is larger than the original (${formatBytes(file.size)} → ${formatBytes(job.resultBlob.size)}). Try JPG, WEBP, or AVIF — or try Compress Image if you need a smaller file.`
              : null,
            targetFormat === 'tiff'
              ? 'Browsers cannot preview TIFF; download it to inspect the result.'
              : !(file && job.resultBlob && job.resultBlob.size > file.size)
                ? 'Preview it below, then download.'
                : null,
          ]
            .filter(Boolean)
            .join(' ')}
          {!hideMetadataBadge && job.metadataStripped !== null ? (
            <span className="mt-2 flex justify-center">
              <MetadataStripBadge
                metadataStripped={job.metadataStripped}
                metadataPresent={job.metadataPresent}
                hidden={hideMetadataBadge}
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
          disabled={targetFormat === 'tiff'}
          alt={`${targetFormat.toUpperCase()} conversion`}
        />
      }
      errorTitle="Conversion failed"
      settings={
        <>
          <div className="flex flex-col gap-2">
            <span className="text-[13px] font-semibold">Output format</span>
            <div className="grid grid-cols-3 gap-2">
              {formats.map((fmt) => (
                <button
                  key={fmt.value}
                  type="button"
                  onClick={() => setTargetFormat(fmt.value)}
                  aria-pressed={targetFormat === fmt.value}
                  className={`flex flex-col p-2.5 rounded-lg text-left border transition-colors cursor-pointer min-w-0 ${
                    targetFormat === fmt.value
                      ? 'border-accent bg-accent/10'
                      : 'border-border hover:border-accent/50'
                  }`}
                >
                  <span className="text-[13px] font-semibold leading-tight">{fmt.label}</span>
                  <span className="block truncate text-xs text-muted mt-0.5">{fmt.desc}</span>
                </button>
              ))}
            </div>
          </div>

          {showBackgroundColor && (
            <div className="flex flex-col gap-2 pt-3 border-t border-border min-w-0">
              <label htmlFor="background-color-hex" className="text-[13px] font-semibold">
                Background color
              </label>
              <div className="flex items-center gap-2">
                {BACKGROUND_PRESETS.map((preset) => {
                  const isActive = isBgValid && normalizedBgHex === preset.value
                  return (
                    <button
                      key={preset.value}
                      type="button"
                      aria-label={preset.label}
                      aria-pressed={isActive}
                      onClick={() => setBackgroundColor(preset.value)}
                      style={{ backgroundColor: preset.value }}
                      className={`h-8 w-8 shrink-0 rounded-lg border border-border transition-all cursor-pointer ${
                        isActive ? 'ring-2 ring-accent ring-offset-2 ring-offset-surface' : ''
                      }`}
                    />
                  )
                })}
                <label
                  className="relative flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border bg-background text-muted hover:border-accent/50 hover:text-foreground transition-colors"
                  title="Custom color"
                >
                  <Pipette className="h-4 w-4" aria-hidden="true" />
                  <input
                    type="color"
                    aria-label="Custom background color"
                    value={normalizedBgHex.toLowerCase()}
                    onChange={(e) => setBackgroundColor(e.target.value.toUpperCase())}
                    className="sr-only"
                  />
                </label>
                <input
                  id="background-color-hex"
                  type="text"
                  maxLength={7}
                  value={backgroundColor}
                  onChange={(e) => setBackgroundColor(e.target.value)}
                  aria-invalid={Boolean(backgroundColorError) || undefined}
                  aria-describedby={
                    backgroundColorError
                      ? 'background-color-error background-color-hint'
                      : 'background-color-hint'
                  }
                  className={`flex-1 min-w-0 h-8 px-2.5 rounded-lg border bg-background text-foreground font-mono text-[13px] tabular-nums focus:outline-none transition-colors ${
                    backgroundColorError
                      ? 'border-danger focus:border-danger'
                      : 'border-input-border focus:border-accent'
                  }`}
                />
              </div>
              {backgroundColorError && (
                <p id="background-color-error" role="alert" className="text-xs font-medium text-danger">
                  {backgroundColorError}
                </p>
              )}
              <p id="background-color-hint" className="text-xs text-muted leading-relaxed">
                Fills transparent areas when exporting to JPG or BMP. Defaults to white.
              </p>
            </div>
          )}

          {showQuality && (
            <div className="flex flex-col gap-2 pt-3 border-t border-border min-w-0">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="convert-quality" className="text-[13px] font-semibold">
                  Quality
                </label>
                <span className="font-mono text-xs tabular-nums text-accent-text">{quality}%</span>
              </div>
              <input
                id="convert-quality"
                type="range"
                min={1}
                max={100}
                value={quality}
                onChange={(e) => setQuality(Number(e.target.value))}
                aria-label="Image quality"
                className="w-full accent-accent cursor-pointer"
              />
              <div className="flex items-center gap-2">
                {QUALITY_PRESETS.map((preset) => (
                  <button
                    key={preset.value}
                    type="button"
                    aria-pressed={quality === preset.value}
                    onClick={() => setQuality(preset.value)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-mono border transition-colors cursor-pointer ${
                      quality === preset.value
                        ? 'bg-accent/10 border-accent text-accent-text'
                        : 'border-border text-muted hover:text-foreground hover:border-accent/50'
                    }`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {showSvgRenderWidth && (
            <div className="flex flex-col gap-1.5 pt-3 border-t border-border min-w-0">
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

          {!isSvg && targetFormat !== 'svg' && (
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
          )}
        </>
      }
      preview={{
        title: 'Source preview',
        aside: `to ${targetFormat.toUpperCase()}`,
        children: (
          <ImageSourcePreview
            file={file}
            imgStyle={
              showBackgroundColor && isBgValid ? { backgroundColor: normalizedBgHex } : undefined
            }
          />
        ),
      }}
    />
  )
}
