import { describe, expect, it } from 'vitest'

import {
  buildFixedChunks,
  formatPagesToSpec,
  mergeAdjacentRanges,
  parseMaxSizeKb,
  sliceGroupedPagesWindow,
  splitRangeAtPage,
  validateCustomRanges,
} from '../splitUtils'

describe('splitUtils', () => {
  it('formats page lists into compact range specs', () => {
    expect(formatPagesToSpec([])).toBe('')
    expect(formatPagesToSpec([5, 1, 2, 3, 7, 8, 2])).toBe('1-3, 5, 7-8')
    expect(formatPagesToSpec([4])).toBe('4')
  })

  it('splits a range at a page boundary and merges it back', () => {
    const initial = [{ id: 'r1', from: '1', to: '12' }]
    const split1 = splitRangeAtPage(initial, 0, 4)
    expect(split1.map((r) => `${r.from}-${r.to}`)).toEqual(['1-4', '5-12'])

    const split2 = splitRangeAtPage(split1, 1, 8)
    expect(split2.map((r) => `${r.from}-${r.to}`)).toEqual(['1-4', '5-8', '9-12'])

    const merged = mergeAdjacentRanges(split2, 0)
    expect(merged.map((r) => `${r.from}-${r.to}`)).toEqual(['1-8', '9-12'])
  })

  it('does not merge non-contiguous ranges', () => {
    const ranges = [
      { id: 'r1', from: '1', to: '3' },
      { id: 'r2', from: '6', to: '8' },
    ]
    expect(mergeAdjacentRanges(ranges, 0)).toEqual(ranges)
  })

  it('validates custom ranges against document bounds', () => {
    const ok = validateCustomRanges(
      [
        { id: 'r1', from: '1', to: '4' },
        { id: 'r2', from: '5', to: '12' },
      ],
      12,
    )
    expect(ok.valid).toBe(true)
    expect(ok.totalOutputPages).toBe(12)

    const outOfRange = validateCustomRanges([{ id: 'r1', from: '1', to: '15' }], 12)
    expect(outOfRange.valid).toBe(false)
    expect(outOfRange.error).toContain('outside the document')

    const inverted = validateCustomRanges([{ id: 'r1', from: '8', to: '4' }], 12)
    expect(inverted.valid).toBe(false)
    expect(inverted.error).toContain('cannot exceed')
  })

  it('builds fixed chunks including remainder chunk', () => {
    const result = buildFixedChunks(12, '5')
    expect(result.valid).toBe(true)
    expect(result.chunks.map((c) => `${c.from}-${c.to}`)).toEqual(['1-5', '6-10', '11-12'])

    expect(buildFixedChunks(12, '0').valid).toBe(false)
    expect(buildFixedChunks(12, 'abc').valid).toBe(false)
  })

  it('parses KB and MB max size values within TARGET_KB bounds', () => {
    expect(parseMaxSizeKb('500', 'KB')).toEqual({ valid: true, error: null, kb: 500 })
    expect(parseMaxSizeKb('2', 'MB')).toEqual({ valid: true, error: null, kb: 2048 })
    expect(parseMaxSizeKb('1.5', 'MB')).toEqual({ valid: true, error: null, kb: 1536 })
    expect(parseMaxSizeKb('5', 'KB').valid).toBe(false)
    expect(parseMaxSizeKb('25', 'MB').valid).toBe(false)
  })

  it('slices grouped page lists into bounded windows and clamps out-of-range indices', () => {
    const groups = [
      { id: 'r1', from: 1, to: 5, pages: [1, 2, 3, 4, 5] },
      { id: 'r2', from: 6, to: 14, pages: [6, 7, 8, 9, 10, 11, 12, 13, 14] },
      { id: 'r3', from: 15, to: 16, pages: [15, 16] },
    ]

    const first = sliceGroupedPagesWindow(groups, 0, 12)
    expect(first.totalItems).toBe(16)
    expect(first.totalWindows).toBe(2)
    expect(first.safeWindow).toBe(0)
    expect(first.windowStart).toBe(1)
    expect(first.windowEnd).toBe(12)
    expect(first.firstVisiblePage).toBe(1)
    expect(first.lastVisiblePage).toBe(12)
    expect(first.groups).toHaveLength(2)
    expect(first.groups[0]).toMatchObject({
      groupIndex: 0,
      visiblePages: [1, 2, 3, 4, 5],
      showsGroupStart: true,
      showsGroupEnd: true,
      hasNextVisibleAdjacent: true,
    })
    expect(first.groups[1]).toMatchObject({
      groupIndex: 1,
      visiblePages: [6, 7, 8, 9, 10, 11, 12],
      showsGroupStart: true,
      showsGroupEnd: false,
      hasNextVisibleAdjacent: false,
    })

    const second = sliceGroupedPagesWindow(groups, 1, 12)
    expect(second.safeWindow).toBe(1)
    expect(second.windowStart).toBe(13)
    expect(second.windowEnd).toBe(16)
    expect(second.firstVisiblePage).toBe(13)
    expect(second.lastVisiblePage).toBe(16)
    expect(second.groups).toHaveLength(2)
    expect(second.groups[0]).toMatchObject({
      groupIndex: 1,
      visiblePages: [13, 14],
      showsGroupStart: false,
      showsGroupEnd: true,
      hasNextVisibleAdjacent: true,
    })
    expect(second.groups[1]).toMatchObject({
      groupIndex: 2,
      visiblePages: [15, 16],
      showsGroupStart: true,
      showsGroupEnd: true,
      hasNextVisibleAdjacent: false,
    })

    // Clamps windowIndex above totalWindows - 1 and below 0
    expect(sliceGroupedPagesWindow(groups, 99, 12).safeWindow).toBe(1)
    expect(sliceGroupedPagesWindow(groups, -3, 12).safeWindow).toBe(0)

    // Handles empty groups cleanly
    expect(sliceGroupedPagesWindow([], 2, 12)).toEqual({
      groups: [],
      totalItems: 0,
      totalWindows: 1,
      safeWindow: 0,
      windowStart: 0,
      windowEnd: 0,
      firstVisiblePage: 0,
      lastVisiblePage: 0,
    })
  })

  it('reports actual page numbers for windows over non-1-based ranges', () => {
    const groups = [
      {
        id: 'r1',
        from: 20,
        to: 40,
        pages: Array.from({ length: 21 }, (_, i) => 20 + i),
      },
    ]

    const first = sliceGroupedPagesWindow(groups, 0, 12)
    expect(first.windowStart).toBe(1)
    expect(first.windowEnd).toBe(12)
    expect(first.firstVisiblePage).toBe(20)
    expect(first.lastVisiblePage).toBe(31)

    const second = sliceGroupedPagesWindow(groups, 1, 12)
    expect(second.firstVisiblePage).toBe(32)
    expect(second.lastVisiblePage).toBe(40)
  })
})
