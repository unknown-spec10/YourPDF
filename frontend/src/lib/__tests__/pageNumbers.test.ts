import { describe, expect, it } from 'vitest'
import {
  PAGE_NUMBER_COLOR_OPTIONS,
  PAGE_NUMBER_FONT_OPTIONS,
  PAGE_NUMBER_FONT_SIZE_MAX,
  PAGE_NUMBER_FONT_SIZE_MIN,
  PAGE_NUMBER_FORMAT_MAX_LENGTH,
  PAGE_NUMBER_FORMAT_PRESETS,
  PAGE_NUMBER_MARGIN_MAX,
  PAGE_NUMBER_MARGIN_MIN,
  PAGE_NUMBER_MODE_OPTIONS,
  PAGE_NUMBER_POSITION_LABELS,
  PAGE_NUMBER_POSITION_OPTIONS,
  PAGE_NUMBER_SKIP_FIRST_MAX,
  PAGE_NUMBER_START_MAX,
  PAGE_NUMBER_START_MIN,
} from '@/lib/pageNumbers'

describe('pageNumbers domain module', () => {
  it('exports mode options and Title Case position options/labels', () => {
    expect(PAGE_NUMBER_MODE_OPTIONS).toEqual([
      { value: 'single', label: 'Single page' },
      { value: 'facing', label: 'Facing pages' },
    ])

    expect(PAGE_NUMBER_POSITION_OPTIONS).toEqual([
      { value: 'bottom-left', label: 'Footer Left' },
      { value: 'bottom-center', label: 'Footer Center' },
      { value: 'bottom-right', label: 'Footer Right' },
      { value: 'top-left', label: 'Header Left' },
      { value: 'top-center', label: 'Header Center' },
      { value: 'top-right', label: 'Header Right' },
    ])

    expect(PAGE_NUMBER_POSITION_LABELS['bottom-center']).toBe('Footer Center')
    expect(PAGE_NUMBER_POSITION_LABELS['top-left']).toBe('Header Left')
  })

  it('exports format presets, font options with CSS metadata, and color options with hex values', () => {
    expect(PAGE_NUMBER_FORMAT_PRESETS).toHaveLength(4)
    expect(PAGE_NUMBER_FORMAT_PRESETS.map((p) => p.value)).not.toContain('custom')

    expect(PAGE_NUMBER_FONT_OPTIONS).toHaveLength(6)
    for (const font of PAGE_NUMBER_FONT_OPTIONS) {
      expect(font.cssFamily.length).toBeGreaterThan(0)
      expect([400, 700]).toContain(font.cssWeight)
    }

    expect(PAGE_NUMBER_COLOR_OPTIONS).toHaveLength(5)
    for (const color of PAGE_NUMBER_COLOR_OPTIONS) {
      expect(color.hex).toMatch(/^#[0-9A-Fa-f]{6}$/)
    }
  })

  it('exports numeric validation bounds', () => {
    expect(PAGE_NUMBER_FONT_SIZE_MIN).toBe(6)
    expect(PAGE_NUMBER_FONT_SIZE_MAX).toBe(72)
    expect(PAGE_NUMBER_MARGIN_MIN).toBe(6)
    expect(PAGE_NUMBER_MARGIN_MAX).toBe(144)
    expect(PAGE_NUMBER_START_MIN).toBe(1)
    expect(PAGE_NUMBER_START_MAX).toBe(1_000_000)
    expect(PAGE_NUMBER_SKIP_FIRST_MAX).toBe(1_000_000)
    expect(PAGE_NUMBER_FORMAT_MAX_LENGTH).toBe(80)
  })
})
