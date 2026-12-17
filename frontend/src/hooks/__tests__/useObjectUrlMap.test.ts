import { renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useObjectUrlMap } from '../useObjectUrlMap'

/**
 * Surviving keys keep their URL, departed keys are revoked, and unmount revokes the rest.
 * A leaked blob URL keeps the whole upload in memory, which is exactly what the shared
 * hook exists to prevent.
 */
describe('useObjectUrlMap', () => {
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

  const blob = (name: string) => new Blob([name])
  const keyOf = (item: { key: string }) => item.key

  it('creates one URL per item and reuses URLs for surviving keys', () => {
    const a = { key: 'a', blob: blob('a') }
    const b = { key: 'b', blob: blob('b') }
    const { result, rerender } = renderHook(({ items }) => useObjectUrlMap(items, keyOf), {
      initialProps: { items: [a, b] },
    })
    expect(result.current).toEqual({ a: 'blob:0', b: 'blob:1' })

    rerender({ items: [a] })
    expect(result.current).toEqual({ a: 'blob:0' })
    expect(revoked).toEqual(['blob:1'])
    expect(created).toEqual(['blob:0', 'blob:1'])
  })

  it('revokes everything on unmount', () => {
    const { unmount } = renderHook(() => useObjectUrlMap([{ key: 'x' }, { key: 'y' }], keyOf))
    unmount()
    expect(revoked.sort()).toEqual(['blob:0', 'blob:1'])
  })

  it('replaces the URL when a key receives a different Blob and revokes the old URL', () => {
    const first = new File(['first'], 'a.png', { type: 'image/png' })
    const second = new File(['second'], 'a.png', { type: 'image/png' })
    const byName = (item: File) => item.name
    const { result, rerender } = renderHook(({ items }) => useObjectUrlMap(items, byName), {
      initialProps: { items: [first] },
    })
    expect(result.current).toEqual({ 'a.png': 'blob:0' })

    rerender({ items: [second] })
    expect(result.current).toEqual({ 'a.png': 'blob:1' })
    expect(revoked).toEqual(['blob:0'])
    expect(created).toEqual(['blob:0', 'blob:1'])
  })

  it('does not loop on a freshly derived array with the same keys', () => {
    const a = { key: 'a' }
    const { result, rerender } = renderHook(({ items }) => useObjectUrlMap(items, keyOf), {
      initialProps: { items: [a] },
    })
    const first = result.current
    rerender({ items: [{ key: 'a' }] })
    // Same key set: the state object is not replaced and nothing is revoked.
    expect(result.current).toBe(first)
    expect(revoked).toEqual([])
  })
})
