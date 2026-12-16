import { describe, expect, it } from 'vitest'

import {
  formatPdfDateForDisplay,
  isUnparseablePdfDate,
  localInputToPdfDate,
  parsePdfDateToDate,
  pdfDateToLocalInput,
} from '@/lib/pdfDate'

describe('pdfDate utilities', () => {
  it('parses full UTC and offset PDF D: timestamps and ISO 8601 strings', () => {
    const utc = parsePdfDateToDate('D:20261012091422Z')
    expect(utc).not.toBeNull()
    expect(utc?.toISOString()).toBe('2026-10-12T09:14:22.000Z')

    const withOffset = parsePdfDateToDate("D:20261014164005+05'30'")
    expect(withOffset).not.toBeNull()
    expect(withOffset?.toISOString()).toBe('2026-10-14T11:10:05.000Z')

    const iso = parsePdfDateToDate('2026-10-12T09:14:22Z')
    expect(iso?.toISOString()).toBe('2026-10-12T09:14:22.000Z')

    const negativePdfOffset = parsePdfDateToDate("D:20261014164005-05'30'")
    expect(negativePdfOffset?.toISOString()).toBe('2026-10-14T22:10:05.000Z')

    const negativeIsoOffset = parsePdfDateToDate('2026-10-14T16:40:05-05:30')
    expect(negativeIsoOffset?.toISOString()).toBe('2026-10-14T22:10:05.000Z')

    // ISO offsets carrying seconds are rejected rather than silently rounded.
    expect(parsePdfDateToDate('2026-10-14T16:40:05+05:30:30')).toBeNull()
    expect(isUnparseablePdfDate('2026-10-14T16:40:05+05:30:30')).toBe(true)
  })

  it('rejects empty, malformed, and out-of-range calendar dates', () => {
    expect(parsePdfDateToDate('')).toBeNull()
    expect(parsePdfDateToDate('   ')).toBeNull()
    expect(parsePdfDateToDate('D:20260230120000Z')).toBeNull()
    expect(parsePdfDateToDate('D:20261301000000Z')).toBeNull()
    expect(parsePdfDateToDate('October 2020 (legacy)')).toBeNull()

    expect(isUnparseablePdfDate('')).toBe(false)
    expect(isUnparseablePdfDate('D:20261012091422Z')).toBe(false)
    expect(isUnparseablePdfDate('October 2020 (legacy)')).toBe(true)
  })

  it('round-trips between datetime-local values and UTC D:YYYYMMDDHHmmSSZ strings', () => {
    const localInput = '2026-10-12T09:14'
    const pdfDate = localInputToPdfDate(localInput)
    expect(pdfDate).toMatch(/^D:\d{14}Z$/)
    expect(pdfDateToLocalInput(pdfDate)).toBe(localInput)
    expect(localInputToPdfDate('')).toBe('')
  })

  it('formats parseable dates cleanly and falls back to raw text for unparseable legacy dates', () => {
    const formatted = formatPdfDateForDisplay('D:20261012091422Z')
    expect(formatted).toContain('2026')
    expect(formatted).not.toContain('D:')

    expect(formatPdfDateForDisplay('Legacy 2020')).toBe('Legacy 2020')
    expect(formatPdfDateForDisplay('')).toBe('')
  })
})
