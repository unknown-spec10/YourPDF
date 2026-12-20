'use client'

import { useState, useRef } from 'react'
import dynamic from 'next/dynamic'
import { Crop as CropIcon, ImageOff, Loader2, RefreshCw } from 'lucide-react'
import type { Crop } from 'react-image-crop'
import FilePickerButton from '@/components/FilePickerButton'
import ImageBeforeAfter from '@/components/compare/ImageBeforeAfter'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useImagePreview } from '@/hooks/useImagePreview'
import { submitJob, buildSingleFileFormData } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { IMAGE_ACCEPT } from '@/lib/uploads'
import { ScrollableRegion } from '@/components/tool/PreviewPane'

import './crop-image.css'

// Keep react-image-crop and its stylesheet out of initial page load until an image preview is ready.
const ImageCropSurface = dynamic(() => import('@/components/crop/ImageCropSurface'), {
  ssr: false,
  loading: () => (
    <div
      role="status"
      data-testid="crop-preview-loading"
      className="flex flex-col items-center gap-2 p-6 text-xs text-muted"
    >
      <Loader2 className="h-6 w-6 animate-spin text-muted" aria-hidden="true" />
      <span>Loading preview…</span>
    </div>
  ),
})

type CropImageArgs = { file: File; x: number; y: number; width: number; height: number }
type PixelRect = { x: number; y: number; width: number; height: number }
type Dimensions = { width: number; height: number }
type CropField = keyof PixelRect
type RatioPresetId = '1:1' | '16:9' | '4:3'
type PresetId = 'full' | 'center80' | RatioPresetId

const STEP_PX = 10

const PRESET_ASPECT_RATIOS: Record<RatioPresetId, number> = {
  '1:1': 1,
  '16:9': 16 / 9,
  '4:3': 4 / 3,
}

function isRatioPreset(preset: PresetId | null): preset is RatioPresetId {
  return preset !== null && preset in PRESET_ASPECT_RATIOS
}

const CROP_PRESETS: ReadonlyArray<{ id: PresetId; label: string }> = [
  { id: 'full', label: 'Full' },
  { id: 'center80', label: 'Center 80%' },
  { id: '1:1', label: '1:1' },
  { id: '16:9', label: '16:9' },
  { id: '4:3', label: '4:3' },
]

const FIELD_CONFIG: ReadonlyArray<{
  key: CropField
  id: string
  label: string
  name: string
}> = [
  { key: 'x', id: 'crop-x', label: 'X (px)', name: 'X' },
  { key: 'y', id: 'crop-y', label: 'Y (px)', name: 'Y' },
  { key: 'width', id: 'crop-width', label: 'Width (px)', name: 'Width' },
  { key: 'height', id: 'crop-height', label: 'Height (px)', name: 'Height' },
]

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function clampPixelRect(rect: PixelRect, dims: Dimensions): PixelRect {
  const maxW = Math.max(1, dims.width)
  const maxH = Math.max(1, dims.height)
  const x = clamp(Math.round(rect.x), 0, maxW - 1)
  const y = clamp(Math.round(rect.y), 0, maxH - 1)
  const width = clamp(Math.round(rect.width), 1, maxW - x)
  const height = clamp(Math.round(rect.height), 1, maxH - y)
  return { x, y, width, height }
}

function cropToPixelRect(crop: Crop, dims: Dimensions): PixelRect {
  if (!dims.width || !dims.height) {
    return { x: 0, y: 0, width: 0, height: 0 }
  }
  return clampPixelRect(
    {
      x: ((crop.x ?? 0) / 100) * dims.width,
      y: ((crop.y ?? 0) / 100) * dims.height,
      width: ((crop.width ?? 0) / 100) * dims.width,
      height: ((crop.height ?? 0) / 100) * dims.height,
    },
    dims,
  )
}

