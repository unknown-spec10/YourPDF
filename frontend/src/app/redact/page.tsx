'use client'

import { memo, useCallback, useEffect, useReducer, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import dynamic from 'next/dynamic'
import {
  AlertTriangle,
  Check,
  Eraser,
  Eye,
  Hand,
  Highlighter,
  Loader2,
  MousePointer2,
  Plus,
  Redo2,
  ScanSearch,
  Trash2,
  Undo2,
  X,
} from 'lucide-react'

import {
  CanvasPositionControls,
  MIN_RECT_SIZE,
  clampNormalizedRect,
  createCenteredNormalizedRect,
  isEditableElement,
  moveNormalizedRect,
  resizeNormalizedRect,
  resizeNormalizedRectCorner,
  useCanvasKeyboardMovement,
  useCanvasLiveAnnouncement,
} from '@/components/pdf/CanvasPositionControls'
import type { RectCorner } from '@/components/pdf/CanvasPositionControls'
import type { NormalizedRect, PdfViewerMode } from '@/components/pdf/PdfCanvasViewer'
import AlertBanner from '@/components/tool/AlertBanner'
import ConfirmDialog from '@/components/tool/ConfirmDialog'
import ToolShell from '@/components/tool/ToolShell'
import FormField from '@/components/tool/FormField'
import SegmentedControl from '@/components/tool/SegmentedControl'
import { detailToMessage, messageForStatus, useFileJob } from '@/hooks/useFileJob'
import { useToolHandoffs } from '@/hooks/useToolHandoffs'
import { buildSingleFileFormData, submitJob } from '@/lib/api'

// PDF.js and its viewer CSS are ~600 KB. The editor only exists after a file is chosen, so the
// viewer chunk is loaded then instead of on the route's first paint.
const PdfCanvasViewer = dynamic(() => import('@/components/pdf/PdfCanvasViewer'), {
  ssr: false,
  loading: () => (
    <div className="relative min-h-[280px] min-w-0 overflow-x-auto">
      <div className="flex min-h-[240px] items-center justify-center text-xs text-muted">
        Loading PDF…
      </div>
    </div>
  ),
})

interface RedactionBox extends NormalizedRect {
  id: string
  page: number
  source: 'manual' | 'text' | 'pii'
  matchId?: string
  category?: string
}

interface PiiMatch {
  id: string
  category: string
  preview: string
  page: number
  rects: [number, number, number, number][]
  bbox: [number, number, number, number]
}

interface PageOverlayData {
  boxes: RedactionBox[]
  selectedId: string | null
  tabbableId: string | null
}

type BoxState = {
  present: RedactionBox[]
  byPage: Map<number, RedactionBox[]>
  selectedBoxId: string | null
  pageOverlays: Map<number, PageOverlayData>
  past: RedactionBox[][]
  future: RedactionBox[][]
  /** Gesture key of the last update (e.g. `move:<id>`); consecutive updates with
   * the same key coalesce into one undo step instead of flooding history. */
  coalesceKey: string | null
}

type BoxUpdatePatch = Partial<Pick<RedactionBox, 'page' | 'x0' | 'y0' | 'x1' | 'y1'>>

type BoxAction =
  | { type: 'add'; boxes: RedactionBox[]; selectLast?: boolean }
  | { type: 'update'; id: string; patch: BoxUpdatePatch; coalesceKey?: string }
  | { type: 'remove'; id: string }
  | { type: 'remove-match'; matchId: string }
  | { type: 'replace-pii'; boxes: RedactionBox[] }
  | { type: 'select'; id: string | null }
  | { type: 'clear' }
  | { type: 'reset' }
  | { type: 'undo' }
  | { type: 'redo' }

const EMPTY_BOXES: RedactionBox[] = []
const EMPTY_BY_PAGE = new Map<number, RedactionBox[]>()
const EMPTY_PAGE_OVERLAYS = new Map<number, PageOverlayData>()

function reuseUnchangedPageArrays(
  prevByPage: Map<number, RedactionBox[]>,
  present: RedactionBox[],
): Map<number, RedactionBox[]> {
  if (!present.length) return EMPTY_BY_PAGE
  const grouped = new Map<number, RedactionBox[]>()
  for (const box of present) {
    const list = grouped.get(box.page)
    if (list) {
      list.push(box)
    } else {
      grouped.set(box.page, [box])
    }
  }
  const nextByPage = new Map<number, RedactionBox[]>()
  for (const [page, list] of grouped) {
    const prev = prevByPage.get(page)
    if (prev && prev.length === list.length && prev.every((item, idx) => item === list[idx])) {
      nextByPage.set(page, prev)
    } else {
      nextByPage.set(page, list)
    }
  }
  return nextByPage
}

function buildPageOverlays(
  prevOverlays: Map<number, PageOverlayData>,
  byPage: Map<number, RedactionBox[]>,
  present: RedactionBox[],
  selectedBoxId: string | null,
): Map<number, PageOverlayData> {
  if (!byPage.size) return EMPTY_PAGE_OVERLAYS
  const fallbackBox = selectedBoxId === null ? present[0] ?? null : null
  const nextOverlays = new Map<number, PageOverlayData>()
  for (const [page, pageBoxes] of byPage) {
    const selectedId =
      selectedBoxId !== null && pageBoxes.some((box) => box.id === selectedBoxId)
        ? selectedBoxId
        : null
    const tabbableId =
      selectedId ?? (fallbackBox && fallbackBox.page === page ? fallbackBox.id : null)
    const prev = prevOverlays.get(page)
    if (
      prev &&
      prev.boxes === pageBoxes &&
      prev.selectedId === selectedId &&
      prev.tabbableId === tabbableId
    ) {
      nextOverlays.set(page, prev)
    } else {
      nextOverlays.set(page, { boxes: pageBoxes, selectedId, tabbableId })
    }
  }
  return nextOverlays
}

function reducer(state: BoxState, action: BoxAction): BoxState {
  const withDerived = (
    present: RedactionBox[],
    past: RedactionBox[][],
    future: RedactionBox[][],
    coalesceKey: string | null,
    selectedBoxId: string | null,
  ): BoxState => {
    const byPage =
      present === state.present
        ? state.byPage
        : reuseUnchangedPageArrays(state.byPage, present)
    const pageOverlays = buildPageOverlays(state.pageOverlays, byPage, present, selectedBoxId)
    return {
      present,
      byPage,
      selectedBoxId,
      pageOverlays,
      past,
      future,
      coalesceKey,
    }
  }

  const commit = (
    present: RedactionBox[],
    coalesceKey: string | null = null,
    selectedBoxId: string | null = state.selectedBoxId,
  ): BoxState =>
    withDerived(present, [...state.past, state.present], [], coalesceKey, selectedBoxId)

  switch (action.type) {
    case 'add': {
      if (!action.boxes.length) return state
      const nextSelected = action.selectLast
        ? action.boxes[action.boxes.length - 1]?.id ?? state.selectedBoxId
        : state.selectedBoxId
      return commit([...state.present, ...action.boxes], null, nextSelected)
    }
    case 'update': {
      let changed = false
      const next = state.present.map((box) => {
        if (box.id !== action.id) return box
        const clamped = clampNormalizedRect({
          x0: action.patch.x0 ?? box.x0,
          y0: action.patch.y0 ?? box.y0,
          x1: action.patch.x1 ?? box.x1,
          y1: action.patch.y1 ?? box.y1,
        })
        const nextPage =
          typeof action.patch.page === 'number'
            ? Math.max(0, Math.floor(action.patch.page))
            : box.page
        if (
          nextPage === box.page &&
          clamped.x0 === box.x0 &&
          clamped.y0 === box.y0 &&
          clamped.x1 === box.x1 &&
          clamped.y1 === box.y1
        ) {
          return box
        }
        changed = true
        return { ...box, ...clamped, page: nextPage }
      })
      if (!changed) return state
      const coalesceKey = action.coalesceKey ?? null
      if (coalesceKey !== null && coalesceKey === state.coalesceKey) {
        // Same gesture (key-repeat arrows, typing in a numeric field, repeated
        // nudges): fold into the previous history entry instead of pushing a
        // new past snapshot per keystroke.
        return withDerived(next, state.past, [], coalesceKey, state.selectedBoxId)
      }
      return commit(next, coalesceKey)
    }
    case 'remove': {
      const nextSelected = state.selectedBoxId === action.id ? null : state.selectedBoxId
      return commit(
        state.present.filter((box) => box.id !== action.id),
        null,
        nextSelected,
      )
    }
    case 'remove-match':
      return commit(state.present.filter((box) => box.matchId !== action.matchId))
    case 'replace-pii':
      return commit([
        ...state.present.filter((box) => box.source !== 'pii'),
        ...action.boxes,
      ])
    case 'select':
      if (action.id === state.selectedBoxId) return state
      return withDerived(state.present, state.past, state.future, state.coalesceKey, action.id)
    case 'clear':
      if (!state.present.length) {
        if (state.selectedBoxId === null) return state
        return withDerived(state.present, state.past, state.future, state.coalesceKey, null)
      }
      return commit([], null, null)
    case 'reset':
      return INITIAL
    case 'undo': {
      if (!state.past.length) return state
      const previous = state.past[state.past.length - 1]
      return withDerived(
        previous,
        state.past.slice(0, -1),
        [state.present, ...state.future],
        null,
        state.selectedBoxId,
      )
    }
    case 'redo': {
      if (!state.future.length) return state
      const next = state.future[0]
      return withDerived(
        next,
        [...state.past, state.present],
        state.future.slice(1),
        null,
        state.selectedBoxId,
      )
    }
  }
}

const INITIAL: BoxState = {
  present: EMPTY_BOXES,
  byPage: EMPTY_BY_PAGE,
  selectedBoxId: null,
  pageOverlays: EMPTY_PAGE_OVERLAYS,
  past: [],
  future: [],
  coalesceKey: null,
}

const MAX_CUSTOM_TERMS = 20

const PII_CATEGORIES = [
  ['email', 'Email'],
  ['phone', 'Phone'],
  ['credit_card', 'Card'],
  ['ssn', 'SSN'],
  ['aadhaar', 'Aadhaar'],
  ['pan', 'PAN'],
  ['ip', 'IP'] as const,
] as const

type ApplyArgs = {
  file: File
  redactions: RedactionBox[]
  strip_metadata: boolean
  fill_color: string
}

const applySubmitter = ({ file, redactions, strip_metadata, fill_color }: ApplyArgs) =>
  submitJob(
    '/api/v1/redact/apply',
    buildSingleFileFormData(file, {
      redactions: JSON.stringify(
        redactions.map(({ page, x0, y0, x1, y1 }) => ({ page, x0, y0, x1, y1 })),
      ),
      strip_metadata,
      fill_color,
    }),
  )

function matchBoxes(match: PiiMatch, prefix: string): RedactionBox[] {
  return match.rects.map(([x0, y0, x1, y1], index) => ({
    id: `${prefix}_${match.id}_${index}`,
    page: match.page,
    x0,
    y0,
    x1,
    y1,
    source: 'pii',
    matchId: match.id,
    category: match.category,
  }))
}

const CORNER_HANDLES: ReadonlyArray<{
  corner: RectCorner
  label: string
}> = [
  { corner: 'nw', label: 'Resize top-left corner' },
  { corner: 'ne', label: 'Resize top-right corner' },
  { corner: 'sw', label: 'Resize bottom-left corner' },
  { corner: 'se', label: 'Resize bottom-right corner' },
]

interface RedactionBoxOverlayItemProps {
  box: RedactionBox
  pageWidth: number
  pageHeight: number
  selected: boolean
  /** Roving tabIndex: only the selected box (or the first when none is selected) is a tab stop. */
  tabbable: boolean
  registerRef: (id: string, node: HTMLDivElement | null) => void
  onSelect: (id: string) => void
  onMove: (box: RedactionBox, dx: number, dy: number) => void
  onResize: (box: RedactionBox, dw: number, dh: number) => void
  onPointerUpdate: (
    box: RedactionBox,
    patch: BoxUpdatePatch,
    verb: string,
    coalesceKey: string,
  ) => void
  onRemove: (id: string) => void
}

const RedactionBoxOverlayItem = memo(function RedactionBoxOverlayItem({
  box,
  pageWidth,
  pageHeight,
  selected,
  tabbable,
  registerRef,
  onSelect,
  onMove,
  onResize,
  onPointerUpdate,
  onRemove,
}: RedactionBoxOverlayItemProps) {
  const boxElRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{
    kind: 'move' | RectCorner
    pointerId: number
    startClientX: number
    startClientY: number
    startRect: NormalizedRect
    lastRect: NormalizedRect
    gestureId: number
    element: HTMLDivElement | null
    initialLeft: string
    initialTop: string
    initialWidth: string
    initialHeight: string
    rafId: number | null
  } | null>(null)
  const gestureCounterRef = useRef(0)

  const restorePreview = useCallback((active: NonNullable<typeof dragRef.current>) => {
    if (active.rafId !== null) {
      cancelAnimationFrame(active.rafId)
      active.rafId = null
    }
    if (active.element) {
      active.element.style.left = active.initialLeft
      active.element.style.top = active.initialTop
      active.element.style.width = active.initialWidth
      active.element.style.height = active.initialHeight
    }
  }, [])

  const cancelActiveGesture = useCallback(() => {
    const active = dragRef.current
    if (!active) return
    restorePreview(active)
    dragRef.current = null
  }, [restorePreview])

  useEffect(() => {
    return () => {
      cancelActiveGesture()
    }
  }, [cancelActiveGesture])

  const applyPreview = (active: NonNullable<typeof dragRef.current>) => {
    if (!active.element) return
    const rect = active.lastRect
    active.element.style.left = `${rect.x0 * 100}%`
    active.element.style.top = `${rect.y0 * 100}%`
    active.element.style.width = `${(rect.x1 - rect.x0) * 100}%`
    active.element.style.height = `${(rect.y1 - rect.y0) * 100}%`
  }

  const schedulePreview = (active: NonNullable<typeof dragRef.current>) => {
    if (active.rafId !== null) return
    active.rafId = requestAnimationFrame(() => {
      active.rafId = null
      if (dragRef.current !== active) return
      applyPreview(active)
    })
  }

  const handleKeyDown = useCanvasKeyboardMovement({
    step: 0.01,
    shiftStep: 0.05,
    resizeStep: 0.01,
    resizeShiftStep: 0.05,
    onMove: useCallback((dx: number, dy: number) => onMove(box, dx, dy), [box, onMove]),
    onResize: useCallback((dw: number, dh: number) => onResize(box, dw, dh), [box, onResize]),
    onDelete: useCallback(() => onRemove(box.id), [box.id, onRemove]),
  })

  const startPointerGesture = (
    event: ReactPointerEvent<HTMLElement>,
    kind: 'move' | RectCorner,
  ) => {
    event.stopPropagation()
    if (event.pointerType === 'mouse' && event.button !== 0) return
    cancelActiveGesture()
    onSelect(box.id)
    event.currentTarget.setPointerCapture?.(event.pointerId)
    const element = boxElRef.current
    const startRect: NormalizedRect = { x0: box.x0, y0: box.y0, x1: box.x1, y1: box.y1 }
    gestureCounterRef.current += 1
    dragRef.current = {
      kind,
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startRect,
      lastRect: startRect,
      gestureId: gestureCounterRef.current,
      element,
      initialLeft: element?.style.left ?? '',
      initialTop: element?.style.top ?? '',
      initialWidth: element?.style.width ?? '',
      initialHeight: element?.style.height ?? '',
      rafId: null,
    }
  }

  const movePointerGesture = (event: ReactPointerEvent<HTMLElement>) => {
    const active = dragRef.current
    if (!active || active.pointerId !== event.pointerId) return
    event.stopPropagation()
    if (pageWidth <= 0 || pageHeight <= 0) return
    const dx = (event.clientX - active.startClientX) / pageWidth
    const dy = (event.clientY - active.startClientY) / pageHeight
    active.lastRect =
      active.kind === 'move'
        ? moveNormalizedRect(active.startRect, dx, dy)
        : resizeNormalizedRectCorner(
            active.startRect,
            active.kind,
            dx,
            dy,
            MIN_RECT_SIZE,
          )
    schedulePreview(active)
  }

  const commitPointerGesture = (event: ReactPointerEvent<HTMLElement>) => {
    const active = dragRef.current
    if (!active || active.pointerId !== event.pointerId) return
    event.stopPropagation()
    restorePreview(active)
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
    const changed =
      active.lastRect.x0 !== active.startRect.x0 ||
      active.lastRect.y0 !== active.startRect.y0 ||
      active.lastRect.x1 !== active.startRect.x1 ||
      active.lastRect.y1 !== active.startRect.y1
    if (!changed) return
    if (active.kind === 'move') {
      onPointerUpdate(
        box,
        active.lastRect,
        'Moved redaction box',
        `pointer-move:${box.id}:${active.gestureId}`,
      )
    } else {
      onPointerUpdate(
        box,
        active.lastRect,
        'Resized redaction box',
        `pointer-resize:${box.id}:${active.kind}:${active.gestureId}`,
      )
    }
  }

  const cancelPointerGesture = (event: ReactPointerEvent<HTMLElement>) => {
    const active = dragRef.current
    if (!active || active.pointerId !== event.pointerId) return
    event.stopPropagation()
    restorePreview(active)
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
    }
  }

  const xPct = Math.round(box.x0 * 100)
  const yPct = Math.round(box.y0 * 100)
  const widthPct = Math.round((box.x1 - box.x0) * 100)
  const heightPct = Math.round((box.y1 - box.y0) * 100)

  // The page wrapper clips overflow, so handles/remove affordances that would hang
  // outside the page near an edge are pulled inside instead of being half-clipped.
  const nearLeft = box.x0 <= 0.02
  const nearRight = box.x1 >= 0.98
  const nearTop = box.y0 <= 0.015
  const nearBottom = box.y1 >= 0.985
  const handlePositionClass = (corner: RectCorner) => {
    const horizontal = corner.includes('w')
      ? nearLeft
        ? 'left-0'
        : '-left-3'
      : nearRight
        ? 'right-0'
        : '-right-3'
    const vertical = corner.startsWith('n')
      ? nearTop
        ? 'top-0'
        : '-top-3'
      : nearBottom
        ? 'bottom-0'
        : '-bottom-3'
    const cursor = corner === 'nw' || corner === 'se' ? 'cursor-nwse-resize' : 'cursor-nesw-resize'
    return `${horizontal} ${vertical} ${cursor}`
  }
  const removeNearTop = box.y0 < 0.045
  const removeNearRight = box.x1 > 0.96

  return (
    <div
      ref={(node) => {
        boxElRef.current = node
        registerRef(box.id, node)
      }}
      tabIndex={tabbable ? 0 : -1}
      role="group"
      aria-roledescription="redaction box"
      aria-label={`Redaction box on page ${box.page + 1}, X ${xPct} percent, Y ${yPct} percent, width ${widthPct} percent, height ${heightPct} percent`}
      onFocus={() => onSelect(box.id)}
      onClick={(event) => {
        event.stopPropagation()
        onSelect(box.id)
      }}
      onPointerDown={(event) => startPointerGesture(event, 'move')}
      onPointerMove={movePointerGesture}
      onPointerUp={commitPointerGesture}
      onPointerCancel={cancelPointerGesture}
      onLostPointerCapture={cancelPointerGesture}
      onKeyDown={handleKeyDown}
      className={`pointer-events-auto touch-none cursor-move absolute border-[1.5px] bg-[rgba(212,101,55,0.25)] focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 ${
        selected
          ? 'border-accent ring-2 ring-accent/70'
          : 'border-[var(--accent-signal)]'
      }`}
      style={{
        left: `${box.x0 * 100}%`,
        top: `${box.y0 * 100}%`,
        width: `${(box.x1 - box.x0) * 100}%`,
        height: `${(box.y1 - box.y0) * 100}%`,
      }}
    >
      {selected &&
        CORNER_HANDLES.map(({ corner, label }) => (
          <button
            key={corner}
            type="button"
            tabIndex={-1}
            data-testid={`resize-handle-${corner}`}
            aria-label={label}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => startPointerGesture(event, corner)}
            onPointerMove={movePointerGesture}
            onPointerUp={commitPointerGesture}
            onPointerCancel={cancelPointerGesture}
            onLostPointerCapture={cancelPointerGesture}
            className={`pointer-events-auto touch-none absolute ${handlePositionClass(corner)} flex h-6 w-6 min-h-6 min-w-6 items-center justify-center rounded-full border-2 border-white bg-accent shadow-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1`}
          />
        ))}
      <button
        type="button"
        tabIndex={selected ? 0 : -1}
        aria-label="Remove redaction box"
        onClick={(event) => {
          event.stopPropagation()
          onRemove(box.id)
        }}
        onKeyDown={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
        className={`pointer-events-auto absolute ${removeNearRight ? 'right-1' : '-right-3'} ${
          removeNearTop ? 'top-1' : selected ? '-top-9' : '-top-3'
        } flex h-6 w-6 min-h-6 min-w-6 items-center justify-center rounded-full border border-white bg-danger text-white shadow-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1`}
      >
        <X className="h-3 w-3" aria-hidden="true" />
      </button>
    </div>
  )
})

