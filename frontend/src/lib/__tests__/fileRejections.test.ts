import { describe, expect, it } from 'vitest'

import { formatAcceptedExtensions, formatFileRejectionNotice } from '../fileRejections'

describe('fileRejections', () => {
  it('returns null when there are no rejections', () => {
    expect(formatFileRejectionNotice([])).toBeNull()
  })

  it('formats singular and plural too-large, invalid-type, and other rejections', () => {
    const big = new File(['x'], 'huge.pdf', { type: 'application/pdf' })
    const png = new File(['x'], 'photo.png', { type: 'image/png' })
    const bad = new File(['x'], 'corrupt.bin', { type: 'application/octet-stream' })

    expect(
      formatFileRejectionNotice([{ file: big, reason: 'too-large' }], { maxSizeMb: 30 }),
    ).toBe('1 file not added (huge.pdf) — it exceeds the 30 MB limit.')

    expect(
      formatFileRejectionNotice(
        [
          { file: big, reason: 'too-large' },
          { file: new File(['x'], 'huge-2.pdf'), reason: 'too-large' },
        ],
        { maxSizeMb: 30 },
      ),
    ).toBe('2 files not added — they exceed the 30 MB limit.')

    expect(
      formatFileRejectionNotice([{ file: png, reason: 'invalid-type' }], {
        accept: { 'application/pdf': ['.pdf'] },
      }),
    ).toBe('1 file not added (photo.png) — only .PDF files are supported.')

    expect(
      formatFileRejectionNotice([
        { file: big, reason: 'too-large' },
        { file: png, reason: 'invalid-type' },
        { file: bad, reason: 'other' },
      ]),
    ).toBe(
      '1 file not added (huge.pdf) — it exceeds the 30 MB limit. ' +
        '1 file not added (photo.png) — only .PDF files are supported. ' +
        '1 file not added (corrupt.bin) — it could not be uploaded.',
    )
  })

  it('formats accepted extensions with uppercase labels', () => {
    expect(formatAcceptedExtensions({ 'image/png': ['.png'], 'image/jpeg': ['.jpg', '.jpeg'] })).toBe(
      '.PNG, .JPG, .JPEG',
    )
    expect(formatAcceptedExtensions()).toBe('.PDF')
  })
})
