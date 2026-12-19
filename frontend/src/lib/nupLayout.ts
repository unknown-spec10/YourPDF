/**
 * Pure client-side N-up layout geometry and option definitions.
 *
 * Mirrors `backend/app/tasks/pdf/nup/spec.py` so the live sheet preview on `/nup`
 * matches the server-generated PDF sheet dimensions, grid, and reading order.
 */

import {
  DEFAULT_MAX_MARGIN_PT,
  DEFAULT_PAGE_SIZE_PT,
  PAGE_ORIENTATION_OPTIONS,
  STANDARD_PAPER_DIMENSIONS_PT,
  type PageOrientation,
} from '@/lib/pageGeometry'

export type NupPagesPerSheet = 2 | 4 | 6 | 9 | 16
export type NupPaperSize = 'a4' | 'letter' | 'a3' | 'auto'
export type NupOrientation = PageOrientation
export type NupOrder = 'ltr' | 'rtl' | 'ttb'
export type NupBorderColor = 'gray' | 'black' | 'blue' | 'red'

export const NUP_PAGES_PER_SHEET_OPTIONS: readonly NupPagesPerSheet[] = [2, 4, 6, 9, 16]

export const NUP_PAPER_SIZE_OPTIONS: readonly { value: NupPaperSize; label: string }[] = [
  { value: 'a4', label: 'A4' },
  { value: 'letter', label: 'Letter' },
  { value: 'a3', label: 'A3' },
  { value: 'auto', label: 'Auto' },
]

export const NUP_ORIENTATION_OPTIONS: readonly { value: NupOrientation; label: string }[] =
  PAGE_ORIENTATION_OPTIONS

export const NUP_ORDER_OPTIONS: readonly { value: NupOrder; label: string }[] = [
  { value: 'ltr', label: 'Left to right' },
  { value: 'rtl', label: 'Right to left' },
  { value: 'ttb', label: 'Top to bottom' },
]

export const NUP_BORDER_COLOR_OPTIONS: readonly {
  value: NupBorderColor
  label: string
  hex: string
}[] = [
  { value: 'gray', label: 'Gray', hex: '#949494' },
  { value: 'black', label: 'Black', hex: '#1f1f1f' },
  { value: 'blue', label: 'Blue', hex: '#2673d9' },
  { value: 'red', label: 'Red', hex: '#cc3333' },
]

export const NUP_PAPER_DIMENSIONS_PT: Record<Exclude<NupPaperSize, 'auto'>, readonly [number, number]> = {
  a4: STANDARD_PAPER_DIMENSIONS_PT.a4,
  letter: STANDARD_PAPER_DIMENSIONS_PT.letter,
  a3: STANDARD_PAPER_DIMENSIONS_PT.a3,
}

export const NUP_MAX_MARGIN_PT = DEFAULT_MAX_MARGIN_PT
export const NUP_MAX_SPACING_PT = 300

export const DEFAULT_NUP_SAMPLE_SIZE = DEFAULT_PAGE_SIZE_PT

export interface NupCellRect {
  /** 0-based column index */
  col: number
  /** 0-based row index */
  row: number
  /** Row-major cell index (row * cols + col) */
  index: number
  /** Exact PDF point coordinates matching backend/app/tasks/pdf/nup/spec.py */
  x0: number
  y0: number
  width: number
  height: number
  /** Normalized sheet percentages (0..100) for exact CSS positioning */
  leftPct: number
  topPct: number
  widthPct: number
  heightPct: number
}

export function nupGridFor(
  pagesPerSheet: NupPagesPerSheet,
  landscape: boolean,
): { cols: number; rows: number } {
  switch (pagesPerSheet) {
    case 2:
      return landscape ? { cols: 2, rows: 1 } : { cols: 1, rows: 2 }
    case 4:
      return { cols: 2, rows: 2 }
    case 6:
      return landscape ? { cols: 3, rows: 2 } : { cols: 2, rows: 3 }
    case 9:
      return { cols: 3, rows: 3 }
    case 16:
      return { cols: 4, rows: 4 }
  }
}

