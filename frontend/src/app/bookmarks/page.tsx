'use client'

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent, UIEvent } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Bookmark,
  BookmarkPlus,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CornerDownRight,
  GripVertical,
  Indent,
  Loader2,
  Outdent,
  Plus,
  Redo2,
  Sparkles,
  Trash2,
  Undo2,
  ZoomIn,
} from 'lucide-react'
import PdfPagePreview from '@/components/pdf/PdfPagePreview'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import ToolShell from '@/components/tool/ToolShell'
import ZoomDialog from '@/components/tool/ZoomDialog'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import {
  MAX_BOOKMARKS,
  MAX_BOOKMARK_HISTORY,
  MAX_BOOKMARK_TITLE_LENGTH,
  addChildBookmark,
  addSiblingBookmark,
  areBookmarksEqual,
  canMoveBookmarkDown,
  canMoveBookmarkUp,
  computeBookmarkRowMeta,
  deleteBookmarkSubtree,
  generatePerPageBookmarks,
  indentBookmark,
  moveBookmarkDown,
  moveBookmarkSubtree,
  moveBookmarkUp,
  normalizeBookmarkLevels,
  outdentBookmark,
  serializeBookmarksForApi,
  updateValidationIssuesForItem,
  validateBookmarks,
  type BookmarkInspectResponse,
  type BookmarkItem,
  type BookmarkValidationIssue,
  type DropPosition,
} from '@/lib/bookmarks'
import { networkErrorMessage, parseJobError } from '@/lib/job-errors'

interface EditorState {
  past: BookmarkItem[][]
  present: BookmarkItem[]
  future: BookmarkItem[][]
  validationIssues: BookmarkValidationIssue[]
}

const INITIAL_EDITOR_STATE: EditorState = {
  past: [],
  present: [],
  future: [],
  validationIssues: [],
}

const BOOKMARK_ROW_HEIGHT = 40
const BOOKMARK_ROW_ERROR_EXTRA_HEIGHT = 20
const BOOKMARK_OVERSCAN = 6
const INITIAL_UNMEASURED_ROWS = 24

interface BookmarkApplyArgs {
  file: File
  bookmarks: string
}

const bookmarkApplySubmitter = ({ file, bookmarks }: BookmarkApplyArgs) =>
  submitJob('/api/v1/bookmarks/apply', buildSingleFileFormData(file, { bookmarks }))

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.closest('dialog[open]')) return true
  if (target.isContentEditable || target.closest('[contenteditable="true"]')) return true
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

