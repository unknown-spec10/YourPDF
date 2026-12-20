'use client'

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react'
import dynamic from 'next/dynamic'
import { ChevronLeft, ChevronRight, Crop as CropIcon, Minus, Plus, Redo2, Undo2 } from 'lucide-react'
import InlinePdfUnlockCard from '@/components/pdf/InlinePdfUnlockCard'
import type { NormalizedRect } from '@/components/pdf/PdfCanvasViewer'
import { usePdfDocument } from '@/components/pdf/usePdfDocument'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import SegmentedControl from '@/components/tool/SegmentedControl'
import ToolShell from '@/components/tool/ToolShell'
import { useFileJob } from '@/hooks/useFileJob'
import { useUndoRedoShortcuts } from '@/hooks/useUndoRedoShortcuts'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import {
  createHistoryState,
  DEFAULT_MAX_HISTORY_STEPS,
  pushHistoryState,
  redoHistoryState,
  resetHistoryState,
  undoHistoryState,
  type HistoryState,
} from '@/lib/history'
import { parsePageSpec } from '@/lib/pageRanges'

import './crop-pdf.css'

// PDF.js and its viewer CSS stay out of the route's first paint: the canvas only mounts once
// a PDF document loads, so the viewer chunk is deferred until then.
const PdfPageCanvas = dynamic(
  () => import('@/components/pdf/PdfCanvasViewer').then((module) => module.PdfPageCanvas),
  {
    ssr: false,
    loading: () => (
      <div className="flex min-h-[240px] items-center justify-center text-xs text-muted">
        Loading PDF…
      </div>
    ),
  },
)

type ApplyScope = 'all' | 'current' | 'range'
type MarginUnit = 'pt' | 'mm'
type MarginSide = 'top' | 'right' | 'bottom' | 'left'
type HandleId = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'move'

type CropPdfArgs = {
  file: File
  x0: number
  y0: number
  x1: number
  y1: number
  pages: string
}

const PDF_ACCEPT = { 'application/pdf': ['.pdf'] }
const PT_PER_MM = 72 / 25.4
const MIN_CROP_PT = 18
const DEFAULT_PAGE_SIZE = { width: 595, height: 842 }
const PREVIEW_HORIZONTAL_PADDING = 48
const ZOOM_MIN = 0.5
const ZOOM_MAX = 2.0
const ZOOM_STEP = 0.25

const FULL_CROP: NormalizedRect = { x0: 0, y0: 0, x1: 1, y1: 1 }

interface CropSnapshot {
  crop: NormalizedRect
  activePreset: number | null
}

type CropHistoryAction =
  | {
      type: 'commit'
      crop: NormalizedRect | ((prev: NormalizedRect) => NormalizedRect)
      activePreset?: number | null
      coalesceKey?: string | null
    }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'clear' }
  | { type: 'seal' }

const INITIAL_CROP_SNAPSHOT: CropSnapshot = {
  crop: FULL_CROP,
  activePreset: null,
}

function rectsEqual(a: NormalizedRect, b: NormalizedRect): boolean {
  return a.x0 === b.x0 && a.y0 === b.y0 && a.x1 === b.x1 && a.y1 === b.y1
}

function cropHistoryReducer(
  state: HistoryState<CropSnapshot>,
  action: CropHistoryAction,
): HistoryState<CropSnapshot> {
  switch (action.type) {
    case 'commit': {
      const nextCrop =
        typeof action.crop === 'function' ? action.crop(state.present.crop) : action.crop
      const nextSnapshot: CropSnapshot = {
        crop: nextCrop,
        activePreset: action.activePreset ?? null,
      }
      const nextCoalesceKey = action.coalesceKey ?? null
      if (
        rectsEqual(nextCrop, state.present.crop) &&
        nextSnapshot.activePreset === state.present.activePreset
      ) {
        if (nextCoalesceKey === null && state.coalesceKey !== null) {
          return { ...state, coalesceKey: null }
        }
        return state
      }
      return pushHistoryState(state, nextSnapshot, {
        maxSteps: DEFAULT_MAX_HISTORY_STEPS,
        coalesceKey: nextCoalesceKey,
      })
    }
    case 'undo':
      return undoHistoryState(state, { maxSteps: DEFAULT_MAX_HISTORY_STEPS })
    case 'redo':
      return redoHistoryState(state, { maxSteps: DEFAULT_MAX_HISTORY_STEPS })
    case 'clear':
      return resetHistoryState(INITIAL_CROP_SNAPSHOT)
    case 'seal':
      return state.coalesceKey === null ? state : { ...state, coalesceKey: null }
  }
}

const PRESETS: ReadonlyArray<{ pct: number; label: string }> = [
  { pct: 5, label: '5%' },
  { pct: 10, label: '10%' },
  { pct: 15, label: '15%' },
]

const MARGIN_FIELDS: ReadonlyArray<{ key: MarginSide; id: string; label: string }> = [
  { key: 'top', id: 'crop-margin-top', label: 'Top' },
  { key: 'right', id: 'crop-margin-right', label: 'Right' },
  { key: 'bottom', id: 'crop-margin-bottom', label: 'Bottom' },
  { key: 'left', id: 'crop-margin-left', label: 'Left' },
]

