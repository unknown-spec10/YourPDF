export type WatermarkMode = 'text' | 'image'

export type WatermarkLayer = 'over' | 'below'

export type WatermarkPosition =
  | 'top-left'
  | 'top-center'
  | 'top-right'
  | 'middle-left'
  | 'center'
  | 'middle-right'
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right'

export interface WatermarkColorOption {
  value: string
  label: string
  hex: string
}

export interface BaseWatermarkArgs {
  mode: WatermarkMode
  text: string
  image: File | null
  color: string
  font_name: string
  opacity: number
  rotation: number
  font_size: number
  image_scale: number
  position: WatermarkPosition
  tile: boolean
}

// Anchors preview font-size scaling to US Letter width (612 pt): exact for Letter,
// ~3% off for A4, and proportional to container inline width via cqw units.
export const WATERMARK_REF_WIDTH = 612

export const MAX_WATERMARK_IMAGE_BYTES = 5 * 1024 * 1024

export const WATERMARK_IMAGE_SCALE_MIN = 0.05
export const WATERMARK_IMAGE_SCALE_MAX = 1.0
export const WATERMARK_ROTATION_MIN = 0
export const WATERMARK_ROTATION_MAX = 359
export const WATERMARK_FONT_SIZE_MIN = 12
export const WATERMARK_FONT_SIZE_MAX = 200

/** Extensions accepted by PDF watermark endpoints (`backend/app/routers/pdf.py`). */
export const PDF_WATERMARK_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp'] as const

/** Extensions accepted by the image watermark endpoint (`backend/app/routers/image.py`). */
export const IMAGE_WATERMARK_EXTENSIONS = [
  ...PDF_WATERMARK_IMAGE_EXTENSIONS,
  '.heic',
  '.heif',
  '.avif',
] as const

const ACCEPTED_IMAGE_TYPES: readonly string[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
  'image/heif',
  'image/avif',
]

export const WATERMARK_FONT_OPTIONS = [
  { value: 'Helvetica', label: 'Helvetica' },
  { value: 'Helvetica-Bold', label: 'Helvetica Bold' },
  { value: 'Helvetica-Oblique', label: 'Helvetica Italic' },
  { value: 'Helvetica-BoldOblique', label: 'Helvetica Bold Italic' },
  { value: 'Times-Roman', label: 'Times Roman' },
  { value: 'Times-Bold', label: 'Times Bold' },
  { value: 'Times-Italic', label: 'Times Italic' },
  { value: 'Times-BoldItalic', label: 'Times Bold Italic' },
  { value: 'Courier', label: 'Courier' },
  { value: 'Courier-Bold', label: 'Courier Bold' },
  { value: 'Courier-Oblique', label: 'Courier Italic' },
  { value: 'Courier-BoldOblique', label: 'Courier Bold Italic' },
] as const

export const PDF_WATERMARK_COLOR_OPTIONS: readonly WatermarkColorOption[] = [
  { value: 'gray', label: 'Gray', hex: '#808080' },
  { value: 'red', label: 'Red', hex: '#DC2626' },
  { value: 'green', label: 'Green', hex: '#16A34A' },
  { value: 'blue', label: 'Blue', hex: '#2563EB' },
  { value: 'black', label: 'Black', hex: '#111111' },
]

export const PDF_WATERMARK_COLOR_HEX: Record<string, string> = Object.fromEntries(
  PDF_WATERMARK_COLOR_OPTIONS.map((opt) => [opt.value, opt.hex]),
)

export const WATERMARK_LAYER_OPTIONS: ReadonlyArray<{ value: WatermarkLayer; label: string }> = [
  { value: 'over', label: 'Over content' },
  { value: 'below', label: 'Below content' },
]

export const POSITION_OPTIONS: { value: WatermarkPosition; label: string }[] = [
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

export const POSITION_LABEL: Record<WatermarkPosition, string> = Object.fromEntries(
  POSITION_OPTIONS.map((opt) => [opt.value, opt.label]),
) as Record<WatermarkPosition, string>

export function previewFontSize(pt: number): string {
  return `${((pt / WATERMARK_REF_WIDTH) * 100).toFixed(3)}cqw`
}

export function imageFormatLabel(file: File): string {
  const ext = file.name.split('.').pop()?.toUpperCase()
  if (ext === 'JPG' || ext === 'JPEG') return 'JPEG'
  if (ext === 'WEBP') return 'WEBP'
  if (ext === 'HEIC') return 'HEIC'
  if (ext === 'HEIF') return 'HEIF'
  if (ext === 'AVIF') return 'AVIF'
  return 'PNG'
}

export function validateWatermarkImage(file: File): string | null {
  const lowerName = file.name.toLowerCase()
  const validType =
    ACCEPTED_IMAGE_TYPES.includes(file.type) ||
    IMAGE_WATERMARK_EXTENSIONS.some((ext) => lowerName.endsWith(ext))
  if (!validType) {
    return 'Please select a PNG, JPG, WEBP, HEIC, HEIF, or AVIF image.'
  }
  if (file.size > MAX_WATERMARK_IMAGE_BYTES) {
    return 'Watermark image must be 5 MB or smaller.'
  }
  return null
}

export function getWatermarkSubmitHint(
  mode: WatermarkMode,
  hasWatermarkContent: boolean,
): string | undefined {
  if (hasWatermarkContent) return undefined
  return mode === 'image'
    ? 'Upload a watermark image in Watermark settings.'
    : 'Enter watermark text in Watermark settings.'
}

export function selectMobileWatermarkMode(
  nextMode: WatermarkMode,
  options: {
    imageFile: File | null
    setMode: (mode: WatermarkMode) => void
    setMobileSettingsOpen: (open: boolean) => void
  },
): void {
  options.setMode(nextMode)
  if (nextMode === 'image' && !options.imageFile) {
    options.setMobileSettingsOpen(true)
  }
}

export function appendBaseWatermarkFormData(
  formData: FormData,
  file: File,
  args: BaseWatermarkArgs,
): FormData {
  formData.append('file', file)
  if (args.mode === 'image' && args.image) {
    formData.append('image', args.image)
    formData.append('image_scale', String(args.image_scale))
  } else {
    formData.append('text', args.text)
    formData.append('color', args.color)
    formData.append('font_name', args.font_name)
    formData.append('font_size', String(args.font_size))
  }
  formData.append('opacity', String(args.opacity))
  formData.append('rotation', String(args.rotation))
  formData.append('position', args.position)
  formData.append('tile', String(args.tile))
  return formData
}