export default function RedactPage() {
  const [file, setFile] = useState<File | null>(null)
  const [mode, setMode] = useState<PdfViewerMode>('draw')
  const [zoom, setZoom] = useState(1)
  const [boxes, dispatch] = useReducer(reducer, INITIAL)
  const [pageCount, setPageCount] = useState(1)
  const [matches, setMatches] = useState<PiiMatch[]>([])
  const [scannedPages, setScannedPages] = useState<number[]>([])
  const [truncated, setTruncated] = useState(false)
  const [timedOut, setTimedOut] = useState(false)
  const [detecting, setDetecting] = useState(false)
  const [detectError, setDetectError] = useState<string | null>(null)
  const [hasDetected, setHasDetected] = useState(false)
  const [categories, setCategories] = useState<string[]>(PII_CATEGORIES.map(([id]) => id))
  const [customTerms, setCustomTerms] = useState<string[]>([])
  const [customTermInput, setCustomTermInput] = useState('')
  const [wholeWord, setWholeWord] = useState(false)
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [useRegex, setUseRegex] = useState(false)
  const [stripMetadata, setStripMetadata] = useState(true)
  const [fillColor, setFillColor] = useState('#000000')
  const [mobileSettingsOpen, setMobileSettingsOpen] = useState(false)
  const [ocrConfirmOpen, setOcrConfirmOpen] = useState(false)
  const boxCounter = useRef(0)
  const boxCountRef = useRef(boxes.present.length)
  const boxElementRefs = useRef(new Map<string, HTMLDivElement>())
  const pendingFocusBoxIdRef = useRef<string | null>(null)
  const commitTextSelectionRef = useRef<(() => boolean) | null>(null)
  const scrollToPageRef = useRef<((pageIndex: number) => boolean) | null>(null)
  const activePageRef = useRef(0)
  const selectedBoxSectionRef = useRef<HTMLDivElement>(null)
  const focusSelectedBoxOnOpenRef = useRef(false)
  const pendingJumpPageRef = useRef<number | null>(null)
  const { announcement: liveStatus, announce } = useCanvasLiveAnnouncement(250)

  const job = useFileJob<ApplyArgs>(applySubmitter)
  const { ocrBusy, ocrError, clearOcrError, handoffToOcr } = useToolHandoffs('/redact')
  const hasDetectCriteria =
    categories.length > 0 || customTerms.length > 0 || customTermInput.trim().length > 0

  const selectedBoxId = boxes.selectedBoxId
  const matchIds = new Set(boxes.present.map((box) => box.matchId).filter(Boolean))
  const selectedBox = boxes.present.find((box) => box.id === selectedBoxId) ?? null

  useEffect(() => {
    boxCountRef.current = boxes.present.length
  }, [boxes.present.length])

  const handleSelectBox = useCallback((id: string | null) => {
    dispatch({ type: 'select', id })
  }, [])

  const registerBoxRef = useCallback((id: string, node: HTMLDivElement | null) => {
    if (node) {
      boxElementRefs.current.set(id, node)
    } else {
      boxElementRefs.current.delete(id)
    }
  }, [])

  useEffect(() => {
    const pendingId = pendingFocusBoxIdRef.current
    if (!pendingId) return
    const node = boxElementRefs.current.get(pendingId)
    if (node) {
      node.focus()
      pendingFocusBoxIdRef.current = null
    }
  }, [boxes.present, selectedBoxId])

  const announceBox = useCallback(
    (prefix: string, box: Pick<RedactionBox, 'page' | 'x0' | 'y0' | 'x1' | 'y1'>) => {
      const x = Math.round(box.x0 * 100)
      const y = Math.round(box.y0 * 100)
      const w = Math.round((box.x1 - box.x0) * 100)
      const h = Math.round((box.y1 - box.y0) * 100)
      announce(`${prefix} on page ${box.page + 1}: X ${x}%, Y ${y}%, width ${w}%, height ${h}%`)
    },
    [announce],
  )

  const addBoxes = useCallback(
    (incoming: NormalizedRect[], page: number, source: RedactionBox['source']) => {
      if (!incoming.length) return
      const available = Math.max(0, 500 - boxCountRef.current)
      if (!available) {
        setDetectError('You can add at most 500 redaction boxes per job.')
        return
      }
      const created = incoming.slice(0, available).map((rect) => {
        boxCounter.current += 1
        return {
          ...clampNormalizedRect(rect),
          id: `b_${boxCounter.current}`,
          page,
          source,
        }
      })
      boxCountRef.current += created.length
      dispatch({ type: 'add', boxes: created, selectLast: true })
      const last = created[created.length - 1]
      if (last) {
        announceBox('Added redaction box', last)
      }
    },
    [announceBox],
  )

  const handleDrawBox = useCallback(
    (page: number, rect: NormalizedRect) => {
      addBoxes([rect], page, 'manual')
    },
    [addBoxes],
  )

  const handleTextSelection = useCallback(
    (page: number, rects: NormalizedRect[]) => {
      addBoxes(rects, page, 'text')
    },
    [addBoxes],
  )

  const handleDocumentLoaded = useCallback((count: number) => {
    setPageCount(Math.max(1, count))
  }, [])

  const handleActivePageChange = useCallback((pageIndex: number) => {
    activePageRef.current = pageIndex
  }, [])

  const handleAddManualBox = useCallback(() => {
    const available = Math.max(0, 500 - boxCountRef.current)
    if (!available) {
      setDetectError('You can add at most 500 redaction boxes per job.')
      return
    }
    const rawTargetPage = selectedBox ? selectedBox.page : activePageRef.current
    const targetPage = Math.max(0, Math.min(pageCount - 1, rawTargetPage))
    boxCounter.current += 1
    const created: RedactionBox = {
      ...createCenteredNormalizedRect(0.5, 0.5, 0.25, 0.1),
      id: `b_${boxCounter.current}`,
      page: targetPage,
      source: 'manual',
    }
    boxCountRef.current += 1
    dispatch({ type: 'add', boxes: [created], selectLast: true })
    pendingFocusBoxIdRef.current = created.id
    if (mobileSettingsOpen) {
      pendingJumpPageRef.current = targetPage
    } else {
      scrollToPageRef.current?.(targetPage)
    }
    announceBox('Added redaction box', created)
  }, [announceBox, mobileSettingsOpen, pageCount, selectedBox])

  const updateBox = useCallback(
    (
      box: RedactionBox,
      patch: BoxUpdatePatch,
      verb = 'Updated redaction box',
      coalesceKey?: string,
    ) => {
      const clamped = clampNormalizedRect({
        x0: patch.x0 ?? box.x0,
        y0: patch.y0 ?? box.y0,
        x1: patch.x1 ?? box.x1,
        y1: patch.y1 ?? box.y1,
      })
      const nextPage =
        typeof patch.page === 'number' ? Math.max(0, Math.floor(patch.page)) : box.page
      dispatch({
        type: 'update',
        id: box.id,
        patch: { ...clamped, page: nextPage },
        coalesceKey,
      })
      announceBox(verb, { ...clamped, page: nextPage })
    },
    [announceBox],
  )

  const handleMoveBox = useCallback(
    (box: RedactionBox, dx: number, dy: number) => {
      const next = moveNormalizedRect(box, dx, dy)
      // Keyboard repeats, nudges, and numeric typing for one box are one gesture.
      updateBox(box, next, 'Moved redaction box', `move:${box.id}`)
    },
    [updateBox],
  )

  const handleResizeBox = useCallback(
    (box: RedactionBox, dw: number, dh: number) => {
      const next = resizeNormalizedRect(box, dw, dh, MIN_RECT_SIZE)
      updateBox(box, next, 'Resized redaction box', `resize:${box.id}`)
    },
    [updateBox],
  )

  const handleRemoveBox = useCallback(
    (id: string) => {
      dispatch({ type: 'remove', id })
      announce('Removed redaction box')
    },
    [announce],
  )

  const handleRegisterCommitTextSelection = useCallback((commit: (() => boolean) | null) => {
    commitTextSelectionRef.current = commit
  }, [])

  const handleRegisterScrollToPage = useCallback(
    (scrollToPage: ((pageIndex: number) => boolean) | null) => {
      scrollToPageRef.current = scrollToPage
    },
    [],
  )

  const handleCommitSelectedText = useCallback(() => {
    const committed = commitTextSelectionRef.current?.() ?? false
    if (!committed) {
      announce('No text selected. Highlight text on a page first.')
    }
  }, [announce])

  const focusSelectedBoxSection = useCallback(() => {
    const section = selectedBoxSectionRef.current
    if (!section) return
    if (typeof section.scrollIntoView === 'function') {
      section.scrollIntoView({ block: 'start' })
    }
    section.focus()
  }, [])

  const handleEditSelectedBoxMobile = useCallback(() => {
    if (mobileSettingsOpen) {
      focusSelectedBoxSection()
      return
    }
    focusSelectedBoxOnOpenRef.current = true
    setMobileSettingsOpen(true)
  }, [mobileSettingsOpen, focusSelectedBoxSection])

  useEffect(() => {
    if (!mobileSettingsOpen || !focusSelectedBoxOnOpenRef.current) return
    focusSelectedBoxOnOpenRef.current = false
    focusSelectedBoxSection()
  }, [mobileSettingsOpen, focusSelectedBoxSection])

  useEffect(() => {
    if (mobileSettingsOpen || pendingJumpPageRef.current === null) return
    const targetPage = pendingJumpPageRef.current
    pendingJumpPageRef.current = null
    scrollToPageRef.current?.(targetPage)
  }, [mobileSettingsOpen])

  const handleJumpToMatch = useCallback(
    (match: PiiMatch) => {
      const activeBox = boxes.present.find((box) => box.matchId === match.id)
      if (activeBox) {
        dispatch({ type: 'select', id: activeBox.id })
      }
      if (mobileSettingsOpen) {
        pendingJumpPageRef.current = match.page
        setMobileSettingsOpen(false)
      } else {
        scrollToPageRef.current?.(match.page)
      }
      announce(`Jumped to ${match.category} match on page ${match.page + 1}`)
    },
    [announce, boxes.present, mobileSettingsOpen],
  )

  const toggleMatch = (match: PiiMatch) => {
    if (matchIds.has(match.id)) {
      dispatch({ type: 'remove-match', matchId: match.id })
    } else {
      const incoming = matchBoxes(match, 'pii')
      const available = Math.max(0, 500 - boxes.present.length)
      dispatch({
        type: 'add',
        boxes: incoming.slice(0, available),
      })
    }
  }

  const commitCustomTerms = (incoming: string[]) => {
    const cleaned = incoming.map((item) => item.trim()).filter(Boolean)
    if (!cleaned.length) return
    const next = [...customTerms]
    let overflow = false
    for (const term of cleaned) {
      if (next.includes(term)) continue
      if (next.length >= MAX_CUSTOM_TERMS) {
        overflow = true
        break
      }
      next.push(term)
    }
    setHasDetected(false)
    setCustomTerms(next)
    setDetectError(overflow ? `You can add at most ${MAX_CUSTOM_TERMS} custom terms.` : null)
  }

  const removeCustomTerm = (term: string) => {
    setHasDetected(false)
    setDetectError(null)
    setCustomTerms((current) => current.filter((item) => item !== term))
  }

  const detect = async () => {
    if (!file || detecting) return
    const pendingTerm = customTermInput.trim()
    let terms = customTerms
    if (pendingTerm) {
      if (!customTerms.includes(pendingTerm)) {
        if (customTerms.length >= MAX_CUSTOM_TERMS) {
          setDetectError(`You can add at most ${MAX_CUSTOM_TERMS} custom terms.`)
          return
        }
        terms = [...customTerms, pendingTerm]
        setCustomTerms(terms)
      }
      setCustomTermInput('')
    }
    if (!categories.length && !terms.length) {
      setDetectError('Choose at least one category or enter a custom term.')
      return
    }
    setDetecting(true)
    setDetectError(null)
    clearOcrError()
    setHasDetected(false)
    setTimedOut(false)
    try {
      const response = await submitJob(
        '/api/v1/redact/detect-pii',
        buildSingleFileFormData(file, {
          categories: JSON.stringify(categories),
          custom_terms: JSON.stringify(terms),
          whole_word: wholeWord,
          case_sensitive: caseSensitive,
          use_regex: useRegex,
        }),
      )
      if (!response.ok) {
        let detail: string | null = null
        try {
          detail = detailToMessage(await response.json())
        } catch {
          // HTML/proxy errors fall back to the status sentence.
        }
        setDetectError(messageForStatus(response.status, detail))
        return
      }
      const payload = (await response.json()) as {
        matches?: PiiMatch[]
        scanned_pages?: number[]
        truncated?: boolean
        page_count?: number
      }
      const found = payload.matches ?? []
      setMatches(found)
      setHasDetected(true)
      setScannedPages(payload.scanned_pages ?? [])
      setTruncated(Boolean(payload.truncated))
      setTimedOut(Boolean((payload as { timed_out?: boolean }).timed_out))
      const available = Math.max(
        0,
        500 - boxes.present.filter((box) => box.source !== 'pii').length,
      )
      dispatch({
        type: 'replace-pii',
        boxes: found.flatMap((match) => matchBoxes(match, 'pii')).slice(0, available),
      })
    } catch {
      setDetectError('Could not reach the server. Check your connection and try again.')
    } finally {
      setDetecting(false)
    }
  }

  const handleFileAccepted = useCallback(
    (next: File) => {
      setFile(next)
      setZoom(1)
      setPageCount(1)
      setMatches([])
      setScannedPages([])
      setTruncated(false)
      setTimedOut(false)
      setDetectError(null)
      setHasDetected(false)
      setMobileSettingsOpen(false)
      setOcrConfirmOpen(false)
      clearOcrError()
      focusSelectedBoxOnOpenRef.current = false
      pendingJumpPageRef.current = null
      activePageRef.current = 0
      boxCountRef.current = 0
      dispatch({ type: 'reset' })
    },
    [clearOcrError],
  )

  const handleReset = () => {
    setFile(null)
    setZoom(1)
    setPageCount(1)
    setMatches([])
    setScannedPages([])
    setTruncated(false)
    setTimedOut(false)
    setDetectError(null)
    setHasDetected(false)
    setMobileSettingsOpen(false)
    setOcrConfirmOpen(false)
    clearOcrError()
    focusSelectedBoxOnOpenRef.current = false
    pendingJumpPageRef.current = null
    activePageRef.current = 0
    boxCountRef.current = 0
    dispatch({ type: 'reset' })
    job.reset()
  }

  const handleOcrHandoff = () => {
    if (!file || ocrBusy) return
    if (boxes.present.length > 0) {
      setOcrConfirmOpen(true)
      return
    }
    void handoffToOcr(file)
  }

  const handleConfirmOcrHandoff = () => {
    setOcrConfirmOpen(false)
    if (!file) return
    void handoffToOcr(file)
  }

  const handleApply = async () => {
    if (!file || !boxes.present.length) return
    clearOcrError()
    await job.submit({
      file,
      redactions: boxes.present,
      strip_metadata: stripMetadata,
      fill_color: fillColor,
    })
  }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEditableElement(event.target)) return
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        dispatch({ type: event.shiftKey ? 'redo' : 'undo' })
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y') {
        event.preventDefault()
        dispatch({ type: 'redo' })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const renderPageOverlay = useCallback(
    (_pageIndex: number, width: number, height: number, data: unknown) => {
      const overlay = data as PageOverlayData | undefined
      if (!overlay || !overlay.boxes.length) return null
      return (
        <>
          {overlay.boxes.map((box) => (
            <RedactionBoxOverlayItem
              key={box.id}
              box={box}
              pageWidth={width}
              pageHeight={height}
              selected={box.id === overlay.selectedId}
              tabbable={box.id === overlay.tabbableId}
              registerRef={registerBoxRef}
              onSelect={handleSelectBox}
              onMove={handleMoveBox}
              onResize={handleResizeBox}
              onPointerUpdate={updateBox}
              onRemove={handleRemoveBox}
            />
          ))}
        </>
      )
    },
    [handleMoveBox, handleRemoveBox, handleResizeBox, handleSelectBox, registerBoxRef, updateBox],
  )

  const renderOverlay = useCallback(
    (pageIndex: number, width: number, height: number) =>
      renderPageOverlay(pageIndex, width, height, boxes.pageOverlays.get(pageIndex)),
    [boxes.pageOverlays, renderPageOverlay],
  )

  return (
    <>
      <ToolShell
        icon={<Highlighter className="h-5 w-5" />}
        title="True Redact"
        subtitle="Permanently remove text, images, links, form fields, and hidden metadata."
        accept={{ 'application/pdf': ['.pdf'] }}
        file={file}
        onFileAccepted={handleFileAccepted}
        onReset={handleReset}
        onRetry={job.reset}
        hasUnsavedChanges={boxes.present.length > 0}
        replaceAccept="application/pdf,.pdf"
        fileMeta={
          file
            ? `${boxes.present.length} box${boxes.present.length === 1 ? '' : 'es'}${
                scannedPages.length ? ` · ${scannedPages.length} scanned` : ''
              }`
            : undefined
        }
        job={job}
        busyMessage="Applying irreversible redactions..."
        doneTitle="Redaction complete"
        doneBody="The redacted PDF is ready. Download it and verify the result."
        downloadLabel="Download redacted PDF"
        enablePdfPreview
        previewFileName={job.fileName ?? 'redacted.pdf'}
        enableResultCompare
        errorTitle="Redaction failed"
        dropzoneHint="Up to 300 pages. Detected sensitive information is review-only until you apply the redactions."
        onSubmit={() => void handleApply()}
        submitLabel="Apply Redaction"
        submitDisabled={!boxes.present.length || job.isSubmitting}
        submitHint={`${boxes.present.length}/500 boxes · irreversible`}
        mobileLayout="canvas-first"
        mobileSettingsLabel="Redaction tools"
        mobileSettingsOpen={mobileSettingsOpen}
        onMobileSettingsOpenChange={setMobileSettingsOpen}
        mobileQuickBar={
          <div data-testid="redact-mobile-quick-bar" className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2 py-0.5">
              <div
                role="group"
                aria-label="Selection mode"
                className="flex items-center gap-1 rounded-full border border-card-border bg-surface p-1"
              >
                {(
                  [
                    ['idle', 'Pan'],
                    ['draw', 'Draw'],
                    ['select-text', 'Text'],
                  ] as const
                ).map(([value, label]) => {
                  const active = mode === value
                  return (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setMode(value)}
                      className={`inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border px-3 py-1 text-xs font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        active
                          ? 'border-accent bg-accent/15 text-accent-text'
                          : 'border-transparent text-muted hover:text-foreground'
                      }`}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => dispatch({ type: 'undo' })}
                  disabled={!boxes.past.length}
                  className="inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg border border-card-border bg-surface text-foreground transition-colors hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-40"
                  aria-label="Undo"
                >
                  <Undo2 className="h-4 w-4" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => dispatch({ type: 'redo' })}
                  disabled={!boxes.future.length}
                  className="inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg border border-card-border bg-surface text-foreground transition-colors hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-40"
                  aria-label="Redo"
                >
                  <Redo2 className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            </div>
            {(mode === 'select-text' || selectedBox) && (
              <div className="overflow-hidden rounded-xl border border-card-border bg-surface shadow-sm">
                {mode === 'select-text' && (
                  <div data-testid="redact-mobile-text-commit" className="p-2.5">
                    <button
                      type="button"
                      onClick={handleCommitSelectedText}
                      className="inline-flex min-h-9 w-full cursor-pointer items-center justify-center gap-2 rounded-lg border border-accent bg-accent/15 px-3 py-2 text-xs font-semibold text-accent-text transition-colors hover:bg-accent/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      <Check className="h-4 w-4" aria-hidden="true" />
                      <span>Redact selected text</span>
                    </button>
                  </div>
                )}
                {selectedBox && (
                  <div
                    role="group"
                    aria-label={`Page ${selectedBox.page + 1} box actions`}
                    data-testid="redact-mobile-box-actions"
                    className={`flex items-center justify-between gap-2 px-3 py-2 ${
                      mode === 'select-text' ? 'border-t border-border bg-surface-2/40' : ''
                    }`}
                  >
                    <span className="min-w-0 truncate text-xs font-medium text-muted">
                      Page {selectedBox.page + 1} box selected
                    </span>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={handleEditSelectedBoxMobile}
                        className="inline-flex h-9 min-w-9 cursor-pointer items-center justify-center rounded-full border border-border bg-surface-2 px-3 text-xs font-medium text-foreground transition-colors hover:bg-border/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => handleRemoveBox(selectedBox.id)}
                        className="inline-flex h-9 min-w-9 cursor-pointer items-center justify-center gap-1 rounded-full border border-danger/30 bg-danger-subtle px-3 text-xs font-medium text-danger transition-colors hover:bg-danger/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Remove</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        }
        settings={
          <>
            <div className="rounded-xl border border-border bg-surface p-3">
              <SegmentedControl
                label="Selection mode"
                options={[
                  {
                    value: 'idle',
                    label: 'Pan',
                    icon: <Hand className="h-3.5 w-3.5" aria-hidden="true" />,
                  },
                  {
                    value: 'draw',
                    label: 'Draw box',
                    icon: <MousePointer2 className="h-3.5 w-3.5" aria-hidden="true" />,
                  },
                  {
                    value: 'select-text',
                    label: 'Select text',
                    icon: <ScanSearch className="h-3.5 w-3.5" aria-hidden="true" />,
                  },
                ]}
                value={mode}
                onChange={setMode}
                className="flex flex-col gap-2"
                labelClassName="text-[13px] font-semibold"
                groupClassName="grid grid-cols-3 gap-1.5"
                optionClassName={(selected) =>
                  `inline-flex min-h-9 items-center justify-center gap-1 rounded-lg border px-1.5 py-1 text-[11px] font-semibold leading-tight cursor-pointer ${
                    selected ? 'border-accent bg-accent/10 text-accent-text' : 'border-border'
                  }`
                }
              />
              <button
                type="button"
                onClick={handleAddManualBox}
                disabled={boxes.present.length >= 500}
                className="mt-2 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-3 text-xs font-semibold text-foreground hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50 cursor-pointer transition-colors"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Add redaction box
              </button>
              {mode === 'select-text' && (
                <button
                  type="button"
                  onClick={handleCommitSelectedText}
                  className="mt-2 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg border border-accent bg-accent/10 px-3 text-xs font-semibold text-accent-text hover:bg-accent/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer transition-colors"
                >
                  <Check className="h-3.5 w-3.5" aria-hidden="true" /> Redact selected text
                </button>
              )}
              <p className="mt-2 text-[11px] leading-relaxed text-muted">
                {mode === 'idle'
                  ? 'Drag anywhere to pan without drawing new boxes. Dragging a box itself moves it — use its corner handles to resize.'
                  : mode === 'draw'
                    ? 'Drag or tap a page to place a box, or add one below and adjust with arrow keys.'
                    : 'Highlight text and press Enter or click Redact selected text to snap tight boxes.'}
              </p>
            </div>

            {selectedBox && (
              <div
                ref={selectedBoxSectionRef}
                tabIndex={-1}
                data-testid="selected-box-section"
                className="rounded-xl border border-border bg-surface p-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="text-[13px] font-semibold">Selected box</p>
                  <button
                    type="button"
                    onClick={() => handleRemoveBox(selectedBox.id)}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-border px-2 text-[11px] font-semibold text-danger hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent cursor-pointer"
                  >
                    <X className="h-3 w-3" aria-hidden="true" /> Remove
                  </button>
                </div>
                <CanvasPositionControls
                  idPrefix="redact-box"
                  targetLabel="redaction box"
                  page={selectedBox.page + 1}
                  pageCount={Math.max(pageCount, selectedBox.page + 1)}
                  onChangePage={(nextPage) =>
                    updateBox(selectedBox, { page: nextPage - 1 }, 'Moved redaction box')
                  }
                  x={selectedBox.x0 * 100}
                  y={selectedBox.y0 * 100}
                  width={(selectedBox.x1 - selectedBox.x0) * 100}
                  height={(selectedBox.y1 - selectedBox.y0) * 100}
                  onChangeX={(pct) => {
                    const next = moveNormalizedRect(
                      selectedBox,
                      pct / 100 - selectedBox.x0,
                      0,
                    )
                    updateBox(selectedBox, next, 'Moved redaction box', `move:${selectedBox.id}`)
                  }}
                  onChangeY={(pct) => {
                    const next = moveNormalizedRect(
                      selectedBox,
                      0,
                      pct / 100 - selectedBox.y0,
                    )
                    updateBox(selectedBox, next, 'Moved redaction box', `move:${selectedBox.id}`)
                  }}
                  onChangeWidth={(pct) => {
                    const next = clampNormalizedRect(
                      { ...selectedBox, x1: selectedBox.x0 + pct / 100 },
                      MIN_RECT_SIZE,
                    )
                    updateBox(selectedBox, next, 'Resized redaction box', `resize:${selectedBox.id}`)
                  }}
                  onChangeHeight={(pct) => {
                    const next = clampNormalizedRect(
                      { ...selectedBox, y1: selectedBox.y0 + pct / 100 },
                      MIN_RECT_SIZE,
                    )
                    updateBox(selectedBox, next, 'Resized redaction box', `resize:${selectedBox.id}`)
                  }}
                  onNudge={(dx, dy) => handleMoveBox(selectedBox, dx / 100, dy / 100)}
                />
                <p className="mt-2 text-[11px] leading-relaxed text-muted">
                  Focus a box to move with Arrow keys (Shift for 5%), resize with Alt+Arrows, or remove with Delete.
                </p>
              </div>
            )}

            <div className="rounded-xl border border-border bg-surface p-3">
              <p className="mb-2 text-[13px] font-semibold">Auto-detect sensitive info</p>
              <div className="grid grid-cols-2 gap-2">
                {PII_CATEGORIES.map(([id, label]) => (
                  <label key={id} className="flex min-h-6 cursor-pointer items-center gap-2 text-xs text-muted">
                    <input
                      type="checkbox"
                      checked={categories.includes(id)}
                      onChange={(event) => {
                        setHasDetected(false)
                        setCategories((current) =>
                          event.target.checked
                            ? [...current, id]
                            : current.filter((item) => item !== id),
                        )
                      }}
                      className="h-4 w-4 accent-[var(--accent-signal)]"
                    />
                    {label}
                  </label>
                ))}
              </div>
              <FormField
                label="Custom terms"
                className="mt-2.5 flex min-w-0 flex-col gap-1 border-t border-border pt-2.5"
                labelClassName="text-[11px] font-semibold text-muted"
              >
                {(fieldProps) => (
                  <div className="flex min-h-9 flex-wrap items-center gap-1 rounded-lg border border-input-border bg-background p-1.5 focus-within:border-accent focus-within:ring-2 focus-within:ring-ring">
                    {customTerms.map((term) => (
                      <span
                        key={term}
                        className={`inline-flex max-w-full items-center gap-1 rounded border border-border bg-surface px-1.5 py-0.5 text-[11px] text-foreground ${
                          useRegex ? 'font-mono' : ''
                        }`}
                      >
                        <span className="break-all">{term}</span>
                        <button
                          type="button"
                          aria-label={`Remove ${term}`}
                          onClick={() => removeCustomTerm(term)}
                          className="inline-flex min-h-6 min-w-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          <X className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </span>
                    ))}
                    <input
                      {...fieldProps}
                      type="text"
                      value={customTermInput}
                      onChange={(event) => {
                        setHasDetected(false)
                        setCustomTermInput(event.target.value)
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          if (customTermInput.trim()) {
                            commitCustomTerms([customTermInput])
                            setCustomTermInput('')
                          }
                        } else if (
                          event.key === 'Backspace' &&
                          !customTermInput &&
                          customTerms.length > 0
                        ) {
                          setHasDetected(false)
                          setDetectError(null)
                          setCustomTerms((current) => current.slice(0, -1))
                        }
                      }}
                      onPaste={(event) => {
                        const pasted = event.clipboardData.getData('text')
                        if (/[\r\n]/.test(pasted)) {
                          event.preventDefault()
                          commitCustomTerms(pasted.split(/\r?\n/))
                        }
                      }}
                      placeholder="Type a term and press Enter"
                      className="min-w-[140px] flex-1 bg-transparent px-1 py-0.5 text-xs text-foreground placeholder:text-muted focus:outline-none"
                    />
                  </div>
                )}
              </FormField>
              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                <label className="flex min-h-6 cursor-pointer items-center gap-1.5 text-xs text-muted">
                  <input
                    type="checkbox"
                    checked={wholeWord}
                    onChange={(event) => {
                      setHasDetected(false)
                      setDetectError(null)
                      setWholeWord(event.target.checked)
                    }}
                    className="h-4 w-4 accent-[var(--accent-signal)]"
                  />
                  Whole word
                </label>
                <label className="flex min-h-6 cursor-pointer items-center gap-1.5 text-xs text-muted">
                  <input
                    type="checkbox"
                    checked={caseSensitive}
                    onChange={(event) => {
                      setHasDetected(false)
                      setDetectError(null)
                      setCaseSensitive(event.target.checked)
                    }}
                    className="h-4 w-4 accent-[var(--accent-signal)]"
                  />
                  Case sensitive
                </label>
                <label className="flex min-h-6 cursor-pointer items-center gap-1.5 text-xs text-muted">
                  <input
                    type="checkbox"
                    checked={useRegex}
                    onChange={(event) => {
                      setHasDetected(false)
                      setDetectError(null)
                      setUseRegex(event.target.checked)
                    }}
                    className="h-4 w-4 accent-[var(--accent-signal)]"
                  />
                  Use regex
                </label>
              </div>
              {useRegex && (
                <p className="mt-1.5 text-[11px] leading-relaxed text-muted">
                  RE2 syntax: \d, \w and \b match ASCII only, $ matches at the very end of
                  text, and lookarounds/backreferences are rejected.
                </p>
              )}
              <button
                type="button"
                onClick={() => void detect()}
                disabled={detecting || !hasDetectCriteria}
                className="mt-2 inline-flex h-9 w-full items-center justify-center gap-1.5 rounded-lg bg-accent px-3 text-xs font-semibold text-accent-foreground disabled:opacity-50"
              >
                {detecting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ScanSearch className="h-3.5 w-3.5" />}
                {detecting ? 'Scanning…' : 'Scan for sensitive info'}
              </button>
              {detectError && <p className="mt-2 text-[11px] text-danger">{detectError}</p>}
              {hasDetected && !detecting && matches.length === 0 && !timedOut && (
                <p
                  role="status"
                  className="mt-2 rounded-lg border border-border bg-background px-2.5 py-2 text-[11px] leading-relaxed text-muted"
                >
                  No sensitive information found for the selected categories. Draw boxes
                  manually or enable more categories.
                </p>
              )}
              {timedOut && (
                <p className="mt-2 text-[11px] text-warning">Scan stopped early; showing partial results.</p>
              )}
              {truncated && !timedOut && (
                <p className="mt-2 text-[11px] text-warning">Only the first 500 matches are shown.</p>
              )}
              {scannedPages.length > 0 && (
                <div className="mt-2 rounded-lg border border-warning/40 bg-warning-subtle px-2.5 py-2 text-[11px] text-warning">
                  <p className="flex items-start gap-1.5">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      Pages {scannedPages.map((page) => page + 1).join(', ')} are scanned — draw
                      boxes manually or run OCR first.
                    </span>
                  </p>
                  <button
                    type="button"
                    disabled={!file || Boolean(ocrBusy)}
                    onClick={handleOcrHandoff}
                    className="mt-1.5 inline-flex h-7 items-center gap-1 rounded-md bg-accent px-2 text-[11px] font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
                  >
                    <Eye className="h-3 w-3" aria-hidden="true" />{' '}
                    {ocrBusy ? 'Opening OCR PDF...' : 'Run OCR first'}
                  </button>
                  {ocrError ? (
                    <AlertBanner tone="danger" className="mt-2" onDismiss={clearOcrError}>
                      {ocrError}
                    </AlertBanner>
                  ) : null}
                </div>
              )}
            </div>

            {matches.length > 0 && (
              <div className="rounded-xl border border-border bg-surface p-3">
                <div className="mb-2 flex items-center justify-between">
                  <p className="text-[13px] font-semibold">Detected matches</p>
                  <span className="font-mono text-[10px] text-muted">{matches.length}</span>
                </div>
                <div className="max-h-64 space-y-1.5 overflow-y-auto pr-1">
                  {matches.map((match) => (
                    <div
                      key={match.id}
                      className="flex items-center gap-2 rounded-lg border border-border bg-background px-2 py-1.5"
                    >
                      <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 py-0.5">
                        <input
                          type="checkbox"
                          checked={matchIds.has(match.id)}
                          onChange={() => toggleMatch(match)}
                          className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--accent-signal)]"
                        />
                        <span className="min-w-0">
                          <span className="block truncate font-mono text-[10px] uppercase text-muted">
                            {match.category} · page {match.page + 1}
                          </span>
                          <span className="block truncate text-[11px] text-foreground">{match.preview}</span>
                        </span>
                      </label>
                      <button
                        type="button"
                        onClick={() => handleJumpToMatch(match)}
                        aria-label={`View ${match.category} match on page ${match.page + 1}`}
                        className="inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border bg-surface px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        View
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="rounded-xl border border-border bg-surface p-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[13px] font-semibold">Redaction options</p>
                <div className="flex gap-1">
                  <button
                    type="button"
                    onClick={() => dispatch({ type: 'undo' })}
                    disabled={!boxes.past.length}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border disabled:opacity-40"
                    aria-label="Undo"
                  >
                    <Undo2 className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => dispatch({ type: 'redo' })}
                    disabled={!boxes.future.length}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border disabled:opacity-40"
                    aria-label="Redo"
                  >
                    <Redo2 className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => dispatch({ type: 'clear' })}
                    disabled={boxes.present.length === 0}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border text-danger disabled:opacity-40"
                    aria-label="Clear all"
                  >
                    <Eraser className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
              <label className="mt-2 flex min-h-6 cursor-pointer items-center justify-between gap-2 text-xs text-muted">
                <span>Strip metadata &amp; thumbnails</span>
                <input
                  type="checkbox"
                  checked={stripMetadata}
                  onChange={(event) => setStripMetadata(event.target.checked)}
                  className="h-4 w-4 accent-[var(--accent-signal)]"
                />
              </label>
              <label className="mt-2 flex items-center justify-between gap-2 text-xs text-muted">
                <span>Fill color</span>
                <input
                  type="color"
                  value={fillColor}
                  onChange={(event) => setFillColor(event.target.value)}
                  className="h-7 w-10 rounded border border-input-border bg-background"
                />
              </label>
            </div>
          </>
        }
        preview={{
          title: 'Document preview',
          aside: `${boxes.present.length} box${boxes.present.length === 1 ? '' : 'es'}`,
          children: (
            <>
              <PdfCanvasViewer
                file={file!}
                mode={mode}
                zoom={zoom}
                onZoomChange={setZoom}
                renderOverlay={renderOverlay}
                pageOverlayData={boxes.pageOverlays}
                renderPageOverlay={renderPageOverlay}
                onDrawBox={handleDrawBox}
                onTextSelection={handleTextSelection}
                onDocumentLoaded={handleDocumentLoaded}
                onActivePageChange={handleActivePageChange}
                registerCommitTextSelection={handleRegisterCommitTextSelection}
                registerScrollToPage={handleRegisterScrollToPage}
                onFileUnlocked={handleFileAccepted}
                onChooseAnotherFile={handleReset}
                unlockRoute="/redact"
                unlockActionVerb="redacting"
              />
              <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
                {liveStatus}
              </div>
            </>
          ),
        }}
      />
      <ConfirmDialog
        open={ocrConfirmOpen}
        title="Open OCR PDF and discard redactions?"
        description={`You have ${boxes.present.length} unsaved redaction ${
          boxes.present.length === 1 ? 'box' : 'boxes'
        }. Opening OCR PDF will leave True Redact and discard them.`}
        confirmLabel="Discard and open OCR"
        cancelLabel="Keep editing"
        tone="danger"
        onConfirm={handleConfirmOcrHandoff}
        onCancel={() => setOcrConfirmOpen(false)}
      />
    </>
  )
}
