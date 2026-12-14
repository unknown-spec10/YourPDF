'use client'

import { useRef, useState } from 'react'
import { ImagePlus, Type, Upload } from 'lucide-react'
import ImageResultCompare from '@/components/compare/ImageResultCompare'
import FormField from '@/components/tool/FormField'
import ImageSourcePreview from '@/components/tool/ImageSourcePreview'
import SegmentedControl from '@/components/tool/SegmentedControl'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { submitJob } from '@/lib/api'
import { formatBytes } from '@/lib/format'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { IMAGE_ACCEPT } from '@/lib/uploads'
import {
  WATERMARK_FONT_CSS,
  WATERMARK_FONT_FAMILIES,
  WatermarkFontFamily,
  normalizeHexColor,
  resolvePreviewHex,
  resolveWatermarkFontName,
} from '@/lib/watermarkTypography'

type WatermarkMode = 'text' | 'image'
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

type WatermarkImageArgs = {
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
  position: WatermarkPosition
  tile: boolean
}

const WATERMARK_REF_WIDTH = 612
const previewFontSize = (pt: number) => `${((pt / WATERMARK_REF_WIDTH) * 100).toFixed(3)}cqw`

const MAX_WATERMARK_IMAGE_BYTES = 5 * 1024 * 1024
const ACCEPTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const ACCEPTED_IMAGE_EXTENSIONS = /\.(png|jpe?g|webp)$/i

