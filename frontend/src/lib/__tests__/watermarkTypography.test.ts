import { describe, expect, it } from 'vitest'
import {
  normalizeHexColor,
  resolvePreviewHex,
  resolveWatermarkFontName,
} from '@/lib/watermarkTypography'

describe('watermarkTypography', () => {
  it('resolves all 12 standard PDF Type 1 font combinations', () => {
    expect(resolveWatermarkFontName('helvetica', false, false)).toBe('Helvetica')
    expect(resolveWatermarkFontName('helvetica', true, false)).toBe('Helvetica-Bold')
    expect(resolveWatermarkFontName('helvetica', false, true)).toBe('Helvetica-Oblique')
    expect(resolveWatermarkFontName('helvetica', true, true)).toBe('Helvetica-BoldOblique')

    expect(resolveWatermarkFontName('times', false, false)).toBe('Times-Roman')
    expect(resolveWatermarkFontName('times', true, false)).toBe('Times-Bold')
    expect(resolveWatermarkFontName('times', false, true)).toBe('Times-Italic')
    expect(resolveWatermarkFontName('times', true, true)).toBe('Times-BoldItalic')

    expect(resolveWatermarkFontName('courier', false, false)).toBe('Courier')
    expect(resolveWatermarkFontName('courier', true, false)).toBe('Courier-Bold')
    expect(resolveWatermarkFontName('courier', false, true)).toBe('Courier-Oblique')
    expect(resolveWatermarkFontName('courier', true, true)).toBe('Courier-BoldOblique')
  })

  it('normalizes #RGB and #RRGGBB hex colors and rejects malformed values', () => {
    expect(normalizeHexColor('#1e3a8a')).toBe('#1E3A8A')
    expect(normalizeHexColor(' #0f8 ')).toBe('#00FF88')
    expect(normalizeHexColor('#12345')).toBeNull()
    expect(normalizeHexColor('purple')).toBeNull()
    expect(normalizeHexColor('#GGGGGG')).toBeNull()
  })

  it('resolves preset names and custom hex colors for live preview', () => {
    const presets = { gray: '#808080', red: '#DC2626' }
    expect(resolvePreviewHex('red', presets)).toBe('#DC2626')
    expect(resolvePreviewHex('#1e3a8a', presets)).toBe('#1E3A8A')
    expect(resolvePreviewHex('#0f0', presets)).toBe('#00FF00')
    expect(resolvePreviewHex('invalid', presets)).toBe('#808080')
  })
})
