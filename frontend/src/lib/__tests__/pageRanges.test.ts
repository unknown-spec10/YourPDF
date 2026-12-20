import { describe, expect, it } from 'vitest'

import { parsePageSpec } from '@/lib/pageRanges'

/**
 * Locks the grammar the merge planner and (later) split/organize rely on. Merge used to carry
 * two parsers of this spec; one produced the count, the other the expansion, so a tolerance
 * change in one could disagree with the other. They are now one function, and this table is the
 * contract.
 */
describe('parsePageSpec', () => {
  it('expands "all" against the known page count', () => {
    expect(parsePageSpec('all', 3)).toEqual({ pages: [1, 2, 3], count: 3, valid: true, error: null })
    expect(parsePageSpec('ALL', 2)).toEqual({ pages: [1, 2], count: 2, valid: true, error: null })
  })

  it('keeps written order and duplicates', () => {
    expect(parsePageSpec('3, 1, 1', 5)).toEqual({
      pages: [3, 1, 1],
      count: 3,
      valid: true,
      error: null,
    })
  })

  it('expands closed and open-ended ranges', () => {
    expect(parsePageSpec('2-4', 5).pages).toEqual([2, 3, 4])
    expect(parsePageSpec('3-', 5).pages).toEqual([3, 4, 5])
    expect(parsePageSpec('1-2, 4', 5).pages).toEqual([1, 2, 4])
  })

  it('takes an open start only where the endpoint does', () => {
    // `parse_page_selection` (split's pages tab, organize) rejects `-2`; merge, watermark and
    // page numbers accept it. The preview must match the request it will send.
    expect(parsePageSpec('-2', 5).valid).toBe(false)
    expect(parsePageSpec('-2', 5, { allowOpenStart: true }).pages).toEqual([1, 2])
  })

  it('reports "unknown" rather than "invalid" while the count loads', () => {
    const result = parsePageSpec('1-2', undefined)

    expect(result.valid).toBe(false)
    expect(result.error).toMatch(/Loading/)
  })

  it.each([
    ['', /not be empty/],
    ['0', />= 1/],
    ['9', /out of range/],
    ['4-2', /exceeds end/],
    ['1-9', /out of range/],
    ['1--2', /Could not parse range/],
    ['-', /Could not parse/],
    ['-2', /Could not parse/],
    ['abc', /Could not parse/],
    // Python-style integers are accepted by the backend's old bare int() but not by this
    // parser any more; keep both layers strict and in sync.
    ['+1', /Could not parse/],
    ['١', /Could not parse/],
    ['１', /Could not parse/],
    ['1_0', /Could not parse/],
    [', ', /No pages selected/],
  ])('rejects %j', (spec, message) => {
    const result = parsePageSpec(spec, 5)

    expect(result.valid).toBe(false)
    expect(result.pages).toEqual([])
    expect(result.count).toBe(0)
    expect(result.error).toMatch(message)
  })

  it('supports descending ranges only when allowDescending is true', () => {
    expect(parsePageSpec('10-1', 10)).toEqual({
      pages: [],
      count: 0,
      valid: false,
      error: "Start page exceeds end page in '10-1'.",
    })

    expect(parsePageSpec('10-1', 10, { allowDescending: true })).toEqual({
      pages: [10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
      count: 10,
      valid: true,
      error: null,
    })

    expect(parsePageSpec('5-3, 1, 2-3', 5, { allowDescending: true })).toEqual({
      pages: [5, 4, 3, 1, 2, 3],
      count: 6,
      valid: true,
      error: null,
    })

    const outOfRange = parsePageSpec('12-1', 10, { allowDescending: true })
    expect(outOfRange.valid).toBe(false)
    expect(outOfRange.error).toMatch(/out of range/)

    const openOutOfRange = parsePageSpec('9-', 5, { allowDescending: true })
    expect(openOutOfRange.valid).toBe(false)
    expect(openOutOfRange.error).toMatch(/out of range/)
  })

  it('validates syntax and counts explicit pages without expanding arrays when total is null', () => {
    expect(parsePageSpec('all', null)).toEqual({ pages: [], count: 0, valid: true, error: null })
    expect(parsePageSpec('10-', null)).toEqual({ pages: [], count: 0, valid: true, error: null })
    expect(parsePageSpec('1-3, 5, 10-', null)).toEqual({
      pages: [],
      count: 4,
      valid: true,
      error: null,
    })
    expect(parsePageSpec('1-60, 70-120', null)).toEqual({
      pages: [],
      count: 111,
      valid: true,
      error: null,
    })
    expect(parsePageSpec('1-999999999', null)).toEqual({
      pages: [],
      count: 999999999,
      valid: true,
      error: null,
    })
    expect(parsePageSpec('10-1', null, { allowDescending: true })).toEqual({
      pages: [],
      count: 10,
      valid: true,
      error: null,
    })

    expect(parsePageSpec('-3', null).valid).toBe(false)
    expect(parsePageSpec('-3', null, { allowOpenStart: true })).toEqual({
      pages: [],
      count: 3,
      valid: true,
      error: null,
    })

    expect(parsePageSpec('1--3', null).valid).toBe(false)
    expect(parsePageSpec('abc', null).valid).toBe(false)
    expect(parsePageSpec('5-2', null).valid).toBe(false)
    expect(parsePageSpec('0', null).valid).toBe(false)
    expect(parsePageSpec('0-', null).valid).toBe(false)
    expect(parsePageSpec(', ', null).valid).toBe(false)
    expect(parsePageSpec('', null).valid).toBe(false)
  })
})
