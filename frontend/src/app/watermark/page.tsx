'use client'

import { useState, useRef } from 'react'
import { Type, ZoomIn, ImagePlus, Upload } from 'lucide-react'
import ZoomDialog from '@/components/tool/ZoomDialog'
import ResultCompare from '@/components/compare/ResultCompare'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import LiveStatusRegion from '@/components/tool/LiveStatusRegion'
import FormField from '@/components/tool/FormField'
import SegmentedControl from '@/components/tool/SegmentedControl'
import { useFileJob } from '@/hooks/useFileJob'
import { outputFileName } from '@/lib/filenames'
import { formatBytes, formatPages, pluralize } from '@/lib/format'
import { submitJob } from '@/lib/api'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { parsePageSpec } from '@/lib/pageRanges'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import PdfFirstPage from '@/components/pdf/PdfFirstPage'
import PdfPagePreview from '@/components/pdf/PdfPagePreview'
import { usePdfPageCount } from '@/components/pdf/usePdfDocument'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import { PREVIEW_ZOOM_OVERLAY_CLASS } from '@/components/tool/PreviewTriggerButton'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import {
  WATERMARK_FONT_CSS,
  WATERMARK_FONT_FAMILIES,
  WatermarkFontFamily,
  normalizeHexColor,
  resolvePreviewHex,
  resolveWatermarkFontName,
} from '@/lib/watermarkTypography'

type WatermarkMode = 'text' | 'image'
type WatermarkLayer = 'over' | 'below'
type WatermarkPosition =
  | 'top-left'
  | 'top-center'
  | 'top-right'
  | 'middle-left'
  | 'center'
  | 'middle-right'
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right'

type WatermarkArgs = {
  file: File
  mode: WatermarkMode
  text: string
  image: File | null
  color: string
  opacity: number
  rotation: number
  font_size: number
  font_name: string
  image_scale: number
  pages: string
  position: WatermarkPosition
  tile: boolean
  layer: WatermarkLayer
}

// The backend draws the mark at `font_size` points on the page's own size, so in the output
// N pt is N / page-width of the page. The preview only knows its frame's width, not the PDF's
// point width, so it anchors the ratio to Letter (612 pt): exact for Letter, ~3% off for A4,
// and a landscape page is already letterboxed by the frame.
const WATERMARK_PAGE_WIDTH_PT = 612

const previewFontSize = (pt: number) => `${((pt / WATERMARK_PAGE_WIDTH_PT) * 100).toFixed(3)}cqw`

const COLOR_OPTIONS: { value: string; label: string; hex: string }[] = [
  { value: 'gray', label: 'Gray', hex: '#808080' },
  { value: 'red', label: 'Red', hex: '#DC2626' },
  { value: 'green', label: 'Green', hex: '#16A34A' },
  { value: 'blue', label: 'Blue', hex: '#2563EB' },
  { value: 'black', label: 'Black', hex: '#111111' },
]

const COLOR_HEX: Record<string, string> = Object.fromEntries(
  COLOR_OPTIONS.map((opt) => [opt.value, opt.hex]),
)

const POSITION_OPTIONS: { value: WatermarkPosition; label: string }[] = [
  { value: 'top-left', label: 'Top Left' },
  { value: 'top-center', label: 'Top Center' },
  { value: 'top-right', label: 'Top Right' },
  { value: 'middle-left', label: 'Middle Left' },
  { value: 'center', label: 'Center' },
  { value: 'middle-right', label: 'Middle Right' },
  { value: 'bottom-left', label: 'Bottom Left' },
  { value: 'bottom-center', label: 'Bottom Center' },
  { value: 'bottom-right', label: 'Bottom Right' },
]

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

const POSITION_LABEL: Record<WatermarkPosition, string> = Object.fromEntries(
  POSITION_OPTIONS.map((opt) => [opt.value, opt.label]),
) as Record<WatermarkPosition, string>

const MAX_WATERMARK_IMAGE_BYTES = 5 * 1024 * 1024
const ACCEPTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const ACCEPTED_IMAGE_EXTENSIONS = /\.(png|jpe?g|webp)$/i

