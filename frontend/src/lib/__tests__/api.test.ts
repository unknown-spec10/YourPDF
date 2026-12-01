import { describe, expect, it } from 'vitest'

import { parseFilenameFromDisposition } from '@/lib/api'

describe('parseFilenameFromDisposition', () => {
  it('parses the plain ASCII form', () => {
    expect(parseFilenameFromDisposition('attachment; filename="merged_doc.pdf"')).toBe('merged_doc.pdf')
  })

  it('prefers filename* over the ASCII fallback in either order', () => {
    const header =
      "attachment; filename*=UTF-8''sp%C3%A9cial%20%26%20final.pdf; filename=\"sp_cial_&_final.pdf\""
    expect(parseFilenameFromDisposition(header)).toBe('spécial & final.pdf')

    const reversed =
      'attachment; filename="sp_cial_&_final.pdf"; ' +
      "filename*=UTF-8''sp%C3%A9cial%20%26%20final.pdf"
    expect(parseFilenameFromDisposition(reversed)).toBe('spécial & final.pdf')
  })

  it('ignores unrelated parameters and handles a missing header', () => {
    expect(parseFilenameFromDisposition('attachment; x-filename="wrong.pdf"')).toBeNull()
    expect(parseFilenameFromDisposition(null)).toBeNull()
  })
})