const HANDLE_CONFIG: ReadonlyArray<{
  id: Exclude<HandleId, 'move'>
  label: string
  cursor: string
  posClass: string
}> = [
  { id: 'nw', label: 'Top-left crop handle', cursor: 'nwse-resize', posClass: 'top-0 left-0' },
  { id: 'n', label: 'Top crop handle', cursor: 'ns-resize', posClass: 'top-0 left-1/2' },
  { id: 'ne', label: 'Top-right crop handle', cursor: 'nesw-resize', posClass: 'top-0 left-full' },
  { id: 'e', label: 'Right crop handle', cursor: 'ew-resize', posClass: 'top-1/2 left-full' },
  { id: 'se', label: 'Bottom-right crop handle', cursor: 'nwse-resize', posClass: 'top-full left-full' },
  { id: 's', label: 'Bottom crop handle', cursor: 'ns-resize', posClass: 'top-full left-1/2' },
  { id: 'sw', label: 'Bottom-left crop handle', cursor: 'nesw-resize', posClass: 'top-full left-0' },
  { id: 'w', label: 'Left crop handle', cursor: 'ew-resize', posClass: 'top-1/2 left-0' },
]

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function clampCropRect(
  rect: NormalizedRect,
  pageSize: { width: number; height: number },
): NormalizedRect {
  const minW = Math.min(1, MIN_CROP_PT / Math.max(1, pageSize.width))
  const minH = Math.min(1, MIN_CROP_PT / Math.max(1, pageSize.height))
  let x0 = clamp(rect.x0, 0, Math.max(0, 1 - minW))
  let x1 = clamp(rect.x1, minW, 1)
  if (x1 - x0 < minW) {
    x1 = Math.min(1, x0 + minW)
    x0 = Math.max(0, x1 - minW)
  }
  let y0 = clamp(rect.y0, 0, Math.max(0, 1 - minH))
  let y1 = clamp(rect.y1, minH, 1)
  if (y1 - y0 < minH) {
    y1 = Math.min(1, y0 + minH)
    y0 = Math.max(0, y1 - minH)
  }
  return {
    x0: Number(x0.toFixed(5)),
    y0: Number(y0.toFixed(5)),
    x1: Number(x1.toFixed(5)),
    y1: Number(y1.toFixed(5)),
  }
}

function formatUnitValue(pt: number, unit: MarginUnit): string {
  if (unit === 'mm') {
    return (pt / PT_PER_MM).toFixed(1)
  }
  return String(Math.round(pt))
}

function toPoints(value: number, unit: MarginUnit): number {
  return unit === 'mm' ? value * PT_PER_MM : value
}

function formatDimensionReadout(
  rect: NormalizedRect,
  pageSize: { width: number; height: number },
  unit: MarginUnit,
): string {
  const width = Math.max(MIN_CROP_PT, pageSize.width * (rect.x1 - rect.x0))
  const height = Math.max(MIN_CROP_PT, pageSize.height * (rect.y1 - rect.y0))
  return unit === 'mm'
    ? `${(width / PT_PER_MM).toFixed(1)} × ${(height / PT_PER_MM).toFixed(1)} mm`
    : `${Math.round(width)} × ${Math.round(height)} pt`
}

const cropPdfSubmitter = ({ file, x0, y0, x1, y1, pages }: CropPdfArgs) =>
  submitJob(
    '/api/v1/crop',
    buildSingleFileFormData(file, {
      x0: x0.toFixed(6),
      y0: y0.toFixed(6),
      x1: x1.toFixed(6),
      y1: y1.toFixed(6),
      pages,
    }),
  )

