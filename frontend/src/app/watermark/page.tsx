'use client'

import { useState } from 'react'
import { Type, ZoomIn } from 'lucide-react'
import ZoomDialog from '@/components/tool/ZoomDialog'
import ToolShell from '@/components/tool/ToolShell'
import LiveStatusRegion from '@/components/tool/LiveStatusRegion'
import FormField from '@/components/tool/FormField'
import SegmentedControl from '@/components/tool/SegmentedControl'
import WatermarkSettings from '@/components/tool/WatermarkSettings'
import { useFileJob } from '@/hooks/useFileJob'
import { useWatermarkSettings } from '@/hooks/useWatermarkSettings'
import { outputFileName } from '@/lib/filenames'
import { formatPages, pluralize } from '@/lib/format'
import { submitJob } from '@/lib/api'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { parsePageSpec } from '@/lib/pageRanges'
import {
  appendBaseWatermarkFormData,
  PDF_WATERMARK_COLOR_HEX,
  PDF_WATERMARK_COLOR_OPTIONS,
  POSITION_LABEL,
  previewFontSize,
  WATERMARK_LAYER_OPTIONS,
  type BaseWatermarkArgs,
  type WatermarkLayer,
  type WatermarkMode,
  type WatermarkPosition,
} from '@/lib/watermark'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import PdfPagePreview from '@/components/pdf/PdfPagePreview'
import { usePdfPageCount } from '@/components/pdf/usePdfDocument'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import { PREVIEW_ZOOM_OVERLAY_CLASS } from '@/components/tool/PreviewTriggerButton'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import {
  WATERMARK_FONT_CSS,
  resolvePreviewHex,
  type WatermarkFontFamily,
} from '@/lib/watermarkTypography'

type WatermarkArgs = BaseWatermarkArgs & {
  file: File
  pages: string
  layer: WatermarkLayer
}

const POSITION_COORDS: Record<WatermarkPosition, { left: string; top: string }> = {
  'top-left': { left: '24%', top: '18%' },
  'top-center': { left: '50%', top: '18%' },
  'top-right': { left: '76%', top: '18%' },
  'middle-left': { left: '24%', top: '50%' },
  center: { left: '50%', top: '50%' },
  'middle-right': { left: '76%', top: '50%' },
  'bottom-left': { left: '24%', top: '82%' },
  'bottom-center': { left: '50%', top: '82%' },
  'bottom-right': { left: '76%', top: '82%' },
}

function buildWatermarkFormData(file: File, args: Omit<WatermarkArgs, 'file'>): FormData {
  const formData = appendBaseWatermarkFormData(new FormData(), file, args)
  formData.append('pages', args.pages)
  formData.append('layer', args.layer)
  return formData
}

const watermarkSubmitter = ({ file, ...rest }: WatermarkArgs) =>
  submitJob('/api/v1/watermark', buildWatermarkFormData(file, rest))

interface WatermarkOverlayProps {
  mode: WatermarkMode
  text: string
  color: string
  fontSize: number
  fontFamily: WatermarkFontFamily
  isBold: boolean
  isItalic: boolean
  imageUrl: string | null
  onImageError?: () => void
  imageScale: number
  opacity: number
  rotation: number
  position: WatermarkPosition
  tile: boolean
  layer: WatermarkLayer
  paddingClass: string
}

