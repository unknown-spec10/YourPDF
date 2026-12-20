export const MAX_BOOKMARKS = 2000
export const MAX_BOOKMARK_TITLE_LENGTH = 200
export const MAX_BOOKMARK_HISTORY = 50

export interface BookmarkItem {
  id: string
  level: number
  title: string
  page: number
}

export interface ApiBookmarkEntry {
  level: number
  title: string
  page: number
}

export interface BookmarkInspectResponse {
  num_pages: number
  has_signatures: boolean
  bookmarks: ApiBookmarkEntry[]
  detected_headings: ApiBookmarkEntry[]
}

export interface BookmarkValidationIssue {
  id: string | null
  field: 'title' | 'page' | 'level' | 'count'
  message: string
}

export type DropPosition = 'before' | 'inside' | 'after'

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]+/g

export function sanitizeBookmarkTitle(raw: string): string {
  return raw.replace(CONTROL_CHARS_RE, ' ').trim()
}

/**
 * Enforce PyMuPDF outline nesting rules: the first entry must be level 1, and each
 * subsequent entry may increase depth by at most 1 level.
 */
export function normalizeBookmarkLevels(items: BookmarkItem[]): BookmarkItem[] {
  let prevLevel = 0
  return items.map((item) => {
    let level = Math.max(1, Math.floor(item.level || 1))
    if (prevLevel === 0) {
      level = 1
    } else if (level > prevLevel + 1) {
      level = prevLevel + 1
    }
    prevLevel = level
    return level === item.level ? item : { ...item, level }
  })
}

/**
 * Return the exclusive end index of the subtree rooted at `index` (the item itself plus
 * all consecutive following items with strictly greater `level`).
 */
export function getSubtreeEndIndex(items: readonly BookmarkItem[], index: number): number {
  if (index < 0 || index >= items.length) return index
  const rootLevel = items[index].level
  let end = index + 1
  while (end < items.length && items[end].level > rootLevel) {
    end += 1
  }
  return end
}

export function hasBookmarkChildren(items: readonly BookmarkItem[], index: number): boolean {
  return index >= 0 && index + 1 < items.length && items[index + 1].level > items[index].level
}

export function isHiddenByCollapse(
  items: readonly BookmarkItem[],
  index: number,
  collapsedIds: ReadonlySet<string>,
): boolean {
  if (collapsedIds.size === 0 || index <= 0) return false
  let requiredLevel = items[index].level
  for (let i = index - 1; i >= 0; i -= 1) {
    if (items[i].level < requiredLevel) {
      if (collapsedIds.has(items[i].id)) {
        return true
      }
      requiredLevel = items[i].level
      if (requiredLevel <= 1) break
    }
  }
  return false
}

export function getBookmarkAncestorIds(
  items: readonly BookmarkItem[],
  index: number,
): string[] {
  if (index <= 0 || index >= items.length) return []
  const ancestors: string[] = []
  let requiredLevel = items[index].level
  for (let i = index - 1; i >= 0; i -= 1) {
    if (items[i].level < requiredLevel) {
      ancestors.push(items[i].id)
      requiredLevel = items[i].level
      if (requiredLevel <= 1) break
    }
  }
  return ancestors
}

