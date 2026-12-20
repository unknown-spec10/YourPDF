/**
 * Pure client-side PDF page-resize geometry, unit conversions, and option definitions.
 *
 * Mirrors `backend/app/tasks/pdf/resize/spec.py` so the live target-canvas preview on
 * `/resize-pdf` and validation in Custom Workflows match server-generated PDF geometry.
 */

import {
  DEFAULT_MAX_MARGIN_PT,
  DEFAULT_PAGE_SIZE_PT,
  PAGE_ORIENTATION_OPTIONS,
  STANDARD_PAPER_DIMENSIONS_PT,
  type PageOrientation,
} from '@/lib/pageGeometry'

export type ResizePaperSize = 'a4' | 'letter' | 'legal' | 'a3' | 'a5' | 'custom'
export type ResizePresetPaperSize = Exclude<ResizePaperSize, 'custom'>
export type ResizeUnit = 'mm' | 'in' | 'pt'
export type ResizeOrientation = PageOrientation
export type ResizeScaleMode = 'fit' | 'fill' | 'center'

export const PT_PER_INCH = 72
export const PT_PER_MM = 72 / 25.4

export const RESIZE_MAX_MARGIN_PT = DEFAULT_MAX_MARGIN_PT
export const RESIZE_MIN_CUSTOM_PT = 36
export const RESIZE_MAX_CUSTOM_PT = 14400

export const RESIZE_PAPER_DIMENSIONS_PT: Record<ResizePresetPaperSize, readonly [number, number]> =
  STANDARD_PAPER_DIMENSIONS_PT

export const RESIZE_PAPER_PRESETS: readonly {
  value: ResizePaperSize
  label: string
  subtitle: string
}[] = [
  { value: 'a4', label: 'A4', subtitle: '210 x 297 mm' },
  { value: 'letter', label: 'Letter', subtitle: '8.5 x 11 in' },
  { value: 'legal', label: 'Legal', subtitle: '8.5 x 14 in' },
  { value: 'a3', label: 'A3', subtitle: '297 x 420 mm' },
  { value: 'a5', label: 'A5', subtitle: '148 x 210 mm' },
  { value: 'custom', label: 'Custom', subtitle: 'W x H' },
]

export const RESIZE_UNIT_OPTIONS: readonly { value: ResizeUnit; label: string }[] = [
  { value: 'mm', label: 'mm' },
  { value: 'in', label: 'in' },
  { value: 'pt', label: 'pt' },
]

export const RESIZE_ORIENTATION_OPTIONS: readonly { value: ResizeOrientation; label: string }[] =
  PAGE_ORIENTATION_OPTIONS

export const RESIZE_SCALE_MODE_OPTIONS: readonly { value: ResizeScaleMode; label: string }[] = [
  { value: 'fit', label: 'Scale to fit' },
  { value: 'fill', label: 'Fill & crop' },
  { value: 'center', label: 'Center' },
]

export function toPoints(value: number, unit: ResizeUnit): number {
  if (unit === 'pt') return value
  if (unit === 'in') return value * PT_PER_INCH
  return value * PT_PER_MM
}

export function fromPoints(points: number, unit: ResizeUnit): number {
  if (unit === 'pt') return points
  if (unit === 'in') return points / PT_PER_INCH
  return points / PT_PER_MM
}

export function formatDimensionNumber(points: number, unit: ResizeUnit): string {
  const converted = fromPoints(points, unit)
  if (unit === 'in') {
    return Number(converted.toFixed(1)).toString()
  }
  return String(Math.round(converted))
}

export function formatPageDimensions(widthPt: number, heightPt: number, unit: ResizeUnit): string {
  return `${formatDimensionNumber(widthPt, unit)} x ${formatDimensionNumber(heightPt, unit)} ${unit}`
}