function WatermarkOverlay({
  mode,
  text,
  color,
  fontSize,
  fontFamily,
  isBold,
  isItalic,
  imageUrl,
  onImageError,
  imageScale,
  opacity,
  rotation,
  position,
  tile,
  layer,
  paddingClass,
}: WatermarkOverlayProps) {
  const hasStamp = mode === 'image' ? Boolean(imageUrl) : Boolean(text.trim())
  if (!hasStamp) return null

  // Preview approximation: the PDF page is rendered onto an opaque canvas, so true
  // behind-content z-ordering (`merge_page(..., over=False)` on the backend) cannot be
  // reproduced in the DOM. `mix-blend-multiply` approximates the effect so dark page
  // ink remains legible over the stamp; exact layer ordering is applied in the PDF output.
  const blendClass = layer === 'below' ? 'mix-blend-multiply' : ''
  const hexColor = resolvePreviewHex(color, PDF_WATERMARK_COLOR_HEX)
  const typographyStyle = {
    fontFamily: WATERMARK_FONT_CSS[fontFamily],
    fontWeight: isBold ? 700 : 400,
    fontStyle: isItalic ? ('italic' as const) : ('normal' as const),
  }

  if (tile) {
    const tileFontPt = Math.min(fontSize, 32)
    return (
      <div
        aria-hidden="true"
        className={`absolute inset-0 grid grid-cols-3 grid-rows-3 place-items-center pointer-events-none overflow-hidden p-2 ${blendClass}`}
      >
        {Array.from({ length: 9 }).map((_, idx) => (
          <div key={idx} className="flex items-center justify-center w-full h-full overflow-hidden">
            {mode === 'image' && imageUrl ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={imageUrl}
                alt=""
                onError={onImageError}
                className="max-w-[90%] max-h-[90%] object-contain select-none"
                style={{
                  width: `${Math.round(imageScale * 100)}cqw`,
                  opacity,
                  transform: `rotate(-${rotation}deg)`,
                  transformOrigin: 'center center',
                }}
              />
            ) : (
              <span
                className="select-none text-center break-words max-w-[95%] leading-tight"
                style={{
                  ...typographyStyle,
                  color: hexColor,
                  opacity,
                  fontSize: previewFontSize(tileFontPt),
                  transform: `rotate(-${rotation}deg)`,
                  transformOrigin: 'center center',
                }}
              >
                {text}
              </span>
            )}
          </div>
        ))}
      </div>
    )
  }

  const coords = POSITION_COORDS[position]

  return (
    <div
      aria-hidden="true"
      className={`absolute inset-0 pointer-events-none overflow-hidden ${paddingClass} ${blendClass}`}
    >
      <div
        className="absolute flex items-center justify-center max-w-[85%] transition-all duration-200"
        style={{
          left: coords.left,
          top: coords.top,
          transform: `translate(-50%, -50%) rotate(-${rotation}deg)`,
          transformOrigin: 'center center',
          width: mode === 'image' ? `${Math.round(imageScale * 100)}%` : undefined,
        }}
      >
        {mode === 'image' && imageUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={imageUrl}
            alt=""
            onError={onImageError}
            className="w-full h-auto max-h-full object-contain select-none"
            style={{ opacity }}
          />
        ) : (
          <span
            className="select-none text-center whitespace-nowrap"
            style={{
              ...typographyStyle,
              color: hexColor,
              opacity,
              fontSize: previewFontSize(fontSize),
            }}
          >
            {text}
          </span>
        )}
      </div>
    </div>
  )
}

