/**
 * Pure state helpers for the Organize PDF visual page board.
 *
 * Every mutation returns a new array without mutating the input so Undo history
 * snapshots stay immutable and predictable.
 */

export interface PageItem {
  id: string
  pageNum: number
}

export const INITIAL_VISIBLE_TILES = 24
export const TILE_BATCH_STEP = 24
export const MAX_UNDO_HISTORY = 50

export function seedPageItems(numPages: number, nextId: () => string): PageItem[] {
  if (numPages <= 0) return []
  return Array.from({ length: numPages }, (_, index) => ({
    id: nextId(),
    pageNum: index + 1,
  }))
}

export function serializePageOrder(items: readonly PageItem[]): string {
  return items.map((item) => item.pageNum).join(', ')
}

/**
 * Validates a comma-separated page order string before submission.
 * Returns null when valid (or empty — callers separately disable submit on empty sequences).
 */
export function validatePageOrderText(input: string, numPages: number | null): string | null {
  if (!input.trim()) return null

  for (const part of input.split(',')) {
    const token = part.trim()
    if (!token) continue
    if (!/^\d+$/.test(token)) {
      return `Invalid page number "${token}". Use comma-separated numbers like 2, 1, 4.`
    }
    const page = Number(token)
    if (page < 1) return 'Page numbers must start at 1.'
    if (numPages !== null && page > numPages) {
      return `Page ${page} is outside the document (1-${numPages}).`
    }
  }
  return null
}

/**
 * Parses a comma-separated page order string into PageItems and any validation error.
 */
export function parsePageOrderText(
  input: string,
  numPages: number | null,
  nextId: () => string,
): { items: PageItem[]; error: string | null } {
  const error = validatePageOrderText(input, numPages)
  if (error) {
    return { items: [], error }
  }
  if (!input.trim()) {
    return { items: [], error: null }
  }

  const items: PageItem[] = []
  for (const part of input.split(',')) {
    const token = part.trim()
    if (!token) continue
    const pageNum = Number(token)
    if (Number.isInteger(pageNum) && pageNum >= 1) {
      items.push({ id: nextId(), pageNum })
    }
  }

  return { items, error: null }
}

/**
 * Moves the item at `fromIndex` to `toIndex`, preserving relative order of other items.
 */
export function reorderPageItems(
  items: readonly PageItem[],
  fromIndex: number,
  toIndex: number,
): PageItem[] {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= items.length ||
    toIndex >= items.length
  ) {
    return [...items]
  }
  const next = [...items]
  const [moved] = next.splice(fromIndex, 1)
  next.splice(toIndex, 0, moved)
  return next
}

export function movePageItem(
  items: readonly PageItem[],
  index: number,
  delta: -1 | 1,
): PageItem[] {
  return reorderPageItems(items, index, index + delta)
}

export function duplicatePageItem(
  items: readonly PageItem[],
  index: number,
  nextId: () => string,
): PageItem[] {
  if (index < 0 || index >= items.length) return [...items]
  const source = items[index]
  const next = [...items]
  next.splice(index + 1, 0, { id: nextId(), pageNum: source.pageNum })
  return next
}

export function deletePageItem(items: readonly PageItem[], index: number): PageItem[] {
  if (index < 0 || index >= items.length) return [...items]
  return items.filter((_, i) => i !== index)
}

export function restoreOmittedPage(
  items: readonly PageItem[],
  pageNum: number,
  nextId: () => string,
): PageItem[] {
  return [...items, { id: nextId(), pageNum }]
}

export function reversePageItems(items: readonly PageItem[]): PageItem[] {
  return [...items].reverse()
}

/**
 * Returns source page numbers (1..numPages) that do not appear anywhere in `items`.
 */
export function getOmittedPages(
  items: readonly PageItem[],
  numPages: number | null,
): number[] {
  if (numPages === null || numPages <= 0) return []
  const active = new Set(items.map((item) => item.pageNum))
  const omitted: number[] = []
  for (let page = 1; page <= numPages; page += 1) {
    if (!active.has(page)) omitted.push(page)
  }
  return omitted
}

/**
 * Marks subsequent occurrences of a source page as duplicates (`true`), matching
 * the Copy badge / highlight semantics on the visual board.
 */
export function getDuplicateFlags(items: readonly PageItem[]): boolean[] {
  const seen = new Map<number, number>()
  return items.map((item) => {
    const count = (seen.get(item.pageNum) ?? 0) + 1
    seen.set(item.pageNum, count)
    return count > 1
  })
}

export function sequencesEqual(a: readonly PageItem[], b: readonly PageItem[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].pageNum !== b[i].pageNum) return false
  }
  return true
}
