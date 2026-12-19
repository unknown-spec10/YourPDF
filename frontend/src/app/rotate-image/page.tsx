'use client'

import { useState } from 'react'
import { FlipHorizontal2, FlipVertical2, RotateCcw, RotateCw } from 'lucide-react'
import ImageResultCompare from '@/components/compare/ImageResultCompare'
import ImageSourcePreview, { type CornerFill } from '@/components/tool/ImageSourcePreview'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { IMAGE_ACCEPT } from '@/lib/uploads'

type RotateImageArgs = {
  file: File
  angle: number
  flipHorizontal: boolean
  flipVertical: boolean
  backgroundColor: CornerFill
}

const CORNER_FILL_OPTIONS: ReadonlyArray<{ id: CornerFill; label: string }> = [
  { id: 'transparent', label: 'Transparent' },
  { id: 'white', label: 'White' },
  { id: 'black', label: 'Black' },
]

function isOpaqueImageFile(file: File | null): boolean {
  if (!file) return true
  const name = file.name.toLowerCase()
  return name.endsWith('.jpg') || name.endsWith('.jpeg') || file.type === 'image/jpeg'
}

function wrapAngle(deg: number): number {
  const normalized = ((((deg + 180) % 360) + 360) % 360) - 180
  if (normalized === -180 && deg > 0) return 180
  return normalized
}

function clampAngle(deg: number): number {
  return Math.max(-180, Math.min(180, Math.round(deg)))
}

function formatTransformSummary(angle: number, flipH: boolean, flipV: boolean): string {
  const parts: string[] = []
  if (flipH) parts.push('Flipped H')
  if (flipV) parts.push('Flipped V')
  parts.push(`${angle}°`)
  return parts.join(' · ')
}

function defaultCornerFill(file: File): CornerFill {
  return isOpaqueImageFile(file) ? 'white' : 'transparent'
}

/** Resolve the corner fill for a specific file: explicit choice wins, else format default. */
function resolveCornerFill(choice: CornerFill | null, file: File | null): CornerFill | null {
  if (choice) return choice
  return file ? defaultCornerFill(file) : null
}

function buildRotateFormData(
  file: File,
  {
    angle,
    flipHorizontal,
    flipVertical,
    backgroundColor,
  }: Omit<RotateImageArgs, 'file'>,
): FormData {
  return buildSingleFileFormData(file, {
    angle,
    flip_horizontal: flipHorizontal,
    flip_vertical: flipVertical,
    background_color: backgroundColor,
  })
}

const rotateImageSubmitter = ({
  file,
  angle,
  flipHorizontal,
  flipVertical,
  backgroundColor,
}: RotateImageArgs) =>
  submitJob(
    '/api/v1/image/rotate',
    buildRotateFormData(file, { angle, flipHorizontal, flipVertical, backgroundColor }),
  )