function pixelRectToPercentCrop(rect: PixelRect, dims: Dimensions): Crop {
  const clamped = clampPixelRect(rect, dims)
  return {
    unit: '%',
    x: (clamped.x / dims.width) * 100,
    y: (clamped.y / dims.height) * 100,
    width: (clamped.width / dims.width) * 100,
    height: (clamped.height / dims.height) * 100,
  }
}

function getPresetPixelRect(preset: PresetId, dims: Dimensions): PixelRect {
  const { width: w, height: h } = dims
  if (preset === 'full') {
    return clampPixelRect({ x: 0, y: 0, width: w, height: h }, dims)
  }
  if (preset === 'center80') {
    const width = Math.max(1, Math.round(w * 0.8))
    const height = Math.max(1, Math.round(h * 0.8))
    return clampPixelRect(
      {
        x: Math.floor((w - width) / 2),
        y: Math.floor((h - height) / 2),
        width,
        height,
      },
      dims,
    )
  }

  const targetRatio = PRESET_ASPECT_RATIOS[preset]
  let width: number
  let height: number
  if (w / h > targetRatio) {
    height = h
    width = Math.max(1, Math.min(w, Math.round(h * targetRatio)))
  } else {
    width = w
    height = Math.max(1, Math.min(h, Math.round(w / targetRatio)))
  }
  return clampPixelRect(
    {
      x: Math.floor((w - width) / 2),
      y: Math.floor((h - height) / 2),
      width,
      height,
    },
    dims,
  )
}

function computeLockedFieldRect(
  current: PixelRect,
  field: CropField,
  nextValue: number,
  aspect: number,
  dims: Dimensions,
): PixelRect {
  const maxW = Math.max(1, dims.width)
  const maxH = Math.max(1, dims.height)

  if (field === 'x') {
    const maxX = Math.max(0, maxW - current.width)
    return clampPixelRect({ ...current, x: clamp(Math.round(nextValue), 0, maxX) }, dims)
  }

  if (field === 'y') {
    const maxY = Math.max(0, maxH - current.height)
    return clampPixelRect({ ...current, y: clamp(Math.round(nextValue), 0, maxY) }, dims)
  }

  const x = clamp(Math.round(current.x), 0, maxW - 1)
  const y = clamp(Math.round(current.y), 0, maxH - 1)
  const availW = Math.max(1, maxW - x)
  const availH = Math.max(1, maxH - y)

  let maxFitW: number
  let maxFitH: number
  if (availW / availH > aspect) {
    maxFitH = availH
    maxFitW = Math.max(1, Math.min(availW, Math.round(availH * aspect)))
  } else {
    maxFitW = availW
    maxFitH = Math.max(1, Math.min(availH, Math.round(availW / aspect)))
  }

  let width: number
  let height: number
  if (field === 'width') {
    width = Math.max(1, Math.round(nextValue))
    height = Math.max(1, Math.round(width / aspect))
  } else {
    height = Math.max(1, Math.round(nextValue))
    width = Math.max(1, Math.round(height * aspect))
  }

  if (width > availW || height > availH) {
    width = maxFitW
    height = maxFitH
  }

  return clampPixelRect({ x, y, width, height }, dims)
}

const cropImageSubmitter = ({ file, x, y, width, height }: CropImageArgs) =>
  submitJob('/api/v1/image/crop', buildSingleFileFormData(file, { x, y, width, height }))

