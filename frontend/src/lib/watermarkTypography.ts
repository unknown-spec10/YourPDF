export type WatermarkFontFamily = 'helvetica' | 'times' | 'courier'

export const WATERMARK_FONT_FAMILIES: {
  value: WatermarkFontFamily
  label: string
  cssFamily: string
}[] = [
  {
    value: 'helvetica',
    label: 'Helvetica',
    cssFamily: 'ui-sans-serif, system-ui, -apple-system, sans-serif',
  },
  {
    value: 'times',
    label: 'Times',
    cssFamily: 'ui-serif, Georgia, "Times New Roman", serif',
  },
  {
    value: 'courier',
    label: 'Courier',
    cssFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
  },
]

export const WATERMARK_FONT_CSS: Record<WatermarkFontFamily, string> = Object.fromEntries(
  WATERMARK_FONT_FAMILIES.map((opt) => [opt.value, opt.cssFamily]),
) as Record<WatermarkFontFamily, string>

export function resolveWatermarkFontName(
  family: WatermarkFontFamily,
  bold: boolean,
  italic: boolean,
): string {
  if (family === 'times') {
    if (bold && italic) return 'Times-BoldItalic'
    if (bold) return 'Times-Bold'
    if (italic) return 'Times-Italic'
    return 'Times-Roman'
  }
  if (family === 'courier') {
    if (bold && italic) return 'Courier-BoldOblique'
    if (bold) return 'Courier-Bold'
    if (italic) return 'Courier-Oblique'
    return 'Courier'
  }
  if (bold && italic) return 'Helvetica-BoldOblique'
  if (bold) return 'Helvetica-Bold'
  if (italic) return 'Helvetica-Oblique'
  return 'Helvetica'
}

export function normalizeHexColor(value: string): string | null {
  const cleaned = value.trim()
  if (/^#[0-9a-fA-F]{3}$/.test(cleaned)) {
    const [, r, g, b] = cleaned
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase()
  }
  if (/^#[0-9a-fA-F]{6}$/.test(cleaned)) {
    return cleaned.toUpperCase()
  }
  return null
}

export function resolvePreviewHex(
  color: string,
  presetHex: Record<string, string>,
  fallback = '#808080',
): string {
  const preset = presetHex[color.toLowerCase()]
  if (preset) return preset.toUpperCase()
  return normalizeHexColor(color) ?? fallback
}
