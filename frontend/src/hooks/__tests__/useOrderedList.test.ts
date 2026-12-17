import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { moveAt, swapAt, useOrderedList } from '../useOrderedList'

describe('swapAt', () => {
  it('swaps two valid indices without mutating the input array', () => {
    const input = ['a', 'b', 'c']
    const result = swapAt(input, 0, 1)

    expect(result).toEqual(['b', 'a', 'c'])
    expect(input).toEqual(['a', 'b', 'c'])
    expect(result).not.toBe(input)
  })

  it('returns the same reference for identical or out-of-bounds indices', () => {
    const input = ['a', 'b']

    expect(swapAt(input, 1, 1)).toBe(input)
    expect(swapAt(input, -1, 0)).toBe(input)
    expect(swapAt(input, 0, 2)).toBe(input)
    expect(swapAt(input, 2, 1)).toBe(input)
  })
})

describe('moveAt', () => {
  it('moves an item via splice without mutating the input array', () => {
    const input = ['a', 'b', 'c', 'd']

    expect(moveAt(input, 3, 1)).toEqual(['a', 'd', 'b', 'c'])
    expect(moveAt(input, 0, 2)).toEqual(['b', 'c', 'a', 'd'])
    expect(input).toEqual(['a', 'b', 'c', 'd'])
  })

  it('returns the same reference for identical or out-of-bounds indices', () => {
    const input = ['a', 'b', 'c']

    expect(moveAt(input, 1, 1)).toBe(input)
    expect(moveAt(input, -1, 0)).toBe(input)
    expect(moveAt(input, 0, 3)).toBe(input)
    expect(moveAt(input, 3, 0)).toBe(input)
  })
})

describe('useOrderedList', () => {
  it('assigns stable unique keys on append and preserves them across reorders', () => {
    const { result } = renderHook(() => useOrderedList<string>())

    let appendedKeys: string[] = []
    act(() => {
      const added = result.current.append(['alpha', 'beta', 'gamma'])
      appendedKeys = added.map((entry) => entry.key)
    })

    expect(result.current.items).toEqual(['alpha', 'beta', 'gamma'])
    expect(new Set(appendedKeys).size).toBe(3)
    expect(result.current.entries.map((entry) => entry.key)).toEqual(appendedKeys)

    act(() => {
      result.current.moveDown(0)
    })
    expect(result.current.items).toEqual(['beta', 'alpha', 'gamma'])
    expect(result.current.entries.map((entry) => entry.key)).toEqual([
      appendedKeys[1],
      appendedKeys[0],
      appendedKeys[2],
    ])

    act(() => {
      result.current.moveUp(2)
    })
    expect(result.current.items).toEqual(['beta', 'gamma', 'alpha'])
    expect(result.current.entries.map((entry) => entry.key)).toEqual([
      appendedKeys[1],
      appendedKeys[2],
      appendedKeys[0],
    ])
  })

  it('treats boundary moves and empty appends as no-ops', () => {
    const { result } = renderHook(() => useOrderedList(['first', 'second']))
    const initialEntries = result.current.entries

    act(() => {
      result.current.moveUp(0)
      result.current.moveDown(1)
      const added = result.current.append([])
      expect(added).toEqual([])
    })

    expect(result.current.entries).toBe(initialEntries)
    expect(result.current.items).toEqual(['first', 'second'])
  })

  it('supports remove, removeByKey, replace, and reset with fresh unique keys', () => {
    const { result } = renderHook(() => useOrderedList(['one', 'two', 'three']))
    const [firstKey, , thirdKey] = result.current.entries.map((entry) => entry.key)

    act(() => {
      result.current.remove(1)
    })
    expect(result.current.items).toEqual(['one', 'three'])
    expect(result.current.entries.map((entry) => entry.key)).toEqual([firstKey, thirdKey])

    act(() => {
      result.current.removeByKey(firstKey)
    })
    expect(result.current.items).toEqual(['three'])
    expect(result.current.entries.map((entry) => entry.key)).toEqual([thirdKey])

    let replacedKeys: string[] = []
    act(() => {
      const next = result.current.replace(['x', 'y'])
      replacedKeys = next.map((entry) => entry.key)
    })
    expect(result.current.items).toEqual(['x', 'y'])
    expect(replacedKeys[0]).not.toBe(firstKey)
    expect(replacedKeys[0]).not.toBe(thirdKey)

    act(() => {
      result.current.reset()
    })
    expect(result.current.entries).toEqual([])
    expect(result.current.items).toEqual([])

    let postResetKey = ''
    act(() => {
      const [added] = result.current.append(['fresh'])
      postResetKey = added.key
    })
    expect(replacedKeys).not.toContain(postResetKey)
    expect(postResetKey).not.toBe(firstKey)
  })

  it('replaces an item by key in place, preserving its key and order', () => {
    const { result } = renderHook(() => useOrderedList(['one', 'two', 'three']))
    const keys = result.current.entries.map((entry) => entry.key)

    act(() => {
      result.current.replaceByKey(keys[1], 'TWO')
    })
    expect(result.current.items).toEqual(['one', 'TWO', 'three'])
    expect(result.current.entries.map((entry) => entry.key)).toEqual(keys)

    const entries = result.current.entries
    act(() => {
      result.current.replaceByKey('missing-key', 'nope')
      result.current.replaceByKey(keys[0], 'one')
    })
    expect(result.current.entries).toBe(entries)
  })

  it('supports move and stable sortBy while preserving entry keys', () => {
    const { result } = renderHook(() =>
      useOrderedList([
        { name: 'charlie', group: 1 },
        { name: 'alpha', group: 2 },
        { name: 'bravo', group: 1 },
        { name: 'delta', group: 2 },
      ]),
    )
    const initialKeys = result.current.entries.map((entry) => entry.key)

    // move last item (delta) to index 1
    act(() => {
      result.current.move(3, 1)
    })
    expect(result.current.items.map((item) => item.name)).toEqual([
      'charlie',
      'delta',
      'alpha',
      'bravo',
    ])
    expect(result.current.entries.map((entry) => entry.key)).toEqual([
      initialKeys[0],
      initialKeys[3],
      initialKeys[1],
      initialKeys[2],
    ])

    // stable sortBy group preserves relative order within equal groups (charlie before bravo, delta before alpha)
    act(() => {
      result.current.sortBy((a, b) => a.group - b.group)
    })
    expect(result.current.items.map((item) => item.name)).toEqual([
      'charlie',
      'bravo',
      'delta',
      'alpha',
    ])
    expect(result.current.entries.map((entry) => entry.key)).toEqual([
      initialKeys[0],
      initialKeys[2],
      initialKeys[3],
      initialKeys[1],
    ])

    // sorting an already-sorted list keeps the same entries reference
    const sortedEntries = result.current.entries
    act(() => {
      result.current.sortBy((a, b) => a.group - b.group)
    })
    expect(result.current.entries).toBe(sortedEntries)
  })
})