export default function CropPdfPage() {
  const [file, setFile] = useState<File | null>(null)
  const [applyScope, setApplyScope] = useState<ApplyScope>('all')
  const [pageRange, setPageRange] = useState('1')
  const [unit, setUnit] = useState<MarginUnit>('pt')
  const [currentPage, setCurrentPage] = useState(1)
  const [zoom, setZoom] = useState(1)
  const [pageSizePt, setPageSizePt] = useState(DEFAULT_PAGE_SIZE)
  const [cropHistory, dispatchCrop] = useReducer(
    cropHistoryReducer,
    INITIAL_CROP_SNAPSHOT,
    createHistoryState,
  )
  const [emptyFields, setEmptyFields] = useState<Partial<Record<MarginSide, boolean>>>({})
  const [scrollRegionNode, setScrollRegionNode] = useState<HTMLDivElement | null>(null)
  const [containerWidth, setContainerWidth] = useState(0)

  const { crop, activePreset } = cropHistory.present
  const canUndo = cropHistory.past.length > 0
  const canRedo = cropHistory.future.length > 0

  const { doc, pageCount, error: docError, isEncrypted, loading } = usePdfDocument(file)
  const job = useFileJob<CropPdfArgs>(cropPdfSubmitter)

  const cropRef = useRef<NormalizedRect>(crop)
  const topMaskRef = useRef<HTMLDivElement | null>(null)
  const bottomMaskRef = useRef<HTMLDivElement | null>(null)
  const leftMaskRef = useRef<HTMLDivElement | null>(null)
  const rightMaskRef = useRef<HTMLDivElement | null>(null)
  const cropFrameRef = useRef<HTMLDivElement | null>(null)
  const desktopDimensionsRef = useRef<HTMLSpanElement | null>(null)
  const mobileDimensionsRef = useRef<HTMLSpanElement | null>(null)

  const dragRef = useRef<{
    handle: HandleId
    pointerId: number
    startX: number
    startY: number
    startCrop: NormalizedRect
    lastCrop: NormalizedRect
    boxWidth: number
    boxHeight: number
    rafId: number | null
    topMask: HTMLDivElement | null
    bottomMask: HTMLDivElement | null
    leftMask: HTMLDivElement | null
    rightMask: HTMLDivElement | null
    cropFrame: HTMLDivElement | null
    desktopDimensions: HTMLSpanElement | null
    mobileDimensions: HTMLSpanElement | null
    initialStyles: {
      topMaskHeight: string
      bottomMaskHeight: string
      leftMaskTop: string
      leftMaskBottom: string
      leftMaskWidth: string
      rightMaskTop: string
      rightMaskBottom: string
      rightMaskWidth: string
      frameTop: string
      frameRight: string
      frameBottom: string
      frameLeft: string
      desktopDimensions: string
      mobileDimensions: string
    }
  } | null>(null)

  useEffect(() => {
    cropRef.current = crop
  }, [crop])

  const safePage = pageCount > 0 ? Math.min(currentPage, pageCount) : 1

  useEffect(() => {
    if (!doc || pageCount === 0) return
    let cancelled = false
    const inspect = async () => {
      const page = await doc.getPage(safePage)
      if (cancelled) return
      const viewport = page.getViewport({ scale: 1 })
      if (viewport.width > 0 && viewport.height > 0) {
        setPageSizePt({ width: viewport.width, height: viewport.height })
      }
    }
    void inspect().catch(() => {
      if (!cancelled) setPageSizePt(DEFAULT_PAGE_SIZE)
    })
    return () => {
      cancelled = true
    }
  }, [doc, pageCount, safePage])

  useEffect(() => {
    const node = scrollRegionNode
    if (!node) return
    const apply = (rawWidth: number) => {
      const innerWidth = Math.max(0, rawWidth - PREVIEW_HORIZONTAL_PADDING)
      setContainerWidth((previous) =>
        Math.abs(previous - innerWidth) < 1 ? previous : innerWidth,
      )
    }
    apply(node.clientWidth)
    if (typeof ResizeObserver === 'undefined') {
      const measure = () => apply(node.clientWidth)
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (rect) apply(rect.width)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [scrollRegionNode])

  const parsedRange = useMemo(
    () => parsePageSpec(pageRange, pageCount > 0 ? pageCount : undefined),
    [pageRange, pageCount],
  )

  const marginsPt = useMemo(
    () => ({
      top: crop.y0 * pageSizePt.height,
      right: (1 - crop.x1) * pageSizePt.width,
      bottom: (1 - crop.y1) * pageSizePt.height,
      left: crop.x0 * pageSizePt.width,
    }),
    [crop, pageSizePt],
  )

  const applyDragPreview = useCallback((state: NonNullable<typeof dragRef.current>) => {
    const rect = state.lastCrop
    const leftPct = `${rect.x0 * 100}%`
    const topPct = `${rect.y0 * 100}%`
    const rightPct = `${(1 - rect.x1) * 100}%`
    const bottomPct = `${(1 - rect.y1) * 100}%`

    if (state.topMask) {
      state.topMask.style.height = topPct
    }
    if (state.bottomMask) {
      state.bottomMask.style.height = bottomPct
    }
    if (state.leftMask) {
      state.leftMask.style.top = topPct
      state.leftMask.style.bottom = bottomPct
      state.leftMask.style.width = leftPct
    }
    if (state.rightMask) {
      state.rightMask.style.top = topPct
      state.rightMask.style.bottom = bottomPct
      state.rightMask.style.width = rightPct
    }
    if (state.cropFrame) {
      state.cropFrame.style.top = topPct
      state.cropFrame.style.right = rightPct
      state.cropFrame.style.bottom = bottomPct
      state.cropFrame.style.left = leftPct
    }
    const readout = formatDimensionReadout(rect, pageSizePt, unit)
    if (state.desktopDimensions) {
      state.desktopDimensions.textContent = readout
    }
    if (state.mobileDimensions) {
      state.mobileDimensions.textContent = readout
    }
  }, [pageSizePt, unit])

  const restoreDragPreview = useCallback((state: NonNullable<typeof dragRef.current>) => {
    if (state.rafId !== null) {
      cancelAnimationFrame(state.rafId)
      state.rafId = null
    }
    const { initialStyles } = state
    if (state.topMask) {
      state.topMask.style.height = initialStyles.topMaskHeight
    }
    if (state.bottomMask) {
      state.bottomMask.style.height = initialStyles.bottomMaskHeight
    }
    if (state.leftMask) {
      state.leftMask.style.top = initialStyles.leftMaskTop
      state.leftMask.style.bottom = initialStyles.leftMaskBottom
      state.leftMask.style.width = initialStyles.leftMaskWidth
    }
    if (state.rightMask) {
      state.rightMask.style.top = initialStyles.rightMaskTop
      state.rightMask.style.bottom = initialStyles.rightMaskBottom
      state.rightMask.style.width = initialStyles.rightMaskWidth
    }
    if (state.cropFrame) {
      state.cropFrame.style.top = initialStyles.frameTop
      state.cropFrame.style.right = initialStyles.frameRight
      state.cropFrame.style.bottom = initialStyles.frameBottom
      state.cropFrame.style.left = initialStyles.frameLeft
    }
    if (state.desktopDimensions) {
      state.desktopDimensions.textContent = initialStyles.desktopDimensions
    }
    if (state.mobileDimensions) {
      state.mobileDimensions.textContent = initialStyles.mobileDimensions
    }
  }, [])

  const cancelActiveGesture = useCallback(() => {
    const state = dragRef.current
    if (!state) return
    restoreDragPreview(state)
    dragRef.current = null
  }, [restoreDragPreview])

  useEffect(() => {
    return () => {
      cancelActiveGesture()
    }
  }, [cancelActiveGesture])

  const applyMarginPt = useCallback(
    (side: MarginSide, nextPt: number, coalesceKey?: string | null) => {
      cancelActiveGesture()
      const clampedPt = Math.max(0, nextPt)
      dispatchCrop({
        type: 'commit',
        crop: (prev) => {
          const next: NormalizedRect = { ...prev }
          const minW = Math.min(1, MIN_CROP_PT / Math.max(1, pageSizePt.width))
          const minH = Math.min(1, MIN_CROP_PT / Math.max(1, pageSizePt.height))
          if (side === 'left') {
            next.x0 = clamp(clampedPt / pageSizePt.width, 0, Math.max(0, prev.x1 - minW))
          } else if (side === 'right') {
            next.x1 = clamp(1 - clampedPt / pageSizePt.width, Math.min(1, prev.x0 + minW), 1)
          } else if (side === 'top') {
            next.y0 = clamp(clampedPt / pageSizePt.height, 0, Math.max(0, prev.y1 - minH))
          } else {
            next.y1 = clamp(1 - clampedPt / pageSizePt.height, Math.min(1, prev.y0 + minH), 1)
          }
          return clampCropRect(next, pageSizePt)
        },
        activePreset: null,
        coalesceKey: coalesceKey ?? null,
      })
      setEmptyFields({})
    },
    [cancelActiveGesture, pageSizePt],
  )

  const handleMarginInput = (side: MarginSide, raw: string) => {
    if (raw === '') {
      setEmptyFields((prev) => ({ ...prev, [side]: true }))
      return
    }
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) return
    applyMarginPt(side, toPoints(parsed, unit), `margin-input:${side}`)
  }

  const handleMarginStep = (side: MarginSide, deltaUnits: number) => {
    const deltaPt = toPoints(deltaUnits, unit)
    applyMarginPt(side, marginsPt[side] + deltaPt, null)
  }

  const handleResetCrop = () => {
    cancelActiveGesture()
    dispatchCrop({ type: 'commit', crop: FULL_CROP, activePreset: null })
    setEmptyFields({})
  }

  const handlePresetClick = (pct: number) => {
    const frac = pct / 100
    cancelActiveGesture()
    dispatchCrop({
      type: 'commit',
      crop: clampCropRect({ x0: frac, y0: frac, x1: 1 - frac, y1: 1 - frac }, pageSizePt),
      activePreset: pct,
    })
    setEmptyFields({})
  }

  const handleUndo = useCallback(() => {
    if (!canUndo) return
    cancelActiveGesture()
    dispatchCrop({ type: 'undo' })
    setEmptyFields({})
  }, [canUndo, cancelActiveGesture])

  const handleRedo = useCallback(() => {
    if (!canRedo) return
    cancelActiveGesture()
    dispatchCrop({ type: 'redo' })
    setEmptyFields({})
  }, [canRedo, cancelActiveGesture])

  useUndoRedoShortcuts({
    onUndo: handleUndo,
    onRedo: handleRedo,
    enabled: Boolean(file) && !job.isDone,
  })

  const handleFileAccepted = (nextFile: File) => {
    cancelActiveGesture()
    setFile(nextFile)
    setCurrentPage(1)
    setZoom(1)
    dispatchCrop({ type: 'clear' })
    setApplyScope('all')
    setPageRange('1')
    setEmptyFields({})
    setPageSizePt(DEFAULT_PAGE_SIZE)
    job.reset()
  }

  const handleReset = () => {
    cancelActiveGesture()
    setFile(null)
    setCurrentPage(1)
    setZoom(1)
    dispatchCrop({ type: 'clear' })
    setApplyScope('all')
    setPageRange('1')
    setEmptyFields({})
    setPageSizePt(DEFAULT_PAGE_SIZE)
    job.reset()
  }

  const handleSubmit = async () => {
    if (!file) return
    const pagesParam =
      applyScope === 'all'
        ? 'all'
        : applyScope === 'current'
          ? String(safePage)
          : pageRange.trim()
    if (applyScope === 'range' && !parsedRange.valid) return

    await job.submit({
      file,
      x0: crop.x0,
      y0: crop.y0,
      x1: crop.x1,
      y1: crop.y1,
      pages: pagesParam,
    })
  }

  const handleHandleKeyDown = useCallback(
    (handle: Exclude<HandleId, 'move'>, event: ReactKeyboardEvent<HTMLButtonElement>) => {
      const stepPt = event.shiftKey ? 10 : 2
      const dx = stepPt / Math.max(1, pageSizePt.width)
      const dy = stepPt / Math.max(1, pageSizePt.height)
      let deltaX = 0
      let deltaY = 0
      if (event.key === 'ArrowLeft') deltaX = -dx
      else if (event.key === 'ArrowRight') deltaX = dx
      else if (event.key === 'ArrowUp') deltaY = -dy
      else if (event.key === 'ArrowDown') deltaY = dy
      else return

      event.preventDefault()
      cancelActiveGesture()
      dispatchCrop({
        type: 'commit',
        crop: (prev) => {
          const next = { ...prev }
          const minW = Math.min(1, MIN_CROP_PT / Math.max(1, pageSizePt.width))
          const minH = Math.min(1, MIN_CROP_PT / Math.max(1, pageSizePt.height))
          if (handle.includes('w')) next.x0 = clamp(prev.x0 + deltaX, 0, prev.x1 - minW)
          if (handle.includes('e')) next.x1 = clamp(prev.x1 + deltaX, prev.x0 + minW, 1)
          if (handle.includes('n')) next.y0 = clamp(prev.y0 + deltaY, 0, prev.y1 - minH)
          if (handle.includes('s')) next.y1 = clamp(prev.y1 + deltaY, prev.y0 + minH, 1)
          return clampCropRect(next, pageSizePt)
        },
        activePreset: null,
      })
      setEmptyFields({})
    },
    [cancelActiveGesture, pageSizePt],
  )

  const startDrag = useCallback(
    (
      handle: HandleId,
      boxWidth: number,
      boxHeight: number,
      event: ReactPointerEvent<HTMLElement>,
    ) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return
      event.preventDefault()
      event.stopPropagation()
      cancelActiveGesture()
      event.currentTarget.setPointerCapture?.(event.pointerId)

      const startCrop = cropRef.current
      const topMask = topMaskRef.current
      const bottomMask = bottomMaskRef.current
      const leftMask = leftMaskRef.current
      const rightMask = rightMaskRef.current
      const cropFrame = cropFrameRef.current
      const desktopDimensions = desktopDimensionsRef.current
      const mobileDimensions = mobileDimensionsRef.current

      dragRef.current = {
        handle,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startCrop,
        lastCrop: startCrop,
        boxWidth: Math.max(1, boxWidth),
        boxHeight: Math.max(1, boxHeight),
        rafId: null,
        topMask,
        bottomMask,
        leftMask,
        rightMask,
        cropFrame,
        desktopDimensions,
        mobileDimensions,
        initialStyles: {
          topMaskHeight: topMask?.style.height ?? '',
          bottomMaskHeight: bottomMask?.style.height ?? '',
          leftMaskTop: leftMask?.style.top ?? '',
          leftMaskBottom: leftMask?.style.bottom ?? '',
          leftMaskWidth: leftMask?.style.width ?? '',
          rightMaskTop: rightMask?.style.top ?? '',
          rightMaskBottom: rightMask?.style.bottom ?? '',
          rightMaskWidth: rightMask?.style.width ?? '',
          frameTop: cropFrame?.style.top ?? '',
          frameRight: cropFrame?.style.right ?? '',
          frameBottom: cropFrame?.style.bottom ?? '',
          frameLeft: cropFrame?.style.left ?? '',
          desktopDimensions: desktopDimensions?.textContent ?? '',
          mobileDimensions: mobileDimensions?.textContent ?? '',
        },
      }
    },
    [cancelActiveGesture],
  )

  const moveDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const state = dragRef.current
      if (!state || state.pointerId !== event.pointerId) return
      event.stopPropagation()
      const dx = (event.clientX - state.startX) / state.boxWidth
      const dy = (event.clientY - state.startY) / state.boxHeight
      const { startCrop, handle } = state
      const minW = Math.min(1, MIN_CROP_PT / Math.max(1, pageSizePt.width))
      const minH = Math.min(1, MIN_CROP_PT / Math.max(1, pageSizePt.height))

      let next: NormalizedRect
      if (handle === 'move') {
        const w = startCrop.x1 - startCrop.x0
        const h = startCrop.y1 - startCrop.y0
        const x0 = clamp(startCrop.x0 + dx, 0, 1 - w)
        const y0 = clamp(startCrop.y0 + dy, 0, 1 - h)
        next = { x0, y0, x1: x0 + w, y1: y0 + h }
      } else {
        next = { ...startCrop }
        if (handle.includes('w')) next.x0 = clamp(startCrop.x0 + dx, 0, startCrop.x1 - minW)
        if (handle.includes('e')) next.x1 = clamp(startCrop.x1 + dx, startCrop.x0 + minW, 1)
        if (handle.includes('n')) next.y0 = clamp(startCrop.y0 + dy, 0, startCrop.y1 - minH)
        if (handle.includes('s')) next.y1 = clamp(startCrop.y1 + dy, startCrop.y0 + minH, 1)
      }

      state.lastCrop = clampCropRect(next, pageSizePt)
      if (state.rafId === null) {
        state.rafId = requestAnimationFrame(() => {
          state.rafId = null
          if (dragRef.current !== state) return
          applyDragPreview(state)
        })
      }
    },
    [applyDragPreview, pageSizePt],
  )

  const endDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const state = dragRef.current
      if (!state || state.pointerId !== event.pointerId) return
      event.stopPropagation()
      restoreDragPreview(state)
      dragRef.current = null
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId)
      }

      const changed =
        state.lastCrop.x0 !== state.startCrop.x0 ||
        state.lastCrop.y0 !== state.startCrop.y0 ||
        state.lastCrop.x1 !== state.startCrop.x1 ||
        state.lastCrop.y1 !== state.startCrop.y1
      if (!changed) return

      cropRef.current = state.lastCrop
      dispatchCrop({ type: 'commit', crop: state.lastCrop, activePreset: null })
      setEmptyFields({})
    },
    [restoreDragPreview],
  )

  const cancelDrag = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const state = dragRef.current
      if (!state || state.pointerId !== event.pointerId) return
      event.stopPropagation()
      restoreDragPreview(state)
      dragRef.current = null
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId)
      }
    },
    [restoreDragPreview],
  )

  const renderCropOverlay = useCallback(
    (_pageIndex: number, width: number, height: number) => {
      const leftPct = `${crop.x0 * 100}%`
      const topPct = `${crop.y0 * 100}%`
      const rightPct = `${(1 - crop.x1) * 100}%`
      const bottomPct = `${(1 - crop.y1) * 100}%`
      const isCropped = crop.x0 > 0 || crop.y0 > 0 || crop.x1 < 1 || crop.y1 < 1

      return (
        <div
          className="pointer-events-none absolute inset-0 select-none"
          data-testid="pdf-crop-overlay"
        >
          {/* Dimmed exterior masks */}
          <div
            ref={topMaskRef}
            className="absolute top-0 left-0 right-0 bg-black/55"
            style={{ height: topPct }}
          />
          <div
            ref={bottomMaskRef}
            className="absolute bottom-0 left-0 right-0 bg-black/55"
            style={{ height: bottomPct }}
          />
          <div
            ref={leftMaskRef}
            className="absolute left-0 bg-black/55"
            style={{ top: topPct, bottom: bottomPct, width: leftPct }}
          />
          <div
            ref={rightMaskRef}
            className="absolute right-0 bg-black/55"
            style={{ top: topPct, bottom: bottomPct, width: rightPct }}
          />

          {/* Interactive crop frame */}
          <div
            ref={cropFrameRef}
            data-testid="pdf-crop-frame"
            className={`pointer-events-auto absolute border-2 border-dashed border-accent touch-none ${
              isCropped ? 'cursor-move' : ''
            }`}
            style={{ top: topPct, right: rightPct, bottom: bottomPct, left: leftPct }}
            onPointerDown={(e) => {
              if (isCropped) startDrag('move', width, height, e)
            }}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={cancelDrag}
            onLostPointerCapture={cancelDrag}
          >
            {HANDLE_CONFIG.map(({ id, label, cursor, posClass }) => (
              <button
                key={id}
                type="button"
                aria-label={label}
                data-testid={`crop-handle-${id}`}
                style={{ cursor }}
                className={`pointer-events-auto absolute ${posClass} -translate-x-1/2 -translate-y-1/2 flex h-11 w-11 items-center justify-center touch-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm`}
                onPointerDown={(e) => startDrag(id, width, height, e)}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={cancelDrag}
                onLostPointerCapture={cancelDrag}
                onKeyDown={(e) => handleHandleKeyDown(id, e)}
              >
                <span className="h-2.5 w-2.5 rounded-[2px] border border-white bg-accent shadow-sm" />
              </button>
            ))}
          </div>
        </div>
      )
    },
    [cancelDrag, crop, endDrag, handleHandleKeyDown, moveDrag, startDrag],
  )

  const hasEmptyField = Object.values(emptyFields).some(Boolean)
  const hasCropMargins = crop.x0 > 0 || crop.y0 > 0 || crop.x1 < 1 || crop.y1 < 1
  const hasUnsavedChanges = Boolean(file) && (hasCropMargins || applyScope !== 'all')

  const stepAmount = unit === 'mm' ? 1 : 2
  const unitHint = unit === 'mm' ? '1 mm ≈ 2.83 pt' : '1 pt = 1/72 in'
  const dimensionReadout = formatDimensionReadout(crop, pageSizePt, unit)

  const rangeError = applyScope === 'range' && !parsedRange.valid ? parsedRange.error : null
  const submitDisabled =
    !file ||
    loading ||
    Boolean(docError) ||
    hasEmptyField ||
    (applyScope === 'range' && !parsedRange.valid)

  return (
    <ToolShell
      icon={<CropIcon className="h-5 w-5" />}
      title="Crop PDF"
      subtitle="Drag the preview handles or adjust margins to trim PDF pages."
      accept={PDF_ACCEPT}
      dropzoneText="Drop your PDF here to crop"
      dropzoneHint="Drag the crop handles or enter exact margins. Adjusts visible page bounds without re-encoding text or vectors."
      replaceAccept="application/pdf,.pdf"
      file={file}
      onFileAccepted={handleFileAccepted}
      onReset={handleReset}
      onRetry={job.reset}
      hasUnsavedChanges={hasUnsavedChanges}
      fileMeta={
        pageCount > 0
          ? `${pageCount} ${pageCount === 1 ? 'page' : 'pages'}`
          : loading
            ? 'reading…'
            : undefined
      }
      job={job}
      onSubmit={handleSubmit}
      submitLabel="Crop and save PDF"
      submitDisabled={submitDisabled}
      validationError={rangeError}
      busyMessage="Cropping PDF on server..."
      doneTitle="Cropping complete"
      doneBody="Your cropped PDF is ready. Preview, compare, or download it below, or continue with another tool."
      downloadLabel="Download PDF"
      enablePdfPreview
      enableResultCompare
      mobileLayout="canvas-first"
      mobileSettingsLabel="Crop settings"
      mobileQuickBar={
        <div
          data-testid="crop-mobile-quick-bar"
          className="flex flex-wrap items-center justify-between gap-2 py-0.5"
        >
          <div
            role="group"
            aria-label="Crop presets"
            className="flex flex-wrap items-center gap-1.5"
          >
            {PRESETS.map(({ pct, label }) => {
              const isActive = activePreset === pct
              return (
                <button
                  key={label}
                  type="button"
                  aria-pressed={isActive}
                  onClick={() => handlePresetClick(pct)}
                  className={`inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border px-3 py-1 text-xs font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    isActive
                      ? 'border-accent bg-accent/15 text-accent-text'
                      : 'border-border bg-surface text-muted hover:border-accent/50 hover:text-foreground'
                  }`}
                >
                  {label}
                </button>
              )
            })}
            <button
              type="button"
              disabled={!hasCropMargins}
              onClick={handleResetCrop}
              className="inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border bg-transparent px-3 py-1 text-xs font-semibold text-muted transition-colors hover:border-accent/50 hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:border-border disabled:hover:text-muted"
            >
              Reset
            </button>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <div
              data-testid="crop-mobile-history-controls"
              className="inline-flex shrink-0 items-center gap-1"
            >
              <button
                type="button"
                aria-label="Undo"
                disabled={!canUndo}
                onClick={handleUndo}
                className="inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border bg-surface text-foreground transition-colors hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-surface"
              >
                <Undo2 className="h-4 w-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label="Redo"
                disabled={!canRedo}
                onClick={handleRedo}
                className="inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border bg-surface text-foreground transition-colors hover:bg-surface-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-surface"
              >
                <Redo2 className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <span
              ref={mobileDimensionsRef}
              data-testid="crop-mobile-dimensions"
              className="font-mono text-xs tabular-nums text-muted"
            >
              {dimensionReadout}
            </span>
          </div>
        </div>
      }
      errorTitle="Processing failed"
      settings={
        <div className="flex flex-col gap-5 min-w-0">
          {/* Apply-to scope */}
          <div className="flex flex-col gap-2.5 min-w-0">
            <SegmentedControl<ApplyScope>
              label="Apply to"
              value={applyScope}
              onChange={setApplyScope}
              groupClassName="grid grid-cols-3 gap-1.5"
              options={[
                { value: 'all', label: 'All pages' },
                { value: 'current', label: 'Current page' },
                { value: 'range', label: 'Page range' },
              ]}
            />

            {applyScope === 'range' && (
              <div className="flex flex-col gap-1.5">
                <label htmlFor="crop-page-range" className="text-xs font-medium text-muted">
                  Pages to crop
                </label>
                <input
                  id="crop-page-range"
                  type="text"
                  value={pageRange}
                  onChange={(e) => setPageRange(e.target.value)}
                  placeholder="e.g. 1-3, 5"
                  aria-invalid={Boolean(rangeError)}
                  className="h-9 w-full rounded-lg border border-input-border bg-background px-3 font-mono text-xs text-foreground placeholder:text-muted focus:border-accent focus-ring"
                />
                {parsedRange.valid && pageCount > 0 && (
                  <p className="text-xs text-muted">
                    Applies to {new Set(parsedRange.pages).size} of {pageCount}{' '}
                    {pageCount === 1 ? 'page' : 'pages'}.
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Margins 2x2 steppers */}
          <div className="flex flex-col gap-2.5 min-w-0">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-semibold">Margins ({unit})</span>
                <div
                  role="group"
                  aria-label="Margin units"
                  className="inline-flex rounded-md border border-border bg-background p-0.5"
                >
                  {(['pt', 'mm'] as const).map((u) => (
                    <button
                      key={u}
                      type="button"
                      aria-pressed={unit === u}
                      onClick={() => setUnit(u)}
                      className={`px-2 py-0.5 text-[11px] font-mono font-semibold rounded transition-colors cursor-pointer ${
                        unit === u
                          ? 'bg-accent/15 text-accent-text'
                          : 'text-muted hover:text-foreground'
                      }`}
                    >
                      {u}
                    </button>
                  ))}
                </div>
              </div>
              <span className="font-mono text-[11px] text-muted">{unitHint}</span>
            </div>

            <div className="grid grid-cols-2 gap-2.5 min-w-0">
              {MARGIN_FIELDS.map(({ key, id, label }) => {
                const maxPt =
                  key === 'left' || key === 'right'
                    ? Math.max(0, pageSizePt.width - MIN_CROP_PT)
                    : Math.max(0, pageSizePt.height - MIN_CROP_PT)
                const maxVal = unit === 'mm' ? Number((maxPt / PT_PER_MM).toFixed(1)) : Math.floor(maxPt)

                return (
                  <div key={key} className="flex flex-col gap-1.5 min-w-0">
                    <label htmlFor={id} className="text-xs font-medium text-muted">
                      {label}
                    </label>
                    <div className="flex items-stretch h-9 rounded-lg overflow-hidden border border-border bg-surface focus-within:border-accent focus-within:ring-2 focus-within:ring-ring transition-colors">
                      <button
                        type="button"
                        onClick={() => handleMarginStep(key, -stepAmount)}
                        aria-label={`Decrease ${label} margin`}
                        className="w-8 min-w-7 h-full shrink-0 flex items-center justify-center bg-surface-2 text-foreground hover:bg-border/60 border-r border-border cursor-pointer transition-colors"
                      >
                        <Minus className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <input
                        id={id}
                        type="number"
                        inputMode="decimal"
                        step={unit === 'mm' ? 0.5 : 1}
                        min={0}
                        max={maxVal}
                        value={emptyFields[key] ? '' : formatUnitValue(marginsPt[key], unit)}
                        onChange={(e) => handleMarginInput(key, e.target.value)}
                        onBlur={() => {
                          setEmptyFields((prev) => ({ ...prev, [key]: false }))
                          dispatchCrop({ type: 'seal' })
                        }}
                        className="crop-margin-input w-full min-w-0 bg-background text-center font-mono text-xs tabular-nums text-foreground px-1 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => handleMarginStep(key, stepAmount)}
                        aria-label={`Increase ${label} margin`}
                        className="w-8 min-w-7 h-full shrink-0 flex items-center justify-center bg-surface-2 text-foreground hover:bg-border/60 border-l border-border cursor-pointer transition-colors"
                      >
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          {/* Quick presets */}
          <div className="flex flex-col gap-2 min-w-0">
            <span className="text-xs font-medium text-muted">Presets</span>
            <div className="flex flex-wrap gap-1.5">
              {PRESETS.map(({ pct, label }) => {
                const isActive = activePreset === pct
                return (
                  <button
                    key={label}
                    type="button"
                    aria-pressed={isActive}
                    onClick={() => handlePresetClick(pct)}
                    className={`min-h-8 px-3.5 py-1 rounded-full text-xs font-semibold border transition-colors cursor-pointer ${
                      isActive
                        ? 'border-accent bg-accent/15 text-accent-text'
                        : 'border-border bg-surface text-muted hover:border-accent/50 hover:text-foreground'
                    }`}
                  >
                    {label}
                  </button>
                )
              })}
              <button
                type="button"
                disabled={!hasCropMargins}
                onClick={handleResetCrop}
                className="min-h-8 px-3.5 py-1 rounded-full text-xs font-semibold border border-border bg-transparent text-muted transition-colors cursor-pointer hover:border-accent/50 hover:text-foreground disabled:opacity-45 disabled:cursor-not-allowed disabled:hover:border-border disabled:hover:text-muted"
              >
                Reset
              </button>
            </div>
          </div>

          <p className="text-xs text-muted leading-relaxed">
            Adjusts visible page bounds without re-encoding text or vectors.
          </p>
        </div>
      }
      preview={{
        title: 'Crop preview',
        aside: (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {pageCount > 0 && (
              <div className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-background p-0.5">
                <button
                  type="button"
                  aria-label="Previous page"
                  disabled={safePage <= 1}
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                  className="inline-flex h-11 w-11 sm:h-9 sm:w-9 items-center justify-center rounded-md text-muted hover:text-foreground hover:bg-surface-2 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent cursor-pointer transition-colors"
                >
                  <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                </button>
                <span className="px-1.5 font-mono text-xs tabular-nums text-foreground">
                  Page {safePage} of {pageCount}
                </span>
                <button
                  type="button"
                  aria-label="Next page"
                  disabled={safePage >= pageCount}
                  onClick={() => setCurrentPage((p) => Math.min(pageCount, p + 1))}
                  className="inline-flex h-11 w-11 sm:h-9 sm:w-9 items-center justify-center rounded-md text-muted hover:text-foreground hover:bg-surface-2 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent cursor-pointer transition-colors"
                >
                  <ChevronRight className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>
            )}

            <span
              ref={desktopDimensionsRef}
              data-testid="crop-dimensions"
              className="font-mono text-xs tabular-nums text-muted"
            >
              {dimensionReadout}
            </span>

            <div className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-background p-0.5">
              <button
                type="button"
                aria-label="Undo"
                title="Undo (Ctrl+Z)"
                disabled={!canUndo}
                onClick={handleUndo}
                className="inline-flex h-11 w-11 sm:h-9 sm:w-9 items-center justify-center rounded-md text-muted hover:text-foreground hover:bg-surface-2 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent cursor-pointer transition-colors"
              >
                <Undo2 className="h-4 w-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label="Redo"
                title="Redo (Ctrl+Shift+Z)"
                disabled={!canRedo}
                onClick={handleRedo}
                className="inline-flex h-11 w-11 sm:h-9 sm:w-9 items-center justify-center rounded-md text-muted hover:text-foreground hover:bg-surface-2 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent cursor-pointer transition-colors"
              >
                <Redo2 className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-background p-0.5">
              <button
                type="button"
                aria-label="Zoom out"
                disabled={zoom <= ZOOM_MIN}
                onClick={() => setZoom((z) => Math.max(ZOOM_MIN, Number((z - ZOOM_STEP).toFixed(2))))}
                className="inline-flex h-11 w-11 sm:h-9 sm:w-9 items-center justify-center rounded-md text-muted hover:text-foreground hover:bg-surface-2 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent cursor-pointer transition-colors"
              >
                <Minus className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <span className="w-10 text-center font-mono text-xs tabular-nums text-foreground">
                {Math.round(zoom * 100)}%
              </span>
              <button
                type="button"
                aria-label="Zoom in"
                disabled={zoom >= ZOOM_MAX}
                onClick={() => setZoom((z) => Math.min(ZOOM_MAX, Number((z + ZOOM_STEP).toFixed(2))))}
                className="inline-flex h-11 w-11 sm:h-9 sm:w-9 items-center justify-center rounded-md text-muted hover:text-foreground hover:bg-surface-2 disabled:opacity-35 disabled:cursor-not-allowed disabled:hover:bg-transparent cursor-pointer transition-colors"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              {Math.abs(zoom - 1) > 0.001 && (
                <button
                  type="button"
                  onClick={() => setZoom(1)}
                  aria-label="Reset zoom to fit"
                  className="inline-flex h-11 sm:h-9 items-center justify-center rounded-md px-2.5 text-xs font-medium text-muted hover:text-foreground hover:bg-surface-2 cursor-pointer transition-colors"
                >
                  Fit
                </button>
              )}
            </div>
          </div>
        ),
        children: (
          <ScrollableRegion
            ref={setScrollRegionNode}
            variant="image"
            aria-label="PDF crop preview"
            className="flex min-h-[380px] rounded-lg border border-border bg-background"
          >
            <div data-testid="crop-preview-stage" className="m-auto p-6">
              {loading && (
                <div className="flex min-h-[240px] items-center justify-center text-xs text-muted">
                  Loading PDF…
                </div>
              )}
              {docError && isEncrypted && file ? (
                <InlinePdfUnlockCard
                  file={file}
                  route="/crop-pdf"
                  actionVerb="cropping"
                  onUnlocked={handleFileAccepted}
                  onChooseAnotherFile={handleReset}
                />
              ) : (
                docError && (
                  <div className="rounded-lg border border-danger/40 bg-danger-subtle px-3 py-3 text-xs text-danger">
                    {docError}
                  </div>
                )
              )}
              {doc && pageCount > 0 && (
                <PdfPageCanvas
                  key={`${file?.lastModified ?? 0}-${file?.name ?? ''}-${safePage}`}
                  doc={doc}
                  pageIndex={safePage - 1}
                  scale={zoom}
                  fitWidth={containerWidth > 0 ? containerWidth : undefined}
                  mode="idle"
                  renderOverlay={renderCropOverlay}
                />
              )}
            </div>
          </ScrollableRegion>
        ),
      }}
    />
  )
}