function findFirstVisibleRow(offsets: readonly number[], scrollTop: number): number {
  const count = offsets.length - 1
  if (count <= 0 || scrollTop <= 0) return 0
  let low = 0
  let high = count - 1
  while (low < high) {
    const mid = (low + high) >>> 1
    if (offsets[mid + 1] <= scrollTop) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  return low
}

function findEndVisibleRowExclusive(offsets: readonly number[], scrollBottom: number): number {
  const count = offsets.length - 1
  if (count <= 0) return 0
  if (scrollBottom >= offsets[count]) return count
  let low = 0
  let high = count
  while (low < high) {
    const mid = (low + high) >>> 1
    if (offsets[mid] < scrollBottom) {
      low = mid + 1
    } else {
      high = mid
    }
  }
  return low
}

interface BookmarkRowProps {
  item: BookmarkItem
  index: number
  numPages: number
  isSelected: boolean
  isCollapsed: boolean
  hasChildren: boolean
  canIndent: boolean
  canOutdent: boolean
  canMoveUp: boolean
  canMoveDown: boolean
  isDragging: boolean
  dropPosition: DropPosition | null
  errorMessage: string | null
  onSelect: (id: string, page: number) => void
  onToggleCollapse: (id: string) => void
  onUpdateTitle: (id: string, title: string) => void
  onUpdatePage: (id: string, rawValue: string) => void
  onMoveUp: (index: number) => void
  onMoveDown: (index: number) => void
  onOutdent: (index: number) => void
  onIndent: (index: number) => void
  onAddChild: (index: number) => void
  onDelete: (index: number) => void
  onDragStart: (event: DragEvent<HTMLDivElement>, index: number) => void
  onDragOver: (event: DragEvent<HTMLDivElement>, index: number) => void
  onDrop: (event: DragEvent<HTMLDivElement>, index: number) => void
  onDragEnd: () => void
  onRegisterTitleInput: (id: string, el: HTMLInputElement | null) => void
}

const BookmarkRow = memo(function BookmarkRow({
  item,
  index,
  numPages,
  isSelected,
  isCollapsed,
  hasChildren,
  canIndent,
  canOutdent,
  canMoveUp,
  canMoveDown,
  isDragging,
  dropPosition,
  errorMessage,
  onSelect,
  onToggleCollapse,
  onUpdateTitle,
  onUpdatePage,
  onMoveUp,
  onMoveDown,
  onOutdent,
  onIndent,
  onAddChild,
  onDelete,
  onDragStart,
  onDragOver,
  onDrop,
  onDragEnd,
  onRegisterTitleInput,
}: BookmarkRowProps) {
  const hasRowError = errorMessage !== null
  const dropBefore = dropPosition === 'before'
  const dropAfter = dropPosition === 'after'
  const dropInside = dropPosition === 'inside'

  const handleTitleInputRef = useCallback(
    (el: HTMLInputElement | null) => {
      onRegisterTitleInput(item.id, el)
    },
    [item.id, onRegisterTitleInput],
  )

  return (
    <div className="relative">
      {dropBefore && (
        <div className="pointer-events-none absolute -top-0.5 left-2 right-2 z-10 h-0.5 rounded-full bg-accent" />
      )}
      <div
        draggable
        onDragStart={(e) => onDragStart(e, index)}
        onDragOver={(e) => onDragOver(e, index)}
        onDrop={(e) => onDrop(e, index)}
        onDragEnd={onDragEnd}
        onClick={() => onSelect(item.id, item.page)}
        onKeyDown={(e) => {
          if (!e.altKey) return
          if (e.key === 'ArrowUp') {
            e.preventDefault()
            onMoveUp(index)
          } else if (e.key === 'ArrowDown') {
            e.preventDefault()
            onMoveDown(index)
          }
        }}
        data-testid="bookmark-row"
        data-level={item.level}
        data-selected={isSelected ? 'true' : 'false'}
        style={{ paddingLeft: `${8 + (item.level - 1) * 20}px` }}
        className={`group flex items-center gap-1.5 rounded-lg border pr-2 py-1.5 transition-colors cursor-pointer ${
          isDragging ? 'opacity-50' : ''
        } ${
          dropInside
            ? 'border-accent bg-accent-subtle'
            : hasRowError
              ? 'border-danger/70 bg-danger-subtle/50'
              : isSelected
                ? 'border-accent bg-surface-2'
                : 'border-transparent hover:bg-surface-2/60'
        }`}
      >
        <span
          aria-hidden="true"
          title="Drag to reorder or nest"
          className={`shrink-0 cursor-grab transition-opacity ${
            isSelected
              ? 'text-accent-text opacity-100'
              : 'text-muted opacity-50 group-hover:opacity-100'
          }`}
        >
          <GripVertical className="h-3.5 w-3.5" />
        </span>

        {hasChildren ? (
          <button
            type="button"
            aria-label={isCollapsed ? 'Expand section' : 'Collapse section'}
            onClick={(e) => {
              e.stopPropagation()
              onToggleCollapse(item.id)
            }}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted hover:bg-background/60 hover:text-foreground cursor-pointer"
          >
            {isCollapsed ? (
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </button>
        ) : (
          <span className="h-5 w-5 shrink-0" aria-hidden="true" />
        )}

        <input
          ref={handleTitleInputRef}
          type="text"
          value={item.title}
          maxLength={MAX_BOOKMARK_TITLE_LENGTH}
          aria-label={`Bookmark title ${index + 1}`}
          placeholder="Bookmark title"
          onFocus={() => onSelect(item.id, item.page)}
          onChange={(e) => onUpdateTitle(item.id, e.target.value)}
          onClick={(e) => e.stopPropagation()}
          className={`min-w-0 flex-1 bg-transparent text-xs sm:text-[13px] text-foreground placeholder:text-muted focus:outline-none ${
            isSelected || hasChildren ? 'font-medium' : 'font-normal'
          }`}
        />

        <div
          className={`flex items-center gap-0.5 shrink-0 transition-opacity ${
            isSelected
              ? 'opacity-100'
              : 'opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100'
          }`}
        >
          <button
            type="button"
            aria-label={`Move bookmark ${index + 1} up`}
            title="Move up (Alt+ArrowUp)"
            disabled={!canMoveUp}
            onClick={(e) => {
              e.stopPropagation()
              onMoveUp(index)
            }}
            className="rounded p-1 text-muted hover:bg-background/70 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-30 cursor-pointer"
          >
            <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={`Move bookmark ${index + 1} down`}
            title="Move down (Alt+ArrowDown)"
            disabled={!canMoveDown}
            onClick={(e) => {
              e.stopPropagation()
              onMoveDown(index)
            }}
            className="rounded p-1 text-muted hover:bg-background/70 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-30 cursor-pointer"
          >
            <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          {canOutdent && (
            <button
              type="button"
              aria-label="Outdent bookmark"
              title="Outdent"
              onClick={(e) => {
                e.stopPropagation()
                onOutdent(index)
              }}
              className="rounded p-1 text-muted hover:bg-background/70 hover:text-foreground cursor-pointer"
            >
              <Outdent className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
          {canIndent && (
            <button
              type="button"
              aria-label="Indent bookmark"
              title="Indent"
              onClick={(e) => {
                e.stopPropagation()
                onIndent(index)
              }}
              className="rounded p-1 text-muted hover:bg-background/70 hover:text-foreground cursor-pointer"
            >
              <Indent className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            aria-label="Add child bookmark"
            title="Add child"
            onClick={(e) => {
              e.stopPropagation()
              onAddChild(index)
            }}
            className="rounded p-1 text-muted hover:bg-background/70 hover:text-foreground cursor-pointer"
          >
            <CornerDownRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Delete bookmark"
            title="Delete"
            onClick={(e) => {
              e.stopPropagation()
              onDelete(index)
            }}
            className="rounded p-1 text-muted hover:bg-danger-subtle hover:text-danger cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        <label
          onClick={(e) => e.stopPropagation()}
          className={`inline-flex shrink-0 items-center gap-0.5 rounded border px-1.5 py-0.5 font-mono text-xs tabular-nums ${
            hasRowError &&
            (item.page < 1 || item.page > numPages || !Number.isInteger(item.page))
              ? 'border-danger bg-danger-subtle text-danger'
              : isSelected
                ? 'border-accent/60 bg-background text-accent-text'
                : 'border-border bg-background text-muted'
          }`}
        >
          <span className="select-none">p.</span>
          <input
            type="number"
            min={1}
            max={numPages}
            aria-label={`Target page for ${item.title || `bookmark ${index + 1}`}`}
            value={item.page > 0 ? item.page : ''}
            onFocus={() => onSelect(item.id, item.page)}
            onChange={(e) => onUpdatePage(item.id, e.target.value)}
            className="w-7 bg-transparent text-center font-mono text-xs tabular-nums text-inherit focus:outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          />
        </label>
      </div>
      {dropAfter && (
        <div className="pointer-events-none absolute -bottom-0.5 left-2 right-2 z-10 h-0.5 rounded-full bg-accent" />
      )}
      {hasRowError && (
        <p
          style={{ paddingLeft: `${12 + (item.level - 1) * 20}px` }}
          className="mt-0.5 text-[11px] text-danger"
        >
          {errorMessage}
        </p>
      )}
    </div>
  )
})

export default function BookmarksPage() {
  const [file, setFile] = useState<File | null>(null)
  const [inspectData, setInspectData] = useState<BookmarkInspectResponse | null>(null)
  const [isInspecting, setIsInspecting] = useState(false)
  const [inspectError, setInspectError] = useState<string | null>(null)
  const [inspectErrorCode, setInspectErrorCode] = useState<string | null>(null)

  const [editorState, setEditorState] = useState<EditorState>(INITIAL_EDITOR_STATE)
  const [initialItems, setInitialItems] = useState<BookmarkItem[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set())
  const [currentPage, setCurrentPage] = useState(1)
  const [zoomOpen, setZoomOpen] = useState(false)
  const [autoMenuOpen, setAutoMenuOpen] = useState(false)
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [dropTarget, setDropTarget] = useState<{ index: number; position: DropPosition } | null>(
    null,
  )
  const [submitValidationError, setSubmitValidationError] = useState<string | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)
  const [scrollContainer, setScrollContainer] = useState<HTMLDivElement | null>(null)
  const [pendingFocusId, setPendingFocusId] = useState<string | null>(null)

  const inspectAbortRef = useRef<AbortController | null>(null)
  const nextIdRef = useRef(1)
  const autoMenuRef = useRef<HTMLDivElement>(null)
  const lastEditKeyRef = useRef<string | null>(null)
  const titleInputRefs = useRef<Map<string, HTMLInputElement>>(new Map())
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const setScrollContainerRef = useCallback((node: HTMLDivElement | null) => {
    scrollContainerRef.current = node
    setScrollContainer(node)
    if (node) {
      const nextHeight = node.clientHeight
      setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight))
    }
  }, [])
  const itemsRef = useRef<BookmarkItem[]>(editorState.present)
  const numPagesRef = useRef(1)
  const currentPageRef = useRef(1)
  const dragIndexRef = useRef<number | null>(null)
  const dropTargetRef = useRef<{ index: number; position: DropPosition } | null>(null)

  const items = editorState.present
  const validationIssues = editorState.validationIssues
  const canUndo = editorState.past.length > 0
  const canRedo = editorState.future.length > 0
  const numPages = inspectData?.num_pages ?? 1

  useLayoutEffect(() => {
    itemsRef.current = items
  }, [items])

  useLayoutEffect(() => {
    numPagesRef.current = numPages
  }, [numPages])

  useLayoutEffect(() => {
    currentPageRef.current = currentPage
  }, [currentPage])

  const previewUrl = useObjectUrl(file)
  const job = useFileJob<BookmarkApplyArgs>(bookmarkApplySubmitter)

  const createId = useCallback(() => `bm-${nextIdRef.current++}`, [])

  const resetScrollPosition = useCallback(() => {
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0
    }
    setScrollTop(0)
  }, [])

  const pushHistory = useCallback((nextItems: BookmarkItem[], coalesceKey?: string) => {
    setEditorState((prev) => {
      const nextValidationIssues = validateBookmarks(nextItems, numPagesRef.current)
      if (coalesceKey && lastEditKeyRef.current === coalesceKey && prev.past.length > 0) {
        return {
          ...prev,
          present: nextItems,
          future: [],
          validationIssues: nextValidationIssues,
        }
      }
      lastEditKeyRef.current = coalesceKey ?? null
      const nextPast = [...prev.past, prev.present]
      if (nextPast.length > MAX_BOOKMARK_HISTORY) {
        nextPast.shift()
      }
      return {
        past: nextPast,
        present: nextItems,
        future: [],
        validationIssues: nextValidationIssues,
      }
    })
    setSubmitValidationError(null)
  }, [])

  const handleUndo = useCallback(() => {
    lastEditKeyRef.current = null
    setEditorState((prev) => {
      if (prev.past.length === 0) return prev
      const previous = prev.past[prev.past.length - 1]
      return {
        past: prev.past.slice(0, -1),
        present: previous,
        future: [prev.present, ...prev.future],
        validationIssues: validateBookmarks(previous, numPagesRef.current),
      }
    })
    setSubmitValidationError(null)
  }, [])

  const handleRedo = useCallback(() => {
    lastEditKeyRef.current = null
    setEditorState((prev) => {
      if (prev.future.length === 0) return prev
      const [next, ...rest] = prev.future
      return {
        past: [...prev.past, prev.present],
        present: next,
        future: rest,
        validationIssues: validateBookmarks(next, numPagesRef.current),
      }
    })
    setSubmitValidationError(null)
  }, [])

  const runInspect = useCallback(
    async (targetFile: File) => {
      inspectAbortRef.current?.abort()
      const controller = new AbortController()
      inspectAbortRef.current = controller

      setIsInspecting(true)
      setInspectError(null)
      setInspectErrorCode(null)
      setInspectData(null)
      setSubmitValidationError(null)
      setAutoMenuOpen(false)
      setZoomOpen(false)
      setCollapsedIds(new Set())
      setPendingFocusId(null)
      lastEditKeyRef.current = null
      resetScrollPosition()

      try {
        const res = await submitJob(
          '/api/v1/bookmarks/inspect',
          buildSingleFileFormData(targetFile),
          controller.signal,
        )
        if (controller.signal.aborted) return

        if (!res.ok) {
          const { message, code } = await parseJobError(res)
          if (controller.signal.aborted) return
          setInspectError(message)
          setInspectErrorCode(code)
          return
        }

        const payload = (await res.json()) as BookmarkInspectResponse
        if (controller.signal.aborted) return

        const loaded: BookmarkItem[] = normalizeBookmarkLevels(
          (payload.bookmarks ?? []).map((entry) => ({
            id: createId(),
            level: entry.level,
            title: entry.title,
            page: entry.page,
          })),
        )
        const loadedNumPages = payload.num_pages ?? 1
        numPagesRef.current = loadedNumPages
        setInspectData(payload)
        setEditorState({
          past: [],
          present: loaded,
          future: [],
          validationIssues: validateBookmarks(loaded, loadedNumPages),
        })
        setInitialItems(loaded)
        if (loaded.length > 0) {
          setSelectedId(loaded[0].id)
          setCurrentPage(Math.max(1, Math.min(payload.num_pages || 1, loaded[0].page)))
        } else {
          setSelectedId(null)
          setCurrentPage(1)
        }
      } catch (err) {
        if ((err as { name?: string } | null)?.name === 'AbortError') return
        setInspectError(networkErrorMessage())
        setInspectErrorCode(null)
      } finally {
        if (inspectAbortRef.current === controller) {
          setIsInspecting(false)
        }
      }
    },
    [createId, resetScrollPosition],
  )

  useEffect(() => {
    return () => {
      inspectAbortRef.current?.abort()
    }
  }, [])

  useEffect(() => {
    if (!autoMenuOpen) return
    const handlePointerDown = (event: MouseEvent) => {
      if (autoMenuRef.current && !autoMenuRef.current.contains(event.target as Node)) {
        setAutoMenuOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setAutoMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [autoMenuOpen])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEditableKeyboardTarget(event.target)) return
      if (!(event.metaKey || event.ctrlKey)) return
      const key = event.key.toLowerCase()
      if (key === 'z' && !event.shiftKey && canUndo) {
        event.preventDefault()
        handleUndo()
      } else if ((key === 'z' && event.shiftKey) || key === 'y') {
        if (canRedo) {
          event.preventDefault()
          handleRedo()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [canUndo, canRedo, handleUndo, handleRedo])

  useLayoutEffect(() => {
    if (!scrollContainer) return
    const updateHeight = () => {
      const nextHeight = scrollContainer.clientHeight
      setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight))
    }
    updateHeight()
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(updateHeight)
      observer.observe(scrollContainer)
    }
    window.addEventListener('resize', updateHeight)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', updateHeight)
    }
  }, [scrollContainer])

  const handleFileAccepted = useCallback(
    (nextFile: File) => {
      job.reset()
      setFile(nextFile)
      setEditorState(INITIAL_EDITOR_STATE)
      setInitialItems([])
      setSelectedId(null)
      setCurrentPage(1)
      setPendingFocusId(null)
      resetScrollPosition()
      void runInspect(nextFile)
    },
    [job, resetScrollPosition, runInspect],
  )

  const handleReset = useCallback(() => {
    inspectAbortRef.current?.abort()
    setFile(null)
    setInspectData(null)
    setIsInspecting(false)
    setInspectError(null)
    setInspectErrorCode(null)
    setEditorState(INITIAL_EDITOR_STATE)
    setInitialItems([])
    setSelectedId(null)
    setCollapsedIds(new Set())
    setCurrentPage(1)
    setZoomOpen(false)
    setAutoMenuOpen(false)
    setSubmitValidationError(null)
    setPendingFocusId(null)
    setViewportHeight(0)
    resetScrollPosition()
    lastEditKeyRef.current = null
    job.reset()
  }, [job, resetScrollPosition])

  const handleRetry = useCallback(() => {
    if (inspectError && file) {
      void runInspect(file)
      return
    }
    job.reset()
  }, [file, inspectError, job, runInspect])

  const selectedIndex = useMemo(
    () => (selectedId ? items.findIndex((item) => item.id === selectedId) : -1),
    [items, selectedId],
  )

  const rowMeta = useMemo(
    () => computeBookmarkRowMeta(items, collapsedIds),
    [items, collapsedIds],
  )

  const issuesById = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const issue of validationIssues) {
      if (!issue.id) continue
      const existing = map.get(issue.id)
      if (existing) {
        existing.push(issue.message)
      } else {
        map.set(issue.id, [issue.message])
      }
    }
    return map
  }, [validationIssues])

  const rowOffsets = useMemo(() => {
    const visible = rowMeta.visibleIndices
    const offsets = new Array<number>(visible.length + 1)
    offsets[0] = 0
    for (let i = 0; i < visible.length; i += 1) {
      const item = items[visible[i]]
      const rowHeight = issuesById.has(item.id)
        ? BOOKMARK_ROW_HEIGHT + BOOKMARK_ROW_ERROR_EXTRA_HEIGHT
        : BOOKMARK_ROW_HEIGHT
      offsets[i + 1] = offsets[i] + rowHeight
    }
    return offsets
  }, [rowMeta.visibleIndices, items, issuesById])

  const totalListHeight = rowOffsets[rowOffsets.length - 1] ?? 0

  const { windowStart, windowEnd, paddingTop, paddingBottom } = useMemo(() => {
    const visibleCount = rowMeta.visibleIndices.length
    if (visibleCount === 0) {
      return {
        windowStart: 0,
        windowEnd: 0,
        paddingTop: 0,
        paddingBottom: 0,
      }
    }
    if (!scrollContainer) {
      const end = Math.min(visibleCount, INITIAL_UNMEASURED_ROWS)
      return {
        windowStart: 0,
        windowEnd: end,
        paddingTop: 0,
        paddingBottom: Math.max(0, totalListHeight - (rowOffsets[end] ?? totalListHeight)),
      }
    }
    if (viewportHeight <= 0) {
      return {
        windowStart: 0,
        windowEnd: visibleCount,
        paddingTop: 0,
        paddingBottom: 0,
      }
    }
    const maxScrollTop = Math.max(0, totalListHeight - viewportHeight)
    const clampedScrollTop = Math.min(scrollTop, maxScrollTop)
    const firstVisible = findFirstVisibleRow(rowOffsets, clampedScrollTop)
    const lastVisibleExclusive = findEndVisibleRowExclusive(
      rowOffsets,
      clampedScrollTop + viewportHeight,
    )
    const start = Math.max(0, firstVisible - BOOKMARK_OVERSCAN)
    const end = Math.min(visibleCount, lastVisibleExclusive + BOOKMARK_OVERSCAN)
    return {
      windowStart: start,
      windowEnd: end,
      paddingTop: rowOffsets[start] ?? 0,
      paddingBottom: Math.max(0, totalListHeight - (rowOffsets[end] ?? totalListHeight)),
    }
  }, [
    rowMeta.visibleIndices.length,
    scrollContainer,
    viewportHeight,
    totalListHeight,
    scrollTop,
    rowOffsets,
  ])

  const hasChanges = useMemo(
    () => !areBookmarksEqual(items, initialItems),
    [items, initialItems],
  )

  const hasUnsavedChanges = useMemo(
    () => Boolean(inspectData) && hasChanges && !job.isDone,
    [inspectData, hasChanges, job.isDone],
  )

  const focusBookmarkTitle = useCallback((id: string) => {
    setPendingFocusId(id)
  }, [])

  useEffect(() => {
    if (!pendingFocusId) return
    const visible = rowMeta.visibleIndices
    let visiblePos = -1
    for (let i = 0; i < visible.length; i += 1) {
      if (items[visible[i]]?.id === pendingFocusId) {
        visiblePos = i
        break
      }
    }
    if (visiblePos === -1) {
      setPendingFocusId(null)
      return
    }

    const scrollEl = scrollContainerRef.current
    if (scrollEl && viewportHeight > 0) {
      const rowTop = rowOffsets[visiblePos]
      const rowBottom = rowOffsets[visiblePos + 1]
      const currentTop = scrollEl.scrollTop
      if (rowTop < currentTop || rowBottom > currentTop + viewportHeight) {
        const targetScrollTop = Math.max(
          0,
          Math.min(
            Math.max(0, totalListHeight - viewportHeight),
            rowTop - Math.floor((viewportHeight - (rowBottom - rowTop)) / 2),
          ),
        )
        scrollEl.scrollTop = targetScrollTop
        setScrollTop(targetScrollTop)
        if (visiblePos < windowStart || visiblePos >= windowEnd) {
          return
        }
      }
    }

    const input = titleInputRefs.current.get(pendingFocusId)
    if (input) {
      input.focus()
      input.select()
      setPendingFocusId(null)
    }
  }, [
    pendingFocusId,
    rowMeta.visibleIndices,
    items,
    rowOffsets,
    totalListHeight,
    viewportHeight,
    scrollTop,
    windowStart,
    windowEnd,
  ])

  const registerTitleInput = useCallback((id: string, el: HTMLInputElement | null) => {
    if (el) titleInputRefs.current.set(id, el)
    else titleInputRefs.current.delete(id)
  }, [])

  const handleScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const target = event.currentTarget
    setScrollTop(target.scrollTop)
    if (target.clientHeight > 0) {
      setViewportHeight((prev) => (prev === target.clientHeight ? prev : target.clientHeight))
    }
  }, [])

  const selectBookmark = useCallback((id: string, page: number) => {
    setSelectedId(id)
    if (Number.isInteger(page) && page >= 1 && page <= numPagesRef.current) {
      setCurrentPage(page)
    }
  }, [])

  const handleAddBookmark = useCallback(
    (targetPage: number, title?: string) => {
      if (items.length >= MAX_BOOKMARKS) {
        setSubmitValidationError(
          `At most ${MAX_BOOKMARKS.toLocaleString()} bookmarks are allowed per document.`,
        )
        return
      }
      const id = createId()
      const { items: next } = addSiblingBookmark(items, selectedIndex, {
        id,
        title: title ?? `Page ${targetPage}`,
        page: targetPage,
      })
      pushHistory(next)
      setSelectedId(id)
      setCurrentPage(targetPage)
      focusBookmarkTitle(id)
    },
    [items, selectedIndex, createId, pushHistory, focusBookmarkTitle],
  )

  const handleAddChild = useCallback(
    (parentIndex: number) => {
      const currentItems = itemsRef.current
      if (currentItems.length >= MAX_BOOKMARKS) {
        setSubmitValidationError(
          `At most ${MAX_BOOKMARKS.toLocaleString()} bookmarks are allowed per document.`,
        )
        return
      }
      const parent = currentItems[parentIndex]
      if (!parent) return
      const id = createId()
      const targetPage = Math.max(
        1,
        Math.min(numPagesRef.current, currentPageRef.current || parent.page),
      )
      const { items: next } = addChildBookmark(currentItems, parentIndex, {
        id,
        title: `Sub-section (p. ${targetPage})`,
        page: targetPage,
      })
      setCollapsedIds((prev) => {
        if (!prev.has(parent.id)) return prev
        const copy = new Set(prev)
        copy.delete(parent.id)
        return copy
      })
      pushHistory(next)
      setSelectedId(id)
      setCurrentPage(targetPage)
      focusBookmarkTitle(id)
    },
    [createId, pushHistory, focusBookmarkTitle],
  )

  const handleUpdateTitle = useCallback((id: string, title: string) => {
    const coalesceKey = `title:${id}`
    setEditorState((prev) => {
      const index = prev.present.findIndex((item) => item.id === id)
      if (index === -1) return prev
      const updatedItem: BookmarkItem = { ...prev.present[index], title }
      const nextPresent = prev.present.slice()
      nextPresent[index] = updatedItem
      const prevLevel = index > 0 ? prev.present[index - 1].level : 0
      const nextValidationIssues = updateValidationIssuesForItem(
        prev.validationIssues,
        updatedItem,
        index,
        prevLevel,
        numPagesRef.current,
      )
      if (lastEditKeyRef.current === coalesceKey && prev.past.length > 0) {
        return {
          ...prev,
          present: nextPresent,
          future: [],
          validationIssues: nextValidationIssues,
        }
      }
      lastEditKeyRef.current = coalesceKey
      const nextPast = [...prev.past, prev.present]
      if (nextPast.length > MAX_BOOKMARK_HISTORY) {
        nextPast.shift()
      }
      return {
        past: nextPast,
        present: nextPresent,
        future: [],
        validationIssues: nextValidationIssues,
      }
    })
    setSubmitValidationError(null)
  }, [])

  const handleUpdatePage = useCallback((id: string, rawValue: string) => {
    const parsed = Number.parseInt(rawValue, 10)
    const nextPage = Number.isNaN(parsed) ? 0 : parsed
    const coalesceKey = `page:${id}`
    setEditorState((prev) => {
      const index = prev.present.findIndex((item) => item.id === id)
      if (index === -1) return prev
      const updatedItem: BookmarkItem = { ...prev.present[index], page: nextPage }
      const nextPresent = prev.present.slice()
      nextPresent[index] = updatedItem
      const prevLevel = index > 0 ? prev.present[index - 1].level : 0
      const nextValidationIssues = updateValidationIssuesForItem(
        prev.validationIssues,
        updatedItem,
        index,
        prevLevel,
        numPagesRef.current,
      )
      if (lastEditKeyRef.current === coalesceKey && prev.past.length > 0) {
        return {
          ...prev,
          present: nextPresent,
          future: [],
          validationIssues: nextValidationIssues,
        }
      }
      lastEditKeyRef.current = coalesceKey
      const nextPast = [...prev.past, prev.present]
      if (nextPast.length > MAX_BOOKMARK_HISTORY) {
        nextPast.shift()
      }
      return {
        past: nextPast,
        present: nextPresent,
        future: [],
        validationIssues: nextValidationIssues,
      }
    })
    setSubmitValidationError(null)
    if (nextPage >= 1 && nextPage <= numPagesRef.current) {
      setCurrentPage(nextPage)
    }
  }, [])

  const handleIndent = useCallback(
    (index: number) => {
      const next = indentBookmark(itemsRef.current, index)
      pushHistory(next)
    },
    [pushHistory],
  )

  const handleOutdent = useCallback(
    (index: number) => {
      const next = outdentBookmark(itemsRef.current, index)
      pushHistory(next)
    },
    [pushHistory],
  )

  const handleMoveUp = useCallback(
    (index: number) => {
      const currentItems = itemsRef.current
      if (!canMoveBookmarkUp(currentItems, index)) return
      pushHistory(moveBookmarkUp(currentItems, index))
    },
    [pushHistory],
  )

  const handleMoveDown = useCallback(
    (index: number) => {
      const currentItems = itemsRef.current
      if (!canMoveBookmarkDown(currentItems, index)) return
      pushHistory(moveBookmarkDown(currentItems, index))
    },
    [pushHistory],
  )

  const handleDelete = useCallback(
    (index: number) => {
      const next = deleteBookmarkSubtree(itemsRef.current, index)
      pushHistory(next)
      if (next.length === 0) {
        setSelectedId(null)
      } else {
        const fallback = next[Math.min(index, next.length - 1)]
        setSelectedId(fallback.id)
      }
    },
    [pushHistory],
  )

  const handleClearAll = useCallback(() => {
    if (items.length === 0) return
    pushHistory([])
    setSelectedId(null)
    setCollapsedIds(new Set())
    resetScrollPosition()
  }, [items.length, pushHistory, resetScrollPosition])

  const toggleCollapse = useCallback((id: string) => {
    setCollapsedIds((prev) => {
      const copy = new Set(prev)
      if (copy.has(id)) copy.delete(id)
      else copy.add(id)
      return copy
    })
  }, [])

  const handleAutoGenerateHeadings = useCallback(() => {
    setAutoMenuOpen(false)
    const detected = inspectData?.detected_headings ?? []
    if (detected.length === 0) return
    const generated = normalizeBookmarkLevels(
      detected.slice(0, MAX_BOOKMARKS).map((entry) => ({
        id: createId(),
        level: entry.level,
        title: entry.title,
        page: Math.max(1, Math.min(numPages, entry.page)),
      })),
    )
    pushHistory(generated)
    setCollapsedIds(new Set())
    resetScrollPosition()
    if (generated.length > 0) {
      setSelectedId(generated[0].id)
      setCurrentPage(generated[0].page)
    }
  }, [inspectData, createId, numPages, pushHistory, resetScrollPosition])

  const handleAutoGeneratePerPage = useCallback(() => {
    setAutoMenuOpen(false)
    const generated = generatePerPageBookmarks(numPages, createId)
    pushHistory(generated)
    setCollapsedIds(new Set())
    resetScrollPosition()
    if (generated.length > 0) {
      setSelectedId(generated[0].id)
      setCurrentPage(1)
    }
  }, [numPages, createId, pushHistory, resetScrollPosition])

  const handleDragStart = useCallback((event: DragEvent<HTMLDivElement>, index: number) => {
    dragIndexRef.current = index
    setDragIndex(index)
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', String(index))
  }, [])

  const handleDragOver = useCallback((event: DragEvent<HTMLDivElement>, index: number) => {
    const activeDragIndex = dragIndexRef.current
    if (activeDragIndex === null || activeDragIndex === index) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    const rect = event.currentTarget.getBoundingClientRect()
    const ratio = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5
    let position: DropPosition = 'inside'
    if (ratio < 0.25) position = 'before'
    else if (ratio > 0.75) position = 'after'
    const prevTarget = dropTargetRef.current
    if (prevTarget && prevTarget.index === index && prevTarget.position === position) {
      return
    }
    const nextTarget = { index, position }
    dropTargetRef.current = nextTarget
    setDropTarget(nextTarget)
  }, [])

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>, targetIndex: number) => {
      event.preventDefault()
      const activeDragIndex = dragIndexRef.current
      if (activeDragIndex === null) return
      const activeDropTarget = dropTargetRef.current
      const position =
        activeDropTarget && activeDropTarget.index === targetIndex
          ? activeDropTarget.position
          : 'after'
      const currentItems = itemsRef.current
      const next = moveBookmarkSubtree(currentItems, activeDragIndex, targetIndex, position)
      if (next !== currentItems) {
        pushHistory(next)
        if (position === 'inside' && currentItems[targetIndex]) {
          const parentId = currentItems[targetIndex].id
          setCollapsedIds((prev) => {
            if (!prev.has(parentId)) return prev
            const copy = new Set(prev)
            copy.delete(parentId)
            return copy
          })
        }
      }
      dragIndexRef.current = null
      dropTargetRef.current = null
      setDragIndex(null)
      setDropTarget(null)
    },
    [pushHistory],
  )

  const handleDragEnd = useCallback(() => {
    dragIndexRef.current = null
    dropTargetRef.current = null
    setDragIndex(null)
    setDropTarget(null)
  }, [])

  const handleSave = async () => {
    if (!file || isInspecting || !inspectData || !hasChanges) return
    if (validationIssues.length > 0) {
      setSubmitValidationError(validationIssues[0].message)
      return
    }
    setSubmitValidationError(null)
    const serialized = serializeBookmarksForApi(items)
    await job.submit({
      file,
      bookmarks: JSON.stringify(serialized),
    })
  }

  const effectiveJob = useMemo(() => {
    if (inspectError && !job.isError) {
      return {
        ...job,
        isError: true,
        submitError: inspectError,
        errorCode: inspectErrorCode,
      }
    }
    return job
  }, [inspectError, inspectErrorCode, job])

  const fileMeta = inspectData
    ? `${inspectData.num_pages} ${inspectData.num_pages === 1 ? 'page' : 'pages'}`
    : isInspecting
      ? 'Inspecting bookmarks…'
      : undefined

  const detectedHeadingCount = inspectData?.detected_headings?.length ?? 0
  const countIssue = validationIssues.find((issue) => issue.field === 'count')

  return (
    <ToolShell
      icon={<Bookmark className="h-5 w-5" />}
      title="Edit Bookmarks"
      subtitle="Inspect, create, nest, reorder, and delete clickable PDF bookmarks alongside a live page preview."
      file={file}
      onFileAccepted={handleFileAccepted}
      onReset={handleReset}
      onRetry={handleRetry}
      fileMeta={fileMeta}
      job={effectiveJob}
      validationError={submitValidationError ?? countIssue?.message ?? null}
      hasUnsavedChanges={hasUnsavedChanges}
      onEscapeOverlay={() => {
        if (autoMenuOpen) {
          setAutoMenuOpen(false)
          return true
        }
        return false
      }}
      dropzoneHint="View and edit multi-level PDF tables of contents, detect headings automatically, and preview every target page."
      busyMessage="Writing bookmarks to your PDF…"
      doneTitle="Bookmarks Saved!"
      doneBody={
        items.length === 0
          ? 'All bookmarks have been removed from your PDF. Download the updated file below or chain it to another tool.'
          : `${items.length} ${items.length === 1 ? 'bookmark has' : 'bookmarks have'} been written to your PDF. Download it below or chain it to another tool.`
      }
      downloadLabel="Download Updated PDF"
      enablePdfPreview
      errorTitle={inspectError ? 'Could Not Inspect PDF' : 'Could Not Save Bookmarks'}
      workspace={
        <div className="flex flex-col gap-3 min-w-0">
          {inspectData?.has_signatures && (
            <div
              role="status"
              className="flex items-start gap-2.5 rounded-xl border border-warning/35 bg-warning-subtle px-3.5 py-2.5 text-xs text-foreground"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
              <p className="leading-relaxed">
                This PDF is digitally signed. Saving bookmarks will invalidate existing digital
                signatures.
              </p>
            </div>
          )}

          <div className="flex flex-col lg:flex-row gap-4 min-w-0">
            {/* Outline Tree Pane (45%) */}
            <section
              aria-label="Bookmark outline editor"
              className="w-full lg:w-[45%] flex flex-col rounded-xl border border-card-border bg-surface overflow-hidden shadow-sm"
            >
              {/* Compact Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-2/40 px-3.5 py-2.5">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleAddBookmark(currentPage)}
                    disabled={isInspecting || !inspectData}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-card-border bg-surface-2 px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-input-border disabled:opacity-50 cursor-pointer"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Add bookmark</span>
                  </button>

                  <div ref={autoMenuRef} className="relative">
                    <button
                      type="button"
                      aria-haspopup="menu"
                      aria-expanded={autoMenuOpen}
                      disabled={isInspecting || !inspectData}
                      onClick={() => setAutoMenuOpen((open) => !open)}
                      className="inline-flex items-center gap-1 rounded-lg border border-card-border bg-transparent px-2.5 py-1.5 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:opacity-50 cursor-pointer"
                    >
                      <Sparkles className="h-3.5 w-3.5 text-warning" aria-hidden="true" />
                      <span>Auto-generate</span>
                      <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>

                    {autoMenuOpen && (
                      <div
                        role="menu"
                        aria-label="Auto-generate bookmarks"
                        className="absolute left-0 top-full z-20 mt-1.5 w-64 rounded-xl border border-card-border bg-surface p-1.5 shadow-lg"
                      >
                        <button
                          type="button"
                          role="menuitem"
                          disabled={detectedHeadingCount === 0}
                          onClick={handleAutoGenerateHeadings}
                          className="flex w-full flex-col items-start rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-surface-2 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                        >
                          <span className="text-xs font-semibold text-foreground">
                            Detect headings from text
                          </span>
                          <span className="mt-0.5 text-[11px] text-muted">
                            {detectedHeadingCount > 0
                              ? `${detectedHeadingCount} heading ${detectedHeadingCount === 1 ? 'candidate' : 'candidates'} found`
                              : 'No distinct heading styles detected'}
                          </span>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={handleAutoGeneratePerPage}
                          className="flex w-full flex-col items-start rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-surface-2 cursor-pointer"
                        >
                          <span className="text-xs font-semibold text-foreground">
                            One bookmark per page
                          </span>
                          <span className="mt-0.5 text-[11px] text-muted">
                            Create Page 1 through Page {numPages}
                          </span>
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={handleUndo}
                    disabled={!canUndo}
                    aria-label="Undo"
                    title="Undo"
                    className="rounded-lg p-1.5 text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <Undo2 className="h-4 w-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={handleRedo}
                    disabled={!canRedo}
                    aria-label="Redo"
                    title="Redo"
                    className="rounded-lg p-1.5 text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <Redo2 className="h-4 w-4" aria-hidden="true" />
                  </button>
                  <span
                    data-testid="bookmark-count"
                    className="ml-1.5 text-xs font-medium tabular-nums text-muted"
                  >
                    {items.length} {items.length === 1 ? 'bookmark' : 'bookmarks'}
                  </span>
                </div>
              </div>

              {/* Hierarchical Bookmark Tree */}
              <ScrollableRegion
                ref={setScrollContainerRef}
                variant="custom"
                aria-label="Bookmark outline list"
                onScroll={handleScroll}
                className="flex-1 overflow-y-auto p-3 min-h-[280px] max-h-[540px]"
              >
                {isInspecting ? (
                  <div className="flex h-56 items-center justify-center gap-2 text-xs text-muted">
                    <Loader2 className="h-4 w-4 animate-spin text-accent-text" aria-hidden="true" />
                    <span>Inspecting PDF bookmarks and headings…</span>
                  </div>
                ) : items.length === 0 ? (
                  <div className="flex h-56 flex-col items-center justify-center gap-3 px-4 text-center">
                    <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-card-border bg-surface-2 text-muted">
                      <Bookmark className="h-5 w-5" aria-hidden="true" />
                    </div>
                    <div className="space-y-1">
                      <p className="text-sm font-medium text-foreground">No bookmarks yet</p>
                      <p className="text-xs text-muted max-w-xs">
                        Add your first bookmark, bookmark the current preview page, or auto-generate
                        an outline from this PDF.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleAddBookmark(currentPage)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-card-border bg-surface-2 px-3 py-1.5 text-xs font-medium text-foreground hover:border-input-border transition-colors cursor-pointer"
                      >
                        <BookmarkPlus className="h-3.5 w-3.5 text-accent-text" aria-hidden="true" />
                        <span>Bookmark page {currentPage}</span>
                      </button>
                      {detectedHeadingCount > 0 && (
                        <button
                          type="button"
                          onClick={handleAutoGenerateHeadings}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-card-border bg-transparent px-3 py-1.5 text-xs font-medium text-muted hover:bg-surface-2 hover:text-foreground transition-colors cursor-pointer"
                        >
                          <Sparkles className="h-3.5 w-3.5 text-warning" aria-hidden="true" />
                          <span>Use {detectedHeadingCount} detected headings</span>
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <div
                    className="space-y-1"
                    style={
                      paddingTop > 0 || paddingBottom > 0
                        ? { paddingTop: `${paddingTop}px`, paddingBottom: `${paddingBottom}px` }
                        : undefined
                    }
                  >
                    {rowMeta.visibleIndices.slice(windowStart, windowEnd).map((index) => {
                      const item = items[index]
                      const rowIssues = issuesById.get(item.id)
                      return (
                        <BookmarkRow
                          key={item.id}
                          item={item}
                          index={index}
                          numPages={numPages}
                          isSelected={item.id === selectedId}
                          isCollapsed={collapsedIds.has(item.id)}
                          hasChildren={rowMeta.hasChildren[index]}
                          canIndent={rowMeta.canIndent[index]}
                          canOutdent={rowMeta.canOutdent[index]}
                          canMoveUp={rowMeta.canMoveUp[index]}
                          canMoveDown={rowMeta.canMoveDown[index]}
                          isDragging={dragIndex === index}
                          dropPosition={dropTarget?.index === index ? dropTarget.position : null}
                          errorMessage={rowIssues?.[0] ?? null}
                          onSelect={selectBookmark}
                          onToggleCollapse={toggleCollapse}
                          onUpdateTitle={handleUpdateTitle}
                          onUpdatePage={handleUpdatePage}
                          onMoveUp={handleMoveUp}
                          onMoveDown={handleMoveDown}
                          onOutdent={handleOutdent}
                          onIndent={handleIndent}
                          onAddChild={handleAddChild}
                          onDelete={handleDelete}
                          onDragStart={handleDragStart}
                          onDragOver={handleDragOver}
                          onDrop={handleDrop}
                          onDragEnd={handleDragEnd}
                          onRegisterTitleInput={registerTitleInput}
                        />
                      )
                    })}
                  </div>
                )}
              </ScrollableRegion>

              {/* Footer Bar */}
              <div className="flex items-center justify-between gap-2 border-t border-border bg-surface-2/40 px-4 py-3">
                <button
                  type="button"
                  onClick={handleClearAll}
                  disabled={isInspecting || items.length === 0}
                  className="rounded-lg px-2 py-1.5 text-xs font-medium text-muted transition-colors hover:text-foreground disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                >
                  Clear all
                </button>
                <button
                  type="button"
                  onClick={() => void handleSave()}
                  disabled={
                    isInspecting ||
                    !inspectData ||
                    !hasChanges ||
                    validationIssues.length > 0
                  }
                  className="inline-flex items-center justify-center rounded-lg bg-accent px-4 py-2 text-sm font-medium text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  Save Bookmarks
                </button>
              </div>
            </section>

            {/* Live Page Preview Pane (55%) */}
            <section
              aria-label="Live page preview"
              className="w-full lg:w-[55%] flex flex-col rounded-xl border border-card-border bg-surface overflow-hidden shadow-sm"
            >
              {/* Top Preview Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-2/40 px-4 py-2.5">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    aria-label="Previous page"
                    disabled={currentPage <= 1}
                    onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                    className="rounded-lg p-1.5 text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                  </button>
                  <span
                    data-testid="preview-page-indicator"
                    className="px-2 font-mono text-xs font-medium tabular-nums text-foreground"
                  >
                    Page {currentPage} of {numPages}
                  </span>
                  <button
                    type="button"
                    aria-label="Next page"
                    disabled={currentPage >= numPages}
                    onClick={() => setCurrentPage((p) => Math.min(numPages, p + 1))}
                    className="rounded-lg p-1.5 text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                  >
                    <ChevronRight className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setZoomOpen(true)}
                    disabled={!previewUrl}
                    aria-label="Zoom preview"
                    className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:opacity-40 cursor-pointer"
                  >
                    <ZoomIn className="h-4 w-4" aria-hidden="true" />
                    <span>Zoom</span>
                  </button>
                  <button
                    type="button"
                    disabled={isInspecting || !inspectData}
                    onClick={() => handleAddBookmark(currentPage)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-accent/60 bg-surface-2 px-3 py-1.5 text-xs font-medium text-accent-text transition-colors hover:border-accent disabled:opacity-50 cursor-pointer"
                  >
                    <BookmarkPlus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>+ Bookmark this page</span>
                  </button>
                </div>
              </div>

              {/* Preview Well */}
              <div className="flex-1 bg-background/80 p-4 sm:p-6 flex items-center justify-center min-h-[420px] lg:min-h-[540px]">
                <div className="relative w-full max-w-[460px] aspect-[1/1.294] overflow-hidden rounded-md border border-border/60 bg-white shadow-lg">
                  <PdfPagePreview
                    source={previewUrl}
                    page={currentPage}
                    title={`Page ${currentPage} of ${numPages}`}
                  />
                </div>
              </div>
            </section>
          </div>

          <ZoomDialog
            open={zoomOpen}
            onClose={() => setZoomOpen(false)}
            title={file?.name ?? 'Page preview'}
            subtitle={`Page ${currentPage} of ${numPages}`}
          >
            <PdfPagePreview
              source={previewUrl}
              page={currentPage}
              title={`Zoomed preview of page ${currentPage} of ${numPages}`}
            />
          </ZoomDialog>
        </div>
      }
    />
  )
}
