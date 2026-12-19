'use client'

import { useState } from 'react'
import { Maximize } from 'lucide-react'
import ImageResultCompare from '@/components/compare/ImageResultCompare'
import ImageSourcePreview from '@/components/tool/ImageSourcePreview'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { submitJob, buildSingleFileFormData } from '@/lib/api'
import { IMAGE_ACCEPT } from '@/lib/uploads'
import { LIGHT_BATCH_CONCURRENCY, MAX_IMAGE_DIMENSION, MAX_RESIZE_PERCENTAGE } from '@/lib/limits'

type Dimensions = { width: number; height: number }

type ResizeImageArgs = {
  file: File
  mode: 'pixels' | 'percentage'
  width: string
  height: string
  maintain_aspect: boolean
  do_not_enlarge: boolean
  percentage: number
}

const SLIDER_MAX_PERCENTAGE = 400
const PERCENTAGE_PRESETS = [25, 50, 75, 100, 150, 200] as const

function parsePositiveInt(value: string): number | null {
  if (!/^[0-9]+$/.test(value)) return null
  const parsed = Number(value)
  return parsed > 0 ? parsed : null
}

function buildResizeParams({
  mode,
  width,
  height,
  maintain_aspect,
  do_not_enlarge,
  percentage,
}: Omit<ResizeImageArgs, 'file'>): Record<string, string | number | boolean> {
  const params: Record<string, string | number | boolean> = { maintain_aspect }
  if (mode === 'percentage') {
    params.percentage = percentage
  } else {
    params.do_not_enlarge = do_not_enlarge
    if (width) params.width = width
    if (height) params.height = height
  }
  return params
}

function computeTargetDimensions({
  sourceDims,
  mode,
  width,
  height,
  maintainAspect,
  doNotEnlarge,
  percentage,
}: {
  sourceDims: Dimensions
  mode: 'pixels' | 'percentage'
  width: string
  height: string
  maintainAspect: boolean
  doNotEnlarge: boolean
  percentage: number | null
}): Dimensions | null {
  if (mode === 'percentage') {
    if (percentage === null) return null
    return {
      width: Math.floor(sourceDims.width * (percentage / 100)),
      height: Math.floor(sourceDims.height * (percentage / 100)),
    }
  }

  const parsedW = parsePositiveInt(width)
  const parsedH = parsePositiveInt(height)
  if (parsedW === null && parsedH === null) return null

  let targetW: number
  let targetH: number
  if (parsedW !== null && parsedH !== null) {
    if (maintainAspect) {
      const ratio = Math.min(parsedW / sourceDims.width, parsedH / sourceDims.height)
      targetW = Math.floor(sourceDims.width * ratio)
      targetH = Math.floor(sourceDims.height * ratio)
    } else {
      targetW = parsedW
      targetH = parsedH
    }
  } else if (parsedW !== null) {
    targetW = parsedW
    targetH = Math.floor(sourceDims.height * (parsedW / sourceDims.width))
  } else {
    targetH = parsedH!
    targetW = Math.floor(sourceDims.width * (parsedH! / sourceDims.height))
  }

  if (doNotEnlarge) {
    if (maintainAspect || !(parsedW !== null && parsedH !== null)) {
      if (targetW >= sourceDims.width && targetH >= sourceDims.height) {
        return { width: sourceDims.width, height: sourceDims.height }
      }
    } else {
      targetW = Math.min(targetW, sourceDims.width)
      targetH = Math.min(targetH, sourceDims.height)
    }
  }

  return { width: targetW, height: targetH }
}

const resizeImageSubmitter = ({ file, ...options }: ResizeImageArgs) =>
  submitJob('/api/v1/image/resize', buildSingleFileFormData(file, buildResizeParams(options)))

