import { MAX_SOURCE_PAGES, MAX_SPLIT_RANGES, TARGET_KB_MAX, TARGET_KB_MIN } from '@/lib/limits'

export interface SplitRangeItem {
  id: string
  from: string
  to: string
}

export interface ValidatedRange {
  id: string
  from: number
  to: number
  pages: number[]
}

export interface FixedChunk {
  index: number
  from: number
  to: number
  pages: number[]
}

export interface WindowedGroupSlice<T extends { pages: number[] }> {
  group: T
  groupIndex: number
  visiblePages: number[]
  /** True when this window includes the first page of `group.pages`. */
  showsGroupStart: boolean
  /** True when this window includes the final page of `group.pages`. */
  showsGroupEnd: boolean
  /** True when the next visible slice in this window is the immediately following group. */
  hasNextVisibleAdjacent: boolean
}

export interface GroupedWindowResult<T extends { pages: number[] }> {
  groups: WindowedGroupSlice<T>[]
  totalItems: number
  totalWindows: number
  safeWindow: number
  /** 1-based ordinal offsets into the flattened group list (not document page numbers). */
  windowStart: number
  windowEnd: number
  /** Actual document page numbers at the edges of this window (0 when empty). */
  firstVisiblePage: number
  lastVisiblePage: number
}

export type SizeUnit = 'KB' | 'MB'

const ASCII_INT = /^[0-9]+$/

export function createRangeId(): string {
  return `range-${Math.random().toString(36).slice(2, 9)}`
}

/**
 * Compress a sorted (or unsorted) list of unique 1-based page numbers into a compact spec,
 * e.g. `[1, 2, 3, 5, 7, 8]` -> `"1-3, 5, 7-8"`.
 */
export function formatPagesToSpec(pages: Iterable<number>): string {
  const unique = Array.from(new Set(pages))
    .filter((p) => Number.isInteger(p) && p >= 1)
    .sort((a, b) => a - b)

  if (unique.length === 0) return ''

  const tokens: string[] = []
  let start = unique[0]
  let end = unique[0]

  for (let i = 1; i < unique.length; i += 1) {
    const current = unique[i]
    if (current === end + 1) {
      end = current
    } else {
      tokens.push(start === end ? String(start) : `${start}-${end}`)
      start = current
      end = current
    }
  }
  tokens.push(start === end ? String(start) : `${start}-${end}`)
  return tokens.join(', ')
}

/**
 * Split the range at `rangeIndex` immediately after `afterPage` (1-based).
 * E.g. range 1-8 split after page 4 becomes [1-4, 5-8].
 */
export function splitRangeAtPage(
  ranges: SplitRangeItem[],
  rangeIndex: number,
  afterPage: number,
): SplitRangeItem[] {
  const target = ranges[rangeIndex]
  if (!target) return ranges
  const start = Number(target.from)
  const end = Number(target.to)
  if (!Number.isInteger(start) || !Number.isInteger(end)) return ranges
  if (afterPage < start || afterPage >= end) return ranges
  if (ranges.length >= MAX_SPLIT_RANGES) return ranges

  const first: SplitRangeItem = { ...target, from: String(start), to: String(afterPage) }
  const second: SplitRangeItem = {
    id: createRangeId(),
    from: String(afterPage + 1),
    to: String(end),
  }
  return [...ranges.slice(0, rangeIndex), first, second, ...ranges.slice(rangeIndex + 1)]
}

/**
 * Merge two adjacent contiguous ranges at `leftIndex` and `leftIndex + 1`
 * when a scissor divider between them is clicked.
 */
export function mergeAdjacentRanges(
  ranges: SplitRangeItem[],
  leftIndex: number,
): SplitRangeItem[] {
  const left = ranges[leftIndex]
  const right = ranges[leftIndex + 1]
  if (!left || !right) return ranges
  const leftStart = Number(left.from)
  const leftEnd = Number(left.to)
  const rightStart = Number(right.from)
  const rightEnd = Number(right.to)
  if (
    !Number.isInteger(leftStart) ||
    !Number.isInteger(leftEnd) ||
    !Number.isInteger(rightStart) ||
    !Number.isInteger(rightEnd)
  ) {
    return ranges
  }
  if (leftEnd + 1 !== rightStart) return ranges

  const merged: SplitRangeItem = {
    id: left.id,
    from: String(leftStart),
    to: String(rightEnd),
  }
  return [...ranges.slice(0, leftIndex), merged, ...ranges.slice(leftIndex + 2)]
}

