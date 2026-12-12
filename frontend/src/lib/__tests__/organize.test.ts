import { describe, expect, it } from 'vitest'
import {
  deletePageItem,
  duplicatePageItem,
  getDuplicateFlags,
  getOmittedPages,
  movePageItem,
  parsePageOrderText,
  reorderPageItems,
  restoreOmittedPage,
  reversePageItems,
  seedPageItems,
  serializePageOrder,
  validatePageOrderText,
} from '../organize'

function makeIdFactory() {
  let id = 0
  return () => `tile-${++id}`
}

describe('organize board helpers', () => {
  it('seeds 1..N items and serializes to comma-separated page_order', () => {
    const items = seedPageItems(4, makeIdFactory())
    expect(items.map((item) => item.pageNum)).toEqual([1, 2, 3, 4])
    expect(serializePageOrder(items)).toBe('1, 2, 3, 4')
  })

  it('reorders items via drag-and-drop and move previous/next', () => {
    const initial = seedPageItems(4, makeIdFactory())
    const dragged = reorderPageItems(initial, 3, 0)
    expect(serializePageOrder(dragged)).toBe('4, 1, 2, 3')

    const movedNext = movePageItem(dragged, 0, 1)
    expect(serializePageOrder(movedNext)).toBe('1, 4, 2, 3')

    const movedPrev = movePageItem(movedNext, 2, -1)
    expect(serializePageOrder(movedPrev)).toBe('1, 2, 4, 3')

    // Out-of-bounds move is a no-op
    expect(serializePageOrder(movePageItem(movedPrev, 0, -1))).toBe('1, 2, 4, 3')
    expect(serializePageOrder(movePageItem(movedPrev, 3, 1))).toBe('1, 2, 4, 3')
  })

  it('duplicates items right after the source slot and flags subsequent copies', () => {
    const nextId = makeIdFactory()
    const initial = seedPageItems(3, nextId)
    const duplicated = duplicatePageItem(initial, 1, nextId)
    expect(serializePageOrder(duplicated)).toBe('1, 2, 2, 3')
    expect(getDuplicateFlags(duplicated)).toEqual([false, false, true, false])
    // Unique IDs for React keys
    expect(new Set(duplicated.map((item) => item.id)).size).toBe(4)
  })

  it('deletes items, computes omitted pages, and restores by appending', () => {
    const nextId = makeIdFactory()
    const initial = seedPageItems(5, nextId)
    const afterDelete = deletePageItem(initial, 3) // removes page 4
    expect(serializePageOrder(afterDelete)).toBe('1, 2, 3, 5')
    expect(getOmittedPages(afterDelete, 5)).toEqual([4])

    const restored = restoreOmittedPage(afterDelete, 4, nextId)
    expect(serializePageOrder(restored)).toBe('1, 2, 3, 5, 4')
    expect(getOmittedPages(restored, 5)).toEqual([])
  })

  it('reverses page items without mutating the original array', () => {
    const initial = seedPageItems(3, makeIdFactory())
    const reversed = reversePageItems(initial)
    expect(serializePageOrder(reversed)).toBe('3, 2, 1')
    expect(serializePageOrder(initial)).toBe('1, 2, 3')
  })

  it('validates and parses advanced page order strings', () => {
    expect(validatePageOrderText('', 5)).toBeNull()
    expect(validatePageOrderText('3, 1, 2, 2', 5)).toBeNull()
    expect(validatePageOrderText('1, abc, 2', 5)).toContain('Invalid page number "abc"')
    expect(validatePageOrderText('0, 1', 5)).toBe('Page numbers must start at 1.')
    expect(validatePageOrderText('1, 6', 5)).toBe('Page 6 is outside the document (1-5).')

    const parsed = parsePageOrderText('3, 1, 3', 5, makeIdFactory())
    expect(parsed.error).toBeNull()
    expect(serializePageOrder(parsed.items)).toBe('3, 1, 3')
  })
})