export function getHiddenDescendantErrorCounts(
  items: readonly BookmarkItem[],
  collapsedIds: ReadonlySet<string>,
  issues: readonly BookmarkValidationIssue[],
): Map<string, number> {
  const counts = new Map<string, number>()
  if (collapsedIds.size === 0 || issues.length === 0) return counts

  const issueCountById = new Map<string, number>()
  for (const issue of issues) {
    if (!issue.id) continue
    issueCountById.set(issue.id, (issueCountById.get(issue.id) ?? 0) + 1)
  }
  if (issueCountById.size === 0) return counts

  const ownCounts = new Array<number>(items.length)
  for (let i = 0; i < items.length; i += 1) {
    ownCounts[i] = issueCountById.get(items[i].id) ?? 0
  }
  const subtreeCounts = [...ownCounts]
  const stack: number[] = []
  for (let i = 0; i < items.length; i += 1) {
    while (stack.length > 0 && items[stack[stack.length - 1]].level >= items[i].level) {
      const child = stack.pop() as number
      if (stack.length > 0) {
        subtreeCounts[stack[stack.length - 1]] += subtreeCounts[child]
      }
    }
    stack.push(i)
  }
  while (stack.length > 1) {
    const child = stack.pop() as number
    subtreeCounts[stack[stack.length - 1]] += subtreeCounts[child]
  }

  for (let i = 0; i < items.length; i += 1) {
    const parent = items[i]
    if (!collapsedIds.has(parent.id)) continue
    const hiddenCount = subtreeCounts[i] - ownCounts[i]
    if (hiddenCount > 0) {
      counts.set(parent.id, hiddenCount)
    }
  }

  return counts
}

export interface BookmarkRowMeta {
  visibleIndices: number[]
  hasChildren: boolean[]
  canIndent: boolean[]
  canOutdent: boolean[]
  canMoveUp: boolean[]
  canMoveDown: boolean[]
}

/**
 * Compute visibility and structural eligibility for all bookmark rows in O(N) time
 * using two passes with level stacks. Produces results identical to calling
 * `isHiddenByCollapse`, `hasBookmarkChildren`, `canIndentBookmark`, `canOutdentBookmark`,
 * `canMoveBookmarkUp`, and `canMoveBookmarkDown` for every index.
 */
export function computeBookmarkRowMeta(
  items: readonly BookmarkItem[],
  collapsedIds: ReadonlySet<string>,
): BookmarkRowMeta {
  const n = items.length
  const visibleIndices: number[] = []
  const hasChildren = new Array<boolean>(n)
  const canIndent = new Array<boolean>(n)
  const canOutdent = new Array<boolean>(n)
  const canMoveUp = new Array<boolean>(n)
  const canMoveDown = new Array<boolean>(n)

  const checkCollapse = collapsedIds.size > 0
  let collapsedLevel = Infinity
  const upStack: number[] = []

  for (let i = 0; i < n; i += 1) {
    const item = items[i]
    const level = item.level

    if (checkCollapse) {
      if (level <= collapsedLevel) {
        collapsedLevel = Infinity
      }
      if (level <= collapsedLevel) {
        visibleIndices.push(i)
        if (collapsedIds.has(item.id)) {
          collapsedLevel = level
        }
      }
    } else {
      visibleIndices.push(i)
    }

    hasChildren[i] = i + 1 < n && items[i + 1].level > level
    canIndent[i] = i > 0 && level <= items[i - 1].level
    canOutdent[i] = level > 1

    while (upStack.length > 0 && upStack[upStack.length - 1] > level) {
      upStack.pop()
    }
    if (upStack.length > 0 && upStack[upStack.length - 1] === level) {
      canMoveUp[i] = true
    } else {
      canMoveUp[i] = false
      upStack.push(level)
    }
  }

  const downStack: number[] = []
  for (let i = n - 1; i >= 0; i -= 1) {
    const level = items[i].level
    while (downStack.length > 0 && downStack[downStack.length - 1] > level) {
      downStack.pop()
    }
    if (downStack.length > 0 && downStack[downStack.length - 1] === level) {
      canMoveDown[i] = true
    } else {
      canMoveDown[i] = false
      downStack.push(level)
    }
  }

  return {
    visibleIndices,
    hasChildren,
    canIndent,
    canOutdent,
    canMoveUp,
    canMoveDown,
  }
}

export function canIndentBookmark(items: readonly BookmarkItem[], index: number): boolean {
  return index > 0 && index < items.length && items[index].level <= items[index - 1].level
}

export function canOutdentBookmark(items: readonly BookmarkItem[], index: number): boolean {
  return index >= 0 && index < items.length && items[index].level > 1
}

