import { describe, expect, it } from 'vitest'

import {
  buildEditedFileName,
  outputFileName,
  sanitizeFileStem,
  splitFileName,
} from '../filenames'

describe('outputFileName', () => {
  it('puts the operation before the input stem', () => {
    expect(outputFileName('merged', 'quarterly-report.pdf')).toBe(
      'merged_quarterly-report.pdf',
    )
    expect(outputFileName('compressed', 'scan.pdf')).toBe('compressed_scan.pdf')
    expect(outputFileName('converted', 'notes.md')).toBe('converted_notes.pdf')
  })

  it('keeps inner dots and drops any directory part', () => {
    expect(outputFileName('rotated', 'report.v2.final.pdf')).toBe(
      'rotated_report.v2.final.pdf',
    )
    expect(outputFileName('rotated', 'C:\\Users\\me\\report.pdf')).toBe(
      'rotated_report.pdf',
    )
  })

  it('uses an explicit extension for non-PDF outputs', () => {
    expect(outputFileName('images', 'photos.zip', '.zip')).toBe('images_photos.zip')
    expect(outputFileName('converted', 'photo.jpg', '.webp')).toBe(
      'converted_photo.webp',
    )
  })

  it('falls back to document and sanitizes header-breaking characters', () => {
    expect(outputFileName('workflow', null)).toBe('workflow_document.pdf')
    expect(outputFileName('protected', 'a"b\nc.pdf')).toBe('protected_a_b_c.pdf')
  })
})

describe('sanitizeFileStem / splitFileName / buildEditedFileName', () => {
  it('splits a filename into stem and extension', () => {
    expect(splitFileName('compressed_quarterly.report.pdf')).toEqual({
      stem: 'compressed_quarterly.report',
      extension: '.pdf',
    })
    expect(splitFileName('noext', 'fallback', '.png')).toEqual({
      stem: 'noext',
      extension: '.png',
    })
    expect(splitFileName(null, 'fallback', '.pdf')).toEqual({
      stem: 'fallback',
      extension: '.pdf',
    })
  })

  it('strips slashes, control characters, and leading dots while preserving extension', () => {
    expect(sanitizeFileStem('...hidden')).toBe('hidden')
    expect(sanitizeFileStem('../dir/sub\\file\u0007name')).toBe('_dir_sub_file_name')
    expect(buildEditedFileName('q4-board-deck-final', '.pdf', 'compressed_draft')).toBe(
      'q4-board-deck-final.pdf',
    )
    expect(buildEditedFileName('...  ', '.pdf', 'compressed_draft')).toBe('compressed_draft.pdf')
    expect(buildEditedFileName('deck.pdf', '.pdf', 'compressed_draft')).toBe('deck.pdf')
  })
})
