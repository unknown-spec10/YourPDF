import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MAX_MARGIN_PT,
  DEFAULT_PAGE_SIZE_PT,
  PAGE_ORIENTATION_OPTIONS,
  STANDARD_PAPER_DIMENSIONS_PT,
  parseNonNegativePt,
} from '@/lib/pageGeometry'

describe('pageGeometry', () => {
  it('defines standard paper point dimensions and A4 default fallback size', () => {
    expect(STANDARD_PAPER_DIMENSIONS_PT).toEqual({
      a4: [595.276, 841.89],
      letter: [612, 792],
      legal: [612, 1008],
      a3: [841.89, 1190.55],
      a5: [419.528, 595.276],
    })
    expect(DEFAULT_PAGE_SIZE_PT).toEqual({ width: 595.276, height: 841.89 })
    expect(DEFAULT_MAX_MARGIN_PT).toBe(300)
    expect(PAGE_ORIENTATION_OPTIONS).toEqual([
      { value: 'auto', label: 'Auto' },
      { value: 'portrait', label: 'Portrait' },
      { value: 'landscape', label: 'Landscape' },
    ])
  })

  it('rejects blank and whitespace-only inputs', () => {
    expect(parseNonNegativePt('', 300, 'Margins')).toEqual({
      value: 0,
      error: 'Margins is required.',
    })
    expect(parseNonNegativePt('   ', 300, 'Spacing')).toEqual({
      value: 0,
      error: 'Spacing is required.',
    })
  })

  it('rejects negative values and values above max', () => {
    expect(parseNonNegativePt('-1', 300, 'Margins')).toEqual({
      value: 0,
      error: 'Margins must be between 0 and 300 pt.',
    })
    expect(parseNonNegativePt('-0.01', 300, 'Spacing')).toEqual({
      value: 0,
      error: 'Spacing must be between 0 and 300 pt.',
    })
    expect(parseNonNegativePt('300.1', 300, 'Margins')).toEqual({
      value: 0,
      error: 'Margins must be between 0 and 300 pt.',
    })
    expect(parseNonNegativePt('350', 300, 'Margins')).toEqual({
      value: 0,
      error: 'Margins must be between 0 and 300 pt.',
    })
  })

  it('rejects non-finite and non-numeric strings', () => {
    for (const raw of ['NaN', 'Infinity', '-Infinity', 'abc', '12pt']) {
      expect(parseNonNegativePt(raw, 300, 'Margins')).toEqual({
        value: 0,
        error: 'Margins must be between 0 and 300 pt.',
      })
    }
  })

  it('accepts valid boundary, decimal, and whitespace-padded values', () => {
    expect(parseNonNegativePt('0', 300, 'Margins')).toEqual({ value: 0, error: null })
    expect(parseNonNegativePt('300', 300, 'Margins')).toEqual({ value: 300, error: null })
    expect(parseNonNegativePt(' 18.5 ', 300, 'Spacing')).toEqual({ value: 18.5, error: null })
    expect(parseNonNegativePt('0', 0, 'Margins')).toEqual({ value: 0, error: null })
  })
})
