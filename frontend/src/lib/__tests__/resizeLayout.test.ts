import { describe, expect, it } from 'vitest'

import {
  classifyStandardPaperSize,
  detectPageSizeSummary,
  formatPageDimensions,
  fromPoints,
  resolveResizePageGeometry,
  toPoints,
  validateCustomDimension,
} from '@/lib/resizeLayout'

describe('resizeLayout', () => {
  it('converts between mm, in, and pt accurately', () => {
    expect(toPoints(210, 'mm')).toBeCloseTo(595.276, 2)
    expect(toPoints(8.5, 'in')).toBeCloseTo(612, 2)
    expect(toPoints(500, 'pt')).toBe(500)

    expect(fromPoints(595.276, 'mm')).toBeCloseTo(210, 1)
    expect(fromPoints(612, 'in')).toBeCloseTo(8.5, 2)
    expect(formatPageDimensions(595.276, 841.89, 'mm')).toBe('210 x 297 mm')
    expect(formatPageDimensions(612, 792, 'in')).toBe('8.5 x 11 in')
    expect(formatPageDimensions(612, 792, 'pt')).toBe('612 x 792 pt')
  })

  it('classifies standard paper sizes and summarizes mixed documents', () => {
    expect(classifyStandardPaperSize(595.276, 841.89)).toBe('A4')
    expect(classifyStandardPaperSize(841.89, 595.276)).toBe('A4')
    expect(classifyStandardPaperSize(612, 792)).toBe('Letter')
    expect(classifyStandardPaperSize(612, 1008)).toBe('Legal')
    expect(classifyStandardPaperSize(500, 500)).toBe('Custom')

    expect(
      detectPageSizeSummary([
        { width: 595.276, height: 841.89 },
        { width: 612, height: 792 },
      ]),
    ).toBe('Mixed sizes (A4, Letter)')
    expect(
      detectPageSizeSummary([
        { width: 595.276, height: 841.89 },
        { width: 595.276, height: 841.89 },
      ]),
    ).toBe('A4')
  })

  it('computes fit, fill, and center geometry and rejects zero drawable area', () => {
    const fit = resolveResizePageGeometry({
      paperSize: 'a4',
      unit: 'mm',
      orientation: 'portrait',
      scaleMode: 'fit',
      margin: 18,
      srcWidth: 612,
      srcHeight: 792,
    })
    expect(fit.valid).toBe(true)
    expect(fit.targetWidth).toBeCloseTo(595.276, 2)
    expect(fit.targetHeight).toBeCloseTo(841.89, 2)
    expect(fit.contentWidthPct).toBeCloseTo(100, 1)
    expect(fit.contentHeightPct).toBeLessThan(100)

    const fill = resolveResizePageGeometry({
      paperSize: 'a4',
      unit: 'mm',
      orientation: 'portrait',
      scaleMode: 'fill',
      margin: 0,
      srcWidth: 612,
      srcHeight: 792,
    })
    expect(fill.valid).toBe(true)
    expect(fill.contentHeightPct).toBeCloseTo(100, 1)
    expect(fill.contentWidthPct).toBeGreaterThan(100)

    const center = resolveResizePageGeometry({
      paperSize: 'a4',
      unit: 'mm',
      orientation: 'portrait',
      scaleMode: 'center',
      margin: 0,
      srcWidth: 300,
      srcHeight: 400,
    })
    expect(center.valid).toBe(true)
    expect(center.scale).toBe(1)
    expect(center.contentWidthPct).toBeCloseTo((300 / 595.276) * 100, 1)

    const invalid = resolveResizePageGeometry({
      paperSize: 'a5',
      unit: 'mm',
      orientation: 'portrait',
      scaleMode: 'fit',
      margin: 220,
      srcWidth: 612,
      srcHeight: 792,
    })
    expect(invalid.valid).toBe(false)
  })

  it('validates custom dimensions across units', () => {
    expect(validateCustomDimension('210', 'mm', 'Width')).toEqual({ value: 210, error: null })
    expect(validateCustomDimension('0', 'mm', 'Width').error).toMatch(/positive/i)
    expect(validateCustomDimension('', 'in', 'Height').error).toMatch(/required/i)
    expect(validateCustomDimension('10', 'pt', 'Width').error).toMatch(/between/i)
  })
})