export interface NupSheetGeometry {
  sheetWidth: number
  sheetHeight: number
  cols: number
  rows: number
  cellWidth: number
  cellHeight: number
  isLandscape: boolean
  valid: boolean
}

export function resolveNupSheetGeometry({
  pagesPerSheet,
  paperSize,
  orientation,
  margin,
  spacing,
  sampleWidth = DEFAULT_PAGE_SIZE_PT.width,
  sampleHeight = DEFAULT_PAGE_SIZE_PT.height,
}: {
  pagesPerSheet: NupPagesPerSheet
  paperSize: NupPaperSize
  orientation: NupOrientation
  margin: number
  spacing: number
  sampleWidth?: number
  sampleHeight?: number
}): NupSheetGeometry {
  const srcW =
    Number.isFinite(sampleWidth) && sampleWidth > 0 ? sampleWidth : DEFAULT_PAGE_SIZE_PT.width
  const srcH =
    Number.isFinite(sampleHeight) && sampleHeight > 0 ? sampleHeight : DEFAULT_PAGE_SIZE_PT.height

  const [baseShort, baseLong] =
    paperSize === 'auto'
      ? [Math.min(srcW, srcH), Math.max(srcW, srcH)]
      : NUP_PAPER_DIMENSIONS_PT[paperSize]

  const layoutFor = (isLandscape: boolean) => {
    const sheetWidth = isLandscape ? baseLong : baseShort
    const sheetHeight = isLandscape ? baseShort : baseLong
    const { cols, rows } = nupGridFor(pagesPerSheet, isLandscape)
    const availW = sheetWidth - 2 * margin - (cols - 1) * spacing
    const availH = sheetHeight - 2 * margin - (rows - 1) * spacing
    const cellWidth = availW / cols
    const cellHeight = availH / rows
    const valid = cellWidth > 0 && cellHeight > 0
    const scale = valid ? Math.min(cellWidth / srcW, cellHeight / srcH) : -1
    return { sheetWidth, sheetHeight, cols, rows, cellWidth, cellHeight, isLandscape, valid, scale }
  }

  let chosen: ReturnType<typeof layoutFor>
  if (orientation === 'portrait') {
    chosen = layoutFor(false)
  } else if (orientation === 'landscape') {
    chosen = layoutFor(true)
  } else {
    const portrait = layoutFor(false)
    const landscape = layoutFor(true)
    if (Math.abs(landscape.scale - portrait.scale) <= 1e-6) {
      chosen = srcW > srcH ? landscape : portrait
    } else {
      chosen = landscape.scale > portrait.scale ? landscape : portrait
    }
  }

  return {
    sheetWidth: chosen.sheetWidth,
    sheetHeight: chosen.sheetHeight,
    cols: chosen.cols,
    rows: chosen.rows,
    cellWidth: chosen.cellWidth,
    cellHeight: chosen.cellHeight,
    isLandscape: chosen.isLandscape,
    valid: chosen.valid,
  }
}

export interface NupPlacedCell {
  pageNum: number | null
  /** 0-based row-major slot index (`row * cols + col`). */
  cellIdx: number
  /** 1-based CSS Grid column (`col + 1`). */
  gridColumn: number
  /** 1-based CSS Grid row (`row + 1`). */
  gridRow: number
  /** 0-based occurrence index of `pageNum` within the sheet slice (0 for empty cells). */
  occurrence: number
}

function sheetSlotCoords(
  slotIndex: number,
  cols: number,
  rows: number,
  order: NupOrder,
): { col: number; row: number } {
  if (order === 'ltr') {
    return { col: slotIndex % cols, row: Math.floor(slotIndex / cols) }
  }
  if (order === 'rtl') {
    return { col: cols - 1 - (slotIndex % cols), row: Math.floor(slotIndex / cols) }
  }
  return { col: Math.floor(slotIndex / rows), row: slotIndex % rows }
}