const COLOR_OPTIONS: { value: string; label: string; hex: string }[] = [
  { value: 'red', label: 'Red', hex: '#FF0000' },
  { value: 'green', label: 'Green', hex: '#00FF00' },
  { value: 'blue', label: 'Blue', hex: '#0000FF' },
  { value: 'gray', label: 'Gray', hex: '#808080' },
  { value: 'black', label: 'Black', hex: '#000000' },
  { value: 'white', label: 'White', hex: '#FFFFFF' },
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

const POSITION_LABEL: Record<WatermarkPosition, string> = Object.fromEntries(
  POSITION_OPTIONS.map((opt) => [opt.value, opt.label]),
) as Record<WatermarkPosition, string>

const POSITION_FLEX_CLASS: Record<WatermarkPosition, string> = {
  'top-left': 'items-start justify-start',
  'top-center': 'items-start justify-center',
  'top-right': 'items-start justify-end',
  'middle-left': 'items-center justify-start',
  center: 'items-center justify-center',
  'middle-right': 'items-center justify-end',
  'bottom-left': 'items-end justify-start',
  'bottom-center': 'items-end justify-center',
  'bottom-right': 'items-end justify-end',
}

function imageFormatLabel(file: File): string {
  const ext = file.name.split('.').pop()?.toUpperCase()
  if (ext === 'JPG' || ext === 'JPEG') return 'JPEG'
  if (ext === 'WEBP') return 'WEBP'
  return 'PNG'
}

function buildWatermarkImageFormData(
  file: File,
  args: Omit<WatermarkImageArgs, 'file'>,
): FormData {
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
  formData.append('position', args.position)
  formData.append('tile', String(args.tile))
  return formData
}

const watermarkImageSubmitter = ({ file, ...rest }: WatermarkImageArgs) =>
  submitJob('/api/v1/image/watermark', buildWatermarkImageFormData(file, rest))

interface WatermarkImageOverlayProps {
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
}

function WatermarkImageOverlay({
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
}: WatermarkImageOverlayProps) {
  const hasStamp = mode === 'image' ? Boolean(imageUrl) : Boolean(text.trim())
  if (!hasStamp) return null

  const hexColor = resolvePreviewHex(color, COLOR_HEX)
  const typographyStyle = {
    fontFamily: WATERMARK_FONT_CSS[fontFamily],
    fontWeight: isBold ? 700 : 400,
    fontStyle: isItalic ? ('italic' as const) : ('normal' as const),
  }

  if (tile) {
    const maxCellPt = Math.max(10, Math.round(220 / Math.max(8, text.trim().length)))
    const tileFontPt = Math.min(fontSize, 32, maxCellPt)
    return (
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 grid grid-cols-3 grid-rows-3 place-items-center overflow-hidden p-1"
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
                  transform: `rotate(${rotation}deg)`,
                  transformOrigin: 'center center',
                }}
              />
            ) : (
              <span
                className="select-none text-center whitespace-nowrap leading-tight"
                style={{
                  ...typographyStyle,
                  color: hexColor,
                  opacity,
                  fontSize: previewFontSize(tileFontPt),
                  transform: `rotate(${rotation}deg)`,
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

  return (
    <div
      aria-hidden="true"
      className={`pointer-events-none absolute inset-0 flex overflow-hidden p-[5%] ${POSITION_FLEX_CLASS[position]}`}
    >
      {mode === 'image' && imageUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={imageUrl}
          alt=""
          className="h-auto max-h-full object-contain select-none"
          style={{
            width: `${Math.round(imageScale * 100)}cqw`,
            opacity,
            transform: `rotate(${rotation}deg)`,
            transformOrigin: 'center center',
          }}
        />
      ) : (
        <span
          className="select-none whitespace-nowrap leading-tight"
          style={{
            ...typographyStyle,
            color: hexColor,
            opacity,
            fontSize: previewFontSize(fontSize),
            transform: `rotate(${rotation}deg)`,
            transformOrigin: 'center center',
          }}
        >
          {text}
        </span>
      )}
    </div>
  )
}

export default function WatermarkImagePage() {
  const [file, setFile] = useState<File | null>(null)
  const [mode, setMode] = useState<WatermarkMode>('text')
  const [text, setText] = useState<string>('Your Watermark')
  const [imageFile, setImageFile] = useState<File | null>(null)
  const [imageError, setImageError] = useState<string | null>(null)
  const [color, setColor] = useState<string>('gray')
  const [hexInput, setHexInput] = useState<string>('#808080')
  const [fontFamily, setFontFamily] = useState<WatermarkFontFamily>('helvetica')
  const [isBold, setIsBold] = useState<boolean>(true)
  const [isItalic, setIsItalic] = useState<boolean>(false)
  const [opacity, setOpacity] = useState<number>(0.3)
  const [rotation, setRotation] = useState<number>(0)
  const [fontSize, setFontSize] = useState<number>(48)
  const [imageScale, setImageScale] = useState<number>(0.25)
  const [position, setPosition] = useState<WatermarkPosition>('center')
  const [tile, setTile] = useState<boolean>(false)

  const imageUrl = useObjectUrl(imageFile)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const job = useFileJob<WatermarkImageArgs>(watermarkImageSubmitter)

  const hasWatermarkContent = mode === 'image' ? Boolean(imageFile) : Boolean(text.trim())
  const fontName = resolveWatermarkFontName(fontFamily, isBold, isItalic)
  const activeHex = resolvePreviewHex(color, COLOR_HEX)
  const isHexValid = normalizeHexColor(hexInput) !== null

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
    if (!file || !hasWatermarkContent) return
    await job.submit({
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
      position,
      tile,
    })
  }

  const handleReset = () => {
    setFile(null)
    job.reset()
    setMode('text')
    setText('Your Watermark')
    setImageFile(null)
    setImageError(null)
    if (imageInputRef.current) {
      imageInputRef.current.value = ''
    }
    setColor('gray')
    setHexInput('#808080')
    setFontFamily('helvetica')
    setIsBold(true)
    setIsItalic(false)
    setOpacity(0.3)
    setRotation(0)
    setFontSize(48)
    setImageScale(0.25)
    setPosition('center')
    setTile(false)
  }

  const positionLabel = tile ? 'Mosaic (Tile)' : POSITION_LABEL[position]

  return (
    <ToolShell
      icon={<Type className="h-5 w-5" />}
      title="Watermark Image"
      subtitle="Stamp custom text or logo watermarks onto your image files."
      accept={IMAGE_ACCEPT}
      dropzoneText="Drop your image file here to watermark"
      dropzoneHint="Add text or a logo image, choose 9-point placement or mosaic tiling, and preview live."
      replaceAccept=".jpg,.jpeg,.png,.webp"
      file={file}
      onFileAccepted={setFile}
      supportsBatch
      batch={{
        endpoint: '/api/v1/image/watermark',
        buildFormData: (forFile) =>
          buildWatermarkImageFormData(forFile, {
            mode,
            text: text.trim(),
            image: imageFile,
            color,
            opacity,
            rotation,
            font_size: fontSize,
            font_name: fontName,
            image_scale: imageScale,
            position,
            tile,
          }),
        concurrency: LIGHT_BATCH_CONCURRENCY,
        operation: 'watermarked',
      }}
      onReset={handleReset}
      onRetry={job.reset}
      fileMeta={`${positionLabel} · ${Math.round(opacity * 100)}%`}
      job={job}
      onSubmit={handleSubmit}
      submitLabel="Apply watermark"
      submitDisabled={!hasWatermarkContent || (mode === 'text' && !isHexValid)}
      busyMessage="Stamping watermark on image..."
      doneTitle="Watermarking complete"
      doneBody="Your watermarked image is ready. Preview it below, then download."
      downloadLabel="Download image"
      doneCompare={
        <ImageResultCompare
          beforeFile={file}
          afterBlob={job.resultBlob}
          alt="Watermarked image"
        />
      }
      errorTitle="Processing failed"
      settings={
        <>
          {/* Header Row with Text / Image Segmented Toggle */}
          <div className="flex items-center justify-between gap-3 pb-2.5 border-b border-border">
            <span className="text-[13px] font-semibold text-foreground">Watermark</span>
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
                id="wm-text"
                label="Watermark text"
                labelClassName="text-xs font-medium text-foreground"
              >
                {(fieldProps) => (
                  <input
                    {...fieldProps}
                    type="text"
                    value={text}
                    maxLength={200}
                    onChange={(e) => setText(e.target.value)}
                    placeholder="Enter watermark text"
                    className="w-full h-10 px-3 rounded-lg border border-input-border bg-background text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors text-sm"
                  />
                )}
              </FormField>

              <div className="flex flex-col gap-1.5 min-w-0">
                <label
                  htmlFor="wm-font-family"
                  className="text-xs font-medium text-foreground"
                >
                  Font
                </label>
                <div className="flex items-center gap-2">
                  <select
                    id="wm-font-family"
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
                <div className="flex items-center gap-1.5" role="group" aria-label="Text color">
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
                          className="w-3.5 h-3.5 rounded-full border border-border"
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
                      <p className="text-[11px] font-mono text-muted">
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
          <div className="flex flex-col gap-2 min-w-0 pt-2 border-t border-border">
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
                      className={`w-7 h-7 rounded border flex items-center justify-center transition-colors cursor-pointer ${
                        active
                          ? 'bg-accent border-accent text-accent-foreground'
                          : 'bg-surface-2 border-border hover:border-accent-border'
                      } ${tile ? 'opacity-55' : ''}`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          active ? 'bg-accent-foreground' : 'bg-muted'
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

          {/* Sliders: Opacity, Rotation, Image Size / Font Size */}
          <div className="flex flex-col gap-3.5 pt-2 border-t border-border">
            <FormField
              id="wm-opacity"
              label={
                <>
                  <span className="font-medium text-foreground">Opacity</span>
                  <span className="font-mono text-muted tabular-nums">
                    {Math.round(opacity * 100)}%
                  </span>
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
              id="wm-rotation"
              label={
                <>
                  <span className="font-medium text-foreground">Rotation</span>
                  <span className="font-mono text-muted tabular-nums">{rotation}°</span>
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
                id="wm-image-scale"
                label={
                  <>
                    <span className="font-medium text-foreground">Image Size</span>
                    <span className="font-mono text-muted tabular-nums">
                      {Math.round(imageScale * 100)}%
                    </span>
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
                id="wm-font-size"
                label={
                  <>
                    <span className="font-medium text-foreground">Font Size</span>
                    <span className="font-mono text-muted tabular-nums">{fontSize}</span>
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
        title: 'Live preview',
        aside: positionLabel,
        children: (
          <ImageSourcePreview
            file={file}
            ariaLabel="Watermark image preview"
            alt="Watermark preview"
            imgClassName="rounded-md"
            overlay={
              <WatermarkImageOverlay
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
              />
            }
          />
        ),
      }}
    />
  )
}