/**
 * Validate custom range cards against the document page count and backend budgets.
 */
export function validateCustomRanges(
  ranges: SplitRangeItem[],
  totalPages: number | null,
): { valid: boolean; error: string | null; parsed: ValidatedRange[]; totalOutputPages: number } {
  if (ranges.length === 0) {
    return { valid: false, error: 'Add at least one page range.', parsed: [], totalOutputPages: 0 }
  }
  if (ranges.length > MAX_SPLIT_RANGES) {
    return {
      valid: false,
      error: `At most ${MAX_SPLIT_RANGES} ranges are allowed per request.`,
      parsed: [],
      totalOutputPages: 0,
    }
  }

  const parsed: ValidatedRange[] = []
  let totalOutputPages = 0

  for (let i = 0; i < ranges.length; i += 1) {
    const item = ranges[i]
    const fromStr = item.from.trim()
    const toStr = item.to.trim()

    if (!ASCII_INT.test(fromStr)) {
      return {
        valid: false,
        error: `Range ${i + 1}: enter a valid start page.`,
        parsed: [],
        totalOutputPages: 0,
      }
    }
    const start = Number(fromStr)
    const end =
      toStr === '' && totalPages !== null
        ? totalPages
        : ASCII_INT.test(toStr)
          ? Number(toStr)
          : Number.NaN

    if (!Number.isInteger(end)) {
      return {
        valid: false,
        error: `Range ${i + 1}: enter a valid end page.`,
        parsed: [],
        totalOutputPages: 0,
      }
    }
    if (start < 1 || end < 1) {
      return {
        valid: false,
        error: `Range ${i + 1}: page numbers must be at least 1.`,
        parsed: [],
        totalOutputPages: 0,
      }
    }
    if (start > end) {
      return {
        valid: false,
        error: `Range ${i + 1}: start page (${start}) cannot exceed end page (${end}).`,
        parsed: [],
        totalOutputPages: 0,
      }
    }
    if (totalPages !== null && (start > totalPages || end > totalPages)) {
      return {
        valid: false,
        error: `Range ${i + 1}: pages ${start}–${end} are outside the document (1–${totalPages}).`,
        parsed: [],
        totalOutputPages: 0,
      }
    }

    const count = end - start + 1
    totalOutputPages += count
    if (totalOutputPages > MAX_SOURCE_PAGES) {
      return {
        valid: false,
        error: `Total output pages (${totalOutputPages}) exceeds the ${MAX_SOURCE_PAGES}-page limit per request.`,
        parsed: [],
        totalOutputPages,
      }
    }

    const pages: number[] = []
    for (let p = start; p <= end; p += 1) pages.push(p)
    parsed.push({ id: item.id, from: start, to: end, pages })
  }

  return { valid: true, error: null, parsed, totalOutputPages }
}

/**
 * Build fixed-interval chunks for preview and validation.
 */
export function buildFixedChunks(
  totalPages: number | null,
  intervalStr: string,
): { valid: boolean; error: string | null; interval: number; chunks: FixedChunk[] } {
  const trimmed = intervalStr.trim()
  if (!ASCII_INT.test(trimmed)) {
    return {
      valid: false,
      error: 'Enter a positive whole number of pages per file.',
      interval: 0,
      chunks: [],
    }
  }
  const interval = Number(trimmed)
  if (interval < 1) {
    return {
      valid: false,
      error: 'Fixed interval must be at least 1 page.',
      interval: 0,
      chunks: [],
    }
  }
  if (totalPages === null) {
    return { valid: true, error: null, interval, chunks: [] }
  }
  if (totalPages > MAX_SOURCE_PAGES) {
    return {
      valid: false,
      error: `Fixed-interval splitting supports up to ${MAX_SOURCE_PAGES} pages per request.`,
      interval,
      chunks: [],
    }
  }

  const chunks: FixedChunk[] = []
  let index = 1
  for (let start = 1; start <= totalPages; start += interval) {
    const end = Math.min(start + interval - 1, totalPages)
    const pages: number[] = []
    for (let p = start; p <= end; p += 1) pages.push(p)
    chunks.push({ index, from: start, to: end, pages })
    index += 1
  }
  return { valid: true, error: null, interval, chunks }
}

