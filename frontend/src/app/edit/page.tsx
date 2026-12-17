'use client'

import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import dynamic from 'next/dynamic'
import { useRouter } from 'next/navigation'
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
  Type,
  Undo2,
  Upload,
  X,
} from 'lucide-react'

import {
  CanvasPositionControls,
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
import { useAppStore } from '@/lib/store'
import {
  COLOR_PRESETS,
  MAX_EDIT_ASSETS,
  MAX_EDIT_IMAGE_BYTES,
  STROKE_WIDTH_PRESETS,
  TOOL_LABELS,
  collectOrderedImageAssets,
  createInitialEditHistory,
  editHistoryReducer,
  getAnnotationBounds,
  getAnnotationLabel,
  getChangedFormUpdates,
  moveAnnotationBy,
  serializeAnnotations,
  type AcroFormField,
  type AnnotateTool,
  type AnnotationItem,
  type EditWorkspaceMode,
  type FormFieldValues,
  type ImageAnnotation,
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
const ACCEPTED_IMAGE_EXTENSIONS = /\.(png|jpe?g)$/i
const ACCEPTED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg'])
const RESIZE_CORNERS: readonly RectCorner[] = ['nw', 'ne', 'sw', 'se']

function isWhiteHex(hex: string | null | undefined): boolean {
  return (hex ?? '').trim().toLowerCase() === '#ffffff'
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

interface PageOverlayPayload {
  annotations: AnnotationItem[]
  fields: AcroFormField[]
  formValues: FormFieldValues
  selectedId: string | null
  openNoteId: string | null
  interactiveOverlays: boolean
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
  const [color, setColor] = useState<string>(COLOR_PRESETS[0].hex)
  const [fillEnabled, setFillEnabled] = useState<boolean>(false)
  const [fillColor, setFillColor] = useState<string>('#ffffff')
  const [opacity, setOpacity] = useState<number>(45)
  const [strokeWidth, setStrokeWidth] = useState<number>(2)
  const [fontSize, setFontSize] = useState<number>(13)
  const [flattenOutput, setFlattenOutput] = useState<boolean>(false)
  const [activePage, setActivePage] = useState<number>(0)

  const [formFields, setFormFields] = useState<AcroFormField[]>([])
  const [initialFormValues, setInitialFormValues] = useState<FormFieldValues>({})
  const [inspectingForms, setInspectingForms] = useState<boolean>(false)
  const [inspectError, setInspectError] = useState<string | null>(null)
  const [inspectEncrypted, setInspectEncrypted] = useState<boolean>(false)
  const [openNoteId, setOpenNoteId] = useState<string | null>(null)
  const [validationError, setValidationError] = useState<string | null>(null)

  const [history, dispatch] = useReducer(editHistoryReducer, undefined, createInitialEditHistory)
  const { announcement, announce } = useCanvasLiveAnnouncement(150)

  const inspectAbortRef = useRef<AbortController | null>(null)
  const scrollToPageRef = useRef<((pageIndex: number) => boolean) | null>(null)
  const formInputRefs = useRef<Map<string, HTMLElement>>(new Map())
  const imageInputRef = useRef<HTMLInputElement | null>(null)
  const replaceImageTargetIdRef = useRef<string | null>(null)
  const assetStoreRef = useRef<Map<string, { file: File; url: string }>>(new Map())
  const workspaceGenerationRef = useRef(0)
  const activePageRef = useRef(0)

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

  const revokeAllAssetUrls = useCallback(() => {
    for (const entry of assetStoreRef.current.values()) {
      URL.revokeObjectURL(entry.url)
    }
    assetStoreRef.current.clear()
  }, [])

  // Revoke object URLs for image assets no longer referenced anywhere in undo/redo history.
  useEffect(() => {
    const referencedIds = new Set<string>()
    const collectFrom = (items: readonly AnnotationItem[]) => {
      for (const item of items) {
        if (item.type === 'image') referencedIds.add(item.assetId)
      }
    }
    collectFrom(history.present.annotations)
    for (const snap of history.past) collectFrom(snap.annotations)
    for (const snap of history.future) collectFrom(snap.annotations)

    for (const [assetId, entry] of assetStoreRef.current.entries()) {
      if (!referencedIds.has(assetId)) {
        URL.revokeObjectURL(entry.url)
        assetStoreRef.current.delete(assetId)
      }
    }
  }, [history])

  useEffect(() => {
    return () => {
      inspectAbortRef.current?.abort()
      workspaceGenerationRef.current += 1
      replaceImageTargetIdRef.current = null
      revokeAllAssetUrls()
    }
  }, [revokeAllAssetUrls])

  const handleFileAccepted = useCallback(
    (nextFile: File) => {
      workspaceGenerationRef.current += 1
      replaceImageTargetIdRef.current = null
      revokeAllAssetUrls()
      job.reset()
      setFile(nextFile)
      setPageCount(0)
      setActivePage(0)
      setFormFields([])
      setInitialFormValues({})
      setOpenNoteId(null)
      setValidationError(null)
      dispatch({ type: 'reset-all' })
      void inspectUploadedForms(nextFile)
    },
    [inspectUploadedForms, job, revokeAllAssetUrls],
  )

  const handleReset = useCallback(() => {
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
    setInspectError(null)
    setInspectEncrypted(false)
    setOpenNoteId(null)
    setValidationError(null)
    setFlattenOutput(false)
    dispatch({ type: 'reset-all' })
  }, [job, revokeAllAssetUrls])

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

  const selectTool = useCallback(
    (tool: AnnotateTool) => {
      setWorkspaceMode('annotate')
      setActiveTool(tool)
      if (tool === 'rect' || tool === 'arrow') {
        setShapeKind(tool)
      }
      if (tool === 'highlight') {
        setColor(COLOR_PRESETS[0].hex)
        setOpacity(45)
      } else if (tool === 'sticky_note') {
        setColor(COLOR_PRESETS[1].hex)
        setOpacity(100)
      } else if (tool === 'image') {
        setOpacity(100)
      } else if (tool === 'ink') {
        setOpacity(100)
      } else if (tool === 'rect' || tool === 'arrow' || tool === 'textbox') {
        setOpacity(100)
      }
      announce(`${TOOL_LABELS[tool]} tool selected.`)
    },
    [announce],
  )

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

  const handleTextSelection = useCallback(
    (pageIndex: number, rects: NormalizedRect[]) => {
      if (workspaceMode !== 'annotate' || activeTool !== 'highlight' || !rects.length) return
      if (!ensureAnnotationCapacity()) return
      const next: AnnotationItem = {
        id: nextAnnotationId(),
        type: 'highlight',
        page: pageIndex,
        color,
        opacity: opacity / 100,
        strokeWidth,
        rects,
      }
      dispatch({ type: 'add-annotation', annotation: next })
      window.getSelection()?.removeAllRanges()
      announce(`Added highlight on page ${pageIndex + 1}.`)
    },
    [activeTool, announce, color, ensureAnnotationCapacity, opacity, strokeWidth, workspaceMode],
  )

  const handlePointClick = useCallback(
    (pageIndex: number, point: NormalizedPoint) => {
      if (workspaceMode !== 'annotate' || activeTool !== 'sticky_note') return
      if (!ensureAnnotationCapacity()) return
      setActivePage(pageIndex)
      const id = nextAnnotationId()
      const next: AnnotationItem = {
        id,
        type: 'sticky_note',
        page: pageIndex,
        color,
        opacity: opacity / 100,
        strokeWidth,
        x: point.x,
        y: point.y,
        text: 'Add comment…',
      }
      dispatch({ type: 'add-annotation', annotation: next })
      setOpenNoteId(id)
      announce(`Placed sticky note on page ${pageIndex + 1}.`)
    },
    [activeTool, announce, color, ensureAnnotationCapacity, opacity, strokeWidth, workspaceMode],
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

      const targetPage = activePageRef.current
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

      const assetId = nextAnnotationId()
      assetStoreRef.current.set(assetId, { file: picked, url: previewUrl })
      setValidationError(null)
      const next: ImageAnnotation = {
        id: nextAnnotationId(),
        type: 'image',
        page: targetPage,
        color: '#ffffff',
        opacity: 1,
        strokeWidth: 1,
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
      announce(`Placed image ${picked.name} on page ${targetPage + 1}.`)
    },
    [announce, ensureAnnotationCapacity],
  )

  const handleDrawBox = useCallback(
    (pageIndex: number, rect: NormalizedRect) => {
      if (workspaceMode !== 'annotate') return
      if (!ensureAnnotationCapacity()) return
      setActivePage(pageIndex)
      if (activeTool === 'whiteout') {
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
        announce(`Added whiteout on page ${pageIndex + 1}.`)
      } else if (activeTool === 'rect') {
        const next: AnnotationItem = {
          id: nextAnnotationId(),
          type: 'rect',
          page: pageIndex,
          color,
          fillColor: fillEnabled ? fillColor : null,
          opacity: opacity / 100,
          strokeWidth,
          ...rect,
        }
        dispatch({ type: 'add-annotation', annotation: next })
        announce(`Added rectangle on page ${pageIndex + 1}.`)
      } else if (activeTool === 'textbox') {
        const next: AnnotationItem = {
          id: nextAnnotationId(),
          type: 'textbox',
          page: pageIndex,
          color,
          opacity: opacity / 100,
          strokeWidth,
          ...rect,
          text: 'Text note',
          fontSize,
        }
        dispatch({ type: 'add-annotation', annotation: next })
        announce(`Added text box on page ${pageIndex + 1}.`)
      }
    },
    [
      activeTool,
      announce,
      color,
      ensureAnnotationCapacity,
      fillColor,
      fillEnabled,
      fontSize,
      opacity,
      strokeWidth,
      workspaceMode,
    ],
  )

  const handleDrawLine = useCallback(
    (pageIndex: number, line: NormalizedLine) => {
      if (workspaceMode !== 'annotate' || activeTool !== 'arrow') return
      if (!ensureAnnotationCapacity()) return
      const next: AnnotationItem = {
        id: nextAnnotationId(),
        type: 'arrow',
        page: pageIndex,
        color,
        opacity: opacity / 100,
        strokeWidth,
        ...line,
      }
      dispatch({ type: 'add-annotation', annotation: next })
      announce(`Added arrow on page ${pageIndex + 1}.`)
    },
    [activeTool, announce, color, ensureAnnotationCapacity, opacity, strokeWidth, workspaceMode],
  )

  const handleDrawInk = useCallback(
    (pageIndex: number, stroke: [number, number][]) => {
      if (workspaceMode !== 'annotate' || activeTool !== 'ink' || stroke.length < 2) return
      if (!ensureAnnotationCapacity()) return
      const next: AnnotationItem = {
        id: nextAnnotationId(),
        type: 'ink',
        page: pageIndex,
        color,
        opacity: opacity / 100,
        strokeWidth,
        strokes: [stroke],
      }
      dispatch({ type: 'add-annotation', annotation: next })
      announce(`Added freehand stroke on page ${pageIndex + 1}.`)
    },
    [activeTool, announce, color, ensureAnnotationCapacity, opacity, strokeWidth, workspaceMode],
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
      announce(`Moved ${getAnnotationLabel(selectedAnnotation)} annotation.`)
    },
    [announce, selectedAnnotation],
  )

  const handleDeleteSelected = useCallback(() => {
    if (!selectedAnnotation) return
    const label = getAnnotationLabel(selectedAnnotation)
    if (openNoteId === selectedAnnotation.id) setOpenNoteId(null)
    dispatch({ type: 'remove-annotation', id: selectedAnnotation.id })
    announce(`Removed ${label} annotation.`)
  }, [announce, openNoteId, selectedAnnotation])

  const handleAnnotationKeyDown = useCanvasKeyboardMovement({
    step: 1,
    shiftStep: 5,
    onMove: handleNudgeSelected,
    onDelete: handleDeleteSelected,
    disabled: !selectedAnnotation,
  })

  const handleOverlayKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLElement>, ann: AnnotationItem, isSelected: boolean) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        event.stopPropagation()
        dispatch({ type: 'select', id: ann.id })
        setActivePage(ann.page)
        return
      }
      if (isSelected) handleAnnotationKeyDown(event)
    },
    [handleAnnotationKeyDown],
  )

  const startBoxPointerGesture = useCallback(
    (
      event: React.PointerEvent,
      ann: Extract<AnnotationItem, { type: 'image' | 'rect' }>,
      pageWidth: number,
      pageHeight: number,
      mode: 'move' | 'resize',
      corner?: RectCorner,
    ) => {
      if (event.button !== 0 || pageWidth <= 0 || pageHeight <= 0) return
      event.preventDefault()
      event.stopPropagation()
      dispatch({ type: 'select', id: ann.id })
      setActivePage(ann.page)

      const startX = event.clientX
      const startY = event.clientY
      const initialRect: NormalizedRect = { x0: ann.x0, y0: ann.y0, x1: ann.x1, y1: ann.y1 }
      const gestureKey = `${mode}:${ann.id}:${Date.now()}`

      const onPointerMove = (moveEvent: PointerEvent) => {
        const dx = (moveEvent.clientX - startX) / pageWidth
        const dy = (moveEvent.clientY - startY) / pageHeight

        dispatch({
          type: 'update-annotation',
          id: ann.id,
          coalesceKey: gestureKey,
          updater: (item) => {
            if (item.type !== 'image' && item.type !== 'rect') return item
            if (mode === 'move') {
              const width = initialRect.x1 - initialRect.x0
              const height = initialRect.y1 - initialRect.y0
              const x0 = Math.max(0, Math.min(1 - width, initialRect.x0 + dx))
              const y0 = Math.max(0, Math.min(1 - height, initialRect.y0 + dy))
              return {
                ...item,
                x0: Number(x0.toFixed(5)),
                y0: Number(y0.toFixed(5)),
                x1: Number((x0 + width).toFixed(5)),
                y1: Number((y0 + height).toFixed(5)),
              }
            }

            if (!corner) return item
            let resized = resizeNormalizedRectCorner(initialRect, corner, dx, dy, 0.02)
            if (
              item.type === 'image' &&
              item.lockAspectRatio !== false &&
              item.naturalWidth > 0 &&
              item.naturalHeight > 0
            ) {
              const targetPixelRatio = item.naturalWidth / item.naturalHeight
              const widthPx = (resized.x1 - resized.x0) * pageWidth
              const desiredHeightNorm = widthPx / targetPixelRatio / pageHeight
              if (corner === 'nw' || corner === 'ne') {
                const nextY0 = Math.max(0, resized.y1 - desiredHeightNorm)
                resized = clampNormalizedRect({ ...resized, y0: nextY0 }, 0.02)
              } else {
                const nextY1 = Math.min(1, resized.y0 + desiredHeightNorm)
                resized = clampNormalizedRect({ ...resized, y1: nextY1 }, 0.02)
              }
            }
            return { ...item, ...resized }
          },
        })
      }

      const onPointerUp = () => {
        window.removeEventListener('pointermove', onPointerMove)
        window.removeEventListener('pointerup', onPointerUp)
        window.removeEventListener('pointercancel', onPointerUp)
      }

      window.addEventListener('pointermove', onPointerMove)
      window.addEventListener('pointerup', onPointerUp)
      window.addEventListener('pointercancel', onPointerUp)
    },
    [],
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

  const handleUnlockHandoff = useCallback(() => {
    if (!file) return
    stashFile('/unlock', file)
    useAppStore.getState().clearDirtyWorkspace('/edit')
    router.push('/unlock?returnTo=%2Fedit')
  }, [file, router])

  // Group overlays per page so PdfPageCanvas only re-renders affected pages.
  const pageOverlayData = useMemo(() => {
    const map = new Map<number, PageOverlayPayload>()
    const totalPages = Math.max(pageCount, 1)
    const interactiveOverlays =
      workspaceMode === 'forms' || activeTool === 'select' || activeTool === 'image'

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
        interactiveOverlays,
      })
    }
    return map
  }, [
    activeTool,
    annotations,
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
            const isFormInteractive = data.interactiveOverlays && !field.read_only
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
            const isSelected = data.selectedId === ann.id
            const canSelect = data.interactiveOverlays

            if (ann.type === 'highlight') {
              return (
                <div key={ann.id}>
                  {ann.rects.map((rect, rIdx) => (
                    <button
                      key={`${ann.id}-${rIdx}`}
                      type="button"
                      aria-label={`Highlight on page ${pageIndex + 1}`}
                      onClick={() => dispatch({ type: 'select', id: ann.id })}
                      onKeyDown={isSelected ? handleAnnotationKeyDown : undefined}
                      className={`absolute rounded-[2px] focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                        canSelect ? 'pointer-events-auto cursor-pointer' : 'pointer-events-none'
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
              const isWhiteoutRect =
                Boolean(ann.isWhiteout) || (isWhiteHex(ann.color) && isWhiteHex(ann.fillColor))
              return (
                <button
                  key={ann.id}
                  type="button"
                  tabIndex={canSelect ? 0 : undefined}
                  aria-pressed={isSelected}
                  aria-label={`${getAnnotationLabel(ann)} on page ${pageIndex + 1}`}
                  onClick={() => {
                    dispatch({ type: 'select', id: ann.id })
                    setActivePage(pageIndex)
                  }}
                  onPointerDown={
                    canSelect
                      ? (e) => startBoxPointerGesture(e, ann, pageWidth, pageHeight, 'move')
                      : undefined
                  }
                  onKeyDown={
                    canSelect ? (e) => handleOverlayKeyDown(e, ann, isSelected) : undefined
                  }
                  className={`absolute focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    canSelect ? 'pointer-events-auto cursor-move' : 'pointer-events-none'
                  } ${isSelected ? 'ring-2 ring-accent ring-offset-1' : ''}`}
                  style={{
                    left: `${ann.x0 * 100}%`,
                    top: `${ann.y0 * 100}%`,
                    width: `${(ann.x1 - ann.x0) * 100}%`,
                    height: `${(ann.y1 - ann.y0) * 100}%`,
                    backgroundColor: ann.fillColor ?? undefined,
                    borderColor: isWhiteoutRect ? 'rgba(161, 140, 132, 0.35)' : ann.color,
                    borderWidth: isWhiteoutRect ? '1px' : `${ann.strokeWidth}px`,
                    borderStyle: 'solid',
                    opacity: ann.opacity,
                  }}
                >
                  {isSelected &&
                    canSelect &&
                    RESIZE_CORNERS.map((corner) => (
                      <span
                        key={corner}
                        onPointerDown={(e) =>
                          startBoxPointerGesture(e, ann, pageWidth, pageHeight, 'resize', corner)
                        }
                        className={`absolute h-2.5 w-2.5 border border-background bg-accent ${
                          corner === 'nw'
                            ? '-left-1.5 -top-1.5 cursor-nwse-resize'
                            : corner === 'ne'
                              ? '-right-1.5 -top-1.5 cursor-nesw-resize'
                              : corner === 'sw'
                                ? '-bottom-1.5 -left-1.5 cursor-nesw-resize'
                                : '-bottom-1.5 -right-1.5 cursor-nwse-resize'
                        }`}
                      />
                    ))}
                </button>
              )
            }

            if (ann.type === 'image') {
              return (
                <button
                  key={ann.id}
                  type="button"
                  tabIndex={canSelect ? 0 : undefined}
                  aria-pressed={isSelected}
                  aria-label={`Image ${ann.fileName} on page ${pageIndex + 1}`}
                  onClick={() => {
                    dispatch({ type: 'select', id: ann.id })
                    setActivePage(pageIndex)
                  }}
                  onPointerDown={
                    canSelect
                      ? (e) => startBoxPointerGesture(e, ann, pageWidth, pageHeight, 'move')
                      : undefined
                  }
                  onKeyDown={
                    canSelect ? (e) => handleOverlayKeyDown(e, ann, isSelected) : undefined
                  }
                  className={`absolute select-none focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    canSelect ? 'pointer-events-auto cursor-move' : 'pointer-events-none'
                  } ${isSelected ? 'border-2 border-accent' : ''}`}
                  style={{
                    left: `${ann.x0 * 100}%`,
                    top: `${ann.y0 * 100}%`,
                    width: `${(ann.x1 - ann.x0) * 100}%`,
                    height: `${(ann.y1 - ann.y0) * 100}%`,
                    opacity: ann.opacity,
                  }}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={ann.previewUrl}
                    alt={ann.fileName}
                    draggable={false}
                    className="h-full w-full object-fill"
                  />
                  {isSelected &&
                    canSelect &&
                    RESIZE_CORNERS.map((corner) => (
                      <span
                        key={corner}
                        onPointerDown={(e) =>
                          startBoxPointerGesture(e, ann, pageWidth, pageHeight, 'resize', corner)
                        }
                        className={`absolute h-2.5 w-2.5 border border-background bg-accent ${
                          corner === 'nw'
                            ? '-left-1.5 -top-1.5 cursor-nwse-resize'
                            : corner === 'ne'
                              ? '-right-1.5 -top-1.5 cursor-nesw-resize'
                              : corner === 'sw'
                                ? '-bottom-1.5 -left-1.5 cursor-nesw-resize'
                                : '-bottom-1.5 -right-1.5 cursor-nwse-resize'
                        }`}
                      />
                    ))}
                </button>
              )
            }

            if (ann.type === 'textbox') {
              return (
                <div
                  key={ann.id}
                  onClick={() => dispatch({ type: 'select', id: ann.id })}
                  onKeyDown={isSelected ? handleAnnotationKeyDown : undefined}
                  tabIndex={canSelect ? 0 : undefined}
                  aria-label={`Text box on page ${pageIndex + 1}: ${ann.text}`}
                  className={`absolute overflow-hidden rounded-sm px-1 py-0.5 text-left leading-tight focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    canSelect ? 'pointer-events-auto cursor-pointer' : 'pointer-events-none'
                  } ${isSelected ? 'ring-2 ring-accent bg-white/70' : ''}`}
                  style={{
                    left: `${ann.x0 * 100}%`,
                    top: `${ann.y0 * 100}%`,
                    width: `${(ann.x1 - ann.x0) * 100}%`,
                    height: `${(ann.y1 - ann.y0) * 100}%`,
                    color: ann.color,
                    fontSize: `${ann.fontSize}px`,
                    opacity: ann.opacity,
                  }}
                >
                  {ann.text}
                </div>
              )
            }

            if (ann.type === 'sticky_note') {
              const isOpen = data.openNoteId === ann.id
              return (
                <div
                  key={ann.id}
                  className="pointer-events-auto absolute z-30"
                  style={{
                    left: `${ann.x * 100}%`,
                    top: `${ann.y * 100}%`,
                  }}
                >
                  <button
                    type="button"
                    aria-label={`Sticky note on page ${pageIndex + 1}: ${ann.text || 'Empty note'}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      dispatch({ type: 'select', id: ann.id })
                      setOpenNoteId(isOpen ? null : ann.id)
                    }}
                    onKeyDown={isSelected ? handleAnnotationKeyDown : undefined}
                    className={`flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full text-white shadow-md ring-2 ring-white transition-transform motion-reduce:scale-100 ${
                      isSelected ? 'scale-110 ring-accent' : 'hover:scale-105'
                    }`}
                    style={{ backgroundColor: ann.color, opacity: ann.opacity }}
                  >
                    <StickyNote className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>

                  {isOpen && (
                    <div
                      className={`absolute z-40 w-56 rounded-lg border border-border bg-surface p-2.5 text-foreground shadow-lg ${
                        ann.x > 0.6 ? 'right-4' : 'left-4'
                      } ${ann.y > 0.7 ? 'bottom-0' : 'top-0'}`}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="mb-1.5 flex items-center justify-between gap-2">
                        <span className="text-[11px] font-semibold text-accent-text">
                          Note · Page {pageIndex + 1}
                        </span>
                        <button
                          type="button"
                          aria-label="Close note popover"
                          onClick={() => setOpenNoteId(null)}
                          className="rounded p-0.5 text-muted hover:bg-surface-2 hover:text-foreground"
                        >
                          <X className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                      <textarea
                        aria-label={`Sticky note text on page ${pageIndex + 1}`}
                        rows={3}
                        value={ann.text}
                        onChange={(e) =>
                          dispatch({
                            type: 'update-annotation',
                            id: ann.id,
                            coalesceKey: `note:${ann.id}`,
                            updater: (item) =>
                              item.type === 'sticky_note' ? { ...item, text: e.target.value } : item,
                          })
                        }
                        className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-accent"
                        placeholder="Write a comment…"
                      />
                    </div>
                  )}
                </div>
              )
            }

            // Arrow / ink selection bounding box when selected or in select mode
            if (canSelect) {
              const bounds = getAnnotationBounds(ann)
              return (
                <button
                  key={`handle-${ann.id}`}
                  type="button"
                  aria-label={`${TOOL_LABELS[ann.type]} on page ${pageIndex + 1}`}
                  onClick={() => dispatch({ type: 'select', id: ann.id })}
                  onKeyDown={isSelected ? handleAnnotationKeyDown : undefined}
                  className={`pointer-events-auto absolute rounded-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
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
    [announce, handleAnnotationKeyDown, handleOverlayKeyDown, startBoxPointerGesture],
  )

  const selectedBounds = selectedAnnotation ? getAnnotationBounds(selectedAnnotation) : null
  const isImageContext = activeTool === 'image' || selectedAnnotation?.type === 'image'
  const isFixedWhiteoutTool =
    workspaceMode === 'annotate' && activeTool === 'whiteout' && selectedAnnotation?.type !== 'rect'
  const showColorControls = !isImageContext && !isFixedWhiteoutTool
  const showFillControls =
    selectedAnnotation?.type === 'rect' || (activeTool === 'rect' && !isImageContext)
  const activeFillEnabled =
    selectedAnnotation?.type === 'rect' ? Boolean(selectedAnnotation.fillColor) : fillEnabled
  const activeFillColor =
    selectedAnnotation?.type === 'rect'
      ? (selectedAnnotation.fillColor ?? fillColor)
      : fillColor
  const activeOpacityPercent = selectedAnnotation
    ? Math.round(selectedAnnotation.opacity * 100)
    : opacity
  const activeColorHex = selectedAnnotation ? selectedAnnotation.color : color
  const activeStrokeWidth = selectedAnnotation ? selectedAnnotation.strokeWidth : strokeWidth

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
          onClick={() => setWorkspaceMode('annotate')}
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
          onClick={() => setWorkspaceMode('forms')}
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
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-muted">
              Tool Properties
            </span>
            <span className="font-mono text-xs text-accent-text">
              {selectedAnnotation ? getAnnotationLabel(selectedAnnotation) : TOOL_LABELS[activeTool]}
            </span>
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

          {/* Shape subtype toggle when Rectangle or Arrow is selected */}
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
                  const active = activeColorHex.toLowerCase() === preset.hex.toLowerCase()
                  const whiteSwatch = isWhiteHex(preset.hex)
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      aria-label={preset.label}
                      aria-pressed={active}
                      onClick={() => {
                        setColor(preset.hex)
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
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label htmlFor="edit-opacity-slider" className="text-xs font-medium text-muted">
                Opacity
              </label>
              <span className="font-mono text-xs text-foreground">{activeOpacityPercent}%</span>
            </div>
            <input
              id="edit-opacity-slider"
              type="range"
              min={10}
              max={100}
              step={5}
              value={activeOpacityPercent}
              onChange={(e) => {
                const next = Number(e.target.value)
                setOpacity(next)
                if (selectedAnnotation) {
                  dispatch({
                    type: 'update-annotation',
                    id: selectedAnnotation.id,
                    coalesceKey: `opacity:${selectedAnnotation.id}`,
                    updater: (item) => ({ ...item, opacity: next / 100 }),
                  })
                }
              }}
              className="h-1.5 w-full cursor-pointer accent-accent"
            />
          </div>

          {/* Stroke Width selector */}
          {!isImageContext && (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-muted">Stroke Width</span>
              <div className="grid grid-cols-3 gap-1.5" role="group" aria-label="Stroke width">
                {STROKE_WIDTH_PRESETS.map((widthPx) => {
                  const active = activeStrokeWidth === widthPx
                  return (
                    <button
                      key={widthPx}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        setStrokeWidth(widthPx)
                        if (selectedAnnotation) {
                          dispatch({
                            type: 'update-annotation',
                            id: selectedAnnotation.id,
                            updater: (item) => ({ ...item, strokeWidth: widthPx }),
                          })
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
          {(activeTool === 'textbox' || selectedAnnotation?.type === 'textbox') && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label htmlFor="edit-font-size" className="text-xs font-medium text-muted">
                  Font Size
                </label>
                <span className="font-mono text-xs text-foreground">
                  {selectedAnnotation?.type === 'textbox' ? selectedAnnotation.fontSize : fontSize}pt
                </span>
              </div>
              <input
                id="edit-font-size"
                type="range"
                min={8}
                max={36}
                step={1}
                value={
                  selectedAnnotation?.type === 'textbox' ? selectedAnnotation.fontSize : fontSize
                }
                onChange={(e) => {
                  const next = Number(e.target.value)
                  setFontSize(next)
                  if (selectedAnnotation?.type === 'textbox') {
                    dispatch({
                      type: 'update-annotation',
                      id: selectedAnnotation.id,
                      coalesceKey: `fontsize:${selectedAnnotation.id}`,
                      updater: (item) =>
                        item.type === 'textbox' ? { ...item, fontSize: next } : item,
                    })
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
                    selectedAnnotation.type === 'rect' ||
                    selectedAnnotation.type === 'textbox' ||
                    selectedAnnotation.type === 'image'
                      ? (selectedBounds.x1 - selectedBounds.x0) * 100
                      : undefined
                  }
                  height={
                    selectedAnnotation.type === 'rect' ||
                    selectedAnnotation.type === 'textbox' ||
                    selectedAnnotation.type === 'image'
                      ? (selectedBounds.y1 - selectedBounds.y0) * 100
                      : undefined
                  }
                  onChangeWidth={
                    selectedAnnotation.type === 'rect' ||
                    selectedAnnotation.type === 'textbox' ||
                    selectedAnnotation.type === 'image'
                      ? (wPct) =>
                          dispatch({
                            type: 'update-annotation',
                            id: selectedAnnotation.id,
                            coalesceKey: `resize:${selectedAnnotation.id}`,
                            updater: (item) => {
                              if (
                                item.type !== 'rect' &&
                                item.type !== 'textbox' &&
                                item.type !== 'image'
                              ) {
                                return item
                              }
                              const nextW = wPct / 100
                              let nextY1 = item.y1
                              if (item.type === 'image' && item.lockAspectRatio !== false) {
                                const curW = Math.max(0.004, item.x1 - item.x0)
                                const curH = Math.max(0.004, item.y1 - item.y0)
                                nextY1 = item.y0 + nextW * (curH / curW)
                              }
                              const clamped = clampNormalizedRect({
                                x0: item.x0,
                                y0: item.y0,
                                x1: item.x0 + nextW,
                                y1: nextY1,
                              })
                              return { ...item, ...clamped }
                            },
                          })
                      : undefined
                  }
                  onChangeHeight={
                    selectedAnnotation.type === 'rect' ||
                    selectedAnnotation.type === 'textbox' ||
                    selectedAnnotation.type === 'image'
                      ? (hPct) =>
                          dispatch({
                            type: 'update-annotation',
                            id: selectedAnnotation.id,
                            coalesceKey: `resize:${selectedAnnotation.id}`,
                            updater: (item) => {
                              if (
                                item.type !== 'rect' &&
                                item.type !== 'textbox' &&
                                item.type !== 'image'
                              ) {
                                return item
                              }
                              const nextH = hPct / 100
                              let nextX1 = item.x1
                              if (item.type === 'image' && item.lockAspectRatio !== false) {
                                const curW = Math.max(0.004, item.x1 - item.x0)
                                const curH = Math.max(0.004, item.y1 - item.y0)
                                nextX1 = item.x0 + nextH * (curW / curH)
                              }
                              const clamped = clampNormalizedRect({
                                x0: item.x0,
                                y0: item.y0,
                                x1: nextX1,
                                y1: item.y0 + nextH,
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
            No edits yet. Highlight text, place a note, add an image, draw on a page, or fill a
            form field.
          </p>
        ) : (
          <ul className="max-h-48 space-y-1.5 overflow-y-auto pr-0.5">
            {annotations.map((ann) => {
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

      {/* Polite screen-reader live region for canvas announcements */}
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>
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
                    </div>
                  </div>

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
                    onFileUnlocked={handleFileAccepted}
                    onChooseAnotherFile={handleReset}
                    unlockRoute="/edit"
                    unlockActionVerb="editing"
                    className="flex-1"
                  />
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
      mobileLayout="canvas-first"
      enablePdfPreview
      enableResultCompare
    />
  )
}