export function addSiblingBookmark(
  items: readonly BookmarkItem[],
  selectedIndex: number,
  newItem: Omit<BookmarkItem, 'level'>,
): { items: BookmarkItem[]; insertedIndex: number } {
  if (items.length === 0 || selectedIndex < 0 || selectedIndex >= items.length) {
    const next = [...items, { ...newItem, level: 1 }]
    return { items: next, insertedIndex: next.length - 1 }
  }
  const insertAt = getSubtreeEndIndex(items, selectedIndex)
  const level = items[selectedIndex].level
  const next = [
    ...items.slice(0, insertAt),
    { ...newItem, level },
    ...items.slice(insertAt),
  ]
  return { items: normalizeBookmarkLevels(next), insertedIndex: insertAt }
}

export function addChildBookmark(
  items: readonly BookmarkItem[],
  parentIndex: number,
  newItem: Omit<BookmarkItem, 'level'>,
): { items: BookmarkItem[]; insertedIndex: number } {
  if (parentIndex < 0 || parentIndex >= items.length) {
    return addSiblingBookmark(items, -1, newItem)
  }
  const insertAt = getSubtreeEndIndex(items, parentIndex)
  const level = items[parentIndex].level + 1
  const next = [
    ...items.slice(0, insertAt),
    { ...newItem, level },
    ...items.slice(insertAt),
  ]
  return { items: normalizeBookmarkLevels(next), insertedIndex: insertAt }
}

export function indentBookmark(items: readonly BookmarkItem[], index: number): BookmarkItem[] {
  if (!canIndentBookmark(items, index)) return [...items]
  const end = getSubtreeEndIndex(items, index)
  return items.map((item, i) => (i >= index && i < end ? { ...item, level: item.level + 1 } : item))
}

export function outdentBookmark(items: readonly BookmarkItem[], index: number): BookmarkItem[] {
  if (!canOutdentBookmark(items, index)) return [...items]
  const rootLevel = items[index].level
  const end = getSubtreeEndIndex(items, index)
  // Following siblings at the old rootLevel become children of this item unless we keep them valid;
  // shifting the subtree up by 1 level preserves all relative nesting cleanly.
  const next = items.map((item, i) => {
    if (i >= index && i < end) {
      return { ...item, level: Math.max(1, item.level - 1) }
    }
    return item
  })
  // If any immediate item after `end` was at `rootLevel`, it is now a valid child of `rootLevel - 1`.
  void rootLevel
  return normalizeBookmarkLevels(next)
}

export function canMoveBookmarkUp(items: readonly BookmarkItem[], index: number): boolean {
  if (index <= 0 || index >= items.length) return false
  const level = items[index].level
  for (let i = index - 1; i >= 0; i -= 1) {
    if (items[i].level === level) return true
    if (items[i].level < level) return false
  }
  return false
}

export function canMoveBookmarkDown(items: readonly BookmarkItem[], index: number): boolean {
  if (index < 0 || index >= items.length) return false
  const level = items[index].level
  const end = getSubtreeEndIndex(items, index)
  for (let i = end; i < items.length; i += 1) {
    if (items[i].level === level) return true
    if (items[i].level < level) return false
  }
  return false
}

export function moveBookmarkUp(items: readonly BookmarkItem[], index: number): BookmarkItem[] {
  if (!canMoveBookmarkUp(items, index)) return [...items]
  const level = items[index].level
  let siblingIndex = index - 1
  while (siblingIndex >= 0 && items[siblingIndex].level !== level) {
    siblingIndex -= 1
  }
  if (siblingIndex < 0) return [...items]
  return moveBookmarkSubtree(items, index, siblingIndex, 'before')
}

export function moveBookmarkDown(items: readonly BookmarkItem[], index: number): BookmarkItem[] {
  if (!canMoveBookmarkDown(items, index)) return [...items]
  const level = items[index].level
  const end = getSubtreeEndIndex(items, index)
  let siblingIndex = end
  while (siblingIndex < items.length && items[siblingIndex].level !== level) {
    siblingIndex += 1
  }
  if (siblingIndex >= items.length) return [...items]
  return moveBookmarkSubtree(items, index, siblingIndex, 'after')
}