function buildWatermarkFormData(file: File, args: Omit<WatermarkArgs, 'file'>): FormData {
  const formData = new FormData()
  formData.append('file', file)
  if (args.mode === 'image' && args.image) {
    formData.append('image', args.image)
    formData.append('image_scale', String(args.image_scale))
  } else {
    formData.append('text', args.text)
    formData.append('color', args.color)
    formData.append('font_size', String(args.font_size))
    formData.append('font_name', args.font_name)
  }
  formData.append('opacity', String(args.opacity))
  formData.append('rotation', String(args.rotation))
  formData.append('pages', args.pages)
  formData.append('position', args.position)
  formData.append('tile', String(args.tile))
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
  const hexColor = resolvePreviewHex(color, COLOR_HEX)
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

function imageFormatLabel(file: File): string {
  const ext = file.name.split('.').pop()?.toUpperCase()
  if (ext === 'JPG' || ext === 'JPEG') return 'JPEG'
  if (ext === 'WEBP') return 'WEBP'
  return 'PNG'
}

export default function WatermarkPage() {
  const [file, setFile] = useState<File | null>(null)
  const [mode, setMode] = useState<WatermarkMode>('text')
  const [text, setText] = useState('')
  const [imageFile, setImageFile] = useState<File | null>(null)
  const [imageError, setImageError] = useState<string | null>(null)
  const [color, setColor] = useState('gray')
  const [hexInput, setHexInput] = useState('#808080')
  const [fontFamily, setFontFamily] = useState<WatermarkFontFamily>('helvetica')
  const [isBold, setIsBold] = useState(false)
  const [isItalic, setIsItalic] = useState(false)
  const [opacity, setOpacity] = useState(0.3)
  const [rotation, setRotation] = useState(45)
  const [fontSize, setFontSize] = useState(48)
  const [imageScale, setImageScale] = useState(0.25)
  const [position, setPosition] = useState<WatermarkPosition>('center')
  const [tile, setTile] = useState(false)
  const [layer, setLayer] = useState<WatermarkLayer>('over')
  const [pages, setPages] = useState('all')
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)
  const fileUrl = useObjectUrl(file)
  // Page count is advisory: the server validates the real selection.
  const { pageCount: numPages } = usePdfPageCount(fileUrl, file)
  const imageUrl = useObjectUrl(imageFile)
  const [isZoomOpen, setIsZoomOpen] = useState(false)
  const imageInputRef = useRef<HTMLInputElement>(null)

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

  const hasWatermarkContent = mode === 'image' ? Boolean(imageFile) : Boolean(text.trim())
  const fontName = resolveWatermarkFontName(fontFamily, isBold, isItalic)
  const activeHex = resolvePreviewHex(color, COLOR_HEX)
  const isHexValid = normalizeHexColor(hexInput) !== null

  const job = useFileJob<WatermarkArgs>(watermarkSubmitter)
  const { submit, reset, isDone, downloadUrl } = job

  const [formError, setFormError] = useState<string | null>(null)

  const handleImageChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setImageError(null)
    const picked = e.target.files?.[0]
    if (!picked) return
    const validType =
      ACCEPTED_IMAGE_TYPES.includes(picked.type) || ACCEPTED_IMAGE_EXTENSIONS.test(picked.name)
    if (!validType) {
      setImageError('Please select a PNG, JPG, or WEBP image.')
      e.target.value = ''
      return
    }
    if (picked.size > MAX_WATERMARK_IMAGE_BYTES) {
      setImageError('Watermark image must be 5 MB or smaller.')
      e.target.value = ''
      return
    }
    setImageFile(picked)
  }

  const handleRemoveImage = () => {
    setImageFile(null)
    setImageError(null)
    if (imageInputRef.current) {
      imageInputRef.current.value = ''
    }
  }

  const handleSubmit = async () => {
    setFormError(null)
    if (!file || !hasWatermarkContent) return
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
      mode,
      text: text.trim(),
      image: imageFile,
      color,
      opacity,
      rotation,
      font_size: fontSize,
      font_name: fontName,
      image_scale: imageScale,
      pages: pages.trim() || 'all',
      position,
      tile,
      layer,
    })
  }

  const handleReset = () => {
    setFile(null)
    setMode('text')
    setText('')
    setImageFile(null)
    setImageError(null)
    if (imageInputRef.current) imageInputRef.current.value = ''
    setColor('gray')
    setHexInput('#808080')
    setFontFamily('helvetica')
    setIsBold(false)
    setIsItalic(false)
    setOpacity(0.3)
    setRotation(45)
    setFontSize(48)
    setImageScale(0.25)
    setPosition('center')
    setTile(false)
    setLayer('over')
    setPages('all')
    setIsZoomOpen(false)
    setIsPreviewOpen(false)
    reset()
  }

  const watermarkSummary =
    mode === 'image'
      ? imageFile
        ? imageFile.name.slice(0, 24)
        : 'no watermark image'
      : text.trim()
        ? `“${text.trim().slice(0, 24)}”`
        : 'no watermark text'

  const previewAside = `${mode === 'image' ? 'Image' : 'Text'} · ${
    tile ? 'Mosaic' : POSITION_LABEL[position]
  } · ${layer === 'below' ? 'Below' : 'Over'} · ${Math.round(opacity * 100)}%`

  return (
    <>
      <ToolShell
        icon={<Type className="h-5 w-5" />}
        title="Watermark PDF"
        subtitle="Stamp a custom text or image watermark onto PDF pages."
        file={file}
        onFileAccepted={setFile}
        supportsBatch
        batch={{
          endpoint: '/api/v1/watermark',
          buildFormData: (forFile) =>
            buildWatermarkFormData(forFile, {
              mode,
              text: text.trim(),
              image: imageFile,
              color,
              opacity,
              rotation,
              font_size: fontSize,
              font_name: fontName,
              image_scale: imageScale,
              pages: pages.trim() || 'all',
              position,
              tile,
              layer,
            }),
          concurrency: LIGHT_BATCH_CONCURRENCY,
          operation: 'watermarked',
        }}
        onReset={handleReset}
        onRetry={reset}
        fileMeta={`${watermarkSummary}${
          numPages !== null ? ` · ${formatPages(numPages)}` : ' · reading…'
        } · ${isPagesAll ? 'stamping all' : `${selectedPages.size} selected`}`}
        job={job}
        validationError={formError}
        onSubmit={handleSubmit}
        submitLabel="Add Watermark"
        submitDisabled={!hasWatermarkContent || !pagesValid || (mode === 'text' && !isHexValid)}
        dropzoneHint="Add text or a logo image, choose 9-point placement or mosaic tiling, and preview live."
        busyMessage="Adding watermark to PDF..."
        doneTitle="Watermark Added!"
        doneBody="Your watermarked PDF is ready. Click below to download."
        downloadLabel="Download PDF"
        doneActions={<PreviewAction onClick={() => setIsPreviewOpen(true)} />}
        doneCompare={
          file && job.resultBlob ? (
            <ResultCompare
              beforeFile={file}
              afterBlob={job.resultBlob}
              beforeLabel={`Before • ${formatBytes(file.size)}`}
              afterLabel={`After • ${formatBytes(job.resultBlob.size)}`}
            />
          ) : null
        }
        errorTitle="Watermarking Failed"
        settings={
          <>
            {/* Section Header & Text/Image Mode Toggle */}
            <div className="flex items-center justify-between gap-3 pb-2.5 border-b border-border">
              <span className="text-xs font-semibold uppercase tracking-wider text-muted">
                01 — Watermark
              </span>
              <SegmentedControl<WatermarkMode>
                ariaLabel="Watermark type"
                value={mode}
                onChange={setMode}
                options={[
                  { value: 'text', label: 'Text' },
                  { value: 'image', label: 'Image' },
                ]}
                groupClassName="inline-flex p-0.5 rounded-lg bg-background border border-border"
                optionClassName={(selected) =>
                  `px-3 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                    selected
                      ? 'bg-accent text-accent-foreground shadow-sm'
                      : 'text-muted hover:text-foreground'
                  }`
                }
              />
            </div>

            {/* Text or Image Input */}
            {mode === 'text' ? (
              <div className="flex flex-col gap-3 min-w-0">
                <FormField
                  label="Watermark text"
                  labelClassName="text-xs font-medium text-foreground"
                >
                  {(fieldProps) => (
                    <input
                      {...fieldProps}
                      type="text"
                      value={text}
                      onChange={(e) => setText(e.target.value)}
                      placeholder="e.g. CONFIDENTIAL / DO NOT COPY"
                      className="w-full h-10 px-3 rounded-lg border border-input-border bg-background text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors text-sm"
                    />
                  )}
                </FormField>

                <div className="flex flex-col gap-1.5 min-w-0">
                  <label
                    htmlFor="watermark-font-family"
                    className="text-xs font-medium text-foreground"
                  >
                    Font
                  </label>
                  <div className="flex items-center gap-2">
                    <select
                      id="watermark-font-family"
                      value={fontFamily}
                      onChange={(e) => setFontFamily(e.target.value as WatermarkFontFamily)}
                      className="flex-1 h-9 px-2.5 rounded-lg border border-input-border bg-background text-xs text-foreground focus:outline-none focus:border-accent transition-colors"
                    >
                      {WATERMARK_FONT_FAMILIES.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      aria-label="Bold"
                      aria-pressed={isBold}
                      title="Bold"
                      onClick={() => setIsBold((prev) => !prev)}
                      className={`h-9 w-9 shrink-0 rounded-lg border text-sm font-bold flex items-center justify-center transition-colors cursor-pointer ${
                        isBold
                          ? 'bg-accent-subtle border-accent text-accent-text ring-1 ring-accent'
                          : 'bg-background border-border text-muted hover:text-foreground hover:border-accent-border'
                      }`}
                    >
                      B
                    </button>
                    <button
                      type="button"
                      aria-label="Italic"
                      aria-pressed={isItalic}
                      title="Italic"
                      onClick={() => setIsItalic((prev) => !prev)}
                      className={`h-9 w-9 shrink-0 rounded-lg border text-sm font-serif italic flex items-center justify-center transition-colors cursor-pointer ${
                        isItalic
                          ? 'bg-accent-subtle border-accent text-accent-text ring-1 ring-accent'
                          : 'bg-background border-border text-muted hover:text-foreground hover:border-accent-border'
                      }`}
                    >
                      I
                    </button>
                  </div>
                </div>

                <div className="flex flex-col gap-1.5 min-w-0">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-foreground">Text color</span>
                    <span className="font-mono text-muted">{activeHex}</span>
                  </div>
                  <div className="flex items-center gap-2" role="group" aria-label="Text color">
                    {COLOR_OPTIONS.map((opt) => {
                      const active = color === opt.value
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => {
                            setColor(opt.value)
                            setHexInput(opt.hex.toUpperCase())
                          }}
                          aria-label={opt.label}
                          aria-pressed={active}
                          title={opt.label}
                          className={`h-8 flex-1 rounded-lg border flex items-center justify-center transition-colors cursor-pointer ${
                            active
                              ? 'bg-accent-subtle border-accent ring-1 ring-accent'
                              : 'bg-background border-border hover:border-accent-border'
                          }`}
                        >
                          <span
                            className="w-3.5 h-3.5 rounded-full border border-black/20"
                            style={{ backgroundColor: opt.hex }}
                          />
                        </button>
                      )
                    })}
                  </div>
                  <div className="flex items-center gap-2 pt-0.5">
                    <input
                      type="color"
                      aria-label="Custom color picker"
                      value={activeHex}
                      onChange={(e) => {
                        const next = e.target.value.toUpperCase()
                        setColor(next)
                        setHexInput(next)
                      }}
                      className="h-9 w-10 shrink-0 cursor-pointer rounded-lg border border-input-border bg-background p-0.5"
                    />
                    <input
                      type="text"
                      aria-label="Hex color code"
                      value={hexInput}
                      onChange={(e) => {
                        const raw = e.target.value
                        setHexInput(raw)
                        const normalized = normalizeHexColor(raw)
                        if (normalized) {
                          setColor(normalized)
                        }
                      }}
                      onBlur={() => {
                        const normalized = normalizeHexColor(hexInput)
                        setHexInput(normalized ?? activeHex)
                      }}
                      placeholder="#1E3A8A"
                      maxLength={7}
                      className="w-full h-9 px-3 rounded-lg border border-input-border bg-background text-foreground font-mono text-xs placeholder:text-muted focus:outline-none focus:border-accent transition-colors"
                    />
                  </div>
                  {!isHexValid && (
                    <p className="text-[11px] text-danger">
                      Enter a valid #RGB or #RRGGBB hex color.
                    </p>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-1.5 min-w-0">
                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp"
                  onChange={handleImageChange}
                  className="hidden"
                  aria-label="Upload watermark image"
                />
                {imageFile && imageUrl ? (
                  <div className="flex items-center justify-between gap-3 p-3 rounded-lg bg-background border border-border">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-10 h-10 rounded-md bg-surface-2 border border-border flex items-center justify-center shrink-0 overflow-hidden p-1">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={imageUrl}
                          alt={imageFile.name}
                          className="max-w-full max-h-full object-contain"
                        />
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs font-medium text-foreground truncate">
                          {imageFile.name}
                        </p>
                        <p className="text-[11px] text-muted">
                          {imageFormatLabel(imageFile)} · {formatBytes(imageFile.size)}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={handleRemoveImage}
                      className="text-xs font-medium text-muted hover:text-accent transition-colors shrink-0 px-2 py-1 cursor-pointer"
                    >
                      Remove
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => imageInputRef.current?.click()}
                    className="flex items-center justify-between gap-3 p-3 rounded-lg bg-background border border-dashed border-border hover:border-accent transition-colors text-left cursor-pointer"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-10 h-10 rounded-md bg-surface-2 border border-border flex items-center justify-center shrink-0 text-muted">
                        <ImagePlus className="h-4 w-4" aria-hidden="true" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-xs font-medium text-foreground">
                          Upload watermark image
                        </p>
                        <p className="text-[11px] text-muted">PNG, JPG, or WEBP · max 5 MB</p>
                      </div>
                    </div>
                    <Upload className="h-4 w-4 text-muted shrink-0" aria-hidden="true" />
                  </button>
                )}
                {imageError && <p className="text-xs text-danger">{imageError}</p>}
              </div>
            )}

            {/* Position 3x3 Grid & Mosaic (Tile) Switch */}
            <div className="flex flex-col gap-2 min-w-0">
              <span className="text-xs font-medium text-foreground">Position</span>
              <div className="flex items-center justify-between gap-4 p-3 rounded-lg bg-background border border-border">
                <div
                  role="group"
                  aria-label="Watermark alignment grid"
                  className="grid grid-cols-3 gap-1.5"
                >
                  {POSITION_OPTIONS.map((opt) => {
                    const active = !tile && position === opt.value
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        aria-label={opt.label}
                        aria-pressed={active}
                        onClick={() => {
                          setPosition(opt.value)
                          if (tile) setTile(false)
                        }}
                        className={`w-6 h-6 rounded border flex items-center justify-center transition-colors cursor-pointer ${
                          active
                            ? 'bg-accent-subtle border-accent'
                            : 'bg-surface-2 border-border hover:border-accent-border'
                        } ${tile ? 'opacity-55' : ''}`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            active ? 'bg-accent' : 'bg-muted'
                          }`}
                        />
                      </button>
                    )
                  })}
                </div>

                <div className="flex items-center gap-2.5">
                  <span className="text-xs font-medium text-foreground">Mosaic (Tile)</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={tile}
                    aria-label="Mosaic (Tile)"
                    onClick={() => setTile((prev) => !prev)}
                    className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out ${
                      tile ? 'bg-accent' : 'bg-surface-2 border-border'
                    }`}
                  >
                    <span
                      className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-surface shadow transition duration-200 ease-in-out ${
                        tile ? 'translate-x-4' : 'translate-x-0'
                      }`}
                    />
                  </button>
                </div>
              </div>
            </div>

            {/* Layer Segmented Control */}
            <SegmentedControl<WatermarkLayer>
              label="Layer"
              labelClassName="text-xs font-medium text-foreground"
              className="flex flex-col gap-2 min-w-0"
              value={layer}
              onChange={setLayer}
              options={[
                { value: 'over', label: 'Over content' },
                { value: 'below', label: 'Below content' },
              ]}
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

            {/* Sliders: Opacity, Rotation, Font Size / Image Size */}
            <div className="flex flex-col gap-3.5 pt-1">
              <FormField
                label={
                  <>
                    <span className="font-medium text-foreground">Opacity</span>
                    <span className="font-mono text-muted">{Math.round(opacity * 100)}%</span>
                  </>
                }
                className="flex flex-col gap-1"
                labelClassName="flex items-center justify-between text-xs"
              >
                {(fieldProps) => (
                  <input
                    {...fieldProps}
                    type="range"
                    min="0.05"
                    max="1"
                    step="0.05"
                    value={opacity}
                    onChange={(e) => setOpacity(parseFloat(e.target.value))}
                    className="w-full cursor-pointer accent-accent"
                  />
                )}
              </FormField>

              <FormField
                label={
                  <>
                    <span className="font-medium text-foreground">Rotation</span>
                    <span className="font-mono text-muted">{rotation}°</span>
                  </>
                }
                className="flex flex-col gap-1"
                labelClassName="flex items-center justify-between text-xs"
              >
                {(fieldProps) => (
                  <input
                    {...fieldProps}
                    type="range"
                    min="-180"
                    max="180"
                    step="1"
                    value={rotation}
                    onChange={(e) => setRotation(parseInt(e.target.value, 10))}
                    className="w-full cursor-pointer accent-accent"
                  />
                )}
              </FormField>

              {mode === 'image' ? (
                <FormField
                  label={
                    <>
                      <span className="font-medium text-foreground">Image Size</span>
                      <span className="font-mono text-muted">{Math.round(imageScale * 100)}%</span>
                    </>
                  }
                  className="flex flex-col gap-1"
                  labelClassName="flex items-center justify-between text-xs"
                >
                  {(fieldProps) => (
                    <input
                      {...fieldProps}
                      type="range"
                      min="0.05"
                      max="1"
                      step="0.05"
                      value={imageScale}
                      onChange={(e) => setImageScale(parseFloat(e.target.value))}
                      className="w-full cursor-pointer accent-accent"
                    />
                  )}
                </FormField>
              ) : (
                <FormField
                  label={
                    <>
                      <span className="font-medium text-foreground">Font Size</span>
                      <span className="font-mono text-muted">{fontSize}pt</span>
                    </>
                  }
                  className="flex flex-col gap-1"
                  labelClassName="flex items-center justify-between text-xs"
                >
                  {(fieldProps) => (
                    <input
                      {...fieldProps}
                      type="range"
                      min="12"
                      max="200"
                      step="1"
                      value={fontSize}
                      onChange={(e) => setFontSize(parseInt(e.target.value, 10))}
                      className="w-full cursor-pointer accent-accent"
                    />
                  )}
                </FormField>
              )}
            </div>
          </>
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
                    <WatermarkOverlay
                      mode={mode}
                      text={text}
                      color={color}
                      fontSize={fontSize}
                      fontFamily={fontFamily}
                      isBold={isBold}
                      isItalic={isItalic}
                      imageUrl={imageUrl}
                      imageScale={imageScale}
                      opacity={opacity}
                      rotation={rotation}
                      position={position}
                      tile={tile}
                      layer={layer}
                      paddingClass="p-5"
                    />
                    <div className={PREVIEW_ZOOM_OVERLAY_CLASS}>
                      <div className="p-2 rounded-full bg-accent text-accent-foreground">
                        <ZoomIn className="h-4 w-4" />
                      </div>
                    </div>
                  </>
                )}
              </PdfFirstPage>
              <p className="mt-2.5 text-center text-xs text-muted max-w-[44ch]">
                {hasWatermarkContent
                  ? isPagesAll
                    ? `Showing live preview. Output PDF will be stamped on all ${numPages !== null ? pluralize(numPages, 'page') : '…'}.`
                    : `Showing live preview. Output PDF will be stamped on ${selectedPages.size} page${selectedPages.size === 1 ? '' : 's'} (${[...selectedPages]
                        .sort((a, b) => a - b)
                        .slice(0, 8)
                        .join(', ')}${selectedPages.size > 8 ? ', …' : ''}).`
                  : mode === 'image'
                    ? 'Upload a PNG, JPG, or WEBP image to preview the watermark here.'
                    : 'Type watermark text to preview the overlay here.'}
              </p>
            </ScrollableRegion>
          ),
        }}
      />

      {isDone && downloadUrl && (
        <PdfPreviewModal
          isOpen={isPreviewOpen}
          onClose={() => setIsPreviewOpen(false)}
          pdfUrl={downloadUrl ?? ''}
          fileName={outputFileName('watermarked', file?.name)}
        />
      )}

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
            <WatermarkOverlay
              mode={mode}
              text={text}
              color={color}
              fontSize={fontSize}
              fontFamily={fontFamily}
              isBold={isBold}
              isItalic={isItalic}
              imageUrl={imageUrl}
              imageScale={imageScale}
              opacity={opacity}
              rotation={rotation}
              position={position}
              tile={tile}
              layer={layer}
              paddingClass="p-10"
            />
          </div>
        )}
      </ZoomDialog>
    </>
  )
}