export default function RotateImagePage() {
  const [file, setFile] = useState<File | null>(null)
  const [angle, setAngle] = useState<number>(0)
  const [angleInput, setAngleInput] = useState<string>('0')
  const [flipHorizontal, setFlipHorizontal] = useState<boolean>(false)
  const [flipVertical, setFlipVertical] = useState<boolean>(false)
  // null = no explicit choice yet; each file resolves its own format default.
  const [cornerFill, setCornerFill] = useState<CornerFill | null>(null)

  const job = useFileJob<RotateImageArgs>(rotateImageSubmitter)

  const hasTransform = angle !== 0 || flipHorizontal || flipVertical
  const hasUnsavedChanges = Boolean(file) && !job.isDone && hasTransform
  const isCustomAngle = angle % 90 !== 0
  const transformSummary = formatTransformSummary(angle, flipHorizontal, flipVertical)
  const isJpegSingleFile = file !== null && isOpaqueImageFile(file)
  const effectiveSingleFill = resolveCornerFill(cornerFill, file)

  const applyAngle = (next: number) => {
    const clamped = clampAngle(next)
    setAngle(clamped)
    setAngleInput(String(clamped))
  }

  const resetEdits = () => {
    applyAngle(0)
    setFlipHorizontal(false)
    setFlipVertical(false)
    setCornerFill(null)
  }

  const handleFileAccepted = (accepted: File) => {
    setFile(accepted)
    resetEdits()
  }

  const handleRotateLeft = () => {
    applyAngle(wrapAngle(angle - 90))
  }

  const handleRotateRight = () => {
    applyAngle(wrapAngle(angle + 90))
  }

  const handleAngleInputChange = (raw: string) => {
    setAngleInput(raw)
    if (raw.trim() === '' || raw.trim() === '-' || raw.trim() === '+') return
    const parsed = Number.parseInt(raw, 10)
    if (!Number.isNaN(parsed)) {
      setAngle(clampAngle(parsed))
    }
  }

  const handleAngleInputBlur = () => {
    const parsed = Number.parseInt(angleInput, 10)
    if (Number.isNaN(parsed)) {
      setAngleInput(String(angle))
    } else {
      applyAngle(parsed)
    }
  }

  const handleResetTransform = () => {
    applyAngle(0)
    setFlipHorizontal(false)
    setFlipVertical(false)
  }

  const handleSubmit = async () => {
    if (!file || !hasTransform) return
    await job.submit({
      file,
      angle,
      flipHorizontal,
      flipVertical,
      backgroundColor: resolveCornerFill(cornerFill, file) ?? 'white',
    })
  }

  const handleReset = () => {
    setFile(null)
    job.reset()
    resetEdits()
  }

  const handleBatchEscalate = () => {
    setFile(null)
    job.reset()
  }

  return (
    <ToolShell
      icon={<RotateCw className="h-5 w-5" />}
      title="Rotate Image"
      subtitle="Rotate, flip, or straighten images by any angle with live visual preview."
      accept={IMAGE_ACCEPT}
      dropzoneText="Drop your image file here to rotate or flip"
      dropzoneHint="Use quick rotate, flip toggles, or the angle slider to preview before applying."
      replaceAccept=".jpg,.jpeg,.png,.webp,.heic,.heif,.avif"
      file={file}
      onFileAccepted={handleFileAccepted}
      supportsBatch
      batch={{
        endpoint: '/api/v1/image/rotate',
        buildFormData: (forFile) =>
          buildRotateFormData(forFile, {
            angle,
            flipHorizontal,
            flipVertical,
            backgroundColor: resolveCornerFill(cornerFill, forFile) ?? 'white',
          }),
        concurrency: LIGHT_BATCH_CONCURRENCY,
        operation: 'rotated',
      }}
      onReset={handleReset}
      onBatchEscalate={handleBatchEscalate}
      onRetry={job.reset}
      hasUnsavedChanges={hasUnsavedChanges}
      fileMeta={transformSummary}
      job={job}
      onSubmit={handleSubmit}
      submitLabel={hasTransform ? 'Apply transform' : 'Select a rotation or flip'}
      submitDisabled={!hasTransform}
      busyMessage="Applying transform..."
      doneTitle="Transform complete"
      doneBody="Your updated image is ready. Preview it below, then download."
      downloadLabel="Download image"
      mobileLayout="canvas-first"
      mobileSettingsLabel="Transform settings"
      mobileQuickBar={
        <div
          data-testid="rotate-image-mobile-quick-bar"
          className="flex flex-wrap items-center justify-between gap-2 py-0.5"
        >
          <div
            role="group"
            aria-label="Quick transform"
            className="flex flex-wrap items-center gap-1.5"
          >
            <button
              type="button"
              onClick={handleRotateLeft}
              className="inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border bg-surface px-3 py-1 text-xs font-semibold text-muted transition-colors hover:border-accent/50 hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              -90°
            </button>
            <button
              type="button"
              onClick={handleRotateRight}
              className="inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border bg-surface px-3 py-1 text-xs font-semibold text-muted transition-colors hover:border-accent/50 hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              +90°
            </button>
            <button
              type="button"
              aria-pressed={flipHorizontal}
              onClick={() => setFlipHorizontal((prev) => !prev)}
              className={`inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border px-3 py-1 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                flipHorizontal
                  ? 'border-accent bg-accent/15 text-accent-text'
                  : 'border-border bg-surface text-muted hover:border-accent/50 hover:text-foreground'
              }`}
            >
              Flip H
            </button>
            <button
              type="button"
              aria-pressed={flipVertical}
              onClick={() => setFlipVertical((prev) => !prev)}
              className={`inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border px-3 py-1 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                flipVertical
                  ? 'border-accent bg-accent/15 text-accent-text'
                  : 'border-border bg-surface text-muted hover:border-accent/50 hover:text-foreground'
              }`}
            >
              Flip V
            </button>
            <button
              type="button"
              disabled={!hasTransform}
              onClick={handleResetTransform}
              className="inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border bg-transparent px-3 py-1 text-xs font-semibold text-muted transition-colors hover:border-accent/50 hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:border-border disabled:hover:text-muted"
            >
              Reset
            </button>
          </div>
          <span
            data-testid="rotate-image-mobile-summary"
            className="font-mono text-xs tabular-nums text-muted"
          >
            {transformSummary}
          </span>
        </div>
      }
      doneCompare={
        <ImageResultCompare
          beforeFile={file}
          afterBlob={job.resultBlob}
          alt="Transformed image"
        />
      }
      errorTitle="Processing failed"
      settings={
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-2">
            <span className="text-[13px] font-medium text-muted">Quick rotate</span>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={handleRotateLeft}
                className="flex items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-2 text-xs font-medium text-foreground transition-colors cursor-pointer hover:bg-surface-2 hover:border-accent/50"
              >
                <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>Rotate left (-90°)</span>
              </button>
              <button
                type="button"
                onClick={handleRotateRight}
                className="flex items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-2 text-xs font-medium text-foreground transition-colors cursor-pointer hover:bg-surface-2 hover:border-accent/50"
              >
                <RotateCw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>Rotate right (+90°)</span>
              </button>
            </div>
          </div>

          <div className="border-t border-border" />

          <div className="flex flex-col gap-2">
            <span className="text-[13px] font-medium text-muted">Flip</span>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                aria-pressed={flipHorizontal}
                onClick={() => setFlipHorizontal((prev) => !prev)}
                className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 text-xs font-medium transition-colors cursor-pointer ${
                  flipHorizontal
                    ? 'border-accent bg-accent-subtle text-foreground'
                    : 'border-border bg-background text-muted hover:bg-surface-2 hover:text-foreground'
                }`}
              >
                <FlipHorizontal2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>Flip horizontal</span>
              </button>
              <button
                type="button"
                aria-pressed={flipVertical}
                onClick={() => setFlipVertical((prev) => !prev)}
                className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-2 text-xs font-medium transition-colors cursor-pointer ${
                  flipVertical
                    ? 'border-accent bg-accent-subtle text-foreground'
                    : 'border-border bg-background text-muted hover:bg-surface-2 hover:text-foreground'
                }`}
              >
                <FlipVertical2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>Flip vertical</span>
              </button>
            </div>
          </div>

          <div className="border-t border-border" />

          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="rotate-angle-input" className="text-[13px] font-medium text-muted">
                Custom angle
              </label>
              <div className="flex items-center gap-2">
                <div className="relative flex items-center">
                  <input
                    id="rotate-angle-input"
                    type="number"
                    min={-180}
                    max={180}
                    step={1}
                    value={angleInput}
                    onChange={(e) => handleAngleInputChange(e.target.value)}
                    onBlur={handleAngleInputBlur}
                    aria-label="Custom angle in degrees"
                    className="w-16 rounded-lg border border-input-border bg-background px-2 py-1 pr-5 text-right font-mono text-xs tabular-nums text-foreground focus:border-accent focus:outline-none"
                  />
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute right-2 font-mono text-xs text-muted"
                  >
                    °
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleResetTransform}
                  disabled={!hasTransform}
                  className="text-xs font-medium text-muted transition-colors hover:text-accent disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                >
                  Reset
                </button>
              </div>
            </div>
            <div className="flex flex-col gap-1 pt-1">
              <input
                type="range"
                min={-180}
                max={180}
                step={1}
                value={angle}
                onChange={(e) => applyAngle(Number(e.target.value))}
                aria-label="Custom angle slider"
                className="w-full min-w-0 accent-[var(--accent)] cursor-pointer"
              />
              <div className="flex justify-between font-mono text-[11px] tabular-nums text-muted">
                <span>-180°</span>
                <span>0°</span>
                <span>+180°</span>
              </div>
            </div>
          </div>

          {isCustomAngle && (
            <>
              <div className="border-t border-border" />
              <div className="flex flex-col gap-2">
                <span className="text-[13px] font-medium text-muted">Corner fill</span>
                <div
                  role="group"
                  aria-label="Corner fill"
                  className="grid grid-cols-3 gap-1 rounded-lg border border-border bg-background p-1"
                >
                  {CORNER_FILL_OPTIONS.map((option) => {
                    const active = effectiveSingleFill === option.id
                    return (
                      <button
                        key={option.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setCornerFill(option.id)}
                        className={`rounded-md py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                          active
                            ? 'border border-accent bg-surface-2 text-foreground'
                            : 'border border-transparent text-muted hover:text-foreground'
                        }`}
                      >
                        {option.label}
                      </button>
                    )
                  })}
                </div>
                {isJpegSingleFile && effectiveSingleFill === 'transparent' && (
                  <p className="text-[11px] text-muted">
                    JPEG does not support transparency; corners will save as white.
                  </p>
                )}
              </div>
            </>
          )}
        </div>
      }
      preview={{
        title: 'Live preview',
        aside: transformSummary,
        children: (
          <ImageSourcePreview
            file={file}
            ariaLabel="Rotated image preview"
            alt="Rotation preview"
            rotation={angle}
            flipHorizontal={flipHorizontal}
            flipVertical={flipVertical}
            cornerFill={isCustomAngle ? (effectiveSingleFill ?? undefined) : undefined}
            imgClassName="transition-transform duration-150 ease-out rounded-md shadow-sm"
          />
        ),
      }}
    />
  )
}
