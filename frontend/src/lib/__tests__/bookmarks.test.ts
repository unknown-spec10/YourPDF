import { describe, expect, it } from 'vitest'

import {
  MAX_BOOKMARKS,
  MAX_BOOKMARK_TITLE_LENGTH,
  addChildBookmark,
  addSiblingBookmark,
  canMoveBookmarkDown,
  canMoveBookmarkUp,
  deleteBookmarkSubtree,
  generatePerPageBookmarks,
  getBookmarkAncestorIds,
  getHiddenDescendantErrorCounts,
  indentBookmark,
  isHiddenByCollapse,
  moveBookmarkDown,
  moveBookmarkSubtree,
  moveBookmarkUp,
  normalizeBookmarkLevels,
  outdentBookmark,
  sanitizeBookmarkTitle,
  serializeBookmarksForApi,
  validateBookmarks,
  type BookmarkItem,
} from '@/lib/bookmarks'

const SAMPLE: BookmarkItem[] = [
  { id: '1', level: 1, title: 'Executive Summary', page: 1 },
  { id: '2', level: 1, title: 'Financial Results', page: 4 },
  { id: '3', level: 2, title: 'Q4 Revenue Breakdown', page: 5 },
  { id: '4', level: 2, title: 'Regional Performance', page: 9 },
  { id: '5', level: 1, title: 'Appendix', page: 14 },
]

