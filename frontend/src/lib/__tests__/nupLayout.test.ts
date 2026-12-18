import { describe, expect, it } from 'vitest'
import {
  NUP_ORDER_OPTIONS,
  NUP_PAGES_PER_SHEET_OPTIONS,
  borderColorHex,
  computeNupCellRects,
  nupGridFor,
  orderSheetCells,
  placeSheetCells,
  resolveNupSheetGeometry,
} from '@/lib/nupLayout'

describe('nupLayout', () => {
  it('computes grid dimensions for all supported counts and orientations', () => {
    expect(nupGridFor(2, true)).toEqual({ cols: 2, rows: 1 })
    expect(nupGridFor(2, false)).toEqual({ cols: 1, rows: 2 })
    expect(nupGridFor(4, true)).toEqual({ cols: 2, rows: 2 })
    expect(nupGridFor(6, true)).toEqual({ cols: 3, rows: 2 })
    expect(nupGridFor(6, false)).toEqual({ cols: 2, rows: 3 })
    expect(nupGridFor(9, false)).toEqual({ cols: 3, rows: 3 })
    expect(nupGridFor(16, true)).toEqual({ cols: 4, rows: 4 })
  })

  it('chooses optimal orientation in auto mode', () => {
    // 2 portrait pages side by side fit best on a landscape sheet
    const twoUpPortrait = resolveNupSheetGeometry({
      pagesPerSheet: 2,
      paperSize: 'a4',
      orientation: 'auto',
      margin: 18,
      spacing: 12,
      sampleWidth: 595.276,
      sampleHeight: 841.89,
    })
    expect(twoUpPortrait.isLandscape).toBe(true)
    expect(twoUpPortrait.cols).toBe(2)
    expect(twoUpPortrait.rows).toBe(1)

    // 4 landscape slides fit best on a landscape sheet
    const fourUpSlides = resolveNupSheetGeometry({
      pagesPerSheet: 4,
      paperSize: 'a4',
      orientation: 'auto',
      margin: 18,
      spacing: 12,
      sampleWidth: 960,
      sampleHeight: 540,
    })
    expect(fourUpSlides.isLandscape).toBe(true)
  })

  it('flags invalid geometry when margins leave zero cell area', () => {
    const geom = resolveNupSheetGeometry({
      pagesPerSheet: 4,
      paperSize: 'a4',
      orientation: 'portrait',
      margin: 300,
      spacing: 12,
    })
    expect(geom.valid).toBe(false)
  })

  it('orders cells according to ltr, rtl, and ttb reading orders', () => {
    expect(orderSheetCells([1, 2, 3, 4], 2, 2, 'ltr')).toEqual([1, 2, 3, 4])
    expect(orderSheetCells([1, 2, 3, 4], 2, 2, 'rtl')).toEqual([2, 1, 4, 3])
    expect(orderSheetCells([1, 2, 3, 4], 2, 2, 'ttb')).toEqual([1, 3, 2, 4])
    expect(orderSheetCells([5, 6], 2, 2, 'ltr')).toEqual([5, 6, null, null])
  })

  it('resolves border color presets to hex values', () => {
    expect(borderColorHex('gray')).toBe('#949494')
    expect(borderColorHex('black')).toBe('#1f1f1f')
    expect(borderColorHex('blue')).toBe('#2673d9')
    expect(borderColorHex('red')).toBe('#cc3333')
  })

  it('places cells at identical grid coordinates as orderSheetCells across all counts and reading orders', () => {
    for (const count of NUP_PAGES_PER_SHEET_OPTIONS) {
      for (const landscape of [false, true]) {
        const { cols, rows } = nupGridFor(count, landscape)
        // Test both full sheet and partial sheet (leaving trailing empty slots).
        for (const pageTotal of [count, Math.max(1, count - 1)]) {
          const sheetPages = Array.from({ length: pageTotal }, (_, i) => i + 1)
          for (const { value: order } of NUP_ORDER_OPTIONS) {
            const expected = orderSheetCells(sheetPages, cols, rows, order)
            const placed = placeSheetCells(sheetPages, cols, rows, order)

            expect(placed).toHaveLength(cols * rows)
            const reconstructed: Array<number | null> = Array.from({ length: cols * rows }, () => null)
            const seenIndices = new Set<number>()
            for (const cell of placed) {
              const idx = (cell.gridRow - 1) * cols + (cell.gridColumn - 1)
              expect(idx).toBe(cell.cellIdx)
              expect(seenIndices.has(idx)).toBe(false)
              seenIndices.add(idx)
              reconstructed[idx] = cell.pageNum
            }
            expect(reconstructed).toEqual(expected)
          }
        }
      }
    }
  })

  it('tracks stable per-page occurrence indices for duplicate pages across reading orders', () => {
    const pages = [2, 2, 5, 2]
    const ltr = placeSheetCells(pages, 2, 2, 'ltr')
    const rtl = placeSheetCells(pages, 2, 2, 'rtl')
    const ttb = placeSheetCells(pages, 2, 2, 'ttb')

    expect(ltr.map((c) => `${c.pageNum}:${c.occurrence}`)).toEqual(['2:0', '2:1', '5:0', '2:2'])
    expect(rtl.map((c) => `${c.pageNum}:${c.occurrence}`)).toEqual(['2:0', '2:1', '5:0', '2:2'])
    expect(ttb.map((c) => `${c.pageNum}:${c.occurrence}`)).toEqual(['2:0', '2:1', '5:0', '2:2'])
  })
  it('computes exact point-proportional cell rects for portrait and landscape with large margins and spacing', () => {
    const portrait = resolveNupSheetGeometry({
      pagesPerSheet: 4,
      paperSize: 'a4',
      orientation: 'portrait',
      margin: 180,
      spacing: 80,
    })
    expect(portrait.valid).toBe(true)
    const pRects = computeNupCellRects(portrait, 180, 80)
    expect(pRects).toHaveLength(4)

    // Exact match with backend/app/tasks/pdf/nup/spec.py:
    // x0 = margin + col * (cellW + spacing), y0 = margin + row * (cellH + spacing)
    expect(pRects[0].x0).toBeCloseTo(180, 6)
    expect(pRects[0].y0).toBeCloseTo(180, 6)
    expect(pRects[0].leftPct).toBeCloseTo((180 / 595.276) * 100, 6)
    expect(pRects[0].topPct).toBeCloseTo((180 / 841.89) * 100, 6)
    expect(pRects[3].x0).toBeCloseTo(180 + portrait.cellWidth + 80, 6)
    expect(pRects[3].y0).toBeCloseTo(180 + portrait.cellHeight + 80, 6)
    expect(pRects[3].x0 + pRects[3].width).toBeCloseTo(portrait.sheetWidth - 180, 6)
    expect(pRects[3].y0 + pRects[3].height).toBeCloseTo(portrait.sheetHeight - 180, 6)

    const landscape = resolveNupSheetGeometry({
      pagesPerSheet: 6,
      paperSize: 'letter',
      orientation: 'landscape',
      margin: 180,
      spacing: 80,
    })
    expect(landscape.valid).toBe(true)
    const lRects = computeNupCellRects(landscape, 180, 80)
    expect(lRects).toHaveLength(6)
    const last = lRects[5]
    expect(last.col).toBe(2)
    expect(last.row).toBe(1)
    expect(last.x0 + last.width).toBeCloseTo(landscape.sheetWidth - 180, 6)
    expect(last.y0 + last.height).toBeCloseTo(landscape.sheetHeight - 180, 6)
  })

  it('returns an empty rect list when sheet geometry is invalid', () => {
    const invalid = resolveNupSheetGeometry({
      pagesPerSheet: 4,
      paperSize: 'a4',
      orientation: 'auto',
      margin: 250,
      spacing: 100,
    })
    expect(invalid.valid).toBe(false)
    expect(computeNupCellRects(invalid, 250, 100)).toEqual([])
  })

})