/**
 * Compute exact PDF point coordinates and normalized sheet percentages for every cell
 * in row-major order, matching `backend/app/tasks/pdf/nup/spec.py` (`x0 = margin + col * (cell_w + spacing)`
 * and `y0 = margin + row * (cell_h + spacing)`).
 */
export function computeNupCellRects(
  geometry: NupSheetGeometry,
  margin: number,
  spacing: number,
): NupCellRect[] {
  if (
    !geometry.valid ||
    !Number.isFinite(geometry.sheetWidth) ||
    !Number.isFinite(geometry.sheetHeight) ||
    geometry.sheetWidth <= 0 ||
    geometry.sheetHeight <= 0
  ) {
    return []
  }

  const safeMargin = Number.isFinite(margin) ? margin : 0
  const safeSpacing = Number.isFinite(spacing) ? spacing : 0
  const rects: NupCellRect[] = []

  for (let row = 0; row < geometry.rows; row += 1) {
    for (let col = 0; col < geometry.cols; col += 1) {
      const x0 = safeMargin + col * (geometry.cellWidth + safeSpacing)
      const y0 = safeMargin + row * (geometry.cellHeight + safeSpacing)
      rects.push({
        col,
        row,
        index: row * geometry.cols + col,
        x0,
        y0,
        width: geometry.cellWidth,
        height: geometry.cellHeight,
        leftPct: (x0 / geometry.sheetWidth) * 100,
        topPct: (y0 / geometry.sheetHeight) * 100,
        widthPct: (geometry.cellWidth / geometry.sheetWidth) * 100,
        heightPct: (geometry.cellHeight / geometry.sheetHeight) * 100,
      })
    }
  }

  return rects
}

/**
 * Arrange a sheet's 1-based page numbers into a row-major CSS Grid cell array of length `cols * rows`.
 */
export function orderSheetCells(
  sheetPages: readonly number[],
  cols: number,
  rows: number,
  order: NupOrder,
): Array<number | null> {
  const totalSlots = cols * rows
  const grid: Array<number | null> = Array.from({ length: totalSlots }, () => null)

  for (let slotIndex = 0; slotIndex < Math.min(sheetPages.length, totalSlots); slotIndex += 1) {
    const { col, row } = sheetSlotCoords(slotIndex, cols, rows, order)
    grid[row * cols + col] = sheetPages[slotIndex]
  }

  return grid
}

/**
 * Compute explicit 1-based CSS Grid coordinates for a sheet's pages (in stable slice order)
 * plus any remaining empty slots, matching `orderSheetCells` placement across reading orders.
 */
export function placeSheetCells(
  sheetPages: readonly number[],
  cols: number,
  rows: number,
  order: NupOrder,
): NupPlacedCell[] {
  const totalSlots = cols * rows
  const placed: NupPlacedCell[] = []
  const occupied = new Set<number>()
  const seenCounts = new Map<number, number>()

  for (let slotIndex = 0; slotIndex < Math.min(sheetPages.length, totalSlots); slotIndex += 1) {
    const pageNum = sheetPages[slotIndex]
    const occurrence = seenCounts.get(pageNum) ?? 0
    seenCounts.set(pageNum, occurrence + 1)

    const { col, row } = sheetSlotCoords(slotIndex, cols, rows, order)
    const cellIdx = row * cols + col
    occupied.add(cellIdx)
    placed.push({
      pageNum,
      cellIdx,
      gridColumn: col + 1,
      gridRow: row + 1,
      occurrence,
    })
  }

  for (let cellIdx = 0; cellIdx < totalSlots; cellIdx += 1) {
    if (occupied.has(cellIdx)) continue
    const col = cellIdx % cols
    const row = Math.floor(cellIdx / cols)
    placed.push({
      pageNum: null,
      cellIdx,
      gridColumn: col + 1,
      gridRow: row + 1,
      occurrence: 0,
    })
  }

  return placed
}

export function borderColorHex(color: NupBorderColor): string {
  return NUP_BORDER_COLOR_OPTIONS.find((opt) => opt.value === color)?.hex ?? '#949494'
}