export function classifyStandardPaperSize(widthPt: number, heightPt: number): string {
  const shortSide = Math.min(widthPt, heightPt)
  const longSide = Math.max(widthPt, heightPt)
  const tolerance = 3.5

  for (const preset of RESIZE_PAPER_PRESETS) {
    if (preset.value === 'custom') continue
    const [pShort, pLong] = RESIZE_PAPER_DIMENSIONS_PT[preset.value]
    if (Math.abs(shortSide - pShort) <= tolerance && Math.abs(longSide - pLong) <= tolerance) {
      return preset.label
    }
  }
  return 'Custom'
}

export function detectPageSizeSummary(
  pageSizes: readonly { width: number; height: number }[],
): string | null {
  if (pageSizes.length === 0) return null
  const labels: string[] = []
  const seen = new Set<string>()
  let hasDistinctDims = false
  const first = pageSizes[0]

  for (const size of pageSizes) {
    if (Math.abs(size.width - first.width) > 3.5 || Math.abs(size.height - first.height) > 3.5) {
      hasDistinctDims = true
    }
    const label = classifyStandardPaperSize(size.width, size.height)
    if (!seen.has(label)) {
      seen.add(label)
      labels.push(label)
    }
  }

  if (!hasDistinctDims && labels.length === 1) {
    return labels[0]
  }
  if (labels.length > 1) {
    return `Mixed sizes (${labels.slice(0, 3).join(', ')})`
  }
  return 'Mixed sizes'
}

export interface ResizePageGeometry {
  targetWidth: number
  targetHeight: number
  isLandscape: boolean
  drawableWidth: number
  drawableHeight: number
  marginPctX: number
  marginPctY: number
  scale: number
  /** Placed content size relative to the drawable area (percentages). */
  contentWidthPct: number
  contentHeightPct: number
  valid: boolean
}

export function resolveResizeTargetDimensions({
  paperSize,
  customWidth,
  customHeight,
  unit,
  orientation,
  srcWidth = DEFAULT_PAGE_SIZE_PT.width,
  srcHeight = DEFAULT_PAGE_SIZE_PT.height,
}: {
  paperSize: ResizePaperSize
  customWidth?: number | null
  customHeight?: number | null
  unit: ResizeUnit
  orientation: ResizeOrientation
  srcWidth?: number
  srcHeight?: number
}): { targetWidth: number; targetHeight: number } {
  const safeSrcW =
    Number.isFinite(srcWidth) && srcWidth > 0 ? srcWidth : DEFAULT_PAGE_SIZE_PT.width
  const safeSrcH =
    Number.isFinite(srcHeight) && srcHeight > 0 ? srcHeight : DEFAULT_PAGE_SIZE_PT.height

  if (paperSize === 'custom') {
    const rawW =
      customWidth !== undefined && customWidth !== null && Number.isFinite(customWidth) && customWidth > 0
        ? toPoints(customWidth, unit)
        : 0
    const rawH =
      customHeight !== undefined && customHeight !== null && Number.isFinite(customHeight) && customHeight > 0
        ? toPoints(customHeight, unit)
        : 0
    if (rawW <= 0 || rawH <= 0) {
      return { targetWidth: 0, targetHeight: 0 }
    }
    if (orientation === 'portrait') {
      return { targetWidth: Math.min(rawW, rawH), targetHeight: Math.max(rawW, rawH) }
    }
    if (orientation === 'landscape') {
      return { targetWidth: Math.max(rawW, rawH), targetHeight: Math.min(rawW, rawH) }
    }
    return { targetWidth: rawW, targetHeight: rawH }
  }

  const [shortPt, longPt] = RESIZE_PAPER_DIMENSIONS_PT[paperSize]
  if (orientation === 'portrait') {
    return { targetWidth: shortPt, targetHeight: longPt }
  }
  if (orientation === 'landscape') {
    return { targetWidth: longPt, targetHeight: shortPt }
  }
  return safeSrcW > safeSrcH
    ? { targetWidth: longPt, targetHeight: shortPt }
    : { targetWidth: shortPt, targetHeight: longPt }
}

