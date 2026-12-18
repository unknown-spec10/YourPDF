/**
 * Shared Page Numbers option catalogs, preview styling metadata, and numeric bounds.
 *
 * Used by both the standalone `/add-page-numbers` page and Custom Workflows so option
 * labels and validation limits stay consistent.
 */

export type PageNumberMode = 'single' | 'facing'

export type PageNumberPosition =
  | 'bottom-left'
  | 'bottom-center'
  | 'bottom-right'
  | 'top-left'
  | 'top-center'
  | 'top-right'

export interface PageNumberFontOption {
  value: string
  label: string
  cssFamily: string
  cssWeight: number
}

export interface PageNumberColorOption {
  value: string
  label: string
  hex: string
}

export const PAGE_NUMBER_MODE_OPTIONS: ReadonlyArray<{ value: PageNumberMode; label: string }> = [
  { value: 'single', label: 'Single page' },
  { value: 'facing', label: 'Facing pages' },
]

export const PAGE_NUMBER_POSITION_OPTIONS: readonly {
  value: PageNumberPosition
  label: string
}[] = [
  { value: 'bottom-left', label: 'Footer Left' },
  { value: 'bottom-center', label: 'Footer Center' },
  { value: 'bottom-right', label: 'Footer Right' },
  { value: 'top-left', label: 'Header Left' },
  { value: 'top-center', label: 'Header Center' },
  { value: 'top-right', label: 'Header Right' },
]

export const PAGE_NUMBER_POSITION_LABELS: Record<PageNumberPosition, string> = Object.fromEntries(
  PAGE_NUMBER_POSITION_OPTIONS.map((opt) => [opt.value, opt.label]),
) as Record<PageNumberPosition, string>

export const PAGE_NUMBER_FORMAT_PRESETS = [
  { value: 'Page {n} of {total}', label: 'Page {n} of {total}' },
  { value: '{n} / {total}', label: '{n} / {total}' },
  { value: '{n}', label: '{n}' },
  { value: 'Page {n}', label: 'Page {n}' },
] as const

export const PAGE_NUMBER_FONT_OPTIONS: readonly PageNumberFontOption[] = [
  {
    value: 'Helvetica',
    label: 'Helvetica',
    cssFamily: 'ui-sans-serif, system-ui, -apple-system, sans-serif',
    cssWeight: 400,
  },
  {
    value: 'Helvetica-Bold',
    label: 'Helvetica Bold',
    cssFamily: 'ui-sans-serif, system-ui, -apple-system, sans-serif',
    cssWeight: 700,
  },
  {
    value: 'Times-Roman',
    label: 'Times Roman',
    cssFamily: 'ui-serif, Georgia, "Times New Roman", serif',
    cssWeight: 400,
  },
  {
    value: 'Times-Bold',
    label: 'Times Bold',
    cssFamily: 'ui-serif, Georgia, "Times New Roman", serif',
    cssWeight: 700,
  },
  {
    value: 'Courier',
    label: 'Courier',
    cssFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    cssWeight: 400,
  },
  {
    value: 'Courier-Bold',
    label: 'Courier Bold',
    cssFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    cssWeight: 700,
  },
]

export const PAGE_NUMBER_COLOR_OPTIONS: readonly PageNumberColorOption[] = [
  { value: 'gray', label: 'Gray', hex: '#808080' },
  { value: 'black', label: 'Black', hex: '#000000' },
  { value: 'dark-blue', label: 'Dark Blue', hex: '#1E3A8A' },
  { value: 'blue', label: 'Blue', hex: '#1D4ED8' },
  { value: 'red', label: 'Red', hex: '#B91C1C' },
]

export const PAGE_NUMBER_FONT_SIZE_MIN = 6
export const PAGE_NUMBER_FONT_SIZE_MAX = 72
export const PAGE_NUMBER_MARGIN_MIN = 6
export const PAGE_NUMBER_MARGIN_MAX = 144
export const PAGE_NUMBER_START_MIN = 1
export const PAGE_NUMBER_START_MAX = 1_000_000
export const PAGE_NUMBER_SKIP_FIRST_MAX = 1_000_000
export const PAGE_NUMBER_SLOT_ORDER: readonly PageNumberPosition[] = [
  'top-left',
  'top-center',
  'top-right',
  'bottom-left',
  'bottom-center',
  'bottom-right',
]

export const PAGE_NUMBER_FORMAT_MAX_LENGTH = 80
export const PAGE_NUMBER_SLOT_TEMPLATE_MAX_LENGTH = 120
export const PAGE_NUMBER_BATES_AFFIX_MAX_LENGTH = 40
export const PAGE_NUMBER_BATES_DIGITS_MIN = 1
export const PAGE_NUMBER_BATES_DIGITS_MAX = 10
export const PAGE_NUMBER_BATES_DIGITS_DEFAULT = 6
export const PAGE_NUMBER_DATE_FORMAT_OPTIONS = [
  { value: 'YYYY-MM-DD', label: 'YYYY-MM-DD' },
  { value: 'MM/DD/YYYY', label: 'MM/DD/YYYY' },
  { value: 'DD/MM/YYYY', label: 'DD/MM/YYYY' },
  { value: 'MMM DD, YYYY', label: 'MMM DD, YYYY' },
  { value: 'MMMM DD, YYYY', label: 'MMMM DD, YYYY' },
] as const
export const PAGE_NUMBER_DATE_FORMAT_DEFAULT = 'YYYY-MM-DD'
