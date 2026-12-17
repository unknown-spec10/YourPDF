'use client'

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { createPortal } from 'react-dom'
import dynamic from 'next/dynamic'
import { useRouter } from 'next/navigation'
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  FilePenLine,
  Highlighter,
  Loader2,
  Minus,
  MousePointer2,
  PenTool,
  Plus,
  Redo2,
  RotateCcw,
  Square,
  StickyNote,
  Trash2,
  Type,
  Undo2,
  X,
} from 'lucide-react'

import {
  CanvasPositionControls,
  MIN_RECT_SIZE,
  clampNormalizedRect,
  isEditableElement,
  resizeNormalizedRectCorner,
  useCanvasKeyboardMovement,
  useCanvasLiveAnnouncement,
  type RectCorner,
} from '@/components/pdf/CanvasPositionControls'
import type {
  NormalizedLine,
  NormalizedPoint,
  NormalizedRect,
  PdfViewerMode,
} from '@/components/pdf/PdfCanvasViewer'
import ToolShell from '@/components/tool/ToolShell'
import { detailToMessage, messageForStatus, useFileJob } from '@/hooks/useFileJob'
import { API_URL, apiKeyHeaders, buildSingleFileFormData, submitJob } from '@/lib/api'
import {
  COLOR_PRESETS,
  STROKE_WIDTH_PRESETS,
  TOOL_LABELS,
  computeClampedPopoverPosition,
  createDefaultToolStyles,
  createInitialEditHistory,
  editHistoryReducer,
  getAnnotationBounds,
  getChangedFormUpdates,
  moveAnnotationBy,
  serializeAnnotations,
  type AcroFormField,
  type AnnotateTool,
  type AnnotationItem,
  type EditWorkspaceMode,
  type FormFieldValues,
  type StickyNoteAnnotation,
  type ToolStyleMap,
} from '@/lib/editPdf'
import { stashFile } from '@/lib/handoff'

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

const MAX_ANNOTATIONS = 500

const CORNER_HANDLES: readonly { corner: RectCorner; label: string }[] = [
  { corner: 'nw', label: 'Resize top-left corner' },
  { corner: 'ne', label: 'Resize top-right corner' },
  { corner: 'sw', label: 'Resize bottom-left corner' },
  { corner: 'se', label: 'Resize bottom-right corner' },
]

interface PageOverlayPayload {
  annotations: AnnotationItem[]
  fields: AcroFormField[]
  formValues: FormFieldValues
  selectedId: string | null
  openNoteId: string | null
  editingTextId: string | null
  annotationsInteractive: boolean
  formsInteractive: boolean
}

interface ActivePointerDrag {
  kind: 'move' | RectCorner
  id: string
  pointerId: number
  startClientX: number
  startClientY: number
  pageWidth: number
  pageHeight: number
  startAnnotation: AnnotationItem
  gestureId: number
  moved: boolean
}

function cornerHandlePositionClass(rect: NormalizedRect, corner: RectCorner): string {
  const nearLeft = rect.x0 <= 0.02
  const nearRight = rect.x1 >= 0.98
  const nearTop = rect.y0 <= 0.015
  const nearBottom = rect.y1 >= 0.985
  const horizontal = corner.includes('w')
    ? nearLeft
      ? 'left-0'
      : '-left-2'
    : nearRight
      ? 'right-0'
      : '-right-2'
  const vertical = corner.startsWith('n')
    ? nearTop
      ? 'top-0'
      : '-top-2'
    : nearBottom
      ? 'bottom-0'
      : '-bottom-2'
  const cursor = corner === 'nw' || corner === 'se' ? 'cursor-nwse-resize' : 'cursor-nesw-resize'
  return `${horizontal} ${vertical} ${cursor}`
}

function InlineTextboxEditor({
  value,
  color,
  fontSize,
  ariaLabel,
  onChange,
  onExit,
}: {
  value: string
  color: string
  fontSize: number
  ariaLabel: string
  onChange: (nextValue: string) => void
  onExit: () => void
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.focus()
    const len = el.value.length
    el.setSelectionRange(len, len)
  }, [])

  return (
    <textarea
      ref={textareaRef}
      aria-label={ariaLabel}
      value={value}
      placeholder="Type text…"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape') {
          e.preventDefault()
          onExit()
        }
      }}
      onBlur={onExit}
      className="h-full w-full resize-none bg-transparent text-left leading-tight placeholder:text-neutral-400 focus:outline-none"
      style={{ color, fontSize: `${fontSize}px` }}
    />
  )
}