export default function ResizeImagePage() {
  const [file, setFile] = useState<File | null>(null)
  const [sourceDims, setSourceDims] = useState<Dimensions | null>(null)
  const [mode, setMode] = useState<'pixels' | 'percentage'>('pixels')

  // Pixels parameters
  const [width, setWidth] = useState<string>('')
  const [height, setHeight] = useState<string>('')
  const [maintainAspect, setMaintainAspect] = useState<boolean>(true)
  const [doNotEnlarge, setDoNotEnlarge] = useState<boolean>(true)

  // Percentage parameters
  const [percentageInput, setPercentageInput] = useState<string>('50')

  const job = useFileJob<ResizeImageArgs>(resizeImageSubmitter)

  const parsedPercentage = parsePositiveInt(percentageInput)
  const effectivePercentage = parsedPercentage ?? 50

  const resetEdits = () => {
    setMode('pixels')
    setWidth('')
    setHeight('')
    setMaintainAspect(true)
    setDoNotEnlarge(true)
    setPercentageInput('50')
  }

  const handleFileAccepted = (nextFile: File | null) => {
    setFile(nextFile)
    setSourceDims(null)
    resetEdits()
  }

  const handleDimensionsLoad = (dims: Dimensions) => {
    setSourceDims(dims)
    if (maintainAspect) {
      const parsedW = parsePositiveInt(width)
      const parsedH = parsePositiveInt(height)
      if (parsedW !== null && height === '') {
        setHeight(String(Math.max(1, Math.round((parsedW * dims.height) / dims.width))))
      } else if (parsedH !== null && width === '') {
        setWidth(String(Math.max(1, Math.round((parsedH * dims.width) / dims.height))))
      }
    }
  }

  const handleWidthChange = (nextWidth: string) => {
    setWidth(nextWidth)
    if (!maintainAspect || !sourceDims) return
    if (nextWidth === '') {
      setHeight('')
      return
    }
    const parsedW = parsePositiveInt(nextWidth)
    if (parsedW !== null) {
      setHeight(String(Math.max(1, Math.round((parsedW * sourceDims.height) / sourceDims.width))))
    }
  }

  const handleHeightChange = (nextHeight: string) => {
    setHeight(nextHeight)
    if (!maintainAspect || !sourceDims) return
    if (nextHeight === '') {
      setWidth('')
      return
    }
    const parsedH = parsePositiveInt(nextHeight)
    if (parsedH !== null) {
      setWidth(String(Math.max(1, Math.round((parsedH * sourceDims.width) / sourceDims.height))))
    }
  }

  const handleMaintainAspectChange = (nextChecked: boolean) => {
    setMaintainAspect(nextChecked)
    if (!nextChecked || !sourceDims) return
    const parsedW = parsePositiveInt(width)
    const parsedH = parsePositiveInt(height)
    if (parsedW !== null) {
      setHeight(String(Math.max(1, Math.round((parsedW * sourceDims.height) / sourceDims.width))))
    } else if (parsedH !== null) {
      setWidth(String(Math.max(1, Math.round((parsedH * sourceDims.width) / sourceDims.height))))
    }
  }

  const handleSubmit = async () => {
    if (!file) return
    await job.submit({
      file,
      mode,
      width,
      height,
      maintain_aspect: maintainAspect,
      do_not_enlarge: doNotEnlarge,
      percentage: effectivePercentage,
    })
  }

  const handleReset = () => {
    setFile(null)
    setSourceDims(null)
    resetEdits()
    job.reset()
  }

  const handleBatchEscalate = () => {
    setFile(null)
    setSourceDims(null)
    job.reset()
  }

  const missingDimensions = mode === 'pixels' && !width && !height
  const invalidPixels =
    mode === 'pixels' &&
    [width, height].some(
      (value) =>
        value !== '' &&
        (!/^[0-9]+$/.test(value) || Number(value) < 1 || Number(value) > MAX_IMAGE_DIMENSION),
    )
  const invalidPercentage =
    mode === 'percentage' &&
    (parsedPercentage === null || parsedPercentage < 1 || parsedPercentage > MAX_RESIZE_PERCENTAGE)

  const targetDims = sourceDims
    ? computeTargetDimensions({
        sourceDims,
        mode,
        width,
        height,
        maintainAspect,
        doNotEnlarge,
        percentage: parsedPercentage,
      })
    : null

  // Derived dims (percentage scaling, or a single-axis/aspect pixel target) can exceed the
  // server bound even when every entered value is in range; refuse before upload, in both modes.
  const targetOutOfBounds =
    !invalidPixels &&
    !invalidPercentage &&
    targetDims !== null &&
    (targetDims.width < 1 ||
      targetDims.height < 1 ||
      targetDims.width > MAX_IMAGE_DIMENSION ||
      targetDims.height > MAX_IMAGE_DIMENSION)

  const validationError = invalidPixels
    ? `Width and height must be whole numbers between 1 and ${MAX_IMAGE_DIMENSION} px.`
    : invalidPercentage
      ? `Scale percentage must be a whole number between 1 and ${MAX_RESIZE_PERCENTAGE}%.`
      : targetOutOfBounds
        ? `Scaled dimensions must stay between 1 and ${MAX_IMAGE_DIMENSION} px on each side.`
        : undefined

  const previewAside = sourceDims
    ? targetDims
      ? `${sourceDims.width} × ${sourceDims.height} → ${targetDims.width} × ${targetDims.height} px`
      : `${sourceDims.width} × ${sourceDims.height} px`
    : mode === 'percentage'
      ? `${percentageInput || '0'}%`
      : `${width || 'auto'} × ${height || 'auto'}`

  const fileMeta = sourceDims
    ? `${sourceDims.width} × ${sourceDims.height} px`
    : mode === 'percentage'
      ? `${percentageInput || '0'}%`
      : undefined

  const hasResizeChanges =
    mode !== 'pixels' ||
    width !== '' ||
    height !== '' ||
    !maintainAspect ||
    !doNotEnlarge ||
    percentageInput !== '50'
  const hasUnsavedChanges = Boolean(file) && !job.isDone && hasResizeChanges

  return (
    <ToolShell
      icon={<Maximize className="h-5 w-5" />}
      title="Resize Image"
      subtitle="Scale width and height dimensions by pixels or percentage."
      accept={IMAGE_ACCEPT}
      dropzoneText="Drop your image here to resize"
      dropzoneHint="Enter at least one dimension in pixels, or pick a scale percentage."
      replaceAccept=".jpg,.jpeg,.png,.webp,.heic,.heif,.avif"
      file={file}
      onFileAccepted={handleFileAccepted}
      supportsBatch
      batch={{
        endpoint: '/api/v1/image/resize',
        buildFormData: (forFile) =>
          buildSingleFileFormData(
            forFile,
            buildResizeParams({
              mode,
              width,
              height,
              maintain_aspect: maintainAspect,
              do_not_enlarge: doNotEnlarge,
              percentage: effectivePercentage,
            }),
          ),
        concurrency: LIGHT_BATCH_CONCURRENCY,
        operation: 'resized',
      }}
      onReset={handleReset}
      onBatchEscalate={handleBatchEscalate}
      onRetry={job.reset}
      hasUnsavedChanges={hasUnsavedChanges}
      fileMeta={fileMeta}
      job={job}
      onSubmit={handleSubmit}
      submitLabel="Resize image"
      submitDisabled={missingDimensions || invalidPixels || invalidPercentage || targetOutOfBounds}
      validationError={validationError}
      busyMessage="Resizing image..."
      doneTitle="Resizing complete"
      doneBody="Your resized image is ready. Preview it below, then download."
      downloadLabel="Download image"
      doneCompare={
        <ImageResultCompare
          beforeFile={file}
          afterBlob={job.resultBlob}
          alt="Resized image"
        />
      }
      errorTitle="Processing failed"
      settings={
        <>
          <div className="flex flex-col gap-2">
            <span className="text-[13px] font-semibold">Resize mode</span>
            <div className="grid grid-cols-2 lg:grid-cols-1 gap-2">
              <button
                type="button"
                onClick={() => setMode('pixels')}
                aria-pressed={mode === 'pixels'}
                className={`rounded-lg border px-3 py-2.5 text-left transition-colors cursor-pointer ${
                  mode === 'pixels'
                    ? 'border-accent bg-accent/10 text-foreground'
                    : 'border-border hover:border-accent/50'
                }`}
              >
                <span className="block text-[13px] font-semibold">By pixels</span>
                <span className="block text-xs text-muted font-normal mt-0.5">Exact dimensions</span>
              </button>
              <button
                type="button"
                onClick={() => setMode('percentage')}
                aria-pressed={mode === 'percentage'}
                className={`rounded-lg border px-3 py-2.5 text-left transition-colors cursor-pointer ${
                  mode === 'percentage'
                    ? 'border-accent bg-accent/10 text-foreground'
                    : 'border-border hover:border-accent/50'
                }`}
              >
                <span className="block text-[13px] font-semibold">By percentage</span>
                <span className="block text-xs text-muted font-normal mt-0.5">Quick scaling</span>
              </button>
            </div>
          </div>

          {mode === 'pixels' ? (
            <div className="flex flex-col gap-2 min-w-0">
              <div className="grid grid-cols-2 gap-2">
                <div className="flex flex-col gap-1.5 min-w-0">
                  <label htmlFor="resize-width" className="text-[13px] font-semibold">Width (px)</label>
                  <input
                    id="resize-width"
                    type="number"
                    min={1}
                    max={MAX_IMAGE_DIMENSION}
                    placeholder="Auto"
                    value={width}
                    onChange={(e) => handleWidthChange(e.target.value)}
                    className="w-full h-11 px-3.5 rounded-lg border border-input-border bg-surface text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors text-sm tabular-nums"
                  />
                </div>
                <div className="flex flex-col gap-1.5 min-w-0">
                  <label htmlFor="resize-height" className="text-[13px] font-semibold">Height (px)</label>
                  <input
                    id="resize-height"
                    type="number"
                    min={1}
                    max={MAX_IMAGE_DIMENSION}
                    placeholder="Auto"
                    value={height}
                    onChange={(e) => handleHeightChange(e.target.value)}
                    className="w-full h-11 px-3.5 rounded-lg border border-input-border bg-surface text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors text-sm tabular-nums"
                  />
                </div>
              </div>
              <label htmlFor="maintainAspect" className="flex items-center gap-2 text-[13px] text-muted select-none cursor-pointer">
                <input
                  type="checkbox"
                  id="maintainAspect"
                  checked={maintainAspect}
                  onChange={(e) => handleMaintainAspectChange(e.target.checked)}
                  className="h-4 w-4 rounded border-input-border text-accent focus:ring-accent"
                />
                <span>Lock aspect ratio</span>
              </label>
              <label htmlFor="doNotEnlarge" className="flex items-center gap-2 text-[13px] text-muted select-none cursor-pointer">
                <input
                  type="checkbox"
                  id="doNotEnlarge"
                  checked={doNotEnlarge}
                  onChange={(e) => setDoNotEnlarge(e.target.checked)}
                  className="h-4 w-4 rounded border-input-border text-accent focus:ring-accent"
                />
                <span>Do not enlarge if smaller</span>
              </label>
            </div>
          ) : (
            <div className="flex flex-col gap-2 min-w-0">
              <div className="flex justify-between items-center gap-2">
                <label htmlFor="resize-pct" className="text-[13px] font-semibold">Scale</label>
                <div className="flex items-center gap-1">
                  <input
                    id="resize-pct-input"
                    aria-label="Scale percentage"
                    type="number"
                    min={1}
                    max={MAX_RESIZE_PERCENTAGE}
                    value={percentageInput}
                    onChange={(e) => setPercentageInput(e.target.value)}
                    className="w-20 h-8 px-2 rounded-lg border border-input-border bg-surface text-foreground text-right text-sm font-semibold tabular-nums focus:outline-none focus:border-accent transition-colors"
                  />
                  <span className="text-[13px] font-semibold text-muted">%</span>
                </div>
              </div>
              <input
                id="resize-pct"
                type="range"
                min={10}
                max={SLIDER_MAX_PERCENTAGE}
                step={5}
                value={Math.min(SLIDER_MAX_PERCENTAGE, Math.max(10, parsedPercentage ?? 10))}
                onChange={(e) => setPercentageInput(e.target.value)}
                className="w-full accent-accent bg-border h-2 rounded-lg cursor-pointer"
              />
              <div className="grid grid-cols-3 gap-2">
                {PERCENTAGE_PRESETS.map((val) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setPercentageInput(String(val))}
                    aria-pressed={parsedPercentage === val}
                    className={`py-1.5 px-2 rounded-lg text-xs font-semibold border transition-colors cursor-pointer tabular-nums ${
                      parsedPercentage === val
                        ? 'bg-accent/10 border-accent text-accent-text'
                        : 'border-border hover:border-accent/50'
                    }`}
                  >
                    {val}%
                  </button>
                ))}
              </div>
            </div>
          )}
        </>
      }
      preview={{
        title: 'Source preview',
        aside: previewAside,
        children: <ImageSourcePreview file={file} onDimensionsLoad={handleDimensionsLoad} />,
      }}
    />
  )
}