describe('bookmarks tree utilities', () => {
  it('sanitizes control characters and whitespace', () => {
    expect(sanitizeBookmarkTitle('  Q4\x00\tRevenue\nBreakdown  ')).toBe('Q4 Revenue Breakdown')
  })

  it('normalizes invalid hierarchy jumps so first is level 1 and steps increase by at most 1', () => {
    const normalized = normalizeBookmarkLevels([
      { id: 'a', level: 3, title: 'Start', page: 1 },
      { id: 'b', level: 5, title: 'Jump', page: 2 },
      { id: 'c', level: 4, title: 'Child', page: 3 },
    ])
    expect(normalized.map((item) => item.level)).toEqual([1, 2, 3])
  })

  it('adds sibling after the selected item subtree and child inside parent subtree', () => {
    const { items: withSibling, insertedIndex } = addSiblingBookmark(SAMPLE, 1, {
      id: 'new-sib',
      title: 'Risk & Outlook',
      page: 12,
    })
    expect(insertedIndex).toBe(4)
    expect(withSibling[4]).toEqual({ id: 'new-sib', level: 1, title: 'Risk & Outlook', page: 12 })

    const { items: withChild, insertedIndex: childIdx } = addChildBookmark(SAMPLE, 1, {
      id: 'new-child',
      title: 'Margins',
      page: 10,
    })
    expect(childIdx).toBe(4)
    expect(withChild[4]).toEqual({ id: 'new-child', level: 2, title: 'Margins', page: 10 })
  })

  it('indents and outdents subtrees while respecting PyMuPDF level rules', () => {
    // Cannot indent index 0
    expect(indentBookmark(SAMPLE, 0).map((i) => i.level)).toEqual([1, 1, 2, 2, 1])

    // Indent "Financial Results" (index 1) shifts its whole subtree (indices 1, 2, 3)
    const indented = indentBookmark(SAMPLE, 1)
    expect(indented.map((i) => i.level)).toEqual([1, 2, 3, 3, 1])

    // Outdent it back
    const outdented = outdentBookmark(indented, 1)
    expect(outdented.map((i) => i.level)).toEqual([1, 1, 2, 2, 1])
  })

  it('moves sibling subtrees up and down with keyboard/button semantics while respecting boundaries', () => {
    expect(canMoveBookmarkUp(SAMPLE, 0)).toBe(false)
    expect(canMoveBookmarkUp(SAMPLE, 2)).toBe(false)
    expect(canMoveBookmarkUp(SAMPLE, 1)).toBe(true)
    expect(canMoveBookmarkDown(SAMPLE, 4)).toBe(false)
    expect(canMoveBookmarkDown(SAMPLE, 2)).toBe(true)

    // Moving "Financial Results" up swaps it and its children ahead of Executive Summary.
    const up = moveBookmarkUp(SAMPLE, 1)
    expect(up.map((item) => item.id)).toEqual(['2', '3', '4', '1', '5'])
    expect(up.map((item) => item.level)).toEqual([1, 2, 2, 1, 1])

    // Moving a nested child down swaps it with its next sibling only.
    const childDown = moveBookmarkDown(SAMPLE, 2)
    expect(childDown.map((item) => item.id)).toEqual(['1', '2', '4', '3', '5'])
    expect(childDown.map((item) => item.level)).toEqual([1, 1, 2, 2, 1])

    // Boundary no-ops return an equal copy.
    expect(moveBookmarkUp(SAMPLE, 0).map((item) => item.id)).toEqual(SAMPLE.map((item) => item.id))
    expect(moveBookmarkDown(SAMPLE, 4).map((item) => item.id)).toEqual(SAMPLE.map((item) => item.id))
  })

  it('deletes a parent along with all of its descendants', () => {
    const afterDelete = deleteBookmarkSubtree(SAMPLE, 1)
    expect(afterDelete.map((i) => i.id)).toEqual(['1', '5'])
  })

  it('moves subtrees before, inside, and after targets and ignores drops into own descendants', () => {
    // Move "Financial Results" subtree (1..3) after "Appendix" (index 4)
    const movedAfter = moveBookmarkSubtree(SAMPLE, 1, 4, 'after')
    expect(movedAfter.map((i) => i.id)).toEqual(['1', '5', '2', '3', '4'])
    expect(movedAfter.map((i) => i.level)).toEqual([1, 1, 1, 2, 2])

    // Move "Appendix" (index 4) inside "Executive Summary" (index 0)
    const movedInside = moveBookmarkSubtree(SAMPLE, 4, 0, 'inside')
    expect(movedInside.map((i) => i.id)).toEqual(['1', '5', '2', '3', '4'])
    expect(movedInside[1].level).toBe(2)

    // Dropping parent (index 1) onto itself, its own child (index 2), out-of-bounds, or no-op position returns the exact original reference
    expect(moveBookmarkSubtree(SAMPLE, 1, 1, 'after')).toBe(SAMPLE)
    expect(moveBookmarkSubtree(SAMPLE, 1, 2, 'inside')).toBe(SAMPLE)
    expect(moveBookmarkSubtree(SAMPLE, 1, 3, 'before')).toBe(SAMPLE)
    expect(moveBookmarkSubtree(SAMPLE, -1, 0, 'after')).toBe(SAMPLE)
    expect(moveBookmarkSubtree(SAMPLE, 0, 99, 'after')).toBe(SAMPLE)
    expect(moveBookmarkSubtree(SAMPLE, 1, 0, 'after')).toBe(SAMPLE)
    expect(moveBookmarkSubtree(SAMPLE, 4, 1, 'after')).toBe(SAMPLE)
  })

  it('tracks collapse visibility, ancestor chains, and hidden descendant error counts', () => {
    const collapsed = new Set(['2'])
    expect(isHiddenByCollapse(SAMPLE, 1, collapsed)).toBe(false)
    expect(isHiddenByCollapse(SAMPLE, 2, collapsed)).toBe(true)
    expect(isHiddenByCollapse(SAMPLE, 3, collapsed)).toBe(true)
    expect(isHiddenByCollapse(SAMPLE, 4, collapsed)).toBe(false)

    const nested: BookmarkItem[] = [
      { id: '1', level: 1, title: 'Part 1', page: 1 },
      { id: '2', level: 2, title: 'Chapter 1', page: 2 },
      { id: '3', level: 3, title: '   ', page: 99 },
      { id: '4', level: 2, title: '', page: 3 },
      { id: '5', level: 1, title: 'Part 2', page: 4 },
    ]
    expect(getBookmarkAncestorIds(nested, 0)).toEqual([])
    expect(getBookmarkAncestorIds(nested, 2)).toEqual(['2', '1'])

    const issues = validateBookmarks(nested, 10)
    // id '3' has 2 issues (empty title + out-of-range page), id '4' has 1 issue (empty title)
    const collapsedOuter = getHiddenDescendantErrorCounts(nested, new Set(['1']), issues)
    expect(collapsedOuter.get('1')).toBe(3)
    expect(collapsedOuter.has('5')).toBe(false)

    const collapsedInner = getHiddenDescendantErrorCounts(nested, new Set(['2']), issues)
    expect(collapsedInner.get('2')).toBe(2)
  })

  it('generates per-page bookmarks capped at MAX_BOOKMARKS', () => {
    let seq = 1
    const generated = generatePerPageBookmarks(4, () => `p-${seq++}`)
    expect(generated).toEqual([
      { id: 'p-1', level: 1, title: 'Page 1', page: 1 },
      { id: 'p-2', level: 1, title: 'Page 2', page: 2 },
      { id: 'p-3', level: 1, title: 'Page 3', page: 3 },
      { id: 'p-4', level: 1, title: 'Page 4', page: 4 },
    ])
  })

  it('validates empty titles, long titles, out-of-range pages, level jumps, and max count', () => {
    const issues = validateBookmarks(
      [
        { id: '1', level: 2, title: '   ', page: 1 },
        { id: '2', level: 4, title: 'A'.repeat(MAX_BOOKMARK_TITLE_LENGTH + 1), page: 99 },
      ],
      10,
    )
    expect(issues.some((i) => i.field === 'level' && i.id === '1')).toBe(true)
    expect(issues.some((i) => i.field === 'title' && i.id === '1')).toBe(true)
    expect(issues.some((i) => i.field === 'level' && i.id === '2')).toBe(true)
    expect(issues.some((i) => i.field === 'title' && i.id === '2')).toBe(true)
    expect(issues.some((i) => i.field === 'page' && i.id === '2')).toBe(true)

    const tooMany = Array.from({ length: MAX_BOOKMARKS + 1 }, (_, i) => ({
      id: `id-${i}`,
      level: 1,
      title: `Item ${i}`,
      page: 1,
    }))
    expect(validateBookmarks(tooMany, 10).some((i) => i.field === 'count')).toBe(true)
  })

  it('serializes sanitized bookmarks for the apply endpoint', () => {
    expect(
      serializeBookmarksForApi([
        { id: '1', level: 1, title: '  Intro\x00Page  ', page: 1 },
      ]),
    ).toEqual([{ level: 1, title: 'Intro Page', page: 1 }])
  })
})
