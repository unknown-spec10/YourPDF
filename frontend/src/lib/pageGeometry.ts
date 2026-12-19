/**
 * Shared PDF page geometry constants, orientation options, and point-input validation.
 *
 * Single source of truth for standard paper point dimensions, A4 fallback sizing,
 * orientation presets, and non-negative point parsing across N-up, Resize PDF,
 * and Custom Workflows.
 */

export type StandardPaperSize = 'a4' | 'letter' | 'legal' | 'a3' | 'a5'
export type PageOrientation = 'auto' | 'portrait' | 'landscape'

export const STANDARD_PAPER_DIMENSIONS_PT = {
  a4: [595.276, 841.89],
  letter: [612, 792],
  legal: [612, 1008],
  a3: [841.89, 1190.55],
  a5: [419.528, 595.276],
} as const satisfies Record<StandardPaperSize, readonly [number, number]>

export const DEFAULT_PAGE_SIZE_PT = {
  width: STANDARD_PAPER_DIMENSIONS_PT.a4[0],
  height: STANDARD_PAPER_DIMENSIONS_PT.a4[1],
} as const

export const PAGE_ORIENTATION_OPTIONS: readonly { value: PageOrientation; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'portrait', label: 'Portrait' },
  { value: 'landscape', label: 'Landscape' },
]

export const DEFAULT_MAX_MARGIN_PT = 300

export function parseNonNegativePt(
  raw: string,
  max: number,
  label: string,
): { value: number; error: string | null } {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { value: 0, error: `${label} is required.` }
  }
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num < 0 || num > max) {
    return { value: 0, error: `${label} must be between 0 and ${max} pt.` }
  }
  return { value: num, error: null }
}
