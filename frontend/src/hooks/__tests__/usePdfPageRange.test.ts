import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { MAX_SOURCE_PAGES } from '@/lib/limits'

const mocks = vi.hoisted(() => ({
  usePdfPageCount: vi.fn(),
}))

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfPageCount: mocks.usePdfPageCount,
}))

import { usePdfPageRange } from '../usePdfPageRange'

const sampleFile = new File(['%PDF-1.4'], 'sample.pdf', { type: 'application/pdf' })

describe('usePdfPageRange', () => {
  beforeEach(() => {
    mocks.usePdfPageCount.mockReset()
    mocks.usePdfPageCount.mockReturnValue({
      pageCount: 10,
      loading: false,
      error: null,
      isEncrypted: false,
    })
  })

  it('passes fileUrl and file to usePdfPageCount and normalizes blank pages to "all"', () => {
    const { result } = renderHook(() =>
      usePdfPageRange({
        file: sampleFile,
        fileUrl: 'blob:sample',
        pages: '   ',
      }),
    )

    expect(mocks.usePdfPageCount).toHaveBeenCalledWith('blob:sample', sampleFile)
    expect(result.current.pageCount).toBe(10)
    expect(result.current.countingPages).toBe(false)
    expect(result.current.effectivePages).toBe('all')
    expect(result.current.parsedPages.valid).toBe(true)
    expect(result.current.pagesError).toBeNull()
  })

  it('respects allowOpenStart option', () => {
    const strict = renderHook(() =>
      usePdfPageRange({
        file: sampleFile,
        fileUrl: 'blob:sample',
        pages: '-3',
      }),
    )
    expect(strict.result.current.parsedPages.valid).toBe(false)
    expect(strict.result.current.pagesError).toMatch(/Could not parse/i)

    const openStart = renderHook(() =>
      usePdfPageRange({
        file: sampleFile,
        fileUrl: 'blob:sample',
        pages: '-3',
        allowOpenStart: true,
      }),
    )
    expect(openStart.result.current.parsedPages.valid).toBe(true)
    expect(openStart.result.current.parsedPages.pages).toEqual([1, 2, 3])
    expect(openStart.result.current.pagesError).toBeNull()
  })

  it('respects treatNullCountAsCounting option when pageCount is null', () => {
    mocks.usePdfPageCount.mockReturnValue({
      pageCount: null,
      loading: false,
      error: null,
      isEncrypted: false,
    })

    const defaultMode = renderHook(() =>
      usePdfPageRange({
        file: sampleFile,
        fileUrl: 'blob:sample',
        pages: '1-2',
      }),
    )
    expect(defaultMode.result.current.countingPages).toBe(false)

    const strictNullMode = renderHook(() =>
      usePdfPageRange({
        file: sampleFile,
        fileUrl: 'blob:sample',
        pages: '1-2',
        treatNullCountAsCounting: true,
      }),
    )
    expect(strictNullMode.result.current.countingPages).toBe(true)

    const noFile = renderHook(() =>
      usePdfPageRange({
        file: null,
        fileUrl: null,
        pages: 'all',
        treatNullCountAsCounting: true,
      }),
    )
    expect(noFile.result.current.countingPages).toBe(false)
  })

  it('settles treatNullCountAsCounting on page-count error or encryption and exposes those states', () => {
    mocks.usePdfPageCount.mockReturnValue({
      pageCount: null,
      loading: false,
      error: 'Could not open this PDF.',
      isEncrypted: false,
    })
    const errored = renderHook(() =>
      usePdfPageRange({
        file: sampleFile,
        fileUrl: 'blob:broken',
        pages: 'all',
        treatNullCountAsCounting: true,
      }),
    )
    expect(errored.result.current.countingPages).toBe(false)
    expect(errored.result.current.pageCountError).toBe('Could not open this PDF.')
    expect(errored.result.current.isEncrypted).toBe(false)

    mocks.usePdfPageCount.mockReturnValue({
      pageCount: null,
      loading: false,
      error: 'This PDF is password-protected.',
      isEncrypted: true,
    })
    const encrypted = renderHook(() =>
      usePdfPageRange({
        file: sampleFile,
        fileUrl: 'blob:locked',
        pages: 'all',
        treatNullCountAsCounting: true,
      }),
    )
    expect(encrypted.result.current.countingPages).toBe(false)
    expect(encrypted.result.current.isEncrypted).toBe(true)
  })

  it('formats budget errors for "all" vs explicit page selections', () => {
    mocks.usePdfPageCount.mockReturnValue({
      pageCount: MAX_SOURCE_PAGES + 50,
      loading: false,
      error: null,
      isEncrypted: false,
    })

    const allOver = renderHook(() =>
      usePdfPageRange({
        file: sampleFile,
        fileUrl: 'blob:large',
        pages: 'all',
      }),
    )
    expect(allOver.result.current.pagesError).toBe(
      `This PDF has ${MAX_SOURCE_PAGES + 50} pages. Pick a range of ${MAX_SOURCE_PAGES} or fewer.`,
    )

    const rangeOver = renderHook(() =>
      usePdfPageRange({
        file: sampleFile,
        fileUrl: 'blob:large',
        pages: `1-${MAX_SOURCE_PAGES + 5}`,
      }),
    )
    expect(rangeOver.result.current.pagesError).toBe(
      `Selected ${MAX_SOURCE_PAGES + 5} pages. Pick a range of ${MAX_SOURCE_PAGES} or fewer.`,
    )

    const customMax = renderHook(() =>
      usePdfPageRange({
        file: sampleFile,
        fileUrl: 'blob:large',
        pages: '1-20',
        maxPages: 10,
      }),
    )
    expect(customMax.result.current.pagesError).toBe(
      'Selected 20 pages. Pick a range of 10 or fewer.',
    )
  })
})
