'use client'

import { useId, useState } from 'react'
import { Settings } from 'lucide-react'
import SegmentedControl from '@/components/tool/SegmentedControl'
import { formatPages } from '@/lib/format'
import { MAX_RENDER_PAGES, MAX_SOURCE_PAGES } from '@/lib/limits'

export type ImageFormat = 'png' | 'jpg' | 'webp'
export type ImageConversionMode = 'pages' | 'extract'

export const IMAGE_FORMAT_LABELS: Record<ImageFormat, string> = {
  png: 'PNG',
  jpg: 'JPG',
  webp: 'WebP',
}

export const QUALITY_PRESETS = [
  { label: 'Normal (75)', value: 75 },
  { label: 'High (90)', value: 90 },
] as const

export interface ImageConversionSettingsProps {
  format: ImageFormat
  onFormatChange: (format: ImageFormat) => void
  quality: number
  onQualityChange: (quality: number) => void
  dpi: number
  onDpiChange: (dpi: number) => void
  pages: string
  onPagesChange: (pages: string) => void
  /** Optional conversion mode toggle (PDF to Images only; omitted on Office converters). */
  mode?: ImageConversionMode
  onModeChange?: (mode: ImageConversionMode) => void
  /** Unit label for the page/slide input, e.g. 'Pages' or 'Slides'. Defaults to 'Pages'. */
  unitLabel?: string
  /** Lowercase plural unit label for help copy, e.g. 'pages' or 'slides'. Defaults to 'pages'. */
  unitPluralLower?: string
  /** Target noun in the 150 DPI helper text, e.g. 'documents' or 'slides'. Defaults to 'documents'. */
  mediumDpiTarget?: string
  /** Optional detected page count shown on the right of the Pages label. */
  pageCount?: number | null
  /** Whether page counting is currently in flight. */
  countingPages?: boolean
  /** Whether the current page selection exceeds MAX_RENDER_PAGES. */
  overBudget?: boolean
  /** Inline validation error for the pages input (syntax, bounds, or page cap). */
  pagesError?: string | null
  /** Initial disclosure state. Defaults to true. */
  defaultOpen?: boolean
}