export function resolveResizePageGeometry({
  paperSize,
  customWidth,
  customHeight,
  unit,
  orientation,
  scaleMode,
  margin,
  srcWidth = DEFAULT_PAGE_SIZE_PT.width,
  srcHeight = DEFAULT_PAGE_SIZE_PT.height,
}: {
  paperSize: ResizePaperSize
  customWidth?: number | null
  customHeight?: number | null
  unit: ResizeUnit
  orientation: ResizeOrientation
  scaleMode: ResizeScaleMode
  margin: number
  srcWidth?: number
  srcHeight?: number
}): ResizePageGeometry {
  const safeSrcW =
    Number.isFinite(srcWidth) && srcWidth > 0 ? srcWidth : DEFAULT_PAGE_SIZE_PT.width
  const safeSrcH =
    Number.isFinite(srcHeight) && srcHeight > 0 ? srcHeight : DEFAULT_PAGE_SIZE_PT.height
  const safeMargin = Number.isFinite(margin) && margin >= 0 ? margin : 0

  const { targetWidth, targetHeight } = resolveResizeTargetDimensions({
    paperSize,
    customWidth,
    customHeight,
    unit,
    orientation,
    srcWidth: safeSrcW,
    srcHeight: safeSrcH,
  })

  if (targetWidth <= 0 || targetHeight <= 0) {
    return {
      targetWidth: 0,
      targetHeight: 0,
      isLandscape: false,
      drawableWidth: 0,
      drawableHeight: 0,
      marginPctX: 0,
      marginPctY: 0,
      scale: 1,
      contentWidthPct: 100,
      contentHeightPct: 100,
      valid: false,
    }
  }

  const drawableWidth = targetWidth - 2 * safeMargin
  const drawableHeight = targetHeight - 2 * safeMargin
  const valid = drawableWidth > 0 && drawableHeight > 0
  const isLandscape = targetWidth > targetHeight

  if (!valid) {
    return {
      targetWidth,
      targetHeight,
      isLandscape,
      drawableWidth,
      drawableHeight,
      marginPctX: Math.min(45, (safeMargin / targetWidth) * 100),
      marginPctY: Math.min(45, (safeMargin / targetHeight) * 100),
      scale: 0,
      contentWidthPct: 100,
      contentHeightPct: 100,
      valid: false,
    }
  }

  let scale: number
  if (scaleMode === 'fit') {
    scale = Math.min(drawableWidth / safeSrcW, drawableHeight / safeSrcH)
  } else if (scaleMode === 'fill') {
    scale = Math.max(drawableWidth / safeSrcW, drawableHeight / safeSrcH)
  } else {
    scale = 1
  }

  const placedW = safeSrcW * scale
  const placedH = safeSrcH * scale

  return {
    targetWidth,
    targetHeight,
    isLandscape,
    drawableWidth,
    drawableHeight,
    marginPctX: (safeMargin / targetWidth) * 100,
    marginPctY: (safeMargin / targetHeight) * 100,
    scale,
    contentWidthPct: (placedW / drawableWidth) * 100,
    contentHeightPct: (placedH / drawableHeight) * 100,
    valid: true,
  }
}

export function validateCustomDimension(
  raw: string,
  unit: ResizeUnit,
  label: string,
): { value: number | null; error: string | null } {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { value: null, error: `${label} is required.` }
  }
  const num = Number(trimmed)
  if (!Number.isFinite(num) || num <= 0) {
    return { value: null, error: `${label} must be a positive number.` }
  }
  const pt = toPoints(num, unit)
  if (pt < RESIZE_MIN_CUSTOM_PT || pt > RESIZE_MAX_CUSTOM_PT) {
    const minStr = formatDimensionNumber(RESIZE_MIN_CUSTOM_PT, unit)
    const maxStr = formatDimensionNumber(RESIZE_MAX_CUSTOM_PT, unit)
    return {
      value: null,
      error: `${label} must be between ${minStr} and ${maxStr} ${unit}.`,
    }
  }
  return { value: num, error: null }
}
