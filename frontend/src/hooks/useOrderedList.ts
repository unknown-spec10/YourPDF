'use client'

import { useCallback, useMemo, useRef, useState } from 'react'

interface OrderedEntry<T> {
  key: string
  item: T
}

export interface UseOrderedListResult<T> {
  entries: OrderedEntry<T>[]
  items: T[]
  append: (nextItems: readonly T[]) => OrderedEntry<T>[]
  move: (fromIndex: number, toIndex: number) => void
  moveUp: (index: number) => void
  moveDown: (index: number) => void
  sortBy: (compareFn: (a: T, b: T) => number) => void
  remove: (index: number) => void
  removeByKey: (key: string) => void
  replaceByKey: (key: string, nextItem: T) => void
  replace: (nextItems: readonly T[]) => OrderedEntry<T>[]
  reset: () => void
}

/**
 * Pure helper that swaps two items in an array without mutating the input.
 * Returns the original array reference when indices are equal or out of bounds.
 */
export function swapAt<T>(items: T[], fromIndex: number, toIndex: number): T[] {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= items.length ||
    toIndex >= items.length
  ) {
    return items
  }
  const copy = [...items]
  const temp = copy[fromIndex]
  copy[fromIndex] = copy[toIndex]
  copy[toIndex] = temp
  return copy
}

/**
 * Pure helper that moves an item from `fromIndex` to `toIndex` via splice without
 * mutating the input. Returns the original array reference when indices are equal
 * or out of bounds.
 */
export function moveAt<T>(items: T[], fromIndex: number, toIndex: number): T[] {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= items.length ||
    toIndex >= items.length
  ) {
    return items
  }
  const copy = [...items]
  const [moved] = copy.splice(fromIndex, 1)
  copy.splice(toIndex, 0, moved)
  return copy
}

/**
 * Manages an ordered list where each item is paired with a stable unique key on insertion.
 *
 * Stable keys survive reordering so React rows, document previews, and `useObjectUrlMap`
 * entries are not remounted or revoked when items move up or down.
 */
export function useOrderedList<T>(initialItems: readonly T[] = []): UseOrderedListResult<T> {
  const [entries, setEntries] = useState<OrderedEntry<T>[]>(() =>
    initialItems.map((item, index) => ({
      key: `item-${index}`,
      item,
    })),
  )
  const keyCounterRef = useRef(initialItems.length)

  const makeEntries = useCallback(
    (nextItems: readonly T[]): OrderedEntry<T>[] =>
      nextItems.map((item) => ({
        key: `item-${keyCounterRef.current++}`,
        item,
      })),
    [],
  )

  const append = useCallback(
    (nextItems: readonly T[]): OrderedEntry<T>[] => {
      if (nextItems.length === 0) return []
      const added = makeEntries(nextItems)
      setEntries((prev) => [...prev, ...added])
      return added
    },
    [makeEntries],
  )

  const move = useCallback((fromIndex: number, toIndex: number) => {
    setEntries((prev) => moveAt(prev, fromIndex, toIndex))
  }, [])

  const moveUp = useCallback((index: number) => {
    setEntries((prev) => swapAt(prev, index, index - 1))
  }, [])

  const moveDown = useCallback((index: number) => {
    setEntries((prev) => swapAt(prev, index, index + 1))
  }, [])

  const sortBy = useCallback((compareFn: (a: T, b: T) => number) => {
    setEntries((prev) => {
      if (prev.length < 2) return prev
      const next = [...prev].sort((a, b) => compareFn(a.item, b.item))
      const unchanged = next.every((entry, idx) => entry === prev[idx])
      return unchanged ? prev : next
    })
  }, [])

  const remove = useCallback((index: number) => {
    setEntries((prev) => {
      if (index < 0 || index >= prev.length) return prev
      return prev.filter((_, i) => i !== index)
    })
  }, [])

  const removeByKey = useCallback((key: string) => {
    setEntries((prev) => {
      if (!prev.some((entry) => entry.key === key)) return prev
      return prev.filter((entry) => entry.key !== key)
    })
  }, [])

  const replaceByKey = useCallback((key: string, nextItem: T) => {
    setEntries((prev) => {
      let changed = false
      const next = prev.map((entry) => {
        if (entry.key !== key || entry.item === nextItem) return entry
        changed = true
        return { key: entry.key, item: nextItem }
      })
      return changed ? next : prev
    })
  }, [])

  const replace = useCallback(
    (nextItems: readonly T[]): OrderedEntry<T>[] => {
      const nextEntries = makeEntries(nextItems)
      setEntries(nextEntries)
      return nextEntries
    },
    [makeEntries],
  )

  const reset = useCallback(() => {
    setEntries((prev) => (prev.length === 0 ? prev : []))
  }, [])

  const items = useMemo(() => entries.map((entry) => entry.item), [entries])

  return {
    entries,
    items,
    append,
    move,
    moveUp,
    moveDown,
    sortBy,
    remove,
    removeByKey,
    replaceByKey,
    replace,
    reset,
  }
}
