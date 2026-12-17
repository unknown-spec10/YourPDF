import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getBlobForObjectUrl, getObjectUrlForBlob, useObjectUrl } from '../useObjectUrl'

describe('useObjectUrl', () => {
  let created: string[]
  let revoked: string[]
  let counter: number

  beforeEach(() => {
    created = []
    revoked = []
    counter = 0
    URL.createObjectURL = vi.fn(() => {
      const url = `blob:${counter++}`
      created.push(url)
      return url
    })
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns null without a blob and revokes the created URL on unmount', () => {
    const empty = renderHook(() => useObjectUrl(null))
    expect(empty.result.current).toBeNull()
    empty.unmount()
    expect(created).toEqual([])

    const blob = new Blob(['a'])
    const { result, unmount } = renderHook(() => useObjectUrl(blob))
    expect(result.current).toBe('blob:0')
    expect(created).toEqual(['blob:0'])
    expect(revoked).toEqual([])

    unmount()
    expect(revoked).toEqual(['blob:0'])
  })

  it('shares one ref-counted URL for the same Blob and revokes it when the last subscriber leaves', () => {
    const blob = new Blob(['shared'])
    const first = renderHook(() => useObjectUrl(blob))
    const second = renderHook(() => useObjectUrl(blob))

    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
    expect(first.result.current).toBe('blob:0')
    expect(second.result.current).toBe('blob:0')
    expect(getBlobForObjectUrl('blob:0')).toBe(blob)
    expect(getObjectUrlForBlob(blob)).toBe('blob:0')

    first.unmount()
    expect(revoked).toEqual([])
    expect(second.result.current).toBe('blob:0')

    second.unmount()
    expect(revoked).toEqual(['blob:0'])
    expect(getBlobForObjectUrl('blob:0')).toBeUndefined()
    expect(getObjectUrlForBlob(blob)).toBeUndefined()
  })

  it('revokes the previous URL and creates a new one when the blob changes', () => {
    const firstBlob = new Blob(['one'])
    const secondBlob = new Blob(['two'])
    const { result, rerender, unmount } = renderHook(({ file }) => useObjectUrl(file), {
      initialProps: { file: firstBlob as Blob | null },
    })
    expect(result.current).toBe('blob:0')

    rerender({ file: secondBlob })
    expect(result.current).toBe('blob:1')
    expect(revoked).toEqual(['blob:0'])
    expect(created).toEqual(['blob:0', 'blob:1'])
    expect(getBlobForObjectUrl('blob:0')).toBeUndefined()
    expect(getBlobForObjectUrl('blob:1')).toBe(secondBlob)

    unmount()
    expect(revoked).toEqual(['blob:0', 'blob:1'])
  })
})
