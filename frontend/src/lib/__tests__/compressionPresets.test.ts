import { describe, expect, it } from 'vitest'

import {
  COMPRESSION_PRESETS,
  DEFAULT_COMPRESSION_PRESET,
  getCompressionPreset,
} from '../compressionPresets'

describe('compressionPresets', () => {
  it('orders presets from strongest compression to highest quality with consistent labels', () => {
    expect(COMPRESSION_PRESETS.map((preset) => preset.id)).toEqual([
      'max_compression',
      'balanced',
      'max_quality',
    ])
    expect(COMPRESSION_PRESETS.map((preset) => preset.label)).toEqual([
      'Max compression',
      'Balanced',
      'Max quality',
    ])
  })

  it('maps each semantic preset to each surface wire value', () => {
    expect(
      COMPRESSION_PRESETS.map((preset) => ({
        id: preset.id,
        pdfLevel: preset.pdfLevel,
        imageQuality: preset.imageQuality,
        workflowLabel: preset.workflowLabel,
      })),
    ).toEqual([
      {
        id: 'max_compression',
        pdfLevel: 'high',
        imageQuality: 40,
        workflowLabel: 'Max compression (Smallest file)',
      },
      {
        id: 'balanced',
        pdfLevel: 'medium',
        imageQuality: 70,
        workflowLabel: 'Balanced (Recommended)',
      },
      {
        id: 'max_quality',
        pdfLevel: 'low',
        imageQuality: 90,
        workflowLabel: 'Max quality (Print quality)',
      },
    ])
  })

  it('defaults to balanced', () => {
    expect(DEFAULT_COMPRESSION_PRESET).toBe('balanced')
    expect(getCompressionPreset(DEFAULT_COMPRESSION_PRESET).pdfLevel).toBe('medium')
    expect(getCompressionPreset(DEFAULT_COMPRESSION_PRESET).imageQuality).toBe(70)
  })
})