export default function WatermarkPage() {
  const [file, setFile] = useState<File | null>(null)
  const watermark = useWatermarkSettings({
    defaultText: '',
    defaultRotation: 45,
    defaultBold: false,
  })
  const [layer, setLayer] = useState<WatermarkLayer>('over')
  const [pages, setPages] = useState('all')
  const fileUrl = useObjectUrl(file)
  // Page count is advisory: the server validates the real selection.
  const { pageCount: numPages, loading: pageCountLoading, isEncrypted } = usePdfPageCount(
    fileUrl,
    file,
  )
  const [isZoomOpen, setIsZoomOpen] = useState(false)

  // One parser drives the preview, the submit gate and the error copy. The previous local
  // parser swapped min/max, so a reversed range like 5-3 previewed as valid and then 400'd.
  const pagesTrimmed = pages.trim()
  const isPagesAll = pagesTrimmed.toLowerCase() === 'all'
  // The watermark endpoint accepts an open start (-3), so the preview does too.
  const parsedPages = parsePageSpec(pagesTrimmed, numPages ?? undefined, { allowOpenStart: true })
  const selectedPages = new Set(parsedPages.pages)
  const pagesValid = numPages === null ? true : parsedPages.valid
  const pagesInvalid = numPages !== null && pagesTrimmed !== '' && !pagesValid
  const pagesErrorMessage = pagesInvalid
    ? (parsedPages.error ??
        `No valid pages selected. Check the range against this file's ${pluralize(numPages, 'page')}.`)
    : ''

  const job = useFileJob<WatermarkArgs>(watermarkSubmitter)
  const { submit, reset } = job

  const [formError, setFormError] = useState<string | null>(null)

  const handleSubmit = async () => {
    setFormError(null)
    if (!file || !watermark.hasWatermarkContent) return
    if (!pages.trim()) {
      setFormError('Please enter pages to stamp (e.g. all or 1-3, 5).')
      return
    }
    if (numPages !== null && !pagesValid) {
      setFormError('Pages range is invalid or out of range for this file.')
      return
    }
    await submit({
      file,
      ...watermark.baseArgs,
      pages: pages.trim() || 'all',
      layer,
    })
  }

  const handleReset = () => {
    setFile(null)
    watermark.resetWatermark()
    setLayer('over')
    setPages('all')
    setFormError(null)
    setIsZoomOpen(false)
    reset()
  }

  const handleBatchEscalate = () => {
    setFile(null)
    setFormError(null)
    setIsZoomOpen(false)
    reset()
  }

  const watermarkSummary =
    watermark.mode === 'image'
      ? watermark.imageFile
        ? watermark.imageFile.name.slice(0, 24)
        : 'no watermark image'
      : watermark.text.trim()
        ? `“${watermark.text.trim().slice(0, 24)}”`
        : 'no watermark text'

  const previewAside = `${watermark.mode === 'image' ? 'Image' : 'Text'} · ${
    watermark.tile ? 'Mosaic' : POSITION_LABEL[watermark.position]
  } · ${layer === 'below' ? 'Below' : 'Over'} · ${Math.round(watermark.opacity * 100)}%`

  const overlayProps = {
    mode: watermark.mode,
    text: watermark.text,
    color: watermark.effectiveColor,
    fontSize: watermark.fontSize,
    fontFamily: watermark.fontFamily,
    isBold: watermark.isBold,
    isItalic: watermark.isItalic,
    imageUrl: watermark.imageUrl,
    onImageError: watermark.handleImagePreviewError,
    imageScale: watermark.imageScale,
    opacity: watermark.opacity,
    rotation: watermark.rotation,
    position: watermark.position,
    tile: watermark.tile,
    layer,
  }

  const hasUnsavedChanges =
    Boolean(file) && !job.isDone && (watermark.isModified || layer !== 'over' || !isPagesAll)

  return (
    <>
      <ToolShell
        icon={<Type className="h-5 w-5" />}
        title="Watermark PDF"
        subtitle="Stamp a custom text or image watermark onto PDF pages."
        file={file}
        onFileAccepted={(next) => {
          setFile(next)
          setFormError(null)
        }}
        supportsBatch
        batch={{
          endpoint: '/api/v1/watermark',
          buildFormData: (forFile) =>
            buildWatermarkFormData(forFile, {
              ...watermark.baseArgs,
              pages: pages.trim() || 'all',
              layer,
            }),
          concurrency: LIGHT_BATCH_CONCURRENCY,
          operation: 'watermarked',
        }}
        onReset={handleReset}
        onBatchEscalate={handleBatchEscalate}
        onRetry={reset}
        hasUnsavedChanges={hasUnsavedChanges}
        fileMeta={
          isEncrypted
            ? 'Password-protected'
            : `${watermarkSummary}${
                numPages !== null
                  ? ` · ${formatPages(numPages)}`
                  : pageCountLoading
                    ? ' · reading…'
                    : ''
              } · ${isPagesAll ? 'stamping all' : `${selectedPages.size} selected`}`
        }
        job={job}
        validationError={formError}
        onSubmit={handleSubmit}
        submitLabel="Add Watermark"
        submitDisabled={
          isEncrypted || !watermark.hasWatermarkContent || !pagesValid || !watermark.isHexValid
        }
        submitHint={
          isEncrypted ? 'Unlock this PDF first before adding a watermark.' : undefined
        }
        dropzoneHint="Add text or a logo image, choose 9-point placement or mosaic tiling, and preview live."
        busyMessage="Adding watermark to PDF..."
        doneTitle="Watermark Added!"
        doneBody="Your watermarked PDF is ready. Click below to download."
        downloadLabel="Download PDF"
        enablePdfPreview
        previewFileName={outputFileName('watermarked', file?.name)}
        enableResultCompare
        mobileLayout="canvas-first"
        mobileSettingsLabel="Watermark settings"
        mobileQuickBar={
          <div
            data-testid="watermark-mobile-quick-bar"
            className="flex flex-wrap items-center justify-between gap-2 py-0.5"
          >
            <div
              role="group"
              aria-label="Watermark quick controls"
              className="flex flex-wrap items-center gap-1.5"
            >
              <button
                type="button"
                aria-pressed={watermark.mode === 'text'}
                onClick={() => watermark.setMode('text')}
                className={`inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border px-3 py-1 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  watermark.mode === 'text'
                    ? 'border-accent bg-accent/15 text-accent-text'
                    : 'border-border bg-surface text-muted hover:border-accent/50 hover:text-foreground'
                }`}
              >
                Text
              </button>
              <button
                type="button"
                aria-pressed={watermark.mode === 'image'}
                onClick={() => watermark.setMode('image')}
                className={`inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border px-3 py-1 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  watermark.mode === 'image'
                    ? 'border-accent bg-accent/15 text-accent-text'
                    : 'border-border bg-surface text-muted hover:border-accent/50 hover:text-foreground'
                }`}
              >
                Image
              </button>
              <button
                type="button"
                aria-pressed={watermark.tile}
                onClick={() => watermark.setTile((prev) => !prev)}
                className={`inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border px-3 py-1 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                  watermark.tile
                    ? 'border-accent bg-accent/15 text-accent-text'
                    : 'border-border bg-surface text-muted hover:border-accent/50 hover:text-foreground'
                }`}
              >
                Mosaic
              </button>
            </div>
            <span
              data-testid="watermark-mobile-summary"
              className="font-mono text-xs tabular-nums text-muted"
            >
              {`${watermark.tile ? 'Mosaic' : POSITION_LABEL[watermark.position]} · ${Math.round(watermark.opacity * 100)}%`}
            </span>
          </div>
        }
        errorTitle="Watermarking Failed"
        settings={
          <WatermarkSettings
            settings={watermark}
            headerLabel="01 — Watermark"
            headerClassName="text-xs font-semibold uppercase tracking-wider text-muted"
            colorOptions={PDF_WATERMARK_COLOR_OPTIONS}
            colorGroupClassName="flex items-center gap-2"
            colorSwatchClassName="w-3.5 h-3.5 rounded-full border border-black/20"
            textPlaceholder="e.g. CONFIDENTIAL / DO NOT COPY"
            imageMetaClassName="text-[11px] text-muted"
            positionSectionClassName="flex flex-col gap-2 min-w-0"
            gridButtonSizeClassName="w-6 h-6"
            gridButtonActiveClassName="bg-accent-subtle border-accent"
            gridDotActiveClassName="bg-accent"
            slidersSectionClassName="flex flex-col gap-3.5 pt-1"
            sliderValueClassName="font-mono text-muted"
            fontSizeUnit="pt"
            middleSlot={
              <>
                {/* Layer Segmented Control */}
                <SegmentedControl<WatermarkLayer>
                  label="Layer"
                  labelClassName="text-xs font-medium text-foreground"
                  className="flex flex-col gap-2 min-w-0"
                  value={layer}
                  onChange={setLayer}
                  options={WATERMARK_LAYER_OPTIONS}
                  groupClassName="grid grid-cols-2 p-0.5 rounded-lg bg-background border border-border"
                  optionClassName={(selected) =>
                    `py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                      selected
                        ? 'bg-surface-2 text-foreground border border-border shadow-sm'
                        : 'text-muted hover:text-foreground border border-transparent'
                    }`
                  }
                />

                {/* Pages to Stamp */}
                <div className="flex flex-col gap-1.5 min-w-0">
                  <FormField
                    id="watermark-pages"
                    label={
                      <>
                        <span>Pages to stamp</span>
                        <span className="text-[11px] text-muted font-normal">
                          {numPages !== null ? formatPages(numPages) : 'e.g. all, 1-3, 1,4'}
                        </span>
                      </>
                    }
                    labelClassName="flex items-baseline justify-between gap-2 text-xs font-medium text-foreground"
                    hint={
                      <>
                        e.g., <span className="font-mono text-accent">all</span>,{' '}
                        <span className="font-mono text-accent">1-3</span>,{' '}
                        <span className="font-mono text-accent">1,4</span>
                      </>
                    }
                    hintClassName="text-[11px] text-muted leading-relaxed"
                    invalid={pagesInvalid}
                    describedBy={pagesInvalid ? 'watermark-pages-error' : undefined}
                  >
                    {(fieldProps) => (
                      <input
                        {...fieldProps}
                        type="text"
                        value={pages}
                        onChange={(e) => setPages(e.target.value)}
                        placeholder="e.g. all or 1-3, 5"
                        className="w-full h-9 px-3 rounded-lg border border-input-border bg-background text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors text-xs font-mono"
                      />
                    )}
                  </FormField>
                  <LiveStatusRegion
                    id="watermark-pages-error"
                    politeness="polite"
                    visuallyHidden={!pagesInvalid}
                    className={pagesInvalid ? 'text-xs text-danger leading-relaxed' : ''}
                    message={pagesErrorMessage}
                  />
                </div>
              </>
            }
          />
        }
        preview={{
          title: `02 — Watermark preview · ${
            isPagesAll
              ? numPages !== null
                ? `all ${formatPages(numPages)}`
                : 'all pages'
              : pluralize(selectedPages.size, 'page')
          }`,
          aside: previewAside,
          children: (
            <ScrollableRegion
              variant="pdf"
              aria-label="Watermark preview"
              className="flex flex-col items-center"
            >
              <PdfFirstPage
                url={fileUrl}
                title="Watermark Preview Viewport"
                buttonAriaLabel="Zoom watermark preview"
                onClick={fileUrl ? () => setIsZoomOpen(true) : undefined}
                style={{ containerType: 'inline-size' }}
                className={`transition-colors ${fileUrl ? 'hover:border-accent' : ''}`}
              >
                {fileUrl && (
                  <>
                    <WatermarkOverlay {...overlayProps} paddingClass="p-5" />
                    <div className={PREVIEW_ZOOM_OVERLAY_CLASS}>
                      <div className="p-2 rounded-full bg-accent text-accent-foreground">
                        <ZoomIn className="h-4 w-4" />
                      </div>
                    </div>
                  </>
                )}
              </PdfFirstPage>
              <p className="mt-2.5 text-center text-xs text-muted max-w-[44ch]">
                {watermark.hasWatermarkContent
                  ? isPagesAll
                    ? `Showing live preview. Output PDF will be stamped on all ${numPages !== null ? pluralize(numPages, 'page') : '…'}.`
                    : `Showing live preview. Output PDF will be stamped on ${selectedPages.size} page${selectedPages.size === 1 ? '' : 's'} (${[...selectedPages]
                        .sort((a, b) => a - b)
                        .slice(0, 8)
                        .join(', ')}${selectedPages.size > 8 ? ', …' : ''}).`
                  : watermark.mode === 'image'
                    ? 'Upload a PNG, JPG, WEBP, HEIC, HEIF, or AVIF image to preview the watermark here.'
                    : 'Type watermark text to preview the overlay here.'}
              </p>
            </ScrollableRegion>
          ),
        }}
      />

      {/* Watermark Zoom Preview Modal */}
      <ZoomDialog
        open={isZoomOpen && Boolean(fileUrl)}
        onClose={() => setIsZoomOpen(false)}
        title="Watermark Live Zoom"
        subtitle="Inspect watermark placement, tiling, and transparency details."
      >
        {fileUrl && (
          <div className="relative h-full w-full" style={{ containerType: 'inline-size' }}>
            <PdfPagePreview source={fileUrl} title="Watermark Zoom Preview Frame" />
            <WatermarkOverlay {...overlayProps} paddingClass="p-10" />
          </div>
        )}
      </ZoomDialog>
    </>
  )
}
