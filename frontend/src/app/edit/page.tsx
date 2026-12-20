'use client'

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import dynamic from 'next/dynamic'
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Eraser,
  FilePenLine,
  Highlighter,
  Image as ImageIcon,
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
  Upload,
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
import { usePdfDocument } from '@/components/pdf/usePdfDocument'
import ToolShell from '@/components/tool/ToolShell'
import { detailToMessage, messageForStatus, useFileJob } from '@/hooks/useFileJob'
import { useUndoRedoShortcuts } from '@/hooks/useUndoRedoShortcuts'
import { API_URL, apiKeyHeaders, buildSingleFileFormData, submitJob } from '@/lib/api'
import {
  COLOR_PRESETS,
  MAX_EDIT_ASSETS,
  MAX_EDIT_IMAGE_BYTES,
  STROKE_WIDTH_PRESETS,
  TOOL_LABELS,
  collectOrderedImageAssets,
  computeClampedPopoverPosition,
  createDefaultToolStyles,
  createEditPageOverlayCache,
  createInitialEditHistory,
  editHistoryReducer,
  findUnreferencedImageAssetIds,
  getAnnotationBounds,
  getAnnotationLabel,
  getChangedFormUpdates,
  getExportableAnnotations,
  moveAnnotationBy,
  serializeAnnotations,
  type AcroFormField,
  type AnnotateTool,
  type AnnotationItem,
  type EditWorkspaceMode,
  type FormFieldValues,
  type ImageAnnotation,
  type PageOverlayPayload,
  type StickyNoteAnnotation,
  type ToolStyleMap,
} from '@/lib/editPdf'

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
const ENCRYPTED_PDF_MESSAGE = 'This PDF is password-protected. Unlock it before editing.'

const ACCEPTED_IMAGE_EXTENSIONS = /\.(png|jpe?g)$/i
const ACCEPTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg'])

function isWhiteHex(hex: string | null | undefined): boolean {
  return (hex ?? '').trim().toLowerCase() === '#ffffff'
}

function findVisiblePageIndex(viewerContainer: HTMLElement | null): number | null {
  if (!viewerContainer) return null
  const containerRect = viewerContainer.getBoundingClientRect()
  if (containerRect.height <= 0) return null
  const viewTop = Math.max(containerRect.top, 0)
  const viewBottom =
    typeof window !== 'undefined' && window.innerHeight > 0
      ? Math.min(containerRect.bottom, window.innerHeight)
      : containerRect.bottom
  if (viewBottom <= viewTop) return null

  const pageNodes = viewerContainer.querySelectorAll<HTMLElement>('[data-page-index]')
  let bestPage: number | null = null
  let bestOverlap = 0
  for (const node of pageNodes) {
    const rawIndex = Number(node.getAttribute('data-page-index'))
    if (!Number.isInteger(rawIndex) || rawIndex < 0) continue
    const rect = node.getBoundingClientRect()
    const overlap = Math.min(rect.bottom, viewBottom) - Math.max(rect.top, viewTop)
    if (overlap > bestOverlap) {
      bestOverlap = overlap
      bestPage = rawIndex
    }
  }
  return bestPage
}

function loadImageDimensions(url: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new window.Image()
    img.onload = () => {
      resolve({
        width: img.naturalWidth || img.width || 1,
        height: img.naturalHeight || img.height || 1,
      })
    }
    img.onerror = () => reject(new Error('Could not decode image file.'))
    img.src = url
  })
}

const CORNER_HANDLES: readonly { corner: RectCorner; label: string }[] = [
  { corner: 'nw', label: 'Resize top-left corner' },
  { corner: 'ne', label: 'Resize top-right corner' },
  { corner: 'sw', label: 'Resize bottom-left corner' },
  { corner: 'se', label: 'Resize bottom-right corner' },
]

type ResizableAnnotation = Extract<AnnotationItem, { type: 'rect' | 'image' | 'textbox' }>

function isResizableAnnotation(item: AnnotationItem): item is ResizableAnnotation {
  return item.type === 'rect' || item.type === 'textbox' || item.type === 'image'
}

type InspectErrorKind = 'encrypted' | 'corrupt' | 'failed' | null

function editTextLayerAriaLabel(pageNumber: number): string {
  return `Selectable text on page ${pageNumber}. Select text and press Enter to highlight.`
}

interface DragDomTarget {
  element: HTMLElement
  initialTransform: string
  initialLeft: string
  initialTop: string
  initialWidth: string
  initialHeight: string
}