export function deleteBookmarkSubtree(
  items: readonly BookmarkItem[],
  index: number,
): BookmarkItem[] {
  if (index < 0 || index >= items.length) return [...items]
  const end = getSubtreeEndIndex(items, index)
  const next = [...items.slice(0, index), ...items.slice(end)]
  return normalizeBookmarkLevels(next)
}

/**
 * Move the subtree rooted at `fromIndex` relative to `toIndex` ('before', 'inside', or 'after').
 * Dropping a bookmark onto itself or one of its own descendants is a safe no-op.
 */
export function moveBookmarkSubtree(
  items: readonly BookmarkItem[],
  fromIndex: number,
  toIndex: number,
  position: DropPosition,
): BookmarkItem[] {
  if (
    fromIndex < 0 ||
    fromIndex >= items.length ||
    toIndex < 0 ||
    toIndex >= items.length
  ) {
    return items as BookmarkItem[]
  }
  const fromEnd = getSubtreeEndIndex(items, fromIndex)
  if (toIndex >= fromIndex && toIndex < fromEnd) {
    return items as BookmarkItem[]
  }

  const targetId = items[toIndex].id
  const targetLevel = items[toIndex].level
  const movedSlice = items.slice(fromIndex, fromEnd)
  const movedRootLevel = movedSlice[0].level

  const remaining = [...items.slice(0, fromIndex), ...items.slice(fromEnd)]
  const newTargetIndex = remaining.findIndex((item) => item.id === targetId)
  if (newTargetIndex === -1) return items as BookmarkItem[]

  let insertAt: number
  let desiredRootLevel: number

  if (position === 'before') {
    insertAt = newTargetIndex
    desiredRootLevel = targetLevel
  } else if (position === 'inside') {
    insertAt = getSubtreeEndIndex(remaining, newTargetIndex)
    desiredRootLevel = targetLevel + 1
  } else {
    insertAt = getSubtreeEndIndex(remaining, newTargetIndex)
    desiredRootLevel = targetLevel
  }

  const levelDelta = desiredRootLevel - movedRootLevel
  const adjustedMoved = movedSlice.map((item) => ({
    ...item,
    level: Math.max(1, item.level + levelDelta),
  }))

  const combined = [
    ...remaining.slice(0, insertAt),
    ...adjustedMoved,
    ...remaining.slice(insertAt),
  ]
  const normalized = normalizeBookmarkLevels(combined)
  const isUnchanged =
    normalized.length === items.length &&
    normalized.every(
      (item, i) =>
        item.id === items[i].id &&
        item.level === items[i].level &&
        item.title === items[i].title &&
        item.page === items[i].page,
    )
  if (isUnchanged) {
    return items as BookmarkItem[]
  }
  return normalized
}

export function generatePerPageBookmarks(
  numPages: number,
  createId: () => string,
): BookmarkItem[] {
  const count = Math.max(0, Math.min(numPages, MAX_BOOKMARKS))
  const result: BookmarkItem[] = []
  for (let page = 1; page <= count; page += 1) {
    result.push({
      id: createId(),
      level: 1,
      title: `Page ${page}`,
      page,
    })
  }
  return result
}

export function validateBookmarkItem(
  item: BookmarkItem,
  index: number,
  prevLevel: number,
  numPages: number,
): BookmarkValidationIssue[] {
  const issues: BookmarkValidationIssue[] = []
  const label = `Bookmark #${index + 1}`

  if (index === 0 && item.level !== 1) {
    issues.push({
      id: item.id,
      field: 'level',
      message: 'The first bookmark must be at level 1.',
    })
  } else if (index > 0 && item.level > prevLevel + 1) {
    issues.push({
      id: item.id,
      field: 'level',
      message: `${label} jumps from level ${prevLevel} to level ${item.level}.`,
    })
  }

  const cleanedTitle = sanitizeBookmarkTitle(item.title)
  if (!cleanedTitle) {
    issues.push({
      id: item.id,
      field: 'title',
      message: `${label} needs a title.`,
    })
  } else if (cleanedTitle.length > MAX_BOOKMARK_TITLE_LENGTH) {
    issues.push({
      id: item.id,
      field: 'title',
      message: `${label} title must be ${MAX_BOOKMARK_TITLE_LENGTH} characters or fewer.`,
    })
  }

  if (!Number.isInteger(item.page) || item.page < 1 || (numPages > 0 && item.page > numPages)) {
    issues.push({
      id: item.id,
      field: 'page',
      message:
        numPages > 0
          ? `${label} page must be between 1 and ${numPages}.`
          : `${label} page must be 1 or greater.`,
    })
  }

  return issues
}