export default function CropImagePage() {
  const [file, setFile] = useState<File | null>(null)
  const {
    status: previewStatus,
    src: imgSrc,
    originalDimensions,
    formatLabel,
    handleImageError,
    retry: retryPreview,
  } = useImagePreview(file)
  const isPreviewUnavailable = previewStatus === 'unavailable'
  const [crop, setCrop] = useState<Crop>({
    unit: '%',
    x: 10,
    y: 10,
    width: 80,
    height: 80
  })

  const imgRef = useRef<HTMLImageElement | null>(null)
  const [naturalDimensions, setNaturalDimensions] = useState<Dimensions>({ width: 0, height: 0 })
  const [activePreset, setActivePreset] = useState<PresetId | null>('center80')
  const [lockedAspect, setLockedAspect] = useState<number | null>(null)
  const [emptyFields, setEmptyFields] = useState<Partial<Record<CropField, boolean>>>({})

  const job = useFileJob<CropImageArgs>(cropImageSubmitter)
  const hasDimensions = naturalDimensions.width > 0 && naturalDimensions.height > 0
  const hasEmptyField = Object.values(emptyFields).some(Boolean)
  const pixelRect = cropToPixelRect(crop, naturalDimensions)
  const activeRatioPreset = lockedAspect !== null && isRatioPreset(activePreset) ? activePreset : null

  const handleFileAccepted = (nextFile: File) => {
    setFile(nextFile)
    setNaturalDimensions({ width: 0, height: 0 })
    setActivePreset('center80')
    setLockedAspect(null)
    setEmptyFields({})
  }

  const handleImageLoad = (e: React.SyntheticEvent<HTMLImageElement>) => {
    const { naturalWidth, naturalHeight } = e.currentTarget
    const dims = originalDimensions ?? { width: naturalWidth, height: naturalHeight }
    setNaturalDimensions(dims)
    imgRef.current = e.currentTarget
    setActivePreset('center80')
    setLockedAspect(null)
    setEmptyFields({})

    // Reset initial crop
    setCrop(pixelRectToPercentCrop(getPresetPixelRect('center80', dims), dims))
  }

  // react-image-crop can report pixel units or drag beyond the image. Keep one '%' model and
  // constrain every selection to the image; the server now refuses out-of-bounds rectangles.
  const normalizeCrop = (c: Crop, prevCrop: Crop): Crop => {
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

  const applyPixelRect = (next: PixelRect, preset: PresetId | null = null) => {
    if (!hasDimensions) return
    setCrop((prev) => normalizeCrop(pixelRectToPercentCrop(next, naturalDimensions), prev))
    setActivePreset(preset)
    setEmptyFields({})
  }

  const handleFieldChange = (field: CropField, rawValue: string) => {
    if (!hasDimensions) return
    if (rawValue === '') {
      setEmptyFields((prev) => ({ ...prev, [field]: true }))
      return
    }
    const parsed = Number(rawValue)
    if (!Number.isFinite(parsed)) return
    const nextRect =
      lockedAspect !== null
        ? computeLockedFieldRect(pixelRect, field, parsed, lockedAspect, naturalDimensions)
        : { ...pixelRect, [field]: parsed }
    applyPixelRect(nextRect, activeRatioPreset)
  }

  const handleFieldStep = (field: CropField, delta: number) => {
    if (!hasDimensions) return
    const nextValue = pixelRect[field] + delta
    const nextRect =
      lockedAspect !== null
        ? computeLockedFieldRect(pixelRect, field, nextValue, lockedAspect, naturalDimensions)
        : { ...pixelRect, [field]: nextValue }
    applyPixelRect(nextRect, activeRatioPreset)
  }

  const handlePresetClick = (preset: PresetId) => {
    if (!hasDimensions) return
    setLockedAspect(isRatioPreset(preset) ? PRESET_ASPECT_RATIOS[preset] : null)
    applyPixelRect(getPresetPixelRect(preset, naturalDimensions), preset)
  }

  const handleLockAspectChange = (checked: boolean) => {
    if (!hasDimensions) return
    if (checked) {
      if (pixelRect.width > 0 && pixelRect.height > 0) {
        setLockedAspect(pixelRect.width / pixelRect.height)
      }
      return
    }
    setLockedAspect(null)
    if (isRatioPreset(activePreset)) {
      setActivePreset(null)
    }
  }

  const handleSubmit = async () => {
    if (!file || !imgRef.current || !crop.width || !crop.height) return
    if (!naturalDimensions.width || !naturalDimensions.height || hasEmptyField) return

    // Crop state uses '%' units, so convert percentages to natural pixels
    const { x: scaledX, y: scaledY, width: scaledW, height: scaledH } = cropToPixelRect(
      crop,
      naturalDimensions,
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
    setNaturalDimensions({ width: 0, height: 0 })
    setActivePreset('center80')
    setLockedAspect(null)
    setEmptyFields({})
  }

  const initialPixelRect = hasDimensions ? getPresetPixelRect('center80', naturalDimensions) : null
  const hasUnsavedChanges =
    hasDimensions &&
    initialPixelRect !== null &&
    (activePreset !== 'center80' ||
      lockedAspect !== null ||
      hasEmptyField ||
      pixelRect.x !== initialPixelRect.x ||
      pixelRect.y !== initialPixelRect.y ||
      pixelRect.width !== initialPixelRect.width ||
      pixelRect.height !== initialPixelRect.height)

  return (
    <ToolShell
      icon={<CropIcon className="h-5 w-5" />}
      title="Crop Image"
      subtitle="Drag the preview handles or use the pixel fields and presets to select the area to keep."
      accept={IMAGE_ACCEPT}
      dropzoneText="Drop your image here to crop"
      dropzoneHint="Adjust the crop area with the preview handles, pixel fields, or presets. The crop is applied at original resolution."
      replaceAccept=".jpg,.jpeg,.png,.webp,.heic,.heif,.avif"
      file={file}
      onFileAccepted={handleFileAccepted}
      onReset={handleReset}
      onRetry={job.reset}
      hasUnsavedChanges={hasUnsavedChanges}
      fileMeta={
        hasDimensions
          ? `${naturalDimensions.width} × ${naturalDimensions.height} px`
          : isPreviewUnavailable
            ? 'Dimensions unavailable'
            : 'reading…'
      }
      job={job}
      onSubmit={handleSubmit}
      submitLabel="Crop and save image"
      submitDisabled={!hasDimensions || !crop.width || !crop.height || hasEmptyField}
      busyMessage="Cropping image on server..."
      doneTitle="Cropping complete"
      doneBody="Your cropped image is ready. Preview it below, then download."
      mobileLayout="canvas-first"
      mobileSettingsLabel="Crop settings"
      mobileQuickBar={
        <div
          data-testid="crop-image-mobile-quick-bar"
          className="flex flex-wrap items-center justify-between gap-2 py-0.5"
        >
          <div
            role="group"
            aria-label="Crop presets"
            className="flex flex-wrap items-center gap-1.5"
          >
            {CROP_PRESETS.map(({ id, label }) => {
              const isActive = hasDimensions && activePreset === id
              return (
                <button
                  key={id}
                  type="button"
                  disabled={!hasDimensions}
                  aria-pressed={isActive}
                  onClick={() => handlePresetClick(id)}
                  className={`inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border px-3 py-1 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-40 ${
                    isActive
                      ? 'border-accent bg-accent/15 text-accent-text'
                      : 'border-border bg-surface text-muted hover:border-accent/50 hover:text-foreground'
                  }`}
                >
                  {label}
                </button>
              )
            })}
          </div>
          <span
            data-testid="crop-image-mobile-dimensions"
            className="font-mono text-xs tabular-nums text-muted"
          >
            {hasDimensions && pixelRect.width && pixelRect.height
              ? `${pixelRect.width} × ${pixelRect.height} px`
              : '—'}
          </span>
        </div>
      }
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
        <div className="flex flex-col gap-3.5 min-w-0">
          <div className="flex flex-col gap-1">
            <span className="text-[13px] font-semibold">Selection</span>
            <p className="font-mono text-xs tabular-nums text-muted">
              {hasDimensions
                ? `${naturalDimensions.width} × ${naturalDimensions.height} px source`
                : isPreviewUnavailable
                  ? 'Dimensions unavailable'
                  : 'Reading dimensions…'}
            </p>
          </div>

          <div className="grid grid-cols-2 gap-2.5 min-w-0">
            {FIELD_CONFIG.map(({ key, id, label, name }) => {
              const isOrigin = key === 'x' || key === 'y'
              const maxVal =
                key === 'x'
                  ? Math.max(
                      0,
                      naturalDimensions.width - (lockedAspect !== null ? pixelRect.width : 1),
                    )
                  : key === 'y'
                    ? Math.max(
                        0,
                        naturalDimensions.height - (lockedAspect !== null ? pixelRect.height : 1),
                      )
                    : key === 'width'
                      ? Math.max(1, naturalDimensions.width - pixelRect.x)
                      : Math.max(1, naturalDimensions.height - pixelRect.y)

              return (
                <div key={key} className="flex flex-col gap-1.5 min-w-0">
                  <label htmlFor={id} className="text-xs font-medium text-muted">
                    {label}
                  </label>
                  <div className="flex items-stretch h-9 rounded-lg overflow-hidden border border-border bg-surface focus-within:border-accent focus-within:ring-2 focus-within:ring-ring transition-colors">
                    <button
                      type="button"
                      disabled={!hasDimensions}
                      onClick={() => handleFieldStep(key, -STEP_PX)}
                      aria-label={`Decrease ${name} by ${STEP_PX} pixels`}
                      className="w-8 min-w-7 h-full shrink-0 flex items-center justify-center text-sm font-medium bg-surface-2 text-foreground hover:bg-border/60 border-r border-border disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors"
                    >
                      −
                    </button>
                    <input
                      id={id}
                      type="number"
                      inputMode="numeric"
                      min={isOrigin ? 0 : 1}
                      max={hasDimensions ? maxVal : undefined}
                      disabled={!hasDimensions}
                      value={!hasDimensions || emptyFields[key] ? '' : pixelRect[key]}
                      onChange={(e) => handleFieldChange(key, e.target.value)}
                      onBlur={() => setEmptyFields((prev) => ({ ...prev, [key]: false }))}
                      className="crop-pixel-input w-full min-w-0 bg-background text-center font-mono text-xs tabular-nums text-foreground px-1 focus:outline-none disabled:opacity-50"
                    />
                    <button
                      type="button"
                      disabled={!hasDimensions}
                      onClick={() => handleFieldStep(key, STEP_PX)}
                      aria-label={`Increase ${name} by ${STEP_PX} pixels`}
                      className="w-8 min-w-7 h-full shrink-0 flex items-center justify-center text-sm font-medium bg-surface-2 text-foreground hover:bg-border/60 border-l border-border disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors"
                    >
                      +
                    </button>
                  </div>
                </div>
              )
            })}
          </div>

          <label
            htmlFor="crop-lock-aspect"
            className={`flex items-center gap-2 text-[13px] text-muted select-none ${
              hasDimensions ? 'cursor-pointer' : 'opacity-40 cursor-not-allowed'
            }`}
          >
            <input
              type="checkbox"
              id="crop-lock-aspect"
              disabled={!hasDimensions}
              checked={lockedAspect !== null}
              onChange={(e) => handleLockAspectChange(e.target.checked)}
              className="h-4 w-4 rounded border-input-border text-accent focus:ring-accent disabled:cursor-not-allowed"
            />
            <span>
              Lock aspect ratio{activeRatioPreset ? ` (${activeRatioPreset})` : ''}
            </span>
          </label>

          <div className="flex flex-col gap-2 min-w-0">
            <span className="text-xs font-medium text-muted">Presets</span>
            <div className="flex flex-wrap gap-1.5">
              {CROP_PRESETS.map(({ id, label }) => {
                const isActive = hasDimensions && activePreset === id
                return (
                  <button
                    key={id}
                    type="button"
                    disabled={!hasDimensions}
                    onClick={() => handlePresetClick(id)}
                    aria-pressed={isActive}
                    className={`min-h-9 px-3 py-1.5 rounded-full text-xs font-semibold border transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer ${
                      isActive
                        ? 'border-accent bg-accent/10 text-foreground'
                        : 'border-border bg-surface text-muted hover:border-accent/50 hover:text-foreground'
                    }`}
                  >
                    {label}
                  </button>
                )
              })}
            </div>
          </div>

          <p className="text-xs text-muted leading-relaxed">
            {isPreviewUnavailable
              ? 'Crop Image needs image dimensions to set pixel bounds. Retry the preview or choose a different file.'
              : 'Adjust with the fields, buttons, or preview handles. The output keeps full-resolution detail.'}
          </p>
        </div>
      }
      preview={{
        title: 'Crop preview',
        aside:
          hasDimensions && pixelRect.width && pixelRect.height
            ? `${pixelRect.width} × ${pixelRect.height} px`
            : '—',
        children: (
          <ScrollableRegion
            variant="image"
            aria-label="Image crop preview"
            className={`flex justify-center bg-background rounded-lg border border-border p-4 ${
              previewStatus === 'ready' && imgSrc ? 'items-start' : 'items-center min-h-[320px]'
            }`}
          >
            {previewStatus === 'ready' && imgSrc ? (
              <ImageCropSurface
                src={imgSrc}
                crop={crop}
                aspect={lockedAspect ?? undefined}
                onChange={(pixelCrop, percentCrop) => {
                  setCrop((prev) => normalizeCrop(percentCrop ?? pixelCrop, prev))
                  setActivePreset((prev) => (lockedAspect !== null && isRatioPreset(prev) ? prev : null))
                  setEmptyFields({})
                }}
                onImageLoad={handleImageLoad}
                onImageError={handleImageError}
              />
            ) : isPreviewUnavailable ? (
              <div
                role="status"
                data-testid="crop-preview-fallback"
                className="flex w-full max-w-md flex-col items-center rounded-xl border border-border bg-surface p-6 text-center sm:p-8"
              >
                <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full border border-border bg-surface-2 text-muted">
                  <ImageOff className="h-5 w-5" aria-hidden="true" />
                </div>
                <span className="font-mono text-xs uppercase tracking-wider text-muted">
                  {formatLabel}
                </span>
                <h3 className="mt-1 text-base font-semibold text-foreground">
                  Preview unavailable
                </h3>
                <p className="mt-2 text-sm text-muted">
                  We could not load a preview for this file in your browser.
                </p>
                {file && (
                  <div className="mt-4 max-w-full truncate rounded-lg border border-border bg-background px-3 py-1.5 font-mono text-xs tabular-nums text-muted">
                    {file.name} · {formatBytes(file.size)}
                  </div>
                )}
                <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
                  <button
                    type="button"
                    onClick={retryPreview}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-foreground hover:bg-accent-hover transition-colors cursor-pointer"
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    Retry preview
                  </button>
                  <FilePickerButton
                    accept=".jpg,.jpeg,.png,.webp,.heic,.heif,.avif"
                    onFilesSelected={(next) => {
                      if (next[0]) handleFileAccepted(next[0])
                    }}
                    className="inline-flex items-center rounded-lg border border-border bg-surface-2 px-4 py-2 text-xs font-semibold text-foreground hover:bg-border/40 transition-colors cursor-pointer"
                  >
                    Replace image
                  </FilePickerButton>
                </div>
              </div>
            ) : (
              <div
                role="status"
                data-testid="crop-preview-loading"
                className="flex flex-col items-center gap-2 p-6 text-xs text-muted"
              >
                <Loader2 className="h-6 w-6 animate-spin text-muted" aria-hidden="true" />
                <span>Loading preview…</span>
              </div>
            )}
          </ScrollableRegion>
        ),
      }}
    />
  )
}