/**
 * Convert a user-entered size value + unit (KB or MB) to integer KB and validate against
 * TARGET_KB_MIN..TARGET_KB_MAX.
 */
export function parseMaxSizeKb(
  valueStr: string,
  unit: SizeUnit,
): { valid: boolean; error: string | null; kb: number | null } {
  const trimmed = valueStr.trim()
  if (!trimmed) {
    return {
      valid: false,
      error: `Enter a maximum size between ${TARGET_KB_MIN} KB and ${TARGET_KB_MAX / 1024} MB.`,
      kb: null,
    }
  }
  const numericPattern = unit === 'KB' ? /^[0-9]+$/ : /^[0-9]+(?:\.[0-9]+)?$/
  if (!numericPattern.test(trimmed)) {
    return {
      valid: false,
      error: unit === 'KB' ? 'Enter a whole number in KB.' : 'Enter a valid number in MB (e.g. 2 or 1.5).',
      kb: null,
    }
  }
  const raw = Number(trimmed)
  if (!Number.isFinite(raw) || raw <= 0) {
    return {
      valid: false,
      error: `Maximum size must be between ${TARGET_KB_MIN} KB and ${TARGET_KB_MAX / 1024} MB.`,
      kb: null,
    }
  }
  const kb = unit === 'MB' ? Math.round(raw * 1024) : raw
  if (kb < TARGET_KB_MIN || kb > TARGET_KB_MAX) {
    return {
      valid: false,
      error: `Maximum size must be between ${TARGET_KB_MIN} KB and ${TARGET_KB_MAX / 1024} MB (${TARGET_KB_MAX} KB).`,
      kb,
    }
  }
  return { valid: true, error: null, kb }
}

/**
 * Slice a list of page groups (e.g. custom ranges or fixed-interval chunks) into a bounded
 * `pageSize`-tile window indexed by `windowIndex`, clamping out-of-range window indices.
 */
export function sliceGroupedPagesWindow<T extends { pages: number[] }>(
  groups: readonly T[],
  windowIndex: number,
  pageSize: number,
): GroupedWindowResult<T> {
  const safePageSize = Math.max(1, Math.floor(pageSize))
  const totalItems = groups.reduce((sum, group) => sum + group.pages.length, 0)
  const totalWindows = Math.max(1, Math.ceil(totalItems / safePageSize))
  const safeWindow = Math.max(0, Math.min(windowIndex, totalWindows - 1))

  if (totalItems === 0) {
    return {
      groups: [],
      totalItems: 0,
      totalWindows: 1,
      safeWindow: 0,
      windowStart: 0,
      windowEnd: 0,
      firstVisiblePage: 0,
      lastVisiblePage: 0,
    }
  }

  const startOffset = safeWindow * safePageSize
  const endOffset = Math.min(totalItems, startOffset + safePageSize)
  const rawSlices: Omit<WindowedGroupSlice<T>, 'hasNextVisibleAdjacent'>[] = []

  let cursor = 0
  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    const group = groups[groupIndex]
    const groupStart = cursor
    const groupEnd = cursor + group.pages.length
    cursor = groupEnd

    const sliceStart = Math.max(0, startOffset - groupStart)
    const sliceEnd = Math.min(group.pages.length, endOffset - groupStart)
    if (sliceStart < sliceEnd) {
      rawSlices.push({
        group,
        groupIndex,
        visiblePages: group.pages.slice(sliceStart, sliceEnd),
        showsGroupStart: sliceStart === 0,
        showsGroupEnd: sliceEnd === group.pages.length,
      })
    }
  }

  const slices: WindowedGroupSlice<T>[] = rawSlices.map((slice, idx) => {
    const nextSlice = rawSlices[idx + 1]
    return {
      ...slice,
      hasNextVisibleAdjacent: Boolean(nextSlice && nextSlice.groupIndex === slice.groupIndex + 1),
    }
  })

  const firstSlice = slices[0]
  const lastSlice = slices[slices.length - 1]
  return {
    groups: slices,
    totalItems,
    totalWindows,
    safeWindow,
    windowStart: startOffset + 1,
    windowEnd: endOffset,
    firstVisiblePage: firstSlice?.visiblePages[0] ?? 0,
    lastVisiblePage: lastSlice?.visiblePages[lastSlice.visiblePages.length - 1] ?? 0,
  }
}