function validationIssueItemIndex(issue: BookmarkValidationIssue): number {
  if (issue.id === null) return -1
  if (issue.message === 'The first bookmark must be at level 1.') return 0
  const match = /^Bookmark #(\d+)/.exec(issue.message)
  return match ? Number(match[1]) - 1 : -1
}

export function updateValidationIssuesForItem(
  prevIssues: readonly BookmarkValidationIssue[],
  item: BookmarkItem,
  index: number,
  prevLevel: number,
  numPages: number,
): BookmarkValidationIssue[] {
  const nextItemIssues = validateBookmarkItem(item, index, prevLevel, numPages)
  if (prevIssues.length === 0 && nextItemIssues.length === 0) {
    return prevIssues as BookmarkValidationIssue[]
  }

  let firstExistingIndex = -1
  const existingForItem: BookmarkValidationIssue[] = []
  for (let i = 0; i < prevIssues.length; i += 1) {
    if (prevIssues[i].id === item.id) {
      if (firstExistingIndex === -1) firstExistingIndex = i
      existingForItem.push(prevIssues[i])
    }
  }

  if (
    existingForItem.length === nextItemIssues.length &&
    existingForItem.every(
      (issue, i) =>
        issue.field === nextItemIssues[i].field && issue.message === nextItemIssues[i].message,
    )
  ) {
    return prevIssues as BookmarkValidationIssue[]
  }

  const retained = prevIssues.filter((issue) => issue.id !== item.id)
  if (nextItemIssues.length === 0) return retained

  if (firstExistingIndex !== -1) {
    return [
      ...retained.slice(0, firstExistingIndex),
      ...nextItemIssues,
      ...retained.slice(firstExistingIndex),
    ]
  }

  let insertAt = retained.length
  for (let i = 0; i < retained.length; i += 1) {
    const sourceIndex = validationIssueItemIndex(retained[i])
    if (sourceIndex > index) {
      insertAt = i
      break
    }
  }
  return [...retained.slice(0, insertAt), ...nextItemIssues, ...retained.slice(insertAt)]
}

export function validateBookmarks(
  items: readonly BookmarkItem[],
  numPages: number,
): BookmarkValidationIssue[] {
  const issues: BookmarkValidationIssue[] = []
  if (items.length > MAX_BOOKMARKS) {
    issues.push({
      id: null,
      field: 'count',
      message: `At most ${MAX_BOOKMARKS.toLocaleString()} bookmarks are allowed per document.`,
    })
  }

  let prevLevel = 0
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    const itemIssues = validateBookmarkItem(item, i, prevLevel, numPages)
    for (let j = 0; j < itemIssues.length; j += 1) {
      issues.push(itemIssues[j])
    }
    prevLevel = item.level
  }

  return issues
}

export function serializeBookmarksForApi(items: readonly BookmarkItem[]): ApiBookmarkEntry[] {
  return items.map((item) => ({
    level: item.level,
    title: sanitizeBookmarkTitle(item.title),
    page: item.page,
  }))
}

export function areBookmarksEqual(
  a: readonly BookmarkItem[],
  b: readonly BookmarkItem[],
): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].level !== b[i].level || a[i].title !== b[i].title || a[i].page !== b[i].page) {
      return false
    }
  }
  return true
}

export function bookmarksSignature(items: readonly BookmarkItem[]): string {
  return JSON.stringify(
    items.map((item) => [item.level, item.title, item.page]),
  )
}
