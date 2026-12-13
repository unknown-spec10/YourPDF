export type CompressionPresetId = 'max_compression' | 'balanced' | 'max_quality'

export type PdfCompressionLevel = 'high' | 'medium' | 'low'

export type ImageCompressionQuality = 40 | 70 | 90

export interface CompressionPreset {
  id: CompressionPresetId
  label: string
  pdfSubtitle: string
  imageSubtitle: string
  pdfLevel: PdfCompressionLevel
  imageQuality: ImageCompressionQuality
  pdfFactor: number
  pdfReduction: string
  pdfDescription: string
  imageDescription: string
  workflowLabel: string
}

/**
 * Shared outcome-based compression presets ordered from strongest compression
 * (smallest file) to highest quality. Each surface maps these semantic presets
 * to its existing backend wire value at the frontend boundary.
 */
export const COMPRESSION_PRESETS: readonly CompressionPreset[] = [
  {
    id: 'max_compression',
    label: 'Max compression',
    pdfSubtitle: 'Smallest file',
    imageSubtitle: 'Smallest file',
    pdfLevel: 'high',
    imageQuality: 40,
    pdfFactor: 0.2,
    pdfReduction: '~80%',
    pdfDescription: 'Maximum file size reduction. Recommended for web and screens.',
    imageDescription:
      'Reduces file size aggressively. Ideal for email sharing or low-bandwidth pages.',
    workflowLabel: 'Max compression (Smallest file)',
  },
  {
    id: 'balanced',
    label: 'Balanced',
    pdfSubtitle: 'Recommended',
    imageSubtitle: 'Recommended',
    pdfLevel: 'medium',
    imageQuality: 70,
    pdfFactor: 0.4,
    pdfReduction: '~60%',
    pdfDescription: 'Balanced compression and quality. Recommended for e-books and general use.',
    imageDescription: 'Optimizes file size with virtually no visible loss. Recommended.',
    workflowLabel: 'Balanced (Recommended)',
  },
  {
    id: 'max_quality',
    label: 'Max quality',
    pdfSubtitle: 'Print quality',
    imageSubtitle: 'Best fidelity',
    pdfLevel: 'low',
    imageQuality: 90,
    pdfFactor: 0.8,
    pdfReduction: '~20%',
    pdfDescription: 'Minimal compression, highest print quality. Recommended for printing.',
    imageDescription: 'Minimal compression. Best for high-res photography or archives.',
    workflowLabel: 'Max quality (Print quality)',
  },
] as const

export const DEFAULT_COMPRESSION_PRESET: CompressionPresetId = 'balanced'

export function getCompressionPreset(id: CompressionPresetId): CompressionPreset {
  return COMPRESSION_PRESETS.find((preset) => preset.id === id) ?? COMPRESSION_PRESETS[1]
}