function StickyNotePopover({
  note,
  getAnchorEl,
  getViewportEl,
  zoom,
  onChangeText,
  onClose,
}: {
  note: StickyNoteAnnotation
  getAnchorEl: () => HTMLElement | null
  getViewportEl: () => HTMLElement | null
  zoom: number
  onChangeText: (text: string) => void
  onClose: () => void
}) {
  const popoverRef = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)

  const updatePosition = useCallback(() => {
    if (typeof window === 'undefined') return
    const anchorEl = getAnchorEl()
    const popoverEl = popoverRef.current
    const popoverWidth = popoverEl?.offsetWidth || 240
    const popoverHeight = popoverEl?.offsetHeight || 136
    const margin = 16

    const mobileFooterReserve = window.innerWidth < 1024 ? 76 : 0
    const winRect = {
      left: 0,
      top: 0,
      right: window.innerWidth,
      bottom: Math.max(margin * 2 + popoverHeight, window.innerHeight - mobileFooterReserve),
    }

    let bounds = winRect
    const viewportEl = getViewportEl()
    if (viewportEl) {
      const vr = viewportEl.getBoundingClientRect()
      const intersected = {
        left: Math.max(winRect.left, vr.left),
        top: Math.max(winRect.top, vr.top),
        right: Math.min(winRect.right, vr.right),
        bottom: Math.min(winRect.bottom, vr.bottom),
      }
      bounds = {
        left:
          intersected.right - intersected.left >= popoverWidth + margin * 2
            ? intersected.left
            : winRect.left,
        right:
          intersected.right - intersected.left >= popoverWidth + margin * 2
            ? intersected.right
            : winRect.right,
        top:
          intersected.bottom - intersected.top >= popoverHeight + margin * 2
            ? intersected.top
            : winRect.top,
        bottom:
          intersected.bottom - intersected.top >= popoverHeight + margin * 2
            ? intersected.bottom
            : winRect.bottom,
      }
    }

    const anchorRect = anchorEl
      ? anchorEl.getBoundingClientRect()
      : { left: bounds.left + margin, top: bounds.top + margin, right: bounds.left + margin, bottom: bounds.top + margin }

    setPosition(
      computeClampedPopoverPosition(
        {
          left: anchorRect.left,
          top: anchorRect.top,
          right: anchorRect.right,
          bottom: anchorRect.bottom,
        },
        { width: popoverWidth, height: popoverHeight },
        bounds,
        12,
        margin,
      ),
    )
  }, [getAnchorEl, getViewportEl])

  useLayoutEffect(() => {
    updatePosition()
    const rafId = window.requestAnimationFrame(updatePosition)
    window.addEventListener('scroll', updatePosition, { capture: true, passive: true })
    window.addEventListener('resize', updatePosition, { passive: true })
    return () => {
      window.cancelAnimationFrame(rafId)
      window.removeEventListener('scroll', updatePosition, { capture: true })
      window.removeEventListener('resize', updatePosition)
    }
  }, [note.id, note.x, note.y, zoom, updatePosition])

  if (typeof document === 'undefined') return null

  return createPortal(
    <div
      ref={popoverRef}
      role="dialog"
      aria-label={`Note on page ${note.page + 1}`}
      data-testid="sticky-note-popover"
      className="fixed z-50 w-60 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-surface p-3 text-foreground shadow-2xl"
      style={{
        left: `${position?.left ?? 16}px`,
        top: `${position?.top ?? 16}px`,
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span
            className="h-2 w-2 shrink-0 rounded-full"
            style={{ backgroundColor: note.color }}
            aria-hidden="true"
          />
          <span className="text-xs font-semibold text-foreground">
            Note · Page {note.page + 1}
          </span>
        </div>
        <button
          type="button"
          aria-label="Close note popover"
          onClick={onClose}
          className="rounded p-0.5 text-muted hover:bg-surface-2 hover:text-foreground"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
      <textarea
        aria-label={`Sticky note text on page ${note.page + 1}`}
        rows={3}
        value={note.text}
        onChange={(e) => onChangeText(e.target.value)}
        className="w-full resize-none rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-accent"
        placeholder="Write a comment…"
      />
    </div>,
    document.body,
  )
}

function nextAnnotationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `ann_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

export default function EditPdfPage() {
  const router = useRouter()
  const [file, setFile] = useState<File | null>(null)
  const [pageCount, setPageCount] = useState<number>(0)
  const [zoom, setZoom] = useState<number>(1)

  const [workspaceMode, setWorkspaceMode] = useState<EditWorkspaceMode>('annotate')
  const [activeTool, setActiveTool] = useState<AnnotateTool>('highlight')
  const [shapeKind, setShapeKind] = useState<'rect' | 'arrow'>('rect')
  const [toolStyles, setToolStyles] = useState<ToolStyleMap>(createDefaultToolStyles)
  const [flattenOutput, setFlattenOutput] = useState<boolean>(false)

  const [formFields, setFormFields] = useState<AcroFormField[]>([])
  const [initialFormValues, setInitialFormValues] = useState<FormFieldValues>({})
  const [inspectingForms, setInspectingForms] = useState<boolean>(false)
  const [inspectError, setInspectError] = useState<string | null>(null)
  const [inspectEncrypted, setInspectEncrypted] = useState<boolean>(false)
  const [openNoteId, setOpenNoteId] = useState<string | null>(null)
  const [editingTextId, setEditingTextId] = useState<string | null>(null)
  const [validationError, setValidationError] = useState<string | null>(null)

  const [history, dispatch] = useReducer(editHistoryReducer, undefined, createInitialEditHistory)
  const { announcement, announce } = useCanvasLiveAnnouncement(150)

  const inspectAbortRef = useRef<AbortController | null>(null)
  const scrollToPageRef = useRef<((pageIndex: number) => boolean) | null>(null)
  const formInputRefs = useRef<Map<string, HTMLElement>>(new Map())
  const notePinRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const viewerContainerRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<ActivePointerDrag | null>(null)
  const gestureCounterRef = useRef(0)
  const suppressPinClickIdRef = useRef<string | null>(null)

  const job = useFileJob<{
    file: File
    annotations: string
    formUpdates: string
    flattenOutput: boolean
  }>(async ({ file: targetFile, annotations: annJson, formUpdates, flattenOutput: flatten }) =>
    submitJob(
      '/api/v1/edit/apply',
      buildSingleFileFormData(targetFile, {
        annotations: annJson,
        form_updates: formUpdates,
        flatten_output: String(flatten),
      }),
    ),
  )

  const { annotations, formValues } = history.present
  const selectedAnnotation = useMemo(
    () => annotations.find((item) => item.id === history.selectedId) ?? null,
    [annotations, history.selectedId],
  )

  const changedFormUpdates = useMemo(
    () => getChangedFormUpdates(formFields, initialFormValues, formValues),
    [formFields, initialFormValues, formValues],
  )

  const activeEditCount = annotations.length + (changedFormUpdates.length > 0 ? 1 : 0)

  const handleRegisterScrollToPage = useCallback((fn: ((pageIndex: number) => boolean) | null) => {
    scrollToPageRef.current = fn
  }, [])

  const inspectUploadedForms = useCallback(
    async (nextFile: File) => {
      inspectAbortRef.current?.abort()
      const controller = new AbortController()
      inspectAbortRef.current = controller
      setInspectingForms(true)
      setInspectError(null)
      setInspectEncrypted(false)

      try {
        const formData = buildSingleFileFormData(nextFile)
        const response = await fetch(`${API_URL}/api/v1/edit/inspect-forms`, {
          method: 'POST',
          body: formData,
          headers: apiKeyHeaders(),
          signal: controller.signal,
        })
        if (controller.signal.aborted) return

        if (!response.ok) {
          let detail: unknown = null
          let errorCode: string | null = null
          try {
            const payload = (await response.json()) as { detail?: unknown; code?: string }
            detail = payload.detail
            errorCode = payload.code ?? null
          } catch {
            // Non-JSON error body
          }
          if (errorCode === 'ENCRYPTED_PDF' || response.status === 422) {
            setInspectEncrypted(true)
            setInspectError(
              detailToMessage(detail) ?? 'This PDF is password-protected. Unlock it before editing.',
            )
          } else {
            setInspectError(
              detailToMessage(detail) ??
                messageForStatus(response.status, 'Could not inspect PDF form fields.'),
            )
          }
          return
        }

        const data = (await response.json()) as {
          page_count: number
          fields: AcroFormField[]
          has_signatures?: boolean
        }
        if (controller.signal.aborted) return

        const detectedFields = Array.isArray(data.fields) ? data.fields : []
        const initial: FormFieldValues = {}
        for (const field of detectedFields) {
          if (!(field.field_name in initial)) {
            initial[field.field_name] = field.value
          }
        }
        setPageCount((prev) => data.page_count || prev)
        setFormFields(detectedFields)
        setInitialFormValues(initial)
        dispatch({ type: 'init-form-values', values: initial })

        if (detectedFields.length > 0) {
          announce(
            `Detected ${detectedFields.length} interactive form ${
              detectedFields.length === 1 ? 'field' : 'fields'
            }.`,
          )
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') return
        setInspectError('Could not inspect PDF form fields. You can still annotate pages.')
      } finally {
        if (!controller.signal.aborted) {
          setInspectingForms(false)
        }
      }
    },
    [announce],
  )

  useEffect(() => {
    return () => {
      inspectAbortRef.current?.abort()
    }
  }, [])

  const handleFileAccepted = useCallback(
    (nextFile: File) => {
      job.reset()
      setFile(nextFile)
      setPageCount(0)
      setFormFields([])
      setInitialFormValues({})
      setOpenNoteId(null)
      setEditingTextId(null)
      setValidationError(null)
      dispatch({ type: 'reset-all' })
      void inspectUploadedForms(nextFile)
    },
    [inspectUploadedForms, job],
  )

  const handleReset = useCallback(() => {
    inspectAbortRef.current?.abort()
    job.reset()
    setFile(null)
    setPageCount(0)
    setFormFields([])
    setInitialFormValues({})
    setInspectError(null)
    setInspectEncrypted(false)
    setOpenNoteId(null)
    setEditingTextId(null)
    setValidationError(null)
    setFlattenOutput(false)
    dispatch({ type: 'reset-all' })
  }, [job])

  // Global Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z undo/redo shortcuts outside text inputs.
  useEffect(() => {
    if (!file) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEditableElement(event.target)) return
      if (!(event.ctrlKey || event.metaKey)) return
      const key = event.key.toLowerCase()
      if (key === 'z' && !event.shiftKey) {
        event.preventDefault()
        dispatch({ type: 'undo' })
        announce('Undid last edit.')
      } else if ((key === 'z' && event.shiftKey) || key === 'y') {
        event.preventDefault()
        dispatch({ type: 'redo' })
        announce('Redid edit.')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [announce, file])

  const switchWorkspaceMode = useCallback(
    (mode: EditWorkspaceMode) => {
      setWorkspaceMode(mode)
      if (mode === 'forms') {
        dispatch({ type: 'select', id: null })
        setOpenNoteId(null)
        setEditingTextId(null)
        announce('Switched to Fill Forms mode.')
      } else {
        announce('Switched to Annotate mode.')
      }
    },
    [announce],
  )

  const selectTool = useCallback(
    (tool: AnnotateTool) => {
      setWorkspaceMode('annotate')
      setActiveTool(tool)
      if (tool === 'rect' || tool === 'arrow') {
        setShapeKind(tool)
      }
      announce(`${TOOL_LABELS[tool]} tool selected.`)
    },
    [announce],
  )

  const viewerMode: PdfViewerMode = useMemo(() => {
    if (workspaceMode === 'forms') return 'idle'
    switch (activeTool) {
      case 'select':
        return 'idle'
      case 'highlight':
        return 'select-text'
      case 'sticky_note':
        return 'point'
      case 'rect':
      case 'textbox':
        return 'draw'
      case 'arrow':
        return 'line'
      case 'ink':
        return 'ink'
    }
  }, [activeTool, workspaceMode])

  const ensureAnnotationCapacity = useCallback((): boolean => {
    if (annotations.length >= MAX_ANNOTATIONS) {
      setValidationError(`You can place up to ${MAX_ANNOTATIONS} annotations per document.`)
      return false
    }
    setValidationError(null)
    return true
  }, [annotations.length])

  const activeToolStyle = toolStyles[activeTool]

  const handleTextSelection = useCallback(
    (pageIndex: number, rects: NormalizedRect[]) => {
      if (workspaceMode !== 'annotate' || activeTool !== 'highlight' || !rects.length) return
      if (!ensureAnnotationCapacity()) return
      const style = toolStyles.highlight
      const next: AnnotationItem = {
        id: nextAnnotationId(),
        type: 'highlight',
        page: pageIndex,
        color: style.color,
        opacity: style.opacity / 100,
        strokeWidth: style.strokeWidth,
        rects,
      }
      dispatch({ type: 'add-annotation', annotation: next })
      setEditingTextId(null)
      window.getSelection()?.removeAllRanges()
      announce(`Added highlight on page ${pageIndex + 1}.`)
    },
    [activeTool, announce, ensureAnnotationCapacity, toolStyles.highlight, workspaceMode],
  )

  const handlePointClick = useCallback(
    (pageIndex: number, point: NormalizedPoint) => {
      if (workspaceMode !== 'annotate' || activeTool !== 'sticky_note') return
      if (!ensureAnnotationCapacity()) return
      const style = toolStyles.sticky_note
      const id = nextAnnotationId()
      const next: AnnotationItem = {
        id,
        type: 'sticky_note',
        page: pageIndex,
        color: style.color,
        opacity: style.opacity / 100,
        strokeWidth: style.strokeWidth,
        x: point.x,
        y: point.y,
        text: '',
      }
      dispatch({ type: 'add-annotation', annotation: next })
      setEditingTextId(null)
      setOpenNoteId(id)
      announce(`Placed sticky note on page ${pageIndex + 1}.`)
    },
    [activeTool, announce, ensureAnnotationCapacity, toolStyles.sticky_note, workspaceMode],
  )

  const handleDrawBox = useCallback(
    (pageIndex: number, rect: NormalizedRect) => {
      if (workspaceMode !== 'annotate') return
      if (!ensureAnnotationCapacity()) return
      if (activeTool === 'rect') {
        const style = toolStyles.rect
        const next: AnnotationItem = {
          id: nextAnnotationId(),
          type: 'rect',
          page: pageIndex,
          color: style.color,
          opacity: style.opacity / 100,
          strokeWidth: style.strokeWidth,
          ...rect,
        }
        dispatch({ type: 'add-annotation', annotation: next })
        setEditingTextId(null)
        announce(`Added rectangle on page ${pageIndex + 1}.`)
      } else if (activeTool === 'textbox') {
        const style = toolStyles.textbox
        const id = nextAnnotationId()
        const next: AnnotationItem = {
          id,
          type: 'textbox',
          page: pageIndex,
          color: style.color,
          opacity: style.opacity / 100,
          strokeWidth: style.strokeWidth,
          ...rect,
          text: '',
          fontSize: style.fontSize,
        }
        dispatch({ type: 'add-annotation', annotation: next })
        setEditingTextId(id)
        announce(`Added text box on page ${pageIndex + 1}.`)
      }
    },
    [
      activeTool,
      announce,
      ensureAnnotationCapacity,
      toolStyles.rect,
      toolStyles.textbox,
      workspaceMode,
    ],
  )

  const handleDrawLine = useCallback(
    (pageIndex: number, line: NormalizedLine) => {
      if (workspaceMode !== 'annotate' || activeTool !== 'arrow') return
      if (!ensureAnnotationCapacity()) return
      const style = toolStyles.arrow
      const next: AnnotationItem = {
        id: nextAnnotationId(),
        type: 'arrow',
        page: pageIndex,
        color: style.color,
        opacity: style.opacity / 100,
        strokeWidth: style.strokeWidth,
        ...line,
      }
      dispatch({ type: 'add-annotation', annotation: next })
      setEditingTextId(null)
      announce(`Added arrow on page ${pageIndex + 1}.`)
    },
    [activeTool, announce, ensureAnnotationCapacity, toolStyles.arrow, workspaceMode],
  )

  const handleDrawInk = useCallback(
    (pageIndex: number, stroke: [number, number][]) => {
      if (workspaceMode !== 'annotate' || activeTool !== 'ink' || stroke.length < 2) return
      if (!ensureAnnotationCapacity()) return
      const style = toolStyles.ink
      const next: AnnotationItem = {
        id: nextAnnotationId(),
        type: 'ink',
        page: pageIndex,
        color: style.color,
        opacity: style.opacity / 100,
        strokeWidth: style.strokeWidth,
        strokes: [stroke],
      }
      dispatch({ type: 'add-annotation', annotation: next })
      setEditingTextId(null)
      announce(`Added freehand stroke on page ${pageIndex + 1}.`)
    },
    [activeTool, announce, ensureAnnotationCapacity, toolStyles.ink, workspaceMode],
  )

  const handleNudgeSelected = useCallback(
    (dxPercent: number, dyPercent: number) => {
      if (!selectedAnnotation) return
      dispatch({
        type: 'update-annotation',
        id: selectedAnnotation.id,
        coalesceKey: `move:${selectedAnnotation.id}`,
        updater: (item) => moveAnnotationBy(item, dxPercent / 100, dyPercent / 100),
      })
      announce(`Moved ${TOOL_LABELS[selectedAnnotation.type]} annotation.`)
    },
    [announce, selectedAnnotation],
  )

  const handleDeleteSelected = useCallback(() => {
    if (!selectedAnnotation) return
    const label = TOOL_LABELS[selectedAnnotation.type]
    if (openNoteId === selectedAnnotation.id) setOpenNoteId(null)
    if (editingTextId === selectedAnnotation.id) setEditingTextId(null)
    dispatch({ type: 'remove-annotation', id: selectedAnnotation.id })
    announce(`Removed ${label} annotation.`)
  }, [announce, editingTextId, openNoteId, selectedAnnotation])

  const handleAnnotationKeyDown = useCanvasKeyboardMovement({
    step: 1,
    shiftStep: 5,
    onMove: handleNudgeSelected,
    onDelete: handleDeleteSelected,
    disabled: workspaceMode !== 'annotate' || !selectedAnnotation || editingTextId !== null,
  })

  const startAnnotationPointerGesture = useCallback(
    (
      event: ReactPointerEvent<HTMLElement>,
      ann: AnnotationItem,
      pageWidth: number,
      pageHeight: number,
      kind: 'move' | RectCorner,
    ) => {
      event.stopPropagation()
      if (event.pointerType === 'mouse' && event.button !== 0) return
      dispatch({ type: 'select', id: ann.id })
      setEditingTextId((curr) => (curr === ann.id ? curr : null))
      event.currentTarget.setPointerCapture?.(event.pointerId)
      gestureCounterRef.current += 1
      dragRef.current = {
        kind,
        id: ann.id,
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        pageWidth,
        pageHeight,
        startAnnotation: ann,
        gestureId: gestureCounterRef.current,
        moved: false,
      }
    },
    [],
  )

  const moveAnnotationPointerGesture = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const active = dragRef.current
    if (!active || active.pointerId !== event.pointerId) return
    event.stopPropagation()
    if (active.pageWidth <= 0 || active.pageHeight <= 0) return

    const dxPx = event.clientX - active.startClientX
    const dyPx = event.clientY - active.startClientY
    if (!active.moved && Math.hypot(dxPx, dyPx) < 3) return
    active.moved = true

    const dx = dxPx / active.pageWidth
    const dy = dyPx / active.pageHeight

    if (active.kind === 'move') {
      dispatch({
        type: 'update-annotation',
        id: active.id,
        coalesceKey: `drag:${active.id}:${active.gestureId}`,
        updater: () => moveAnnotationBy(active.startAnnotation, dx, dy),
      })
    } else if (
      active.startAnnotation.type === 'rect' ||
      active.startAnnotation.type === 'textbox'
    ) {
      const startRect: NormalizedRect = {
        x0: active.startAnnotation.x0,
        y0: active.startAnnotation.y0,
        x1: active.startAnnotation.x1,
        y1: active.startAnnotation.y1,
      }
      const nextRect = resizeNormalizedRectCorner(startRect, active.kind, dx, dy, MIN_RECT_SIZE)
      dispatch({
        type: 'update-annotation',
        id: active.id,
        coalesceKey: `resize:${active.id}:${active.kind}:${active.gestureId}`,
        updater: (item) =>
          item.type === 'rect' || item.type === 'textbox' ? { ...item, ...nextRect } : item,
      })
    }
  }, [])

  const endAnnotationPointerGesture = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const active = dragRef.current
      if (!active || active.pointerId !== event.pointerId) return
      event.stopPropagation()
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId)
      }
      if (active.moved) {
        if (active.startAnnotation.type === 'sticky_note') {
          suppressPinClickIdRef.current = active.id
        }
        announce(
          active.kind === 'move'
            ? `Moved ${TOOL_LABELS[active.startAnnotation.type]} annotation.`
            : `Resized ${TOOL_LABELS[active.startAnnotation.type]} annotation.`,
        )
      }
      dragRef.current = null
    },
    [announce],
  )

  const handleSubmit = useCallback(async () => {
    if (!file) return
    const serializedAnnotations = serializeAnnotations(annotations)
    if (
      serializedAnnotations.length === 0 &&
      changedFormUpdates.length === 0 &&
      !flattenOutput
    ) {
      setValidationError('Add at least one annotation, fill a form field, or enable Flatten.')
      return
    }
    setValidationError(null)

    await job.submit({
      file,
      annotations: JSON.stringify(serializedAnnotations),
      formUpdates: JSON.stringify(changedFormUpdates),
      flattenOutput,
    })
  }, [annotations, changedFormUpdates, file, flattenOutput, job])

  const handleUnlockHandoff = useCallback(() => {
    if (!file) return
    stashFile('/unlock', file)
    router.push('/unlock?returnTo=%2Fedit')
  }, [file, router])

  // Group overlays per page so PdfPageCanvas only re-renders affected pages.
  const pageOverlayData = useMemo(() => {
    const map = new Map<number, PageOverlayPayload>()
    const totalPages = Math.max(pageCount, 1)
    const annotationsInteractive = workspaceMode === 'annotate'
    const formsInteractive = workspaceMode === 'forms'

    const annotsByPage = new Map<number, AnnotationItem[]>()
    for (const ann of annotations) {
      const list = annotsByPage.get(ann.page)
      if (list) list.push(ann)
      else annotsByPage.set(ann.page, [ann])
    }

    const fieldsByPage = new Map<number, AcroFormField[]>()
    for (const field of formFields) {
      const list = fieldsByPage.get(field.page)
      if (list) list.push(field)
      else fieldsByPage.set(field.page, [field])
    }

    for (let i = 0; i < totalPages; i += 1) {
      map.set(i, {
        annotations: annotsByPage.get(i) ?? [],
        fields: fieldsByPage.get(i) ?? [],
        formValues,
        selectedId: history.selectedId,
        openNoteId,
        editingTextId,
        annotationsInteractive,
        formsInteractive,
      })
    }
    return map
  }, [
    annotations,
    editingTextId,
    formFields,
    formValues,
    history.selectedId,
    openNoteId,
    pageCount,
    workspaceMode,
  ])

  const renderPageOverlay = useCallback(
    (pageIndex: number, pageWidth: number, pageHeight: number, rawData: unknown) => {
      const data = rawData as PageOverlayPayload | undefined
      if (!data) return null

      return (
        <div className="relative h-full w-full">
          {/* Interactive form field widgets */}
          {data.fields.map((field) => {
            const currentVal = data.formValues[field.field_name] ?? field.value
            const isFormInteractive = data.formsInteractive && !field.read_only
            const style = {
              left: `${field.rect.x0 * 100}%`,
              top: `${field.rect.y0 * 100}%`,
              width: `${(field.rect.x1 - field.rect.x0) * 100}%`,
              height: `${(field.rect.y1 - field.rect.y0) * 100}%`,
            }

            if (field.field_type === 'checkbox') {
              return (
                <label
                  key={field.id}
                  style={style}
                  className={`absolute flex items-center justify-center rounded-sm border border-sky-500/80 bg-sky-100/70 ${
                    isFormInteractive ? 'pointer-events-auto cursor-pointer' : 'pointer-events-none'
                  }`}
                >
                  <input
                    ref={(el) => {
                      if (el) formInputRefs.current.set(field.id, el)
                      else formInputRefs.current.delete(field.id)
                    }}
                    type="checkbox"
                    aria-label={field.field_label}
                    checked={Boolean(currentVal)}
                    disabled={field.read_only}
                    onChange={(e) => {
                      dispatch({
                        type: 'set-form-value',
                        fieldName: field.field_name,
                        value: e.target.checked,
                        coalesceKey: `checkbox:${field.field_name}:${Date.now()}`,
                      })
                      announce(
                        `${field.field_label} ${e.target.checked ? 'checked' : 'unchecked'}.`,
                      )
                    }}
                    className="h-3.5 w-3.5 accent-sky-600"
                  />
                </label>
              )
            }

            if (field.field_type === 'radio') {
              const checked = String(currentVal) === field.on_state
              return (
                <label
                  key={field.id}
                  style={style}
                  className={`absolute flex items-center justify-center rounded-full border border-sky-500/80 bg-sky-100/70 ${
                    isFormInteractive ? 'pointer-events-auto cursor-pointer' : 'pointer-events-none'
                  }`}
                >
                  <input
                    ref={(el) => {
                      if (el) formInputRefs.current.set(field.id, el)
                      else formInputRefs.current.delete(field.id)
                    }}
                    type="radio"
                    name={`pdf-radio-${field.field_name}`}
                    aria-label={`${field.field_label} (${field.on_state})`}
                    checked={checked}
                    disabled={field.read_only}
                    onChange={() => {
                      dispatch({
                        type: 'set-form-value',
                        fieldName: field.field_name,
                        value: field.on_state,
                        coalesceKey: `radio:${field.field_name}:${field.on_state}`,
                      })
                      announce(`Selected ${field.on_state} for ${field.field_label}.`)
                    }}
                    className="h-3.5 w-3.5 accent-sky-600"
                  />
                </label>
              )
            }

            if (field.field_type === 'dropdown' || field.field_type === 'listbox') {
              return (
                <select
                  key={field.id}
                  ref={(el) => {
                    if (el) formInputRefs.current.set(field.id, el)
                    else formInputRefs.current.delete(field.id)
                  }}
                  style={style}
                  aria-label={field.field_label}
                  value={String(currentVal ?? '')}
                  disabled={field.read_only}
                  onChange={(e) => {
                    dispatch({
                      type: 'set-form-value',
                      fieldName: field.field_name,
                      value: e.target.value,
                    })
                    announce(`Updated ${field.field_label} to ${e.target.value}.`)
                  }}
                  className={`absolute rounded-sm border border-sky-500/80 bg-sky-50 px-1 text-[11px] font-medium text-neutral-900 focus:outline-none focus:ring-2 focus:ring-sky-500 ${
                    isFormInteractive ? 'pointer-events-auto' : 'pointer-events-none'
                  }`}
                >
                  {!field.options.includes(String(currentVal ?? '')) && (
                    <option value="">Select…</option>
                  )}
                  {field.options.map((opt) => (
                    <option key={opt} value={opt}>
                      {opt}
                    </option>
                  ))}
                </select>
              )
            }

            if (field.multiline) {
              return (
                <textarea
                  key={field.id}
                  ref={(el) => {
                    if (el) formInputRefs.current.set(field.id, el)
                    else formInputRefs.current.delete(field.id)
                  }}
                  style={style}
                  aria-label={field.field_label}
                  value={String(currentVal ?? '')}
                  readOnly={field.read_only}
                  onChange={(e) =>
                    dispatch({
                      type: 'set-form-value',
                      fieldName: field.field_name,
                      value: e.target.value,
                    })
                  }
                  className={`absolute resize-none rounded-sm border border-sky-500/80 bg-sky-50 px-1.5 py-0.5 text-[11px] font-medium text-neutral-900 focus:outline-none focus:ring-2 focus:ring-sky-500 ${
                    isFormInteractive ? 'pointer-events-auto' : 'pointer-events-none'
                  }`}
                />
              )
            }

            return (
              <input
                key={field.id}
                ref={(el) => {
                  if (el) formInputRefs.current.set(field.id, el)
                  else formInputRefs.current.delete(field.id)
                }}
                type="text"
                style={style}
                aria-label={field.field_label}
                value={String(currentVal ?? '')}
                readOnly={field.read_only}
                onChange={(e) =>
                  dispatch({
                    type: 'set-form-value',
                    fieldName: field.field_name,
                    value: e.target.value,
                  })
                }
                className={`absolute rounded-sm border border-sky-500/80 bg-sky-50 px-1.5 text-[11px] font-medium text-neutral-900 focus:outline-none focus:ring-2 focus:ring-sky-500 ${
                  isFormInteractive ? 'pointer-events-auto' : 'pointer-events-none'
                }`}
              />
            )
          })}

          {/* SVG layer for arrows and freehand ink strokes */}
          {data.annotations.some((a) => a.type === 'arrow' || a.type === 'ink') && (
            <svg
              className="pointer-events-none absolute inset-0 h-full w-full"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <defs>
                {data.annotations
                  .filter((a): a is Extract<AnnotationItem, { type: 'arrow' }> => a.type === 'arrow')
                  .map((a) => (
                    <marker
                      key={`marker-${a.id}`}
                      id={`arrow-head-${a.id}`}
                      markerWidth="5"
                      markerHeight="5"
                      refX="4"
                      refY="2.5"
                      orient="auto"
                    >
                      <path d="M0,0 L5,2.5 L0,5 Z" fill={a.color} />
                    </marker>
                  ))}
              </defs>
              {data.annotations.map((ann) => {
                if (ann.type === 'arrow') {
                  return (
                    <line
                      key={ann.id}
                      x1={ann.x0 * 100}
                      y1={ann.y0 * 100}
                      x2={ann.x1 * 100}
                      y2={ann.y1 * 100}
                      stroke={ann.color}
                      strokeOpacity={ann.opacity}
                      strokeWidth={Math.max(0.35, ann.strokeWidth * 0.25)}
                      strokeLinecap="round"
                      markerEnd={`url(#arrow-head-${ann.id})`}
                    />
                  )
                }
                if (ann.type === 'ink') {
                  return ann.strokes.map((stroke, idx) => (
                    <polyline
                      key={`${ann.id}-${idx}`}
                      points={stroke.map(([x, y]) => `${x * 100},${y * 100}`).join(' ')}
                      fill="none"
                      stroke={ann.color}
                      strokeOpacity={ann.opacity}
                      strokeWidth={Math.max(0.35, ann.strokeWidth * 0.25)}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  ))
                }
                return null
              })}
            </svg>
          )}

          {/* DOM layer for highlights, rectangles, text boxes, sticky notes, and selectable handles */}
          {data.annotations.map((ann) => {
            const canSelect = data.annotationsInteractive
            const isSelected = canSelect && data.selectedId === ann.id

            if (ann.type === 'highlight') {
              return (
                <div key={ann.id}>
                  {ann.rects.map((rect, rIdx) => (
                    <button
                      key={`${ann.id}-${rIdx}`}
                      type="button"
                      aria-label={`Highlight on page ${pageIndex + 1}`}
                      onClick={(e) => {
                        e.stopPropagation()
                        dispatch({ type: 'select', id: ann.id })
                        setEditingTextId(null)
                      }}
                      onPointerDown={
                        canSelect
                          ? (e) =>
                              startAnnotationPointerGesture(e, ann, pageWidth, pageHeight, 'move')
                          : undefined
                      }
                      onPointerMove={canSelect ? moveAnnotationPointerGesture : undefined}
                      onPointerUp={canSelect ? endAnnotationPointerGesture : undefined}
                      onPointerCancel={canSelect ? endAnnotationPointerGesture : undefined}
                      onKeyDown={isSelected ? handleAnnotationKeyDown : undefined}
                      className={`absolute rounded-[2px] focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        canSelect
                          ? 'pointer-events-auto touch-none cursor-move'
                          : 'pointer-events-none'
                      } ${isSelected ? 'ring-2 ring-accent' : ''}`}
                      style={{
                        left: `${rect.x0 * 100}%`,
                        top: `${rect.y0 * 100}%`,
                        width: `${(rect.x1 - rect.x0) * 100}%`,
                        height: `${(rect.y1 - rect.y0) * 100}%`,
                        backgroundColor: ann.color,
                        opacity: ann.opacity,
                      }}
                    />
                  ))}
                </div>
              )
            }

            if (ann.type === 'rect') {
              const rectBounds: NormalizedRect = {
                x0: ann.x0,
                y0: ann.y0,
                x1: ann.x1,
                y1: ann.y1,
              }
              return (
                <div
                  key={ann.id}
                  role={canSelect ? 'group' : undefined}
                  tabIndex={canSelect ? 0 : undefined}
                  aria-label={`Rectangle on page ${pageIndex + 1}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    dispatch({ type: 'select', id: ann.id })
                    setEditingTextId(null)
                  }}
                  onPointerDown={
                    canSelect
                      ? (e) => startAnnotationPointerGesture(e, ann, pageWidth, pageHeight, 'move')
                      : undefined
                  }
                  onPointerMove={canSelect ? moveAnnotationPointerGesture : undefined}
                  onPointerUp={canSelect ? endAnnotationPointerGesture : undefined}
                  onPointerCancel={canSelect ? endAnnotationPointerGesture : undefined}
                  onKeyDown={isSelected ? handleAnnotationKeyDown : undefined}
                  className={`absolute focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    canSelect
                      ? 'pointer-events-auto touch-none cursor-move'
                      : 'pointer-events-none'
                  } ${isSelected ? 'ring-2 ring-accent ring-offset-1' : ''}`}
                  style={{
                    left: `${ann.x0 * 100}%`,
                    top: `${ann.y0 * 100}%`,
                    width: `${(ann.x1 - ann.x0) * 100}%`,
                    height: `${(ann.y1 - ann.y0) * 100}%`,
                    borderColor: ann.color,
                    borderWidth: `${ann.strokeWidth}px`,
                    borderStyle: 'solid',
                    opacity: ann.opacity,
                  }}
                >
                  {isSelected &&
                    CORNER_HANDLES.map(({ corner, label }) => (
                      <button
                        key={corner}
                        type="button"
                        tabIndex={-1}
                        data-testid={`resize-handle-${corner}`}
                        aria-label={label}
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => e.stopPropagation()}
                        onPointerDown={(e) =>
                          startAnnotationPointerGesture(e, ann, pageWidth, pageHeight, corner)
                        }
                        onPointerMove={moveAnnotationPointerGesture}
                        onPointerUp={endAnnotationPointerGesture}
                        onPointerCancel={endAnnotationPointerGesture}
                        className={`pointer-events-auto touch-none absolute ${cornerHandlePositionClass(
                          rectBounds,
                          corner,
                        )} z-10 flex h-4 w-4 items-center justify-center focus:outline-none`}
                      >
                        <span className="h-2.5 w-2.5 rounded-[1px] border-[1.5px] border-accent bg-white shadow-sm" />
                      </button>
                    ))}
                </div>
              )
            }

            if (ann.type === 'textbox') {
              const isEditing = isSelected && data.editingTextId === ann.id
              const rectBounds: NormalizedRect = {
                x0: ann.x0,
                y0: ann.y0,
                x1: ann.x1,
                y1: ann.y1,
              }
              return (
                <div
                  key={ann.id}
                  role={canSelect ? 'group' : undefined}
                  onClick={(e) => {
                    e.stopPropagation()
                    dispatch({ type: 'select', id: ann.id })
                  }}
                  onDoubleClick={
                    canSelect
                      ? (e) => {
                          e.stopPropagation()
                          dispatch({ type: 'select', id: ann.id })
                          setEditingTextId(ann.id)
                        }
                      : undefined
                  }
                  onPointerDown={
                    canSelect && !isEditing
                      ? (e) => startAnnotationPointerGesture(e, ann, pageWidth, pageHeight, 'move')
                      : canSelect
                        ? (e) => e.stopPropagation()
                        : undefined
                  }
                  onPointerMove={canSelect ? moveAnnotationPointerGesture : undefined}
                  onPointerUp={canSelect ? endAnnotationPointerGesture : undefined}
                  onPointerCancel={canSelect ? endAnnotationPointerGesture : undefined}
                  onKeyDown={isSelected && !isEditing ? handleAnnotationKeyDown : undefined}
                  tabIndex={canSelect ? 0 : undefined}
                  aria-label={`Text box on page ${pageIndex + 1}: ${ann.text || 'Empty text box'}`}
                  className={`absolute rounded-sm px-1.5 py-1 text-left leading-tight focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    canSelect
                      ? isEditing
                        ? 'pointer-events-auto cursor-text'
                        : 'pointer-events-auto touch-none cursor-move'
                      : 'pointer-events-none'
                  } ${
                    isSelected
                      ? 'border-2 border-accent bg-white/85 shadow-sm'
                      : 'border border-transparent'
                  }`}
                  style={{
                    left: `${ann.x0 * 100}%`,
                    top: `${ann.y0 * 100}%`,
                    width: `${(ann.x1 - ann.x0) * 100}%`,
                    height: `${(ann.y1 - ann.y0) * 100}%`,
                    opacity: ann.opacity,
                  }}
                >
                  <div className="h-full w-full overflow-hidden">
                    {isEditing ? (
                      <InlineTextboxEditor
                        value={ann.text}
                        color={ann.color}
                        fontSize={ann.fontSize}
                        ariaLabel={`Edit text box on page ${pageIndex + 1}`}
                        onChange={(nextText) =>
                          dispatch({
                            type: 'update-annotation',
                            id: ann.id,
                            coalesceKey: `text:${ann.id}`,
                            updater: (item) =>
                              item.type === 'textbox' ? { ...item, text: nextText } : item,
                          })
                        }
                        onExit={() =>
                          setEditingTextId((curr) => (curr === ann.id ? null : curr))
                        }
                      />
                    ) : (
                      <div
                        className="h-full w-full whitespace-pre-wrap break-words"
                        style={{ color: ann.color, fontSize: `${ann.fontSize}px` }}
                      >
                        {ann.text || (
                          <span className="italic text-neutral-400">Double-click to edit</span>
                        )}
                      </div>
                    )}
                  </div>
                  {isSelected &&
                    CORNER_HANDLES.map(({ corner, label }) => (
                      <button
                        key={corner}
                        type="button"
                        tabIndex={-1}
                        data-testid={`resize-handle-${corner}`}
                        aria-label={label}
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => e.stopPropagation()}
                        onPointerDown={(e) =>
                          startAnnotationPointerGesture(e, ann, pageWidth, pageHeight, corner)
                        }
                        onPointerMove={moveAnnotationPointerGesture}
                        onPointerUp={endAnnotationPointerGesture}
                        onPointerCancel={endAnnotationPointerGesture}
                        className={`pointer-events-auto touch-none absolute ${cornerHandlePositionClass(
                          rectBounds,
                          corner,
                        )} z-10 flex h-4 w-4 items-center justify-center focus:outline-none`}
                      >
                        <span className="h-2.5 w-2.5 rounded-[1px] border-[1.5px] border-accent bg-white shadow-sm" />
                      </button>
                    ))}
                </div>
              )
            }

            if (ann.type === 'sticky_note') {
              const isOpen = canSelect && data.openNoteId === ann.id
              return (
                <div
                  key={ann.id}
                  className={`absolute z-30 ${
                    canSelect ? 'pointer-events-auto' : 'pointer-events-none'
                  }`}
                  style={{
                    left: `${ann.x * 100}%`,
                    top: `${ann.y * 100}%`,
                  }}
                >
                  <button
                    ref={(el) => {
                      if (el) notePinRefs.current.set(ann.id, el)
                      else notePinRefs.current.delete(ann.id)
                    }}
                    type="button"
                    aria-label={`Sticky note on page ${pageIndex + 1}: ${ann.text || 'Empty note'}`}
                    aria-expanded={isOpen}
                    onPointerDown={
                      canSelect
                        ? (e) =>
                            startAnnotationPointerGesture(e, ann, pageWidth, pageHeight, 'move')
                        : undefined
                    }
                    onPointerMove={canSelect ? moveAnnotationPointerGesture : undefined}
                    onPointerUp={canSelect ? endAnnotationPointerGesture : undefined}
                    onPointerCancel={canSelect ? endAnnotationPointerGesture : undefined}
                    onClick={(e) => {
                      e.stopPropagation()
                      if (!canSelect) return
                      if (suppressPinClickIdRef.current === ann.id) {
                        suppressPinClickIdRef.current = null
                        return
                      }
                      dispatch({ type: 'select', id: ann.id })
                      setEditingTextId(null)
                      setOpenNoteId(isOpen ? null : ann.id)
                    }}
                    onKeyDown={isSelected ? handleAnnotationKeyDown : undefined}
                    className={`flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full text-white shadow-md ring-2 ring-white transition-transform motion-reduce:scale-100 ${
                      canSelect ? 'touch-none cursor-pointer' : 'pointer-events-none'
                    } ${isSelected ? 'scale-110 ring-accent' : 'hover:scale-105'}`}
                    style={{ backgroundColor: ann.color, opacity: ann.opacity }}
                  >
                    <StickyNote className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              )
            }

            // Arrow / ink selection bounding box in Annotate mode
            if (canSelect) {
              const bounds = getAnnotationBounds(ann)
              return (
                <button
                  key={`handle-${ann.id}`}
                  type="button"
                  aria-label={`${TOOL_LABELS[ann.type]} on page ${pageIndex + 1}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    dispatch({ type: 'select', id: ann.id })
                    setEditingTextId(null)
                  }}
                  onPointerDown={(e) =>
                    startAnnotationPointerGesture(e, ann, pageWidth, pageHeight, 'move')
                  }
                  onPointerMove={moveAnnotationPointerGesture}
                  onPointerUp={endAnnotationPointerGesture}
                  onPointerCancel={endAnnotationPointerGesture}
                  onKeyDown={isSelected ? handleAnnotationKeyDown : undefined}
                  className={`pointer-events-auto touch-none cursor-move absolute rounded-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    isSelected ? 'border border-dashed border-accent bg-accent-subtle/40' : ''
                  }`}
                  style={{
                    left: `${bounds.x0 * 100}%`,
                    top: `${bounds.y0 * 100}%`,
                    width: `${Math.max(0.02, bounds.x1 - bounds.x0) * 100}%`,
                    height: `${Math.max(0.02, bounds.y1 - bounds.y0) * 100}%`,
                  }}
                />
              )
            }

            return null
          })}
        </div>
      )
    },
    [
      announce,
      endAnnotationPointerGesture,
      handleAnnotationKeyDown,
      moveAnnotationPointerGesture,
      startAnnotationPointerGesture,
    ],
  )

  const selectedBounds = selectedAnnotation ? getAnnotationBounds(selectedAnnotation) : null
  const openNoteAnnotation = useMemo(
    () =>
      workspaceMode === 'annotate' && openNoteId
        ? annotations.find(
            (item): item is StickyNoteAnnotation =>
              item.id === openNoteId && item.type === 'sticky_note',
          ) ?? null
        : null,
    [annotations, openNoteId, workspaceMode],
  )

  const inspectorColor = selectedAnnotation ? selectedAnnotation.color : activeToolStyle.color
  const inspectorOpacity = selectedAnnotation
    ? Math.round(selectedAnnotation.opacity * 100)
    : activeToolStyle.opacity
  const inspectorStrokeWidth = selectedAnnotation
    ? selectedAnnotation.strokeWidth
    : activeToolStyle.strokeWidth
  const inspectorFontSize =
    selectedAnnotation?.type === 'textbox' ? selectedAnnotation.fontSize : activeToolStyle.fontSize

  const fileMetaParts: string[] = []
  if (pageCount > 0) {
    fileMetaParts.push(`${pageCount} ${pageCount === 1 ? 'page' : 'pages'}`)
  }
  if (inspectingForms) {
    fileMetaParts.push('Scanning form fields…')
  } else if (formFields.length > 0) {
    fileMetaParts.push(`${formFields.length} form ${formFields.length === 1 ? 'field' : 'fields'}`)
  }
  const fileMeta =
    file && fileMetaParts.length > 0 ? (
      <span className="font-mono text-xs text-muted">{fileMetaParts.join(' · ')}</span>
    ) : undefined

  const settingsPanel = (
    <div className="space-y-4">
      {/* Segmented Mode Switch */}
      <div
        className="grid grid-cols-2 gap-1 rounded-lg border border-border bg-background p-1"
        role="tablist"
        aria-label="Edit workspace mode"
      >
        <button
          type="button"
          role="tab"
          aria-selected={workspaceMode === 'annotate'}
          onClick={() => switchWorkspaceMode('annotate')}
          className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
            workspaceMode === 'annotate'
              ? 'bg-accent text-accent-foreground'
              : 'text-muted hover:text-foreground'
          }`}
        >
          Annotate
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={workspaceMode === 'forms'}
          onClick={() => switchWorkspaceMode('forms')}
          className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
            workspaceMode === 'forms'
              ? 'bg-accent text-accent-foreground'
              : 'text-muted hover:text-foreground'
          }`}
        >
          Fill Forms{formFields.length > 0 ? ` (${formFields.length})` : ''}
        </button>
      </div>

      {/* Form inspection status / encrypted warning */}
      {inspectError && (
        <div className="rounded-xl border border-warning/40 bg-warning-subtle p-3 text-xs text-foreground">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
            <div className="space-y-2">
              <p>{inspectError}</p>
              {inspectEncrypted && (
                <button
                  type="button"
                  onClick={handleUnlockHandoff}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium text-foreground hover:bg-surface-2"
                >
                  Open in Unlock PDF
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Mode-specific controls */}
      {workspaceMode === 'annotate' ? (
        <div className="space-y-4 rounded-xl border border-border bg-surface p-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                {selectedAnnotation ? 'Selection Properties' : 'Tool Properties'}
              </span>
              <span className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-accent-text">
                {selectedAnnotation
                  ? TOOL_LABELS[selectedAnnotation.type]
                  : TOOL_LABELS[activeTool]}
              </span>
            </div>
            {selectedAnnotation && (
              <button
                type="button"
                aria-label="Delete selected annotation"
                title="Delete selection"
                onClick={handleDeleteSelected}
                className="flex h-7 w-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-danger focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>

          {/* Shape subtype toggle when Rectangle or Arrow is active and no annotation is selected */}
          {!selectedAnnotation && (activeTool === 'rect' || activeTool === 'arrow') && (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-muted">Shape</span>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => selectTool('rect')}
                  className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    activeTool === 'rect'
                      ? 'border-accent-border bg-accent-subtle text-accent-text'
                      : 'border-border bg-background text-muted hover:text-foreground'
                  }`}
                >
                  <Square className="h-3.5 w-3.5" aria-hidden="true" />
                  Rectangle
                </button>
                <button
                  type="button"
                  onClick={() => selectTool('arrow')}
                  className={`flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    activeTool === 'arrow'
                      ? 'border-accent-border bg-accent-subtle text-accent-text'
                      : 'border-border bg-background text-muted hover:text-foreground'
                  }`}
                >
                  <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                  Arrow
                </button>
              </div>
            </div>
          )}

          {/* Color swatches */}
          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-muted">Color</span>
            <div className="flex items-center gap-2.5" role="group" aria-label="Annotation color">
              {COLOR_PRESETS.map((preset) => {
                const active = inspectorColor.toLowerCase() === preset.hex.toLowerCase()
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-label={preset.label}
                    aria-pressed={active}
                    onClick={() => {
                      if (selectedAnnotation) {
                        dispatch({
                          type: 'update-annotation',
                          id: selectedAnnotation.id,
                          updater: (item) => ({ ...item, color: preset.hex }),
                        })
                      } else {
                        setToolStyles((prev) => ({
                          ...prev,
                          [activeTool]: { ...prev[activeTool], color: preset.hex },
                        }))
                      }
                    }}
                    className={`h-6 w-6 rounded-full border border-border transition-transform motion-reduce:scale-100 ${
                      active
                        ? 'ring-2 ring-accent ring-offset-2 ring-offset-surface'
                        : 'hover:scale-105'
                    }`}
                    style={{ backgroundColor: preset.hex }}
                  />
                )
              })}
            </div>
          </div>

          {/* Opacity slider */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label htmlFor="edit-opacity-slider" className="text-xs font-medium text-muted">
                Opacity
              </label>
              <span className="font-mono text-xs text-foreground">{inspectorOpacity}%</span>
            </div>
            <input
              id="edit-opacity-slider"
              type="range"
              min={10}
              max={100}
              step={5}
              value={inspectorOpacity}
              onChange={(e) => {
                const next = Number(e.target.value)
                if (selectedAnnotation) {
                  dispatch({
                    type: 'update-annotation',
                    id: selectedAnnotation.id,
                    coalesceKey: `opacity:${selectedAnnotation.id}`,
                    updater: (item) => ({ ...item, opacity: next / 100 }),
                  })
                } else {
                  setToolStyles((prev) => ({
                    ...prev,
                    [activeTool]: { ...prev[activeTool], opacity: next },
                  }))
                }
              }}
              className="h-1.5 w-full cursor-pointer accent-accent"
            />
          </div>

          {/* Stroke Width selector */}
          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-muted">Stroke Width</span>
            <div className="grid grid-cols-3 gap-1.5" role="group" aria-label="Stroke width">
              {STROKE_WIDTH_PRESETS.map((widthPx) => {
                const active = inspectorStrokeWidth === widthPx
                return (
                  <button
                    key={widthPx}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      if (selectedAnnotation) {
                        dispatch({
                          type: 'update-annotation',
                          id: selectedAnnotation.id,
                          updater: (item) => ({ ...item, strokeWidth: widthPx }),
                        })
                      } else {
                        setToolStyles((prev) => ({
                          ...prev,
                          [activeTool]: { ...prev[activeTool], strokeWidth: widthPx },
                        }))
                      }
                    }}
                    className={`rounded-lg border py-1.5 font-mono text-xs transition-colors ${
                      active
                        ? 'border-accent-border bg-accent-subtle text-accent-text'
                        : 'border-border bg-background text-muted hover:text-foreground'
                    }`}
                  >
                    {widthPx}px
                  </button>
                )
              })}
            </div>
          </div>

          {/* Font size when Text tool or selected textbox is active */}
          {(selectedAnnotation?.type === 'textbox' ||
            (!selectedAnnotation && activeTool === 'textbox')) && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label htmlFor="edit-font-size" className="text-xs font-medium text-muted">
                  Font Size
                </label>
                <span className="font-mono text-xs text-foreground">{inspectorFontSize}pt</span>
              </div>
              <input
                id="edit-font-size"
                type="range"
                min={8}
                max={36}
                step={1}
                value={inspectorFontSize}
                onChange={(e) => {
                  const next = Number(e.target.value)
                  if (selectedAnnotation?.type === 'textbox') {
                    dispatch({
                      type: 'update-annotation',
                      id: selectedAnnotation.id,
                      coalesceKey: `fontsize:${selectedAnnotation.id}`,
                      updater: (item) =>
                        item.type === 'textbox' ? { ...item, fontSize: next } : item,
                    })
                  } else {
                    setToolStyles((prev) => ({
                      ...prev,
                      [activeTool]: { ...prev[activeTool], fontSize: next },
                    }))
                  }
                }}
                className="h-1.5 w-full cursor-pointer accent-accent"
              />
            </div>
          )}

          {/* Selected annotation text & position controls */}
          {selectedAnnotation && (
            <div className="space-y-3 border-t border-border pt-3">
              {(selectedAnnotation.type === 'sticky_note' ||
                selectedAnnotation.type === 'textbox') && (
                <div className="space-y-1">
                  <label
                    htmlFor="selected-annotation-text"
                    className="text-xs font-medium text-muted"
                  >
                    {selectedAnnotation.type === 'sticky_note' ? 'Sticky Note Text' : 'Text Content'}
                  </label>
                  <textarea
                    id="selected-annotation-text"
                    rows={2}
                    value={selectedAnnotation.text}
                    onChange={(e) =>
                      dispatch({
                        type: 'update-annotation',
                        id: selectedAnnotation.id,
                        coalesceKey: `text:${selectedAnnotation.id}`,
                        updater: (item) =>
                          item.type === 'sticky_note' || item.type === 'textbox'
                            ? { ...item, text: e.target.value }
                            : item,
                      })
                    }
                    className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-accent"
                  />
                </div>
              )}

              {selectedBounds && (
                <CanvasPositionControls
                  idPrefix="edit-annot-pos"
                  targetLabel={TOOL_LABELS[selectedAnnotation.type]}
                  x={selectedBounds.x0 * 100}
                  y={selectedBounds.y0 * 100}
                  onChangeX={(nextX) =>
                    handleNudgeSelected(nextX - selectedBounds.x0 * 100, 0)
                  }
                  onChangeY={(nextY) =>
                    handleNudgeSelected(0, nextY - selectedBounds.y0 * 100)
                  }
                  onNudge={handleNudgeSelected}
                  width={
                    selectedAnnotation.type === 'rect' || selectedAnnotation.type === 'textbox'
                      ? (selectedBounds.x1 - selectedBounds.x0) * 100
                      : undefined
                  }
                  height={
                    selectedAnnotation.type === 'rect' || selectedAnnotation.type === 'textbox'
                      ? (selectedBounds.y1 - selectedBounds.y0) * 100
                      : undefined
                  }
                  onChangeWidth={
                    selectedAnnotation.type === 'rect' || selectedAnnotation.type === 'textbox'
                      ? (wPct) =>
                          dispatch({
                            type: 'update-annotation',
                            id: selectedAnnotation.id,
                            coalesceKey: `resize:${selectedAnnotation.id}`,
                            updater: (item) => {
                              if (item.type !== 'rect' && item.type !== 'textbox') return item
                              const clamped = clampNormalizedRect({
                                x0: item.x0,
                                y0: item.y0,
                                x1: item.x0 + wPct / 100,
                                y1: item.y1,
                              })
                              return { ...item, ...clamped }
                            },
                          })
                      : undefined
                  }
                  onChangeHeight={
                    selectedAnnotation.type === 'rect' || selectedAnnotation.type === 'textbox'
                      ? (hPct) =>
                          dispatch({
                            type: 'update-annotation',
                            id: selectedAnnotation.id,
                            coalesceKey: `resize:${selectedAnnotation.id}`,
                            updater: (item) => {
                              if (item.type !== 'rect' && item.type !== 'textbox') return item
                              const clamped = clampNormalizedRect({
                                x0: item.x0,
                                y0: item.y0,
                                x1: item.x1,
                                y1: item.y0 + hPct / 100,
                              })
                              return { ...item, ...clamped }
                            },
                          })
                      : undefined
                  }
                />
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-3 rounded-xl border border-border bg-surface p-3.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Detected Form Fields
            </span>
            {changedFormUpdates.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  dispatch({ type: 'reset-form-values', initialValues: initialFormValues })
                  announce('Reset form fields to original values.')
                }}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-accent-text hover:underline"
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                Reset
              </button>
            )}
          </div>

          {inspectingForms ? (
            <div className="flex items-center gap-2 py-2 text-xs text-muted">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              Inspecting form fields…
            </div>
          ) : formFields.length === 0 ? (
            <p className="text-xs text-muted">
              No fillable form fields were detected in this PDF. Switch to Annotate to add
              text boxes, highlights, or notes.
            </p>
          ) : (
            <ul className="max-h-60 space-y-1.5 overflow-y-auto pr-0.5">
              {formFields.map((field) => {
                const val = formValues[field.field_name] ?? field.value
                const modified = val !== initialFormValues[field.field_name]
                return (
                  <li key={field.id}>
                    <button
                      type="button"
                      onClick={() => {
                        scrollToPageRef.current?.(field.page)
                        formInputRefs.current.get(field.id)?.focus()
                      }}
                      className="flex w-full items-center justify-between rounded-lg border border-border bg-background px-2.5 py-2 text-left text-xs transition-colors hover:bg-surface-2"
                    >
                      <span className="truncate font-medium text-foreground">
                        {field.field_label}
                      </span>
                      <span className="ml-2 shrink-0 font-mono text-[11px] text-muted">
                        P{field.page + 1}
                        {modified ? ' · edited' : ''}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      )}

      {/* Active Edits List */}
      <div className="space-y-2.5 rounded-xl border border-border bg-surface p-3.5">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
            Active Edits
          </span>
          <span className="font-mono text-xs text-muted">{activeEditCount}</span>
        </div>

        {activeEditCount === 0 ? (
          <p className="text-xs text-muted">
            No edits yet. Highlight text, place a note, draw on a page, or fill a form field.
          </p>
        ) : (
          <ul className="max-h-48 space-y-1.5 overflow-y-auto pr-0.5">
            {annotations.map((ann) => {
              const isSelected = history.selectedId === ann.id
              return (
                <li
                  key={ann.id}
                  className={`flex items-center justify-between rounded-lg border px-2.5 py-2 text-xs ${
                    isSelected
                      ? 'border-accent-border bg-accent-subtle'
                      : 'border-border bg-background'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      if (workspaceMode !== 'annotate') setWorkspaceMode('annotate')
                      dispatch({ type: 'select', id: ann.id })
                      if (ann.type === 'sticky_note') setOpenNoteId(ann.id)
                      scrollToPageRef.current?.(ann.page)
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: ann.color }}
                      aria-hidden="true"
                    />
                    <span className="truncate text-foreground">
                      {TOOL_LABELS[ann.type]} · Page {ann.page + 1}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove ${TOOL_LABELS[ann.type]} on page ${ann.page + 1}`}
                    onClick={() => {
                      if (openNoteId === ann.id) setOpenNoteId(null)
                      if (editingTextId === ann.id) setEditingTextId(null)
                      dispatch({ type: 'remove-annotation', id: ann.id })
                      announce(`Removed ${TOOL_LABELS[ann.type]} on page ${ann.page + 1}.`)
                    }}
                    className="ml-2 rounded p-0.5 text-muted hover:text-foreground"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </li>
              )
            })}
            {changedFormUpdates.length > 0 && (
              <li className="flex items-center justify-between rounded-lg border border-border bg-background px-2.5 py-2 text-xs">
                <div className="flex items-center gap-2">
                  <span className="h-2 w-2 shrink-0 rounded-full bg-sky-400" aria-hidden="true" />
                  <span className="text-foreground">
                    {changedFormUpdates.length} form{' '}
                    {changedFormUpdates.length === 1 ? 'field' : 'fields'} filled
                  </span>
                </div>
                <CheckCircle2 className="h-3.5 w-3.5 text-success" aria-hidden="true" />
              </li>
            )}
          </ul>
        )}
      </div>

      {/* Flatten option */}
      <label className="flex cursor-pointer items-start gap-2.5 pt-1 text-xs text-muted hover:text-foreground">
        <input
          type="checkbox"
          checked={flattenOutput}
          onChange={(e) => setFlattenOutput(e.target.checked)}
          className="mt-0.5 h-4 w-4 rounded border-border accent-accent"
        />
        <span>Flatten annotations and form fields into static page</span>
      </label>

      {/* Polite screen-reader live region for canvas announcements */}
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
    </div>
  )

  const toolButtons: Array<{
    id: AnnotateTool
    label: string
    icon: typeof MousePointer2
    isActive: boolean
    onClick: () => void
  }> = [
    {
      id: 'select',
      label: 'Select',
      icon: MousePointer2,
      isActive: workspaceMode === 'annotate' && activeTool === 'select',
      onClick: () => selectTool('select'),
    },
    {
      id: 'highlight',
      label: 'Highlight',
      icon: Highlighter,
      isActive: workspaceMode === 'annotate' && activeTool === 'highlight',
      onClick: () => selectTool('highlight'),
    },
    {
      id: 'sticky_note',
      label: 'Sticky Note',
      icon: StickyNote,
      isActive: workspaceMode === 'annotate' && activeTool === 'sticky_note',
      onClick: () => selectTool('sticky_note'),
    },
    {
      id: shapeKind,
      label: 'Shape',
      icon: shapeKind === 'arrow' ? ArrowUpRight : Square,
      isActive: workspaceMode === 'annotate' && (activeTool === 'rect' || activeTool === 'arrow'),
      onClick: () => selectTool(shapeKind),
    },
    {
      id: 'ink',
      label: 'Freehand',
      icon: PenTool,
      isActive: workspaceMode === 'annotate' && activeTool === 'ink',
      onClick: () => selectTool('ink'),
    },
    {
      id: 'textbox',
      label: 'Text',
      icon: Type,
      isActive: workspaceMode === 'annotate' && activeTool === 'textbox',
      onClick: () => selectTool('textbox'),
    },
  ]

  return (
    <ToolShell
      icon={<FilePenLine className="h-4 w-4" aria-hidden="true" />}
      title="Edit PDF"
      subtitle="Annotate pages and fill interactive PDF forms."
      dropzoneText="Drop a PDF to annotate or fill forms"
      dropzoneHint="Supports highlights, shapes, sticky notes, freehand ink, and fillable form fields."
      file={file}
      onFileAccepted={handleFileAccepted}
      onReset={handleReset}
      fileMeta={fileMeta}
      job={job}
      onSubmit={handleSubmit}
      submitLabel="Apply Changes"
      submitDisabled={
        !file ||
        inspectEncrypted ||
        (annotations.length === 0 && changedFormUpdates.length === 0 && !flattenOutput)
      }
      validationError={validationError}
      settings={settingsPanel}
      preview={
        file
          ? {
              title: 'Document Canvas',
              children: (
                <div className="flex h-full flex-col">
                  {/* Slim Top Canvas Toolbar */}
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface px-2.5 py-1.5">
                    <div
                      className="flex flex-wrap items-center gap-1"
                      role="toolbar"
                      aria-label="Markup tools"
                    >
                      {toolButtons.map((btn) => {
                        const Icon = btn.icon
                        return (
                          <button
                            key={btn.label}
                            type="button"
                            aria-pressed={btn.isActive}
                            onClick={btn.onClick}
                            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                              btn.isActive
                                ? 'border border-accent-border bg-accent-subtle text-accent-text'
                                : 'border border-transparent text-muted hover:bg-surface-2 hover:text-foreground'
                            }`}
                          >
                            <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>{btn.label}</span>
                          </button>
                        )
                      })}

                      <div className="mx-1 h-4 w-px bg-border" aria-hidden="true" />

                      <button
                        type="button"
                        aria-label="Undo"
                        disabled={history.past.length === 0}
                        onClick={() => {
                          dispatch({ type: 'undo' })
                          announce('Undid last edit.')
                        }}
                        className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-muted hover:bg-surface-2 hover:text-foreground disabled:opacity-40"
                      >
                        <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Undo</span>
                      </button>
                      <button
                        type="button"
                        aria-label="Redo"
                        disabled={history.future.length === 0}
                        onClick={() => {
                          dispatch({ type: 'redo' })
                          announce('Redid edit.')
                        }}
                        className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-muted hover:bg-surface-2 hover:text-foreground disabled:opacity-40"
                      >
                        <Redo2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Redo</span>
                      </button>
                    </div>

                    {/* Zoom Controls */}
                    <div className="flex items-center gap-1 rounded-lg border border-border bg-background px-1 py-0.5">
                      <button
                        type="button"
                        aria-label="Zoom out"
                        onClick={() =>
                          setZoom((z) => Math.max(0.5, Number((z - 0.1).toFixed(2))))
                        }
                        className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-foreground"
                      >
                        <Minus className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <span className="w-11 text-center font-mono text-xs text-foreground">
                        {Math.round(zoom * 100)}%
                      </span>
                      <button
                        type="button"
                        aria-label="Zoom in"
                        onClick={() =>
                          setZoom((z) => Math.min(2.5, Number((z + 0.1).toFixed(2))))
                        }
                        className="flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-surface-2 hover:text-foreground"
                      >
                        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  <div ref={viewerContainerRef} className="relative flex min-h-0 flex-1 flex-col">
                    <PdfCanvasViewer
                      file={file}
                      mode={viewerMode}
                      zoom={zoom}
                      onZoomChange={setZoom}
                      hideZoomControls
                      pageOverlayData={pageOverlayData}
                      renderPageOverlay={renderPageOverlay}
                      onDrawBox={handleDrawBox}
                      onDrawLine={handleDrawLine}
                      onDrawInk={handleDrawInk}
                      onPointClick={handlePointClick}
                      onTextSelection={handleTextSelection}
                      onDocumentLoaded={setPageCount}
                      textLayerAriaLabel={(pageNumber) =>
                        `Selectable text on page ${pageNumber}. Select text and press Enter to highlight.`
                      }
                      registerScrollToPage={handleRegisterScrollToPage}
                      className="flex-1"
                    />
                    {openNoteAnnotation && (
                      <StickyNotePopover
                        note={openNoteAnnotation}
                        getAnchorEl={() => notePinRefs.current.get(openNoteAnnotation.id) ?? null}
                        getViewportEl={() => viewerContainerRef.current}
                        zoom={zoom}
                        onChangeText={(nextText) =>
                          dispatch({
                            type: 'update-annotation',
                            id: openNoteAnnotation.id,
                            coalesceKey: `note:${openNoteAnnotation.id}`,
                            updater: (item) =>
                              item.type === 'sticky_note' ? { ...item, text: nextText } : item,
                          })
                        }
                        onClose={() => setOpenNoteId(null)}
                      />
                    )}
                  </div>
                </div>
              ),
            }
          : undefined
      }
      busyMessage="Applying annotations and form updates…"
      errorTitle="Could not apply edits"
      doneTitle="PDF updated"
      doneBody={
        <>
          Saved {annotations.length} {annotations.length === 1 ? 'annotation' : 'annotations'}
          {changedFormUpdates.length > 0
            ? ` and ${changedFormUpdates.length} form ${
                changedFormUpdates.length === 1 ? 'field' : 'fields'
              }`
            : ''}
          {flattenOutput ? ' (flattened into static page content)' : ''}.
        </>
      }
      downloadLabel="Download Edited PDF"
      enablePdfPreview
      enableResultCompare
    />
  )
}