interface DragSvgTarget {
  element: SVGElement
  initialTransform: string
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
  startBounds: NormalizedRect
  gestureId: number
  moved: boolean
  domTargets: DragDomTarget[]
  svgTargets: DragSvgTarget[]
  lastDx: number
  lastDy: number
  lastRect: NormalizedRect | null
  rafId: number | null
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

function getPercentRectStyle(rect: NormalizedRect, minSize?: number): CSSProperties {
  const width = minSize !== undefined ? Math.max(minSize, rect.x1 - rect.x0) : rect.x1 - rect.x0
  const height = minSize !== undefined ? Math.max(minSize, rect.y1 - rect.y0) : rect.y1 - rect.y0
  return {
    left: `${rect.x0 * 100}%`,
    top: `${rect.y0 * 100}%`,
    width: `${width * 100}%`,
    height: `${height * 100}%`,
  }
}

function CornerResizeHandles({
  ann,
  pageWidth,
  pageHeight,
  onStartGesture,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
}: {
  ann: ResizableAnnotation
  pageWidth: number
  pageHeight: number
  onStartGesture: (
    event: ReactPointerEvent<HTMLElement>,
    ann: AnnotationItem,
    pageWidth: number,
    pageHeight: number,
    kind: 'move' | RectCorner,
  ) => void
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void
  onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void
}) {
  const rectBounds: NormalizedRect = {
    x0: ann.x0,
    y0: ann.y0,
    x1: ann.x1,
    y1: ann.y1,
  }

  return (
    <>
      {CORNER_HANDLES.map(({ corner, label }) => (
        <button
          key={corner}
          type="button"
          tabIndex={-1}
          data-testid={`resize-handle-${corner}`}
          aria-label={label}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
          onPointerDown={(e) => onStartGesture(e, ann, pageWidth, pageHeight, corner)}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onLostPointerCapture={onPointerCancel}
          className={`pointer-events-auto touch-none absolute ${cornerHandlePositionClass(
            rectBounds,
            corner,
          )} z-10 flex h-4 w-4 items-center justify-center focus:outline-none`}
        >
          <span className="h-2.5 w-2.5 rounded-[1px] border-[1.5px] border-accent bg-white shadow-sm" />
        </button>
      ))}
    </>
  )
}

type AnnotationPointerProps = Partial<{
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void
  onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void
  onLostPointerCapture: (event: ReactPointerEvent<HTMLElement>) => void
}>

function ResizableAnnotationOverlay({
  ann,
  pageWidth,
  pageHeight,
  canSelect,
  isSelected,
  isEditing = false,
  ariaLabel,
  onSelect,
  onDoubleClick,
  getAnnotationPointerProps,
  onOverlayKeyDown,
  onStartGesture,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onRegisterOverlay,
  className,
  selectionClassName,
  style,
  children,
}: {
  ann: ResizableAnnotation
  pageWidth: number
  pageHeight: number
  canSelect: boolean
  isSelected: boolean
  isEditing?: boolean
  ariaLabel: string
  onSelect: () => void
  onDoubleClick?: () => void
  getAnnotationPointerProps: (
    ann: AnnotationItem,
    pageWidth: number,
    pageHeight: number,
    canSelect: boolean,
    options?: { isEditing?: boolean },
  ) => AnnotationPointerProps
  onOverlayKeyDown: (
    event: ReactKeyboardEvent<HTMLElement>,
    ann: AnnotationItem,
    isSelected: boolean,
  ) => void
  onStartGesture: (
    event: ReactPointerEvent<HTMLElement>,
    ann: AnnotationItem,
    pageWidth: number,
    pageHeight: number,
    kind: 'move' | RectCorner,
  ) => void
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void
  onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void
  onRegisterOverlay?: (id: string, el: HTMLElement | null) => void
  className?: string
  selectionClassName?: string
  style?: CSSProperties
  children?: ReactNode
}) {
  const interactionClassName = canSelect
    ? isEditing
      ? 'pointer-events-auto cursor-text'
      : 'pointer-events-auto touch-none cursor-move'
    : 'pointer-events-none'
  const resolvedSelectionClassName =
    selectionClassName ?? (isSelected ? 'ring-2 ring-accent ring-offset-1' : '')

  return (
    <div
      ref={
        onRegisterOverlay
          ? (el) => {
              onRegisterOverlay(ann.id, el)
            }
          : undefined
      }
      role={canSelect ? 'group' : undefined}
      tabIndex={canSelect ? 0 : undefined}
      data-selected={isSelected ? 'true' : 'false'}
      aria-label={ariaLabel}
      onClick={(e) => {
        e.stopPropagation()
        onSelect()
      }}
      onDoubleClick={
        canSelect && onDoubleClick
          ? (e) => {
              e.stopPropagation()
              onDoubleClick()
            }
          : undefined
      }
      {...getAnnotationPointerProps(
        ann,
        pageWidth,
        pageHeight,
        canSelect,
        isEditing ? { isEditing: true } : undefined,
      )}
      onKeyDown={
        canSelect && !isEditing ? (e) => onOverlayKeyDown(e, ann, isSelected) : undefined
      }
      className={[
        'absolute focus:outline-none focus-visible:ring-2 focus-visible:ring-accent',
        className,
        interactionClassName,
        resolvedSelectionClassName,
      ]
        .filter(Boolean)
        .join(' ')}
      style={{
        ...getPercentRectStyle(ann),
        opacity: ann.opacity,
        ...style,
      }}
    >
      {children}
      {isSelected && (
        <CornerResizeHandles
          ann={ann}
          pageWidth={pageWidth}
          pageHeight={pageHeight}
          onStartGesture={onStartGesture}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
        />
      )}
    </div>
  )
}

function InlineTextboxEditor({
  value,
  color,
  fontSizeCqw,
  ariaLabel,
  onChange,
  onExit,
}: {
  value: string
  color: string
  fontSizeCqw: string
  ariaLabel: string
  onChange: (nextValue: string) => void
  onExit: (restoreFocus?: boolean) => void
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
          onExit(true)
        }
      }}
      onBlur={() => onExit(false)}
      className="h-full w-full resize-none bg-transparent text-left leading-tight placeholder:text-neutral-400 focus:outline-none"
      style={{ color, fontSize: fontSizeCqw }}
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
  getAnchorEl: (noteId: string) => HTMLElement | null
  getViewportEl: () => HTMLElement | null
  zoom: number
  onChangeText: (text: string) => void
  onClose: () => void
}) {
  const popoverRef = useRef<HTMLDivElement>(null)
  const frameRef = useRef<number | null>(null)
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)

  const updatePosition = useCallback(() => {
    if (typeof window === 'undefined') return
    const anchorEl = getAnchorEl(note.id)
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
      : {
          left: bounds.left + margin,
          top: bounds.top + margin,
          right: bounds.left + margin,
          bottom: bounds.top + margin,
        }

    const next = computeClampedPopoverPosition(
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
    )
    setPosition((prev) =>
      prev && prev.left === next.left && prev.top === next.top ? prev : next,
    )
  }, [getAnchorEl, getViewportEl, note.id])

  const scheduleUpdate = useCallback(() => {
    if (typeof window === 'undefined' || frameRef.current !== null) return
    frameRef.current = window.requestAnimationFrame(() => {
      frameRef.current = null
      updatePosition()
    })
  }, [updatePosition])

  useLayoutEffect(() => {
    updatePosition()
    scheduleUpdate()
    window.addEventListener('scroll', scheduleUpdate, { capture: true, passive: true })
    window.addEventListener('resize', scheduleUpdate, { passive: true })
    return () => {
      if (frameRef.current !== null) {
        window.cancelAnimationFrame(frameRef.current)
        frameRef.current = null
      }
      window.removeEventListener('scroll', scheduleUpdate, { capture: true })
      window.removeEventListener('resize', scheduleUpdate)
    }
  }, [updatePosition, scheduleUpdate])

  useLayoutEffect(() => {
    scheduleUpdate()
  }, [note.x, note.y, zoom, scheduleUpdate])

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
        placeholder="Write a comment."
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
  const [file, setFile] = useState<File | null>(null)
  const [pageCount, setPageCount] = useState<number>(0)
  const [zoom, setZoom] = useState<number>(1)

  const [workspaceMode, setWorkspaceMode] = useState<EditWorkspaceMode>('annotate')
  const [activeTool, setActiveTool] = useState<AnnotateTool>('highlight')
  const [shapeKind, setShapeKind] = useState<'rect' | 'arrow'>('rect')
  const [toolStyles, setToolStyles] = useState<ToolStyleMap>(createDefaultToolStyles)
  const [fillEnabled, setFillEnabled] = useState<boolean>(false)
  const [fillColor, setFillColor] = useState<string>('#ffffff')
  const [flattenOutput, setFlattenOutput] = useState<boolean>(false)
  const [activePage, setActivePage] = useState<number>(0)

  const [formFields, setFormFields] = useState<AcroFormField[]>([])
  const [initialFormValues, setInitialFormValues] = useState<FormFieldValues>({})
  const [inspectingForms, setInspectingForms] = useState<boolean>(false)
  const [inspectError, setInspectError] = useState<string | null>(null)
  const [inspectErrorKind, setInspectErrorKind] = useState<InspectErrorKind>(null)
  const [openNoteId, setOpenNoteId] = useState<string | null>(null)
  const [editingTextId, setEditingTextId] = useState<string | null>(null)
  const [validationError, setValidationError] = useState<string | null>(null)
  const [mobileSettingsOpen, setMobileSettingsOpen] = useState<boolean>(false)

  const [history, dispatch] = useReducer(editHistoryReducer, undefined, createInitialEditHistory)
  const { announcement, announce } = useCanvasLiveAnnouncement(150)

  const inspectAbortRef = useRef<AbortController | null>(null)
  const scrollToPageRef = useRef<((pageIndex: number) => boolean) | null>(null)
  const commitTextSelectionRef = useRef<(() => boolean) | null>(null)
  const selectionPropertiesRef = useRef<HTMLDivElement>(null)
  const focusSelectionPropertiesOnOpenRef = useRef(false)
  const formInputRefs = useRef<Map<string, HTMLElement>>(new Map())
  const notePinRefs = useRef<Map<string, HTMLButtonElement>>(new Map())
  const viewerContainerRef = useRef<HTMLDivElement>(null)
  const annotationOverlayRefs = useRef<Map<string, HTMLElement>>(new Map())
  const previousEditingTextIdRef = useRef<string | null>(null)
  const restoreTextboxFocusRef = useRef<string | null>(null)
  const dragRef = useRef<ActivePointerDrag | null>(null)
  const gestureCounterRef = useRef(0)
  const suppressPinClickIdRef = useRef<string | null>(null)
  const pinClickSuppressTimerRef = useRef<number | null>(null)
  const imageInputRef = useRef<HTMLInputElement | null>(null)
  const replaceImageTargetIdRef = useRef<string | null>(null)
  const assetStoreRef = useRef<Map<string, { file: File; url: string }>>(new Map())
  const prevAssetGcHistoryRef = useRef<{
    presentAnnotations: readonly AnnotationItem[]
    pastFirstAnnotations: readonly AnnotationItem[] | null
    pastLength: number
    futureLength: number
    assetCount: number
  } | null>(null)
  const workspaceGenerationRef = useRef(0)
  const activePageRef = useRef(0)

  const {
    doc: pdfDoc,
    error: pdfDocError,
    isEncrypted: pdfDocEncrypted,
    loading: pdfDocLoading,
  } = usePdfDocument(file, setPageCount)

  const job = useFileJob<{
    file: File
    annotations: string
    formUpdates: string
    flattenOutput: boolean
    assets: File[]
  }>(
    async ({
      file: targetFile,
      annotations: annJson,
      formUpdates,
      flattenOutput: flatten,
      assets,
    }) => {
      const formData = buildSingleFileFormData(targetFile, {
        annotations: annJson,
        form_updates: formUpdates,
        flatten_output: String(flatten),
      })
      for (const assetFile of assets) {
        formData.append('assets', assetFile)
      }
      return submitJob('/api/v1/edit/apply', formData)
    },
  )

  const { annotations, formValues } = history.present
  const annotationsRef = useRef(annotations)
  const selectedAnnotation = useMemo(
    () => annotations.find((item) => item.id === history.selectedId) ?? null,
    [annotations, history.selectedId],
  )

  useEffect(() => {
    annotationsRef.current = annotations
    activePageRef.current = activePage
  }, [activePage, annotations])

  const effectiveEditingTextId =
    workspaceMode === 'annotate' &&
    selectedAnnotation?.type === 'textbox' &&
    selectedAnnotation.id === editingTextId
      ? editingTextId
      : null

  const drawStateRef = useRef({
    workspaceMode,
    activeTool,
    toolStyles,
    fillEnabled,
    fillColor,
  })
  useEffect(() => {
    drawStateRef.current = {
      workspaceMode,
      activeTool,
      toolStyles,
      fillEnabled,
      fillColor,
    }
  }, [workspaceMode, activeTool, toolStyles, fillEnabled, fillColor])

  const selectionStateRef = useRef({
    selectedAnnotation,
    openNoteId,
    effectiveEditingTextId,
    workspaceMode,
  })
  useEffect(() => {
    selectionStateRef.current = {
      selectedAnnotation,
      openNoteId,
      effectiveEditingTextId,
      workspaceMode,
    }
  }, [selectedAnnotation, openNoteId, effectiveEditingTextId, workspaceMode])

  const registerAnnotationOverlay = useCallback((id: string, el: HTMLElement | null) => {
    if (el) annotationOverlayRefs.current.set(id, el)
    else annotationOverlayRefs.current.delete(id)
  }, [])

  useEffect(() => {
    const previous = previousEditingTextIdRef.current
    previousEditingTextIdRef.current = effectiveEditingTextId
    if (previous === null || effectiveEditingTextId !== null) return
    const restoreId = restoreTextboxFocusRef.current
    restoreTextboxFocusRef.current = null
    if (
      restoreId !== previous ||
      workspaceMode !== 'annotate' ||
      selectedAnnotation?.id !== previous
    ) {
      return
    }
    annotationOverlayRefs.current.get(previous)?.focus({ preventScroll: true })
  }, [effectiveEditingTextId, selectedAnnotation, workspaceMode])

  const exportableAnnotations = useMemo(
    () => getExportableAnnotations(annotations),
    [annotations],
  )

  const changedFormUpdates = useMemo(
    () => getChangedFormUpdates(formFields, initialFormValues, formValues),
    [formFields, initialFormValues, formValues],
  )

  const activeEditCount = exportableAnnotations.length + (changedFormUpdates.length > 0 ? 1 : 0)

  const handleRegisterScrollToPage = useCallback((fn: ((pageIndex: number) => boolean) | null) => {
    scrollToPageRef.current = fn
  }, [])

  const handleRegisterCommitTextSelection = useCallback((commit: (() => boolean) | null) => {
    commitTextSelectionRef.current = commit
  }, [])

  const handleCommitSelectedText = useCallback(() => {
    const committed = commitTextSelectionRef.current?.() ?? false
    if (!committed) {
      announce('No text selected. Select text on a page first.')
    }
  }, [announce])

  const focusSelectionPropertiesPanel = useCallback(() => {
    const panel = selectionPropertiesRef.current
    if (!panel) return
    if (typeof panel.scrollIntoView === 'function') {
      panel.scrollIntoView({ block: 'start' })
    }
    panel.focus()
  }, [])

  const handleOpenSelectedPropertiesMobile = useCallback(() => {
    if (mobileSettingsOpen) {
      focusSelectionPropertiesPanel()
      return
    }
    focusSelectionPropertiesOnOpenRef.current = true
    setMobileSettingsOpen(true)
  }, [focusSelectionPropertiesPanel, mobileSettingsOpen])

  useEffect(() => {
    if (!mobileSettingsOpen || !focusSelectionPropertiesOnOpenRef.current) return
    focusSelectionPropertiesOnOpenRef.current = false
    focusSelectionPropertiesPanel()
  }, [focusSelectionPropertiesPanel, mobileSettingsOpen])

  const inspectUploadedForms = useCallback(
    async (nextFile: File) => {
      inspectAbortRef.current?.abort()
      const controller = new AbortController()
      inspectAbortRef.current = controller
      setInspectingForms(true)
      setInspectError(null)
      setInspectErrorKind(null)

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
          if (errorCode === 'ENCRYPTED_PDF') {
            setInspectErrorKind('encrypted')
            setInspectError(detailToMessage(detail) ?? ENCRYPTED_PDF_MESSAGE)
          } else if (errorCode === 'CORRUPT_PDF') {
            setInspectErrorKind('corrupt')
            setInspectError(
              detailToMessage(detail) ??
                'This PDF appears to be corrupted or unreadable. Choose another file to edit.',
            )
          } else {
            setInspectErrorKind('failed')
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
        setInspectErrorKind('failed')
        setInspectError('Could not inspect PDF form fields. You can still annotate pages.')
      } finally {
        if (!controller.signal.aborted) {
          setInspectingForms(false)
        }
      }
    },
    [announce],
  )

  const revokeAllAssetUrls = useCallback(() => {
    for (const entry of assetStoreRef.current.values()) {
      URL.revokeObjectURL(entry.url)
    }
    assetStoreRef.current.clear()
    prevAssetGcHistoryRef.current = null
  }, [])

  const restoreDragPreview = useCallback((active: ActivePointerDrag) => {
    if (active.rafId !== null) {
      window.cancelAnimationFrame(active.rafId)
      active.rafId = null
    }
    for (const target of active.domTargets) {
      target.element.style.transform = target.initialTransform
      target.element.style.left = target.initialLeft
      target.element.style.top = target.initialTop
      target.element.style.width = target.initialWidth
      target.element.style.height = target.initialHeight
    }
    for (const target of active.svgTargets) {
      target.element.style.transform = target.initialTransform
    }
  }, [])

  const cancelActiveDrag = useCallback(() => {
    const active = dragRef.current
    if (!active) return
    restoreDragPreview(active)
    dragRef.current = null
  }, [restoreDragPreview])

  // Revoke object URLs for image assets no longer referenced anywhere in undo/redo history.
  useEffect(() => {
    if (assetStoreRef.current.size === 0) {
      prevAssetGcHistoryRef.current = null
      return
    }

    const prev = prevAssetGcHistoryRef.current
    const pastFirstAnnotations = history.past[0]?.annotations ?? null
    if (
      prev !== null &&
      prev.assetCount === assetStoreRef.current.size &&
      prev.presentAnnotations === history.present.annotations &&
      history.future.length === 0 &&
      history.past.length >= prev.pastLength &&
      (prev.pastLength === 0 || pastFirstAnnotations === prev.pastFirstAnnotations)
    ) {
      prevAssetGcHistoryRef.current = {
        presentAnnotations: history.present.annotations,
        pastFirstAnnotations,
        pastLength: history.past.length,
        futureLength: history.future.length,
        assetCount: assetStoreRef.current.size,
      }
      return
    }

    const unreferencedIds = findUnreferencedImageAssetIds(
      assetStoreRef.current.keys(),
      history.present.annotations,
      history.past,
      history.future,
    )

    for (const assetId of unreferencedIds) {
      const entry = assetStoreRef.current.get(assetId)
      if (entry) {
        URL.revokeObjectURL(entry.url)
        assetStoreRef.current.delete(assetId)
      }
    }

    prevAssetGcHistoryRef.current =
      assetStoreRef.current.size === 0
        ? null
        : {
            presentAnnotations: history.present.annotations,
            pastFirstAnnotations,
            pastLength: history.past.length,
            futureLength: history.future.length,
            assetCount: assetStoreRef.current.size,
          }
  }, [history.present.annotations, history.past, history.future])

  useEffect(() => {
    if (!file) {
      inspectAbortRef.current?.abort()
      setInspectingForms(false)
      return
    }

    if (pdfDocLoading) {
      setInspectingForms(true)
      return
    }

    if (pdfDocEncrypted) {
      inspectAbortRef.current?.abort()
      setFormFields([])
      setInitialFormValues({})
      setInspectErrorKind('encrypted')
      setInspectError(ENCRYPTED_PDF_MESSAGE)
      setInspectingForms(false)
      return
    }

    // Server inspection stays authoritative for every readable PDF, including when the
    // local PDF.js field map is empty or unavailable and when local parsing fails for a
    // non-password reason. Only locally-detected encryption skips the upload.
    if (pdfDocError || pdfDoc) {
      void inspectUploadedForms(file)
      return () => {
        inspectAbortRef.current?.abort()
      }
    }
  }, [file, inspectUploadedForms, pdfDoc, pdfDocEncrypted, pdfDocError, pdfDocLoading])

  useEffect(() => {
    return () => {
      cancelActiveDrag()
      inspectAbortRef.current?.abort()
      workspaceGenerationRef.current += 1
      replaceImageTargetIdRef.current = null
      if (pinClickSuppressTimerRef.current !== null) {
        window.clearTimeout(pinClickSuppressTimerRef.current)
        pinClickSuppressTimerRef.current = null
      }
      revokeAllAssetUrls()
    }
  }, [cancelActiveDrag, revokeAllAssetUrls])

  const handleFileAccepted = useCallback(
    (nextFile: File) => {
      cancelActiveDrag()
      inspectAbortRef.current?.abort()
      workspaceGenerationRef.current += 1
      replaceImageTargetIdRef.current = null
      revokeAllAssetUrls()
      job.reset()
      setFile(nextFile)
      setPageCount(0)
      setActivePage(0)
      setFormFields([])
      setInitialFormValues({})
      setInspectingForms(true)
      setInspectError(null)
      setInspectErrorKind(null)
      setOpenNoteId(null)
      setEditingTextId(null)
      setValidationError(null)
      focusSelectionPropertiesOnOpenRef.current = false
      setMobileSettingsOpen(false)
      dispatch({ type: 'reset-all' })
    },
    [cancelActiveDrag, job, revokeAllAssetUrls],
  )

  const handleReset = useCallback(() => {
    cancelActiveDrag()
    inspectAbortRef.current?.abort()
    workspaceGenerationRef.current += 1
    replaceImageTargetIdRef.current = null
    revokeAllAssetUrls()
    job.reset()
    setFile(null)
    setPageCount(0)
    setActivePage(0)
    setFormFields([])
    setInitialFormValues({})
    setInspectingForms(false)
    setInspectError(null)
    setInspectErrorKind(null)
    setOpenNoteId(null)
    setEditingTextId(null)
    setValidationError(null)
    setFlattenOutput(false)
    focusSelectionPropertiesOnOpenRef.current = false
    setMobileSettingsOpen(false)
    dispatch({ type: 'reset-all' })
  }, [cancelActiveDrag, job, revokeAllAssetUrls])

  const handleUndoShortcut = useCallback(() => {
    dispatch({ type: 'undo' })
    announce('Undid last edit.')
  }, [announce])

  const handleRedoShortcut = useCallback(() => {
    dispatch({ type: 'redo' })
    announce('Redid edit.')
  }, [announce])

  useUndoRedoShortcuts({
    onUndo: handleUndoShortcut,
    onRedo: handleRedoShortcut,
    enabled: Boolean(file) && !job.isDone && !job.isSubmitting,
  })

  // Escape exits inline editing, closes sticky note popovers, or clears selection.
  useEffect(() => {
    if (!file) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (event.defaultPrevented) return
      const targetEl = event.target instanceof Element ? event.target : null
      const insideUnrelatedDialog = Boolean(
        document.querySelector('dialog[open]') ||
          (targetEl?.closest('[role="dialog"], [role="alertdialog"]') &&
            !targetEl.closest('[data-testid="sticky-note-popover"]')),
      )
      if (insideUnrelatedDialog) return

      const state = selectionStateRef.current
      if (state.workspaceMode !== 'annotate') return
      if (state.effectiveEditingTextId !== null) {
        event.preventDefault()
        restoreTextboxFocusRef.current = state.effectiveEditingTextId
        setEditingTextId(null)
        return
      }
      if (state.openNoteId !== null) {
        event.preventDefault()
        setOpenNoteId(null)
        return
      }
      if (state.selectedAnnotation !== null && !isEditableElement(event.target)) {
        event.preventDefault()
        dispatch({ type: 'select', id: null })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [file])

  const switchWorkspaceMode = useCallback(
    (mode: EditWorkspaceMode) => {
      setWorkspaceMode(mode)
      if (mode === 'forms') {
        cancelActiveDrag()
        dispatch({ type: 'select', id: null })
        setOpenNoteId(null)
        setEditingTextId(null)
        announce('Switched to Fill Forms mode.')
      } else {
        announce('Switched to Annotate mode.')
      }
    },
    [announce, cancelActiveDrag],
  )

  const selectTool = useCallback(
    (tool: AnnotateTool) => {
      setWorkspaceMode('annotate')
      setActiveTool(tool)
      if (tool === 'rect' || tool === 'arrow') {
        setShapeKind(tool)
      }
      dispatch({ type: 'select', id: null })
      setOpenNoteId(null)
      setEditingTextId(null)
      announce(`${TOOL_LABELS[tool]} tool selected.`)
    },
    [announce],
  )

  const handleCanvasBackgroundClick = useCallback(() => {
    if (selectionStateRef.current.workspaceMode !== 'annotate') return
    dispatch({ type: 'select', id: null })
    setOpenNoteId(null)
    setEditingTextId(null)
  }, [])

  const viewerMode: PdfViewerMode = useMemo(() => {
    if (workspaceMode === 'forms') return 'idle'
    switch (activeTool) {
      case 'select':
      case 'image':
        return 'idle'
      case 'highlight':
        return 'select-text'
      case 'sticky_note':
        return 'point'
      case 'rect':
      case 'whiteout':
      case 'textbox':
        return 'draw'
      case 'arrow':
        return 'line'
      case 'ink':
        return 'ink'
    }
  }, [activeTool, workspaceMode])

  const ensureAnnotationCapacity = useCallback((): boolean => {
    if (annotationsRef.current.length >= MAX_ANNOTATIONS) {
      setValidationError(`You can place up to ${MAX_ANNOTATIONS} annotations per document.`)
      return false
    }
    setValidationError(null)
    return true
  }, [])

  const activeToolStyle = toolStyles[activeTool]

  const handleTextSelection = useCallback(
    (pageIndex: number, rects: NormalizedRect[]) => {
      const state = drawStateRef.current
      if (state.workspaceMode !== 'annotate' || state.activeTool !== 'highlight' || !rects.length) {
        return
      }
      if (!ensureAnnotationCapacity()) return
      const style = state.toolStyles.highlight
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
    [announce, ensureAnnotationCapacity],
  )

  const handlePointClick = useCallback(
    (pageIndex: number, point: NormalizedPoint) => {
      const state = drawStateRef.current
      if (state.workspaceMode !== 'annotate' || state.activeTool !== 'sticky_note') return
      if (!ensureAnnotationCapacity()) return
      const style = state.toolStyles.sticky_note
      setActivePage(pageIndex)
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
    [announce, ensureAnnotationCapacity],
  )

  const openImagePicker = useCallback((replaceId: string | null = null) => {
    replaceImageTargetIdRef.current = replaceId
    if (imageInputRef.current) {
      imageInputRef.current.value = ''
      imageInputRef.current.click()
    }
  }, [])

  const handleImageFileChange = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const picked = event.target.files?.[0]
      event.target.value = ''
      const replaceTargetId = replaceImageTargetIdRef.current
      replaceImageTargetIdRef.current = null
      if (!picked) return

      const hasValidExt = ACCEPTED_IMAGE_EXTENSIONS.test(picked.name)
      const hasValidMime = !picked.type || ACCEPTED_IMAGE_MIMES.has(picked.type.toLowerCase())
      if (!hasValidExt || !hasValidMime) {
        setValidationError('Only PNG, JPG, and JPEG images are supported.')
        return
      }
      if (picked.size > MAX_EDIT_IMAGE_BYTES) {
        setValidationError('Each image must be 5 MB or smaller.')
        return
      }

      const workspaceGeneration = workspaceGenerationRef.current
      const previewUrl = URL.createObjectURL(picked)
      let dimensions: { width: number; height: number }
      try {
        dimensions = await loadImageDimensions(previewUrl)
      } catch {
        URL.revokeObjectURL(previewUrl)
        if (workspaceGeneration === workspaceGenerationRef.current) {
          setValidationError(
            'This image could not be decoded. Please choose a valid PNG or JPEG.',
          )
        }
        return
      }

      if (workspaceGeneration !== workspaceGenerationRef.current) {
        URL.revokeObjectURL(previewUrl)
        return
      }

      if (replaceTargetId) {
        const target = annotationsRef.current.find((item) => item.id === replaceTargetId)
        if (!target || target.type !== 'image') {
          URL.revokeObjectURL(previewUrl)
          return
        }
        const assetId = nextAnnotationId()
        assetStoreRef.current.set(assetId, { file: picked, url: previewUrl })
        setValidationError(null)
        dispatch({
          type: 'update-annotation',
          id: replaceTargetId,
          updater: (item) => {
            if (item.type !== 'image') return item
            return {
              ...item,
              assetId,
              fileName: picked.name,
              previewUrl,
              naturalWidth: dimensions.width,
              naturalHeight: dimensions.height,
            }
          },
        })
        announce(`Replaced image with ${picked.name}.`)
        return
      }

      const distinctCurrentAssetIds = new Set(
        annotationsRef.current
          .filter((a): a is ImageAnnotation => a.type === 'image')
          .map((a) => a.assetId),
      )
      if (distinctCurrentAssetIds.size >= MAX_EDIT_ASSETS) {
        URL.revokeObjectURL(previewUrl)
        setValidationError(`You can upload at most ${MAX_EDIT_ASSETS} images per edit request.`)
        return
      }
      if (!ensureAnnotationCapacity()) {
        URL.revokeObjectURL(previewUrl)
        return
      }

      const visiblePage = findVisiblePageIndex(viewerContainerRef.current)
      const targetPage = visiblePage ?? activePageRef.current
      const defaultWidth = 0.24
      // Approximate A4/Letter page ratio (~0.75) so the placed image starts near its natural aspect.
      const aspectRatio = dimensions.height / Math.max(1, dimensions.width)
      const defaultHeight = Math.max(0.06, Math.min(0.4, defaultWidth * aspectRatio * 0.75))
      const x0 = 0.68
      const y0 = 0.06
      const rect = clampNormalizedRect({
        x0,
        y0,
        x1: Math.min(0.96, x0 + defaultWidth),
        y1: Math.min(0.94, y0 + defaultHeight),
      })

      const style = toolStyles.image
      const assetId = nextAnnotationId()
      assetStoreRef.current.set(assetId, { file: picked, url: previewUrl })
      setValidationError(null)
      const next: ImageAnnotation = {
        id: nextAnnotationId(),
        type: 'image',
        page: targetPage,
        color: style.color,
        opacity: style.opacity / 100,
        strokeWidth: style.strokeWidth,
        ...rect,
        assetId,
        fileName: picked.name,
        previewUrl,
        naturalWidth: dimensions.width,
        naturalHeight: dimensions.height,
        lockAspectRatio: true,
      }
      setWorkspaceMode('annotate')
      setActiveTool('image')
      setActivePage(targetPage)
      dispatch({ type: 'add-annotation', annotation: next })
      if (visiblePage === null) {
        scrollToPageRef.current?.(targetPage)
      }
      announce(`Placed image ${picked.name} on page ${targetPage + 1}.`)
    },
    [announce, ensureAnnotationCapacity, toolStyles.image],
  )

  const handleDrawBox = useCallback(
    (pageIndex: number, rect: NormalizedRect) => {
      const state = drawStateRef.current
      if (state.workspaceMode !== 'annotate') return
      if (!ensureAnnotationCapacity()) return
      setActivePage(pageIndex)
      if (state.activeTool === 'whiteout') {
        const next: AnnotationItem = {
          id: nextAnnotationId(),
          type: 'rect',
          page: pageIndex,
          color: '#ffffff',
          fillColor: '#ffffff',
          isWhiteout: true,
          opacity: 1,
          strokeWidth: 1,
          ...rect,
        }
        dispatch({ type: 'add-annotation', annotation: next })
        setEditingTextId(null)
        announce(`Added whiteout on page ${pageIndex + 1}.`)
      } else if (state.activeTool === 'rect') {
        const style = state.toolStyles.rect
        const next: AnnotationItem = {
          id: nextAnnotationId(),
          type: 'rect',
          page: pageIndex,
          color: style.color,
          fillColor: state.fillEnabled ? state.fillColor : null,
          opacity: style.opacity / 100,
          strokeWidth: style.strokeWidth,
          ...rect,
        }
        dispatch({ type: 'add-annotation', annotation: next })
        setEditingTextId(null)
        announce(`Added rectangle on page ${pageIndex + 1}.`)
      } else if (state.activeTool === 'textbox') {
        const style = state.toolStyles.textbox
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
    [announce, ensureAnnotationCapacity],
  )

  const handleDrawLine = useCallback(
    (pageIndex: number, line: NormalizedLine) => {
      const state = drawStateRef.current
      if (state.workspaceMode !== 'annotate' || state.activeTool !== 'arrow') return
      if (!ensureAnnotationCapacity()) return
      const style = state.toolStyles.arrow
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
    [announce, ensureAnnotationCapacity],
  )

  const handleDrawInk = useCallback(
    (pageIndex: number, stroke: [number, number][]) => {
      const state = drawStateRef.current
      if (state.workspaceMode !== 'annotate' || state.activeTool !== 'ink' || stroke.length < 2) {
        return
      }
      if (!ensureAnnotationCapacity()) return
      const style = state.toolStyles.ink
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
    [announce, ensureAnnotationCapacity],
  )

  const handleNudgeSelected = useCallback(
    (dxPercent: number, dyPercent: number) => {
      const currentSelected = selectionStateRef.current.selectedAnnotation
      if (!currentSelected) return
      dispatch({
        type: 'update-annotation',
        id: currentSelected.id,
        coalesceKey: `move:${currentSelected.id}`,
        updater: (item) => moveAnnotationBy(item, dxPercent / 100, dyPercent / 100),
      })
      announce(`Moved ${getAnnotationLabel(currentSelected)} annotation.`)
    },
    [announce],
  )

  const handleResizeSelectedDimension = useCallback((axis: 'width' | 'height', pct: number) => {
    const currentSelected = selectionStateRef.current.selectedAnnotation
    if (!currentSelected || !isResizableAnnotation(currentSelected)) return
    dispatch({
      type: 'update-annotation',
      id: currentSelected.id,
      coalesceKey: `resize:${currentSelected.id}`,
      updater: (item) => {
        if (!isResizableAnnotation(item)) return item
        const nextSize = pct / 100
        let nextX1 = axis === 'width' ? item.x0 + nextSize : item.x1
        let nextY1 = axis === 'height' ? item.y0 + nextSize : item.y1
        if (item.type === 'image' && item.lockAspectRatio !== false) {
          const curW = Math.max(0.004, item.x1 - item.x0)
          const curH = Math.max(0.004, item.y1 - item.y0)
          if (axis === 'width') {
            nextY1 = item.y0 + nextSize * (curH / curW)
          } else {
            nextX1 = item.x0 + nextSize * (curW / curH)
          }
        }
        const clamped = clampNormalizedRect({
          x0: item.x0,
          y0: item.y0,
          x1: nextX1,
          y1: nextY1,
        })
        return { ...item, ...clamped }
      },
    })
  }, [])

  const handleDeleteSelected = useCallback(() => {
    const {
      selectedAnnotation: currentSelected,
      openNoteId: currentOpenNoteId,
      effectiveEditingTextId: currentEditingTextId,
    } = selectionStateRef.current
    if (!currentSelected) return
    const label = getAnnotationLabel(currentSelected)
    if (currentOpenNoteId === currentSelected.id) setOpenNoteId(null)
    if (currentEditingTextId === currentSelected.id) setEditingTextId(null)
    dispatch({ type: 'remove-annotation', id: currentSelected.id })
    announce(`Removed ${label} annotation.`)
  }, [announce])

  const rawAnnotationKeyDown = useCanvasKeyboardMovement({
    step: 1,
    shiftStep: 5,
    onMove: handleNudgeSelected,
    onDelete: handleDeleteSelected,
  })

  const handleAnnotationKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      const state = selectionStateRef.current
      if (
        state.workspaceMode !== 'annotate' ||
        !state.selectedAnnotation ||
        state.effectiveEditingTextId !== null
      ) {
        return
      }
      rawAnnotationKeyDown(event)
    },
    [rawAnnotationKeyDown],
  )

  const handleOverlayKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>, ann: AnnotationItem, isSelected: boolean) => {
      if (event.target !== event.currentTarget) return
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        event.stopPropagation()
        dispatch({ type: 'select', id: ann.id })
        setActivePage(ann.page)
        setEditingTextId(null)
        return
      }
      if (isSelected) handleAnnotationKeyDown(event)
    },
    [handleAnnotationKeyDown],
  )

  const applyDragPreview = useCallback((active: ActivePointerDrag) => {
    if (active.kind === 'move') {
      const dxPx = active.lastDx * active.pageWidth
      const dyPx = active.lastDy * active.pageHeight
      const domTransform = `translate3d(${dxPx}px, ${dyPx}px, 0)`
      for (const target of active.domTargets) {
        target.element.style.transform = target.initialTransform
          ? `${domTransform} ${target.initialTransform}`
          : domTransform
      }
      if (active.svgTargets.length > 0) {
        const svgTransform = `translate3d(${active.lastDx * 100}px, ${active.lastDy * 100}px, 0)`
        for (const target of active.svgTargets) {
          target.element.style.transform = target.initialTransform
            ? `${svgTransform} ${target.initialTransform}`
            : svgTransform
        }
      }
      return
    }
    const nextRect = active.lastRect
    if (!nextRect) return
    const target = active.domTargets[0]
    if (!target) return
    target.element.style.left = `${nextRect.x0 * 100}%`
    target.element.style.top = `${nextRect.y0 * 100}%`
    target.element.style.width = `${(nextRect.x1 - nextRect.x0) * 100}%`
    target.element.style.height = `${(nextRect.y1 - nextRect.y0) * 100}%`
  }, [])

  const scheduleDragPreview = useCallback(
    (active: ActivePointerDrag) => {
      if (active.rafId !== null) return
      active.rafId = window.requestAnimationFrame(() => {
        active.rafId = null
        if (dragRef.current !== active) return
        applyDragPreview(active)
      })
    },
    [applyDragPreview],
  )

  const startAnnotationPointerGesture = useCallback(
    (
      event: ReactPointerEvent<HTMLElement>,
      ann: AnnotationItem,
      pageWidth: number,
      pageHeight: number,
      kind: 'move' | RectCorner,
    ) => {
      if (event.button !== 0) return
      event.preventDefault()
      event.stopPropagation()
      const focusTarget =
        event.currentTarget.closest<HTMLElement>('[role="group"]') ?? event.currentTarget
      focusTarget.focus({ preventScroll: true })
      cancelActiveDrag()
      if (ann.type === 'sticky_note') {
        suppressPinClickIdRef.current = null
        if (pinClickSuppressTimerRef.current !== null) {
          window.clearTimeout(pinClickSuppressTimerRef.current)
          pinClickSuppressTimerRef.current = null
        }
      }
      dispatch({ type: 'select', id: ann.id })
      setActivePage(ann.page)
      setEditingTextId((curr) => (curr === ann.id ? curr : null))
      event.currentTarget.setPointerCapture?.(event.pointerId)

      const domElements: HTMLElement[] = []
      if (kind !== 'move') {
        if (event.currentTarget.parentElement instanceof HTMLElement) {
          domElements.push(event.currentTarget.parentElement)
        }
      } else if (ann.type === 'highlight') {
        const groupEl = event.currentTarget.parentElement
        if (groupEl) {
          for (const child of Array.from(groupEl.children)) {
            if (child instanceof HTMLElement) domElements.push(child)
          }
        }
        if (domElements.length === 0) domElements.push(event.currentTarget)
      } else if (ann.type === 'sticky_note') {
        if (event.currentTarget.parentElement instanceof HTMLElement) {
          domElements.push(event.currentTarget.parentElement)
        } else {
          domElements.push(event.currentTarget)
        }
      } else {
        domElements.push(event.currentTarget)
      }

      const domTargets: DragDomTarget[] = domElements.map((element) => ({
        element,
        initialTransform: element.style.transform,
        initialLeft: element.style.left,
        initialTop: element.style.top,
        initialWidth: element.style.width,
        initialHeight: element.style.height,
      }))
      if (
        kind === 'move' &&
        ann.type === 'sticky_note' &&
        selectionStateRef.current.openNoteId === ann.id
      ) {
        const popoverEl = document.querySelector<HTMLElement>(
          '[data-testid="sticky-note-popover"]',
        )
        if (popoverEl) {
          domTargets.push({
            element: popoverEl,
            initialTransform: popoverEl.style.transform,
            initialLeft: popoverEl.style.left,
            initialTop: popoverEl.style.top,
            initialWidth: popoverEl.style.width,
            initialHeight: popoverEl.style.height,
          })
        }
      }

      const svgTargets: DragSvgTarget[] = []
      if (kind === 'move' && (ann.type === 'arrow' || ann.type === 'ink')) {
        const overlayRoot = event.currentTarget.closest('[data-edit-page-overlay="true"]')
        if (overlayRoot) {
          for (const el of Array.from(overlayRoot.querySelectorAll('[data-annotation-svg-id]'))) {
            if (
              el instanceof SVGElement &&
              el.getAttribute('data-annotation-svg-id') === ann.id
            ) {
              svgTargets.push({
                element: el,
                initialTransform: el.style.transform,
              })
            }
          }
        }
      }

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
        startBounds: getAnnotationBounds(ann),
        gestureId: gestureCounterRef.current,
        moved: false,
        domTargets,
        svgTargets,
        lastDx: 0,
        lastDy: 0,
        lastRect: null,
        rafId: null,
      }
    },
    [cancelActiveDrag],
  )

  const moveAnnotationPointerGesture = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const active = dragRef.current
      if (!active || active.pointerId !== event.pointerId) return
      event.preventDefault()
      event.stopPropagation()
      if (active.pageWidth <= 0 || active.pageHeight <= 0) return

      const dxPx = event.clientX - active.startClientX
      const dyPx = event.clientY - active.startClientY
      if (!active.moved && Math.hypot(dxPx, dyPx) < 3) return
      active.moved = true

      const dx = dxPx / active.pageWidth
      const dy = dyPx / active.pageHeight

      if (active.kind === 'move') {
        active.lastDx = Math.max(-active.startBounds.x0, Math.min(1 - active.startBounds.x1, dx))
        active.lastDy = Math.max(-active.startBounds.y0, Math.min(1 - active.startBounds.y1, dy))
        scheduleDragPreview(active)
      } else if (
        active.startAnnotation.type === 'rect' ||
        active.startAnnotation.type === 'textbox' ||
        active.startAnnotation.type === 'image'
      ) {
        const startRect: NormalizedRect = {
          x0: active.startAnnotation.x0,
          y0: active.startAnnotation.y0,
          x1: active.startAnnotation.x1,
          y1: active.startAnnotation.y1,
        }
        let nextRect = resizeNormalizedRectCorner(startRect, active.kind, dx, dy, MIN_RECT_SIZE)
        if (
          active.startAnnotation.type === 'image' &&
          active.startAnnotation.lockAspectRatio !== false &&
          active.startAnnotation.naturalWidth > 0 &&
          active.startAnnotation.naturalHeight > 0
        ) {
          const targetRatio =
            active.startAnnotation.naturalWidth / active.startAnnotation.naturalHeight
          const widthPx = (nextRect.x1 - nextRect.x0) * active.pageWidth
          const desiredHeightNorm = widthPx / targetRatio / active.pageHeight
          if (active.kind === 'nw' || active.kind === 'ne') {
            nextRect = clampNormalizedRect(
              { ...nextRect, y0: Math.max(0, nextRect.y1 - desiredHeightNorm) },
              MIN_RECT_SIZE,
            )
          } else {
            nextRect = clampNormalizedRect(
              { ...nextRect, y1: Math.min(1, nextRect.y0 + desiredHeightNorm) },
              MIN_RECT_SIZE,
            )
          }
        }
        active.lastRect = nextRect
        scheduleDragPreview(active)
      }
    },
    [scheduleDragPreview],
  )

  const endAnnotationPointerGesture = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const active = dragRef.current
      if (!active || active.pointerId !== event.pointerId) return
      restoreDragPreview(active)
      dragRef.current = null
      event.stopPropagation()
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId)
      }
      if (active.moved) {
        if (active.kind === 'move') {
          const committedDx = active.lastDx
          const committedDy = active.lastDy
          dispatch({
            type: 'update-annotation',
            id: active.id,
            coalesceKey: `drag:${active.id}:${active.gestureId}`,
            updater: () => moveAnnotationBy(active.startAnnotation, committedDx, committedDy),
          })
        } else if (active.lastRect) {
          const committedRect = active.lastRect
          dispatch({
            type: 'update-annotation',
            id: active.id,
            coalesceKey: `resize:${active.id}:${active.kind}:${active.gestureId}`,
            updater: (item) =>
              item.type === 'rect' || item.type === 'textbox' || item.type === 'image'
                ? { ...item, ...committedRect }
                : item,
          })
        }
        if (active.startAnnotation.type === 'sticky_note') {
          suppressPinClickIdRef.current = active.id
          if (pinClickSuppressTimerRef.current !== null) {
            window.clearTimeout(pinClickSuppressTimerRef.current)
          }
          pinClickSuppressTimerRef.current = window.setTimeout(() => {
            pinClickSuppressTimerRef.current = null
            suppressPinClickIdRef.current = null
          }, 0)
        }
        const label = getAnnotationLabel(active.startAnnotation)
        announce(
          active.kind === 'move'
            ? `Moved ${label} annotation.`
            : `Resized ${label} annotation.`,
        )
      }
    },
    [announce, restoreDragPreview],
  )

  const cancelAnnotationPointerGesture = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const active = dragRef.current
      if (!active || active.pointerId !== event.pointerId) return
      cancelActiveDrag()
      event.stopPropagation()
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId)
      }
    },
    [cancelActiveDrag],
  )
  const handleSubmit = useCallback(async () => {
    if (!file) return
    const assetFileMap = new Map<string, File>()
    for (const [assetId, entry] of assetStoreRef.current.entries()) {
      assetFileMap.set(assetId, entry.file)
    }
    const missingAsset = annotations.find(
      (item): item is ImageAnnotation =>
        item.type === 'image' && !assetFileMap.has(item.assetId),
    )
    if (missingAsset) {
      setValidationError(
        `Image "${missingAsset.fileName}" is no longer available. Remove it and add the image again.`,
      )
      return
    }
    const { assetIndexById, orderedFiles } = collectOrderedImageAssets(annotations, assetFileMap)
    const serializedAnnotations = serializeAnnotations(annotations, assetIndexById)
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
      assets: orderedFiles,
    })
  }, [annotations, changedFormUpdates, file, flattenOutput, job])

  // Scope and structurally share overlays per page so React.memo(PdfPageCanvas) skips unaffected pages.
  const annotationsInteractive = workspaceMode === 'annotate'
  const formsInteractive = workspaceMode === 'forms'
  const [computePageOverlays] = useState(createEditPageOverlayCache)
  const pageOverlayData = useMemo(
    () =>
      computePageOverlays({
        annotations,
        formFields,
        formValues,
        selectedId: history.selectedId,
        openNoteId,
        editingTextId: effectiveEditingTextId,
        pageCount,
        annotationsInteractive,
        formsInteractive,
      }),
    [
      computePageOverlays,
      annotations,
      formFields,
      formValues,
      history.selectedId,
      openNoteId,
      effectiveEditingTextId,
      pageCount,
      annotationsInteractive,
      formsInteractive,
    ],
  )

  const bindFormInputRef = useCallback(
    (fieldId: string) => (el: HTMLElement | null) => {
      if (el) formInputRefs.current.set(fieldId, el)
      else formInputRefs.current.delete(fieldId)
    },
    [],
  )

  const renderTextFormWidget = useCallback(
    (
      field: AcroFormField,
      currentVal: string | boolean | undefined,
      isFormInteractive: boolean,
      style: CSSProperties,
    ) => {
      const sharedProps = {
        ref: bindFormInputRef(field.id),
        style,
        'aria-label': field.field_label,
        value: String(currentVal ?? ''),
        readOnly: field.read_only,
        onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
          dispatch({
            type: 'set-form-value',
            fieldName: field.field_name,
            value: e.target.value,
          }),
      }
      const baseClass = `absolute rounded-sm border border-sky-500/80 bg-sky-50 px-1.5 text-[11px] font-medium text-neutral-900 focus:outline-none focus:ring-2 focus:ring-sky-500 ${
        isFormInteractive ? 'pointer-events-auto' : 'pointer-events-none'
      }`
      if (field.multiline) {
        return (
          <textarea
            key={field.id}
            {...sharedProps}
            className={`${baseClass} resize-none py-0.5`}
          />
        )
      }
      return <input key={field.id} {...sharedProps} type="text" className={baseClass} />
    },
    [bindFormInputRef],
  )

  const getAnnotationPointerProps = useCallback(
    (
      ann: AnnotationItem,
      pageWidth: number,
      pageHeight: number,
      canSelect: boolean,
      options?: { isEditing?: boolean },
    ) => {
      if (!canSelect) return {}
      return {
        onPointerDown: options?.isEditing
          ? (e: ReactPointerEvent<HTMLElement>) => e.stopPropagation()
          : (e: ReactPointerEvent<HTMLElement>) =>
              startAnnotationPointerGesture(e, ann, pageWidth, pageHeight, 'move'),
        onPointerMove: moveAnnotationPointerGesture,
        onPointerUp: endAnnotationPointerGesture,
        onPointerCancel: cancelAnnotationPointerGesture,
        onLostPointerCapture: cancelAnnotationPointerGesture,
      }
    },
    [
      cancelAnnotationPointerGesture,
      endAnnotationPointerGesture,
      moveAnnotationPointerGesture,
      startAnnotationPointerGesture,
    ],
  )

  const renderPageOverlay = useCallback(
    (
      pageIndex: number,
      pageWidth: number,
      pageHeight: number,
      rawData: unknown,
      pageWidthPt: number,
    ) => {
      const data = rawData as PageOverlayPayload | undefined
      if (!data) return null

      const textboxFontSizeCqw = (fontSize: number) =>
        `${(fontSize / pageWidthPt) * 100}cqw`

      return (
        <div
          className="relative h-full w-full"
          data-edit-page-overlay="true"
          style={{ containerType: 'inline-size' }}
        >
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
                    ref={bindFormInputRef(field.id)}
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
                    ref={bindFormInputRef(field.id)}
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
                  ref={bindFormInputRef(field.id)}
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

            return renderTextFormWidget(field, currentVal, isFormInteractive, style)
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
                      data-annotation-svg-id={ann.id}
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
                  return (
                    <g key={ann.id} data-annotation-svg-id={ann.id}>
                      {ann.strokes.map((stroke, idx) => (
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
                      ))}
                    </g>
                  )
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
                      {...getAnnotationPointerProps(ann, pageWidth, pageHeight, canSelect)}
                      onKeyDown={isSelected ? handleAnnotationKeyDown : undefined}
                      className={`absolute rounded-[2px] focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        canSelect
                          ? 'pointer-events-auto touch-none cursor-move'
                          : 'pointer-events-none'
                      } ${isSelected ? 'ring-2 ring-accent' : ''}`}
                      style={{
                        ...getPercentRectStyle(rect),
                        backgroundColor: ann.color,
                        opacity: ann.opacity,
                      }}
                    />
                  ))}
                </div>
              )
            }

            if (ann.type === 'rect') {
              const isWhiteoutRect =
                Boolean(ann.isWhiteout) ||
                (isWhiteHex(ann.color) && isWhiteHex(ann.fillColor))
              return (
                <ResizableAnnotationOverlay
                  key={ann.id}
                  ann={ann}
                  pageWidth={pageWidth}
                  pageHeight={pageHeight}
                  canSelect={canSelect}
                  isSelected={isSelected}
                  ariaLabel={`${getAnnotationLabel(ann)} on page ${pageIndex + 1}`}
                  onSelect={() => {
                    dispatch({ type: 'select', id: ann.id })
                    setActivePage(pageIndex)
                    setEditingTextId(null)
                  }}
                  getAnnotationPointerProps={getAnnotationPointerProps}
                  onOverlayKeyDown={handleOverlayKeyDown}
                  onStartGesture={startAnnotationPointerGesture}
                  onPointerMove={moveAnnotationPointerGesture}
                  onPointerUp={endAnnotationPointerGesture}
                  onPointerCancel={cancelAnnotationPointerGesture}
                  style={{
                    backgroundColor: ann.fillColor ?? undefined,
                    borderColor: isWhiteoutRect ? 'rgba(161, 140, 132, 0.35)' : ann.color,
                    borderWidth: isWhiteoutRect ? '1px' : `${ann.strokeWidth}px`,
                    borderStyle: 'solid',
                  }}
                />
              )
            }

            if (ann.type === 'image') {
              return (
                <ResizableAnnotationOverlay
                  key={ann.id}
                  ann={ann}
                  pageWidth={pageWidth}
                  pageHeight={pageHeight}
                  canSelect={canSelect}
                  isSelected={isSelected}
                  ariaLabel={`Image ${ann.fileName} on page ${pageIndex + 1}`}
                  onSelect={() => {
                    dispatch({ type: 'select', id: ann.id })
                    setActivePage(pageIndex)
                    setEditingTextId(null)
                  }}
                  getAnnotationPointerProps={getAnnotationPointerProps}
                  onOverlayKeyDown={handleOverlayKeyDown}
                  onStartGesture={startAnnotationPointerGesture}
                  onPointerMove={moveAnnotationPointerGesture}
                  onPointerUp={endAnnotationPointerGesture}
                  onPointerCancel={cancelAnnotationPointerGesture}
                  className="select-none"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={ann.previewUrl}
                    alt={ann.fileName}
                    draggable={false}
                    className="h-full w-full object-fill"
                  />
                </ResizableAnnotationOverlay>
              )
            }

            if (ann.type === 'textbox') {
              const isEditing = isSelected && data.editingTextId === ann.id
              return (
                <ResizableAnnotationOverlay
                  key={ann.id}
                  ann={ann}
                  pageWidth={pageWidth}
                  pageHeight={pageHeight}
                  canSelect={canSelect}
                  isSelected={isSelected}
                  isEditing={isEditing}
                  ariaLabel={`Text box on page ${pageIndex + 1}: ${ann.text || 'Empty text box'}`}
                  onSelect={() => {
                    dispatch({ type: 'select', id: ann.id })
                    setActivePage(pageIndex)
                  }}
                  onDoubleClick={() => {
                    dispatch({ type: 'select', id: ann.id })
                    setActivePage(pageIndex)
                    setEditingTextId(ann.id)
                  }}
                  getAnnotationPointerProps={getAnnotationPointerProps}
                  onOverlayKeyDown={handleOverlayKeyDown}
                  onStartGesture={startAnnotationPointerGesture}
                  onPointerMove={moveAnnotationPointerGesture}
                  onPointerUp={endAnnotationPointerGesture}
                  onPointerCancel={cancelAnnotationPointerGesture}
                  onRegisterOverlay={registerAnnotationOverlay}
                  className="rounded-sm px-1.5 py-1 text-left leading-tight"
                  selectionClassName={
                    isSelected
                      ? 'border-2 border-accent bg-white/85 shadow-sm'
                      : 'border border-transparent'
                  }
                >
                  <div className="h-full w-full overflow-hidden">
                    {isEditing ? (
                      <InlineTextboxEditor
                        value={ann.text}
                        color={ann.color}
                        fontSizeCqw={textboxFontSizeCqw(ann.fontSize)}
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
                        onExit={(restoreFocus) => {
                          if (restoreFocus) restoreTextboxFocusRef.current = ann.id
                          setEditingTextId((curr) => (curr === ann.id ? null : curr))
                        }}
                      />
                    ) : (
                      <div
                        className="h-full w-full whitespace-pre-wrap break-words"
                        style={{ color: ann.color, fontSize: textboxFontSizeCqw(ann.fontSize) }}
                      >
                        {ann.text || (
                          <span className="italic text-neutral-400">Double-click to edit</span>
                        )}
                      </div>
                    )}
                  </div>
                </ResizableAnnotationOverlay>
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
                    {...getAnnotationPointerProps(ann, pageWidth, pageHeight, canSelect)}
                    onClick={(e) => {
                      e.stopPropagation()
                      if (!canSelect) return
                      if (suppressPinClickIdRef.current === ann.id) {
                        suppressPinClickIdRef.current = null
                        if (pinClickSuppressTimerRef.current !== null) {
                          window.clearTimeout(pinClickSuppressTimerRef.current)
                          pinClickSuppressTimerRef.current = null
                        }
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
                  {...getAnnotationPointerProps(ann, pageWidth, pageHeight, canSelect)}
                  onKeyDown={isSelected ? handleAnnotationKeyDown : undefined}
                  className={`pointer-events-auto touch-none cursor-move absolute rounded-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    isSelected ? 'border border-dashed border-accent bg-accent-subtle/40' : ''
                  }`}
                  style={getPercentRectStyle(bounds, 0.02)}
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
      bindFormInputRef,
      cancelAnnotationPointerGesture,
      endAnnotationPointerGesture,
      getAnnotationPointerProps,
      handleAnnotationKeyDown,
      handleOverlayKeyDown,
      moveAnnotationPointerGesture,
      registerAnnotationOverlay,
      renderTextFormWidget,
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
  const isImageContext = activeTool === 'image' || selectedAnnotation?.type === 'image'
  const isFixedWhiteoutTool =
    workspaceMode === 'annotate' && activeTool === 'whiteout' && !selectedAnnotation
  const showColorControls = !isImageContext && !isFixedWhiteoutTool
  const showFillControls =
    selectedAnnotation?.type === 'rect' ||
    (!selectedAnnotation && activeTool === 'rect' && !isImageContext)
  const activeFillEnabled =
    selectedAnnotation?.type === 'rect' ? Boolean(selectedAnnotation.fillColor) : fillEnabled
  const activeFillColor =
    selectedAnnotation?.type === 'rect'
      ? (selectedAnnotation.fillColor ?? fillColor)
      : fillColor

  const getNoteAnchorEl = useCallback(
    (noteId: string) => notePinRefs.current.get(noteId) ?? null,
    [],
  )
  const getViewerContainerEl = useCallback(() => viewerContainerRef.current, [])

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

      {/* Form inspection status (encrypted PDFs use InlinePdfUnlockCard on the canvas) */}
      {inspectError && inspectErrorKind === 'corrupt' && (
        <div
          role="alert"
          className="rounded-xl border border-danger/40 bg-danger-subtle p-3 text-xs text-foreground"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden="true" />
            <div className="space-y-2">
              <p>{inspectError}</p>
              <button
                type="button"
                onClick={handleReset}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-surface-2"
              >
                Choose another file
              </button>
            </div>
          </div>
        </div>
      )}
      {inspectError && inspectErrorKind === 'failed' && (
        <div className="rounded-xl border border-warning/40 bg-warning-subtle p-3 text-xs text-foreground">
          <div className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
            <div className="space-y-2">
              <p>{inspectError}</p>
              <button
                type="button"
                disabled={!file || inspectingForms}
                onClick={() => {
                  if (file) void inspectUploadedForms(file)
                }}
                className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-surface-2 disabled:opacity-50"
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                Retry scan
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Mode-specific controls */}
      {workspaceMode === 'annotate' ? (
        <div
          ref={selectionPropertiesRef}
          tabIndex={-1}
          data-testid="selection-properties-panel"
          className="space-y-4 rounded-xl border border-border bg-surface p-3.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
                {selectedAnnotation ? 'Selection Properties' : 'Tool Properties'}
              </span>
              <span className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-accent-text">
                {selectedAnnotation
                  ? getAnnotationLabel(selectedAnnotation)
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

          {/* Image thumbnail preview, Replace Image, and Lock aspect ratio */}
          {isImageContext && (
            <div className="space-y-2.5">
              {selectedAnnotation?.type === 'image' ? (
                <div className="flex items-center gap-3">
                  <div className="flex h-12 w-16 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-white p-1">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={selectedAnnotation.previewUrl}
                      alt={selectedAnnotation.fileName}
                      className="h-full w-full object-contain"
                    />
                  </div>
                  <div className="flex flex-1 flex-col gap-1.5">
                    <button
                      type="button"
                      onClick={() => openImagePicker(selectedAnnotation.id)}
                      className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-lg border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-surface-2"
                    >
                      <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                      Replace Image
                    </button>
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-muted hover:text-foreground">
                      <input
                        type="checkbox"
                        checked={selectedAnnotation.lockAspectRatio !== false}
                        onChange={(e) => {
                          const locked = e.target.checked
                          dispatch({
                            type: 'update-annotation',
                            id: selectedAnnotation.id,
                            updater: (item) =>
                              item.type === 'image' ? { ...item, lockAspectRatio: locked } : item,
                          })
                        }}
                        className="h-3.5 w-3.5 rounded border-border accent-accent"
                      />
                      <span>Lock aspect ratio</span>
                    </label>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => openImagePicker(null)}
                  className="inline-flex h-9 w-full items-center justify-center gap-2 rounded-lg border border-border bg-background px-3 text-xs font-medium text-foreground transition-colors hover:bg-surface-2"
                >
                  <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                  Upload PNG or JPEG Image
                </button>
              )}
            </div>
          )}

          {isFixedWhiteoutTool && (
            <p className="rounded-lg border border-border bg-background px-2.5 py-2 text-xs leading-relaxed text-muted">
              Whiteout draws a solid white box over page content. Choose Rectangle to set border or
              fill colors.
            </p>
          )}

          {/* Shape subtype toggle whenever Rectangle or Arrow is active */}
          {(activeTool === 'rect' || activeTool === 'arrow') && (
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

          {/* Color swatches (border / ink / highlight / text color) */}
          {showColorControls && (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-muted">
                {showFillControls ? 'Border Color' : 'Color'}
              </span>
              <div className="flex items-center gap-2.5" role="group" aria-label="Annotation color">
                {COLOR_PRESETS.map((preset) => {
                  const active = inspectorColor.toLowerCase() === preset.hex.toLowerCase()
                  const whiteSwatch = isWhiteHex(preset.hex)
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
                            updater: (item) => {
                              if (item.type !== 'rect' || !item.isWhiteout) {
                                return { ...item, color: preset.hex }
                              }
                              return {
                                ...item,
                                color: preset.hex,
                                isWhiteout: isWhiteHex(preset.hex) && isWhiteHex(item.fillColor),
                              }
                            },
                          })
                        } else {
                          setToolStyles((prev) => ({
                            ...prev,
                            [activeTool]: { ...prev[activeTool], color: preset.hex },
                          }))
                        }
                      }}
                      className={`h-6 w-6 rounded-full transition-transform motion-reduce:scale-100 ${
                        whiteSwatch ? 'border-2 border-muted' : 'border border-border'
                      } ${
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
          )}

          {/* Fill toggle and fill color swatches for rectangles and whiteout boxes */}
          {showFillControls && (
            <div className="space-y-2 border-t border-border/60 pt-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-muted">Fill</span>
                <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted hover:text-foreground">
                  <input
                    type="checkbox"
                    aria-label="Enable shape fill"
                    checked={activeFillEnabled}
                    onChange={(e) => {
                      const enabled = e.target.checked
                      const nextFillColor = enabled ? activeFillColor : null
                      setFillEnabled(enabled)
                      if (selectedAnnotation?.type === 'rect') {
                        dispatch({
                          type: 'update-annotation',
                          id: selectedAnnotation.id,
                          updater: (item) => {
                            if (item.type !== 'rect') return item
                            return {
                              ...item,
                              fillColor: nextFillColor,
                              isWhiteout:
                                Boolean(item.isWhiteout) &&
                                enabled &&
                                isWhiteHex(item.color) &&
                                isWhiteHex(nextFillColor),
                            }
                          },
                        })
                      }
                    }}
                    className="h-3.5 w-3.5 rounded border-border accent-accent"
                  />
                  <span>{activeFillEnabled ? 'On' : 'Off'}</span>
                </label>
              </div>
              {activeFillEnabled && (
                <div className="flex items-center gap-2.5" role="group" aria-label="Fill color">
                  {COLOR_PRESETS.map((preset) => {
                    const active = activeFillColor.toLowerCase() === preset.hex.toLowerCase()
                    const whiteSwatch = isWhiteHex(preset.hex)
                    return (
                      <button
                        key={`fill-${preset.id}`}
                        type="button"
                        aria-label={`Fill ${preset.label}`}
                        aria-pressed={active}
                        onClick={() => {
                          setFillEnabled(true)
                          setFillColor(preset.hex)
                          if (selectedAnnotation?.type === 'rect') {
                            dispatch({
                              type: 'update-annotation',
                              id: selectedAnnotation.id,
                              updater: (item) => {
                                if (item.type !== 'rect') return item
                                return {
                                  ...item,
                                  fillColor: preset.hex,
                                  isWhiteout:
                                    Boolean(item.isWhiteout) &&
                                    isWhiteHex(item.color) &&
                                    isWhiteHex(preset.hex),
                                }
                              },
                            })
                          }
                        }}
                        className={`h-6 w-6 rounded-full transition-transform motion-reduce:scale-100 ${
                          whiteSwatch ? 'border-2 border-muted' : 'border border-border'
                        } ${
                          active
                            ? 'ring-2 ring-accent ring-offset-2 ring-offset-surface'
                            : 'hover:scale-105'
                        }`}
                        style={{ backgroundColor: preset.hex }}
                      />
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {/* Opacity slider */}
          {!isFixedWhiteoutTool && (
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
          )}

          {/* Stroke Width selector */}
          {!isImageContext && !isFixedWhiteoutTool && (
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
          )}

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
                  targetLabel={getAnnotationLabel(selectedAnnotation)}
                  page={pageCount > 1 ? selectedAnnotation.page + 1 : undefined}
                  pageCount={pageCount > 1 ? pageCount : undefined}
                  onChangePage={
                    pageCount > 1
                      ? (nextPageOneBased) => {
                          const nextPage = Math.max(0, Math.min(pageCount - 1, nextPageOneBased - 1))
                          dispatch({
                            type: 'update-annotation',
                            id: selectedAnnotation.id,
                            updater: (item) => ({ ...item, page: nextPage }),
                          })
                          setActivePage(nextPage)
                          scrollToPageRef.current?.(nextPage)
                        }
                      : undefined
                  }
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
                    isResizableAnnotation(selectedAnnotation)
                      ? (selectedBounds.x1 - selectedBounds.x0) * 100
                      : undefined
                  }
                  height={
                    isResizableAnnotation(selectedAnnotation)
                      ? (selectedBounds.y1 - selectedBounds.y0) * 100
                      : undefined
                  }
                  onChangeWidth={
                    isResizableAnnotation(selectedAnnotation)
                      ? (wPct) => handleResizeSelectedDimension('width', wPct)
                      : undefined
                  }
                  onChangeHeight={
                    isResizableAnnotation(selectedAnnotation)
                      ? (hPct) => handleResizeSelectedDimension('height', hPct)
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
            No edits yet. Highlight text, place a note, add an image, draw on a page, or fill a
            form field.
          </p>
        ) : (
          <ul className="max-h-48 space-y-1.5 overflow-y-auto pr-0.5">
            {exportableAnnotations.map((ann) => {
              const isSelected = history.selectedId === ann.id
              const label = getAnnotationLabel(ann)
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
                      setActivePage(ann.page)
                      if (ann.type === 'sticky_note') setOpenNoteId(ann.id)
                      scrollToPageRef.current?.(ann.page)
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    {ann.type === 'image' ? (
                      <ImageIcon className="h-3.5 w-3.5 shrink-0 text-accent-text" aria-hidden="true" />
                    ) : ann.type === 'rect' && ann.isWhiteout ? (
                      <Eraser className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden="true" />
                    ) : (
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          isWhiteHex(ann.color) ? 'border border-muted' : ''
                        }`}
                        style={{ backgroundColor: ann.color }}
                        aria-hidden="true"
                      />
                    )}
                    <span className="truncate text-foreground">
                      {label} · Page {ann.page + 1}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove ${label} on page ${ann.page + 1}`}
                    onClick={() => {
                      if (openNoteId === ann.id) setOpenNoteId(null)
                      if (editingTextId === ann.id) setEditingTextId(null)
                      dispatch({ type: 'remove-annotation', id: ann.id })
                      announce(`Removed ${label} on page ${ann.page + 1}.`)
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
    </div>
  )

  const handleToolbarToolClick = useCallback(
    (toolId: AnnotateTool) => {
      selectTool(toolId)
      if (toolId === 'image') {
        openImagePicker(null)
      }
    },
    [openImagePicker, selectTool],
  )

  const toolButtons: Array<{
    id: AnnotateTool
    label: string
    icon: typeof MousePointer2
    isActive: boolean
  }> = [
    {
      id: 'select',
      label: 'Select',
      icon: MousePointer2,
      isActive: workspaceMode === 'annotate' && activeTool === 'select',
    },
    {
      id: 'highlight',
      label: 'Highlight',
      icon: Highlighter,
      isActive: workspaceMode === 'annotate' && activeTool === 'highlight',
    },
    {
      id: 'sticky_note',
      label: 'Sticky Note',
      icon: StickyNote,
      isActive: workspaceMode === 'annotate' && activeTool === 'sticky_note',
    },
    {
      id: shapeKind,
      label: 'Shape',
      icon: shapeKind === 'arrow' ? ArrowUpRight : Square,
      isActive: workspaceMode === 'annotate' && (activeTool === 'rect' || activeTool === 'arrow'),
    },
    {
      id: 'whiteout',
      label: 'Whiteout',
      icon: Eraser,
      isActive: workspaceMode === 'annotate' && activeTool === 'whiteout',
    },
    {
      id: 'image',
      label: 'Image',
      icon: ImageIcon,
      isActive: workspaceMode === 'annotate' && activeTool === 'image',
    },
    {
      id: 'ink',
      label: 'Freehand',
      icon: PenTool,
      isActive: workspaceMode === 'annotate' && activeTool === 'ink',
    },
    {
      id: 'textbox',
      label: 'Text',
      icon: Type,
      isActive: workspaceMode === 'annotate' && activeTool === 'textbox',
    },
  ]

  const showMobileTextCommit = workspaceMode === 'annotate' && viewerMode === 'select-text'
  const showMobileSelectionActions = workspaceMode === 'annotate' && selectedAnnotation !== null
  const selectedAnnotationLabel = selectedAnnotation
    ? getAnnotationLabel(selectedAnnotation)
    : null
  const mobileQuickBar =
    showMobileTextCommit || showMobileSelectionActions ? (
      <div
        data-testid="edit-mobile-quick-bar"
        className="overflow-hidden rounded-xl border border-card-border bg-surface shadow-sm"
      >
        {showMobileTextCommit && (
          <div data-testid="edit-mobile-text-commit" className="p-2.5">
            <button
              type="button"
              onClick={handleCommitSelectedText}
              className="inline-flex min-h-9 w-full cursor-pointer items-center justify-center gap-2 rounded-lg border border-accent bg-accent/15 px-3 py-2 text-xs font-semibold text-accent-text transition-colors hover:bg-accent/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              <Highlighter className="h-4 w-4" aria-hidden="true" />
              <span>Highlight selected text</span>
            </button>
          </div>
        )}
        {showMobileSelectionActions && selectedAnnotation && selectedAnnotationLabel && (
          <div
            role="group"
            aria-label={`${selectedAnnotationLabel} on page ${selectedAnnotation.page + 1} actions`}
            data-testid="edit-mobile-selection-actions"
            className={`flex items-center justify-between gap-2 px-3 py-2 ${
              showMobileTextCommit ? 'border-t border-border bg-surface-2/40' : ''
            }`}
          >
            <span className="min-w-0 truncate text-xs font-medium text-muted">
              {selectedAnnotationLabel} · Page {selectedAnnotation.page + 1}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={handleOpenSelectedPropertiesMobile}
                className="inline-flex min-h-9 min-w-9 cursor-pointer items-center justify-center rounded-full border border-border bg-surface-2 px-3 text-xs font-medium text-foreground transition-colors hover:bg-border/50 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                Properties
              </button>
              <button
                type="button"
                onClick={handleDeleteSelected}
                className="inline-flex min-h-9 min-w-9 cursor-pointer items-center justify-center gap-1 rounded-full border border-danger/30 bg-danger-subtle px-3 text-xs font-medium text-danger transition-colors hover:bg-danger/15 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Delete</span>
              </button>
            </div>
          </div>
        )}
      </div>
    ) : undefined

  return (
    <ToolShell
      icon={<FilePenLine className="h-4 w-4" aria-hidden="true" />}
      title="Edit PDF"
      subtitle="Add highlights, shapes, images, whiteout, and notes, and fill interactive PDF forms."
      dropzoneText="Drop a PDF to annotate, add images, or fill forms"
      dropzoneHint="Supports highlights, shapes, whiteout, images, sticky notes, freehand ink, and fillable form fields."
      file={file}
      onFileAccepted={handleFileAccepted}
      onReset={handleReset}
      onRetry={job.reset}
      hasUnsavedChanges={
        exportableAnnotations.length > 0 || changedFormUpdates.length > 0 || flattenOutput
      }
      fileMeta={fileMeta}
      job={job}
      onSubmit={handleSubmit}
      submitLabel="Apply Changes"
      submitDisabled={
        !file ||
        inspectErrorKind === 'encrypted' ||
        inspectErrorKind === 'corrupt' ||
        (exportableAnnotations.length === 0 && changedFormUpdates.length === 0 && !flattenOutput)
      }
      validationError={validationError}
      settings={settingsPanel}
      preview={
        file
          ? {
              title: 'Document Canvas',
              children: (
                <div className="flex h-full flex-col">
                  <input
                    ref={imageInputRef}
                    type="file"
                    accept=".png,.jpg,.jpeg,image/png,image/jpeg"
                    aria-label="Upload image to PDF"
                    className="sr-only"
                    onChange={handleImageFileChange}
                  />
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
                            onClick={() => handleToolbarToolClick(btn.id)}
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
                      {Math.abs(zoom - 1) > 0.001 && (
                        <button
                          type="button"
                          aria-label="Reset zoom to fit"
                          onClick={() => setZoom(1)}
                          className="flex h-6 items-center justify-center rounded px-1.5 text-xs font-medium text-muted hover:bg-surface-2 hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          Fit
                        </button>
                      )}
                    </div>
                  </div>

                    <div
                      ref={viewerContainerRef}
                      className="relative flex min-h-0 flex-1 flex-col"
                    >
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
                        onCanvasBackgroundClick={handleCanvasBackgroundClick}
                        onDocumentLoaded={setPageCount}
                        textLayerAriaLabel={editTextLayerAriaLabel}
                        registerScrollToPage={handleRegisterScrollToPage}
                        registerCommitTextSelection={handleRegisterCommitTextSelection}
                        onFileUnlocked={handleFileAccepted}
                        onChooseAnotherFile={handleReset}
                        unlockRoute="/edit"
                        unlockActionVerb="editing"
                        className="flex-1"
                      />
                      {openNoteAnnotation && (
                        <StickyNotePopover
                          note={openNoteAnnotation}
                          getAnchorEl={getNoteAnchorEl}
                          getViewportEl={getViewerContainerEl}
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
                      {/* Polite screen-reader live region for canvas announcements */}
                      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
                        {announcement}
                      </div>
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
          Saved {exportableAnnotations.length}{' '}
          {exportableAnnotations.length === 1 ? 'annotation' : 'annotations'}
          {changedFormUpdates.length > 0
            ? ` and ${changedFormUpdates.length} form ${
                changedFormUpdates.length === 1 ? 'field' : 'fields'
              }`
            : ''}
          {flattenOutput ? ' (flattened into static page content)' : ''}.
        </>
      }
      downloadLabel="Download Edited PDF"
      mobileLayout="canvas-first"
      mobileSettingsLabel="Edit tools"
      mobileSettingsOpen={mobileSettingsOpen}
      onMobileSettingsOpenChange={setMobileSettingsOpen}
      mobileQuickBar={mobileQuickBar}
      enablePdfPreview
      enableResultCompare
    />
  )
}