export default function ImageConversionSettings({
  format,
  onFormatChange,
  quality,
  onQualityChange,
  dpi,
  onDpiChange,
  pages,
  onPagesChange,
  mode,
  onModeChange,
  unitLabel = 'Pages',
  unitPluralLower = 'pages',
  mediumDpiTarget = 'documents',
  pageCount = null,
  countingPages = false,
  overBudget = false,
  pagesError = null,
  defaultOpen = true,
}: ImageConversionSettingsProps) {
  const [showAdvanced, setShowAdvanced] = useState(defaultOpen)
  const qualitySliderId = useId()
  const pagesHintId = useId()
  const pagesErrorId = useId()

  const isExtractMode = mode === 'extract'
  const showQuality = format === 'jpg' || format === 'webp'
  const effectivePagesError =
    pagesError ??
    (overBudget
      ? `This PDF has ${pageCount} pages. Pick a range of ${MAX_RENDER_PAGES} or fewer.`
      : null)

  return (
    <div>
      <button
        type="button"
        onClick={() => setShowAdvanced(!showAdvanced)}
        aria-expanded={showAdvanced}
        className="inline-flex items-center gap-2 text-[13px] font-semibold text-muted hover:text-foreground transition-colors cursor-pointer"
      >
        <Settings className="h-4 w-4" aria-hidden="true" />
        <span>01 — Image conversion settings</span>
      </button>

      {showAdvanced && (
        <div className="animate-disclosure-enter mt-2.5 rounded-xl bg-background border border-border p-3 flex flex-col gap-3.5">
          {mode !== undefined && onModeChange && (
            <SegmentedControl
              label="Conversion Mode"
              value={mode}
              onChange={onModeChange}
              options={[
                { value: 'pages', label: 'Pages to Images' },
                { value: 'extract', label: 'Extract Images' },
              ]}
            />
          )}

          <SegmentedControl
            label="Output Format"
            value={format}
            onChange={onFormatChange}
            groupClassName="grid grid-cols-3 gap-2"
            options={[
              { value: 'png', label: 'PNG' },
              { value: 'jpg', label: 'JPG' },
              { value: 'webp', label: 'WebP' },
            ]}
          />

          {showQuality && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor={qualitySliderId} className="text-[13px] font-semibold">
                  Quality
                </label>
                <span className="font-mono text-xs tabular-nums text-accent-text">{quality}%</span>
              </div>
              <input
                id={qualitySliderId}
                type="range"
                min={50}
                max={100}
                value={quality}
                onChange={(event) => onQualityChange(Number(event.target.value))}
                aria-label="Image quality"
                className="w-full accent-accent cursor-pointer"
              />
              <div className="flex items-center gap-2">
                {QUALITY_PRESETS.map((preset) => (
                  <button
                    key={preset.value}
                    type="button"
                    aria-pressed={quality === preset.value}
                    onClick={() => onQualityChange(preset.value)}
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

          <div className="flex flex-col gap-1.5">
            <span className="text-[13px] font-semibold flex justify-between gap-2">
              <span>{unitLabel}</span>
              <span className="text-muted font-mono tabular-nums text-xs">
                {countingPages
                  ? 'counting…'
                  : pageCount !== null
                    ? formatPages(pageCount)
                    : isExtractMode
                      ? `up to ${MAX_SOURCE_PAGES} per job`
                      : `up to ${MAX_RENDER_PAGES} per job`}
              </span>
            </span>
            <input
              type="text"
              value={pages}
              onChange={(event) => onPagesChange(event.target.value)}
              placeholder="all"
              aria-label={`${unitLabel} to render`}
              aria-invalid={Boolean(effectivePagesError) || undefined}
              aria-describedby={
                effectivePagesError ? `${pagesErrorId} ${pagesHintId}` : pagesHintId
              }
              className={`h-10 w-full rounded-lg border bg-transparent px-3 font-mono text-[13px] outline-none transition-colors ${
                effectivePagesError
                  ? 'border-danger focus:border-danger'
                  : 'border-input-border focus:border-accent'
              }`}
            />
            {effectivePagesError && (
              <span id={pagesErrorId} role="alert" className="text-xs font-semibold text-danger">
                {effectivePagesError}
              </span>
            )}
            <span id={pagesHintId} className="text-xs text-muted leading-relaxed">
              <code>all</code>, or a range like <code>1-3, 5</code>.{' '}
              {isExtractMode
                ? `Scans up to ${MAX_SOURCE_PAGES} ${unitPluralLower} per job.`
                : `Renders up to ${MAX_RENDER_PAGES} ${unitPluralLower} per job.`}
            </span>
          </div>

          {!isExtractMode && (
            <div className="flex flex-col gap-1.5">
              <span className="text-[13px] font-semibold flex justify-between gap-2">
                <span>Resolution (DPI)</span>
                <span className="text-accent-text font-mono tabular-nums">{dpi} DPI</span>
              </span>
              <div className="grid grid-cols-4 gap-2">
                {([100, 150, 200, 300] as const).map((resolution) => (
                  <button
                    key={resolution}
                    type="button"
                    aria-pressed={dpi === resolution}
                    onClick={() => onDpiChange(resolution)}
                    className={`py-2 px-2 rounded-lg text-[13px] font-semibold border transition-colors cursor-pointer ${
                      dpi === resolution
                        ? 'bg-accent/10 border-accent text-accent-text'
                        : 'border-border hover:border-accent/50'
                    }`}
                  >
                    {resolution}
                  </button>
                ))}
              </div>
              <span className="text-xs text-muted leading-relaxed">
                {dpi <= 100 && 'Low: Smallest ZIP size, lower image quality.'}
                {dpi === 150 &&
                  `Medium: Balanced size and quality. Recommended for ${mediumDpiTarget}.`}
                {dpi === 200 && 'High: Detailed image rendering. Larger file size.'}
                {dpi === 300 && 'Super High: High resolution print standard. Large file size.'}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
