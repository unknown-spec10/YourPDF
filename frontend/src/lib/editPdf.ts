import type { NormalizedRect } from '@/components/pdf/PdfCanvasViewer'

export type EditWorkspaceMode = 'annotate' | 'forms'

export type AnnotateTool =
  | 'select'
  | 'highlight'
  | 'sticky_note'
  | 'rect'
  | 'arrow'
  | 'whiteout'
  | 'image'
  | 'ink'
  | 'textbox'

export interface ColorPreset {
  id: string
  label: string
  hex: string
}

export const COLOR_PRESETS: readonly ColorPreset[] = [
  { id: 'yellow', label: 'Yellow', hex: '#f5c842' },
  { id: 'coral', label: 'Coral', hex: '#d46537' },
  { id: 'blue', label: 'Blue', hex: '#38bdf8' },
  { id: 'green', label: 'Green', hex: '#34a88f' },
  { id: 'ink', label: 'Dark Ink', hex: '#27272a' },
  { id: 'white', label: 'White', hex: '#ffffff' },
] as const

export const STROKE_WIDTH_PRESETS = [1, 2, 4] as const
export const MAX_EDIT_ASSETS = 20
export const MAX_EDIT_IMAGE_BYTES = 5 * 1024 * 1024

export const TOOL_LABELS: Record<AnnotateTool, string> = {
  select: 'Select',
  highlight: 'Highlight',
  sticky_note: 'Sticky Note',
  rect: 'Rectangle',
  arrow: 'Arrow',
  whiteout: 'Whiteout',
  image: 'Image',
  ink: 'Freehand',
  textbox: 'Text',
}

export interface ToolStyleDefaults {
  color: string
  opacity: number
  strokeWidth: number
  fontSize: number
}

export type ToolStyleMap = Record<AnnotateTool, ToolStyleDefaults>

export function createDefaultToolStyles(): ToolStyleMap {
  return {
    select: { color: COLOR_PRESETS[1].hex, opacity: 100, strokeWidth: 2, fontSize: 14 },
    highlight: { color: COLOR_PRESETS[0].hex, opacity: 45, strokeWidth: 2, fontSize: 14 },
    sticky_note: { color: COLOR_PRESETS[1].hex, opacity: 100, strokeWidth: 2, fontSize: 14 },
    rect: { color: COLOR_PRESETS[1].hex, opacity: 100, strokeWidth: 2, fontSize: 14 },
    arrow: { color: COLOR_PRESETS[1].hex, opacity: 100, strokeWidth: 2, fontSize: 14 },
    ink: { color: COLOR_PRESETS[1].hex, opacity: 100, strokeWidth: 2, fontSize: 14 },
    textbox: { color: COLOR_PRESETS[4].hex, opacity: 100, strokeWidth: 2, fontSize: 14 },
    whiteout: { color: COLOR_PRESETS[5].hex, opacity: 100, strokeWidth: 1, fontSize: 14 },
    image: { color: COLOR_PRESETS[5].hex, opacity: 100, strokeWidth: 1, fontSize: 14 },
  }
}

export interface ViewportRect {
  left: number
  top: number
  right: number
  bottom: number
}

export interface ClampedPopoverPosition {
  left: number
  top: number
}

export function computeClampedPopoverPosition(
  anchor: ViewportRect,
  popoverSize: { width: number; height: number },
  viewport: ViewportRect,
  gap = 12,
  margin = 16,
): ClampedPopoverPosition {
  const minLeft = viewport.left + margin
  const maxLeft = Math.max(minLeft, viewport.right - margin - popoverSize.width)

  const rightCandidate = anchor.right + gap
  const leftCandidate = anchor.left - gap - popoverSize.width

  let left: number
  if (rightCandidate + popoverSize.width <= viewport.right - margin && rightCandidate >= minLeft) {
    left = rightCandidate
  } else if (leftCandidate >= minLeft && leftCandidate <= maxLeft) {
    left = leftCandidate
  } else {
    left = Math.min(maxLeft, Math.max(minLeft, rightCandidate))
  }

  const minTop = viewport.top + margin
  const maxTop = Math.max(minTop, viewport.bottom - margin - popoverSize.height)
  const preferredTop = anchor.top - 8
  const top = Math.min(maxTop, Math.max(minTop, preferredTop))

  return {
    left: Math.round(left),
    top: Math.round(top),
  }
}

export interface AcroFormField {
  id: string
  xref: number
  page: number
  field_name: string
  field_label: string
  field_type: 'text' | 'checkbox' | 'radio' | 'dropdown' | 'listbox'
  rect: NormalizedRect
  value: string | boolean
  on_state: string
  options: string[]
  multiline: boolean
  read_only: boolean
}

export type FormFieldValues = Record<string, string | boolean>

interface BaseAnnotation {
  id: string
  page: number
  color: string
  opacity: number
  strokeWidth: number
}

export interface HighlightAnnotation extends BaseAnnotation {
  type: 'highlight'
  rects: NormalizedRect[]
}

export interface StickyNoteAnnotation extends BaseAnnotation {
  type: 'sticky_note'
  x: number
  y: number
  text: string
}

export interface RectAnnotation extends BaseAnnotation {
  type: 'rect'
  x0: number
  y0: number
  x1: number
  y1: number
  fillColor?: string | null
  isWhiteout?: boolean
}

export interface ImageAnnotation extends BaseAnnotation {
  type: 'image'
  x0: number
  y0: number
  x1: number
  y1: number
  assetId: string
  fileName: string
  previewUrl: string
  naturalWidth: number
  naturalHeight: number
  lockAspectRatio?: boolean
}

export interface ArrowAnnotation extends BaseAnnotation {
  type: 'arrow'
  x0: number
  y0: number
  x1: number
  y1: number
}

export interface InkAnnotation extends BaseAnnotation {
  type: 'ink'
  strokes: [number, number][][]
}

export interface TextboxAnnotation extends BaseAnnotation {
  type: 'textbox'
  x0: number
  y0: number
  x1: number
  y1: number
  text: string
  fontSize: number
}

export type AnnotationItem =
  | HighlightAnnotation
  | StickyNoteAnnotation
  | RectAnnotation
  | ArrowAnnotation
  | InkAnnotation
  | TextboxAnnotation
  | ImageAnnotation

export function getAnnotationLabel(item: AnnotationItem): string {
  if (item.type === 'rect' && item.isWhiteout) return TOOL_LABELS.whiteout
  return TOOL_LABELS[item.type]
}

export interface EditSnapshot {
  annotations: AnnotationItem[]
  formValues: FormFieldValues
}

export interface EditHistoryState {
  present: EditSnapshot
  past: EditSnapshot[]
  future: EditSnapshot[]
  selectedId: string | null
  coalesceKey: string | null
}

export type EditHistoryAction =
  | { type: 'add-annotation'; annotation: AnnotationItem; select?: boolean }
  | {
      type: 'update-annotation'
      id: string
      updater: (item: AnnotationItem) => AnnotationItem
      coalesceKey?: string
    }
  | { type: 'remove-annotation'; id: string }
  | { type: 'set-form-value'; fieldName: string; value: string | boolean; coalesceKey?: string }
  | { type: 'init-form-values'; values: FormFieldValues }
  | { type: 'reset-form-values'; initialValues: FormFieldValues }
  | { type: 'select'; id: string | null }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'reset-all' }

const MAX_HISTORY_STEPS = 100

export function createInitialEditHistory(): EditHistoryState {
  return {
    present: { annotations: [], formValues: {} },
    past: [],
    future: [],
    selectedId: null,
    coalesceKey: null,
  }
}

export function editHistoryReducer(
  state: EditHistoryState,
  action: EditHistoryAction,
): EditHistoryState {
  const push = (
    nextPresent: EditSnapshot,
    selectedId: string | null = state.selectedId,
    coalesceKey: string | null = null,
  ): EditHistoryState => {
    const past =
      coalesceKey && state.coalesceKey === coalesceKey
        ? state.past
        : [...state.past.slice(-(MAX_HISTORY_STEPS - 1)), state.present]
    return {
      present: nextPresent,
      past,
      future: [],
      selectedId,
      coalesceKey,
    }
  }

  switch (action.type) {
    case 'add-annotation': {
      const nextAnnotations = [...state.present.annotations, action.annotation]
      return push(
        { ...state.present, annotations: nextAnnotations },
        action.select === false ? state.selectedId : action.annotation.id,
        null,
      )
    }

    case 'update-annotation': {
      let changed = false
      const nextAnnotations = state.present.annotations.map((item) => {
        if (item.id !== action.id) return item
        const updated = action.updater(item)
        if (updated !== item) changed = true
        return updated
      })
      if (!changed) return state
      return push(
        { ...state.present, annotations: nextAnnotations },
        state.selectedId,
        action.coalesceKey ?? null,
      )
    }

    case 'remove-annotation': {
      const nextAnnotations = state.present.annotations.filter((item) => item.id !== action.id)
      if (nextAnnotations.length === state.present.annotations.length) return state
      return push(
        { ...state.present, annotations: nextAnnotations },
        state.selectedId === action.id ? null : state.selectedId,
        null,
      )
    }

    case 'set-form-value': {
      if (state.present.formValues[action.fieldName] === action.value) return state
      const nextValues = { ...state.present.formValues, [action.fieldName]: action.value }
      return push(
        { ...state.present, formValues: nextValues },
        state.selectedId,
        action.coalesceKey ?? `form:${action.fieldName}`,
      )
    }

    case 'init-form-values': {
      const mergeValues = (snapshot: EditSnapshot): EditSnapshot => ({
        ...snapshot,
        formValues: { ...action.values, ...snapshot.formValues },
      })
      return {
        ...state,
        present: mergeValues(state.present),
        past: state.past.map(mergeValues),
        future: state.future.map(mergeValues),
      }
    }

    case 'reset-form-values': {
      return push(
        { ...state.present, formValues: { ...action.initialValues } },
        state.selectedId,
        null,
      )
    }

    case 'select': {
      if (state.selectedId === action.id) return state
      return { ...state, selectedId: action.id, coalesceKey: null }
    }

    case 'undo': {
      if (state.past.length === 0) return state
      const previous = state.past[state.past.length - 1]
      const selectedStillExists =
        state.selectedId !== null &&
        previous.annotations.some((item) => item.id === state.selectedId)
      return {
        present: previous,
        past: state.past.slice(0, -1),
        future: [state.present, ...state.future],
        selectedId: selectedStillExists ? state.selectedId : null,
        coalesceKey: null,
      }
    }

    case 'redo': {
      if (state.future.length === 0) return state
      const next = state.future[0]
      const selectedStillExists =
        state.selectedId !== null && next.annotations.some((item) => item.id === state.selectedId)
      return {
        present: next,
        past: [...state.past, state.present],
        future: state.future.slice(1),
        selectedId: selectedStillExists ? state.selectedId : null,
        coalesceKey: null,
      }
    }

    case 'reset-all': {
      return createInitialEditHistory()
    }
  }
}

export function getAnnotationBounds(item: AnnotationItem): NormalizedRect {
  switch (item.type) {
    case 'rect':
    case 'textbox':
    case 'image':
      return { x0: item.x0, y0: item.y0, x1: item.x1, y1: item.y1 }
    case 'arrow':
      return {
        x0: Math.min(item.x0, item.x1),
        y0: Math.min(item.y0, item.y1),
        x1: Math.max(item.x0, item.x1),
        y1: Math.max(item.y0, item.y1),
      }
    case 'sticky_note':
      return {
        x0: item.x,
        y0: item.y,
        x1: Math.min(1, item.x + 0.04),
        y1: Math.min(1, item.y + 0.04),
      }
    case 'highlight': {
      const xs0 = item.rects.map((r) => r.x0)
      const ys0 = item.rects.map((r) => r.y0)
      const xs1 = item.rects.map((r) => r.x1)
      const ys1 = item.rects.map((r) => r.y1)
      return {
        x0: Math.min(...xs0),
        y0: Math.min(...ys0),
        x1: Math.max(...xs1),
        y1: Math.max(...ys1),
      }
    }
    case 'ink': {
      const pts = item.strokes.flat()
      const xs = pts.map((p) => p[0])
      const ys = pts.map((p) => p[1])
      return {
        x0: Math.min(...xs),
        y0: Math.min(...ys),
        x1: Math.max(...xs),
        y1: Math.max(...ys),
      }
    }
  }
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, Number(value.toFixed(5))))
}

export function moveAnnotationBy(item: AnnotationItem, dx: number, dy: number): AnnotationItem {
  const bounds = getAnnotationBounds(item)
  const clampedDx = Math.max(-bounds.x0, Math.min(1 - bounds.x1, dx))
  const clampedDy = Math.max(-bounds.y0, Math.min(1 - bounds.y1, dy))

  switch (item.type) {
    case 'rect':
    case 'textbox':
    case 'image':
      return {
        ...item,
        x0: clamp01(item.x0 + clampedDx),
        y0: clamp01(item.y0 + clampedDy),
        x1: clamp01(item.x1 + clampedDx),
        y1: clamp01(item.y1 + clampedDy),
      }
    case 'arrow':
      return {
        ...item,
        x0: clamp01(item.x0 + clampedDx),
        y0: clamp01(item.y0 + clampedDy),
        x1: clamp01(item.x1 + clampedDx),
        y1: clamp01(item.y1 + clampedDy),
      }
    case 'sticky_note':
      return {
        ...item,
        x: clamp01(item.x + clampedDx),
        y: clamp01(item.y + clampedDy),
      }
    case 'highlight':
      return {
        ...item,
        rects: item.rects.map((r) => ({
          x0: clamp01(r.x0 + clampedDx),
          y0: clamp01(r.y0 + clampedDy),
          x1: clamp01(r.x1 + clampedDx),
          y1: clamp01(r.y1 + clampedDy),
        })),
      }
    case 'ink':
      return {
        ...item,
        strokes: item.strokes.map((stroke) =>
          stroke.map(([x, y]) => [clamp01(x + clampedDx), clamp01(y + clampedDy)] as [number, number]),
        ),
      }
  }
}

export function collectOrderedImageAssets(
  annotations: readonly AnnotationItem[],
  assetFiles: ReadonlyMap<string, File>,
): { assetIndexById: Map<string, number>; orderedFiles: File[] } {
  const assetIndexById = new Map<string, number>()
  const orderedFiles: File[] = []
  for (const item of annotations) {
    if (item.type !== 'image') continue
    if (assetIndexById.has(item.assetId)) continue
    const file = assetFiles.get(item.assetId)
    if (!file) continue
    assetIndexById.set(item.assetId, orderedFiles.length)
    orderedFiles.push(file)
  }
  return { assetIndexById, orderedFiles }
}

export function getExportableAnnotations(
  annotations: readonly AnnotationItem[],
): AnnotationItem[] {
  return annotations.filter((item) => item.type !== 'textbox' || item.text.trim().length > 0)
}

export function serializeAnnotations(
  annotations: readonly AnnotationItem[],
  assetIndexById?: ReadonlyMap<string, number>,
): object[] {
  const fallbackAssetIndices = new Map<string, number>()
  let nextFallbackIndex = assetIndexById
    ? Math.max(-1, ...assetIndexById.values()) + 1
    : 0
  return getExportableAnnotations(annotations)
    .map((item) => {
      const common = {
        type: item.type,
        page: item.page,
        color: item.color,
        opacity: item.opacity,
        stroke_width: item.strokeWidth,
      }
      switch (item.type) {
        case 'highlight':
          return { ...common, rects: item.rects }
        case 'sticky_note':
          return { ...common, x: item.x, y: item.y, text: item.text }
        case 'rect':
          return {
            ...common,
            x0: item.x0,
            y0: item.y0,
            x1: item.x1,
            y1: item.y1,
            fill_color: item.fillColor ?? null,
          }
        case 'arrow':
          return { ...common, x0: item.x0, y0: item.y0, x1: item.x1, y1: item.y1 }
        case 'ink':
          return { ...common, strokes: item.strokes }
        case 'textbox':
          return {
            ...common,
            x0: item.x0,
            y0: item.y0,
            x1: item.x1,
            y1: item.y1,
            text: item.text.trim(),
            font_size: item.fontSize,
          }
        case 'image': {
          let assetIndex = assetIndexById?.get(item.assetId)
          if (assetIndex === undefined) {
            assetIndex = fallbackAssetIndices.get(item.assetId)
            if (assetIndex === undefined) {
              // Never reuse an index that already points at another uploaded asset.
              assetIndex = nextFallbackIndex
              fallbackAssetIndices.set(item.assetId, assetIndex)
              nextFallbackIndex += 1
            }
          }
          return {
            ...common,
            x0: item.x0,
            y0: item.y0,
            x1: item.x1,
            y1: item.y1,
            asset_index: assetIndex,
          }
        }
      }
    })
}

export function getChangedFormUpdates(
  fields: readonly AcroFormField[],
  initialValues: FormFieldValues,
  currentValues: FormFieldValues,
): Array<{ field_name: string; page: number; value: string | boolean }> {
  const seen = new Set<string>()
  const updates: Array<{ field_name: string; page: number; value: string | boolean }> = []
  for (const field of fields) {
    if (field.read_only) continue
    if (seen.has(field.field_name)) continue
    const current = currentValues[field.field_name]
    const initial = initialValues[field.field_name]
    if (current !== undefined && current !== initial) {
      seen.add(field.field_name)
      updates.push({
        field_name: field.field_name,
        page: field.page,
        value: current,
      })
    }
  }
  return updates
}

export interface PageOverlayPayload {
  annotations: AnnotationItem[]
  fields: AcroFormField[]
  formValues: FormFieldValues
  selectedId: string | null
  openNoteId: string | null
  editingTextId: string | null
  annotationsInteractive: boolean
  formsInteractive: boolean
}

export interface EditPageOverlayInput {
  annotations: readonly AnnotationItem[]
  formFields: readonly AcroFormField[]
  formValues: FormFieldValues
  selectedId: string | null
  openNoteId: string | null
  editingTextId: string | null
  pageCount: number
  annotationsInteractive: boolean
  formsInteractive: boolean
}

const EMPTY_ANNOTATIONS: AnnotationItem[] = []
const EMPTY_FIELDS: AcroFormField[] = []
const EMPTY_FORM_VALUES: FormFieldValues = {}
export const EMPTY_PAGE_OVERLAYS: ReadonlyMap<number, PageOverlayPayload> = new Map()

function reuseArrayIfUnchanged<T>(prev: T[] | undefined, next: T[]): T[] {
  if (prev && prev.length === next.length && prev.every((item, idx) => item === next[idx])) {
    return prev
  }
  return next
}

function buildScopedFormValues(
  prev: FormFieldValues | undefined,
  pageFields: readonly AcroFormField[],
  formValues: FormFieldValues,
): FormFieldValues {
  if (pageFields.length === 0) return EMPTY_FORM_VALUES

  const next: FormFieldValues = {}
  let nextCount = 0
  for (const field of pageFields) {
    const name = field.field_name
    if (Object.prototype.hasOwnProperty.call(next, name)) continue
    const val = formValues[name]
    if (val !== undefined) {
      next[name] = val
      nextCount += 1
    }
  }

  if (nextCount === 0) return EMPTY_FORM_VALUES

  if (prev && prev !== EMPTY_FORM_VALUES) {
    const prevKeys = Object.keys(prev)
    if (prevKeys.length === nextCount) {
      let allEqual = true
      for (const key of prevKeys) {
        if (!Object.prototype.hasOwnProperty.call(next, key) || prev[key] !== next[key]) {
          allEqual = false
          break
        }
      }
      if (allEqual) return prev
    }
  }

  return next
}

export function buildEditPageOverlays(
  prevOverlays: ReadonlyMap<number, PageOverlayPayload>,
  input: EditPageOverlayInput,
): Map<number, PageOverlayPayload> {
  const {
    annotations,
    formFields,
    formValues,
    selectedId,
    openNoteId,
    editingTextId,
    pageCount,
    annotationsInteractive,
    formsInteractive,
  } = input
  const totalPages = Math.max(pageCount, 1)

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

  const nextMap = new Map<number, PageOverlayPayload>()
  let allReused = prevOverlays.size === totalPages

  for (let i = 0; i < totalPages; i += 1) {
    const prev = prevOverlays.get(i)
    const rawAnnots = annotsByPage.get(i)
    const nextAnnotations = rawAnnots
      ? reuseArrayIfUnchanged(prev?.annotations, rawAnnots)
      : EMPTY_ANNOTATIONS

    const rawFields = fieldsByPage.get(i)
    const nextFields = rawFields ? reuseArrayIfUnchanged(prev?.fields, rawFields) : EMPTY_FIELDS

    const nextFormValues = buildScopedFormValues(prev?.formValues, nextFields, formValues)

    const scopedSelectedId =
      selectedId !== null && nextAnnotations.some((ann) => ann.id === selectedId)
        ? selectedId
        : null
    const scopedOpenNoteId =
      openNoteId !== null && nextAnnotations.some((ann) => ann.id === openNoteId)
        ? openNoteId
        : null
    const scopedEditingTextId =
      editingTextId !== null &&
      nextAnnotations.some((ann) => ann.id === editingTextId && ann.type === 'textbox')
        ? editingTextId
        : null

    if (
      prev &&
      prev.annotations === nextAnnotations &&
      prev.fields === nextFields &&
      prev.formValues === nextFormValues &&
      prev.selectedId === scopedSelectedId &&
      prev.openNoteId === scopedOpenNoteId &&
      prev.editingTextId === scopedEditingTextId &&
      prev.annotationsInteractive === annotationsInteractive &&
      prev.formsInteractive === formsInteractive
    ) {
      nextMap.set(i, prev)
    } else {
      allReused = false
      nextMap.set(i, {
        annotations: nextAnnotations,
        fields: nextFields,
        formValues: nextFormValues,
        selectedId: scopedSelectedId,
        openNoteId: scopedOpenNoteId,
        editingTextId: scopedEditingTextId,
        annotationsInteractive,
        formsInteractive,
      })
    }
  }

  if (allReused && prevOverlays instanceof Map) {
    return prevOverlays
  }
  return nextMap
}

export function createEditPageOverlayCache(): (
  input: EditPageOverlayInput,
) => ReadonlyMap<number, PageOverlayPayload> {
  let prevOverlays: ReadonlyMap<number, PageOverlayPayload> = EMPTY_PAGE_OVERLAYS
  return (input: EditPageOverlayInput): ReadonlyMap<number, PageOverlayPayload> => {
    const next = buildEditPageOverlays(prevOverlays, input)
    prevOverlays = next
    return next
  }
}

export function findUnreferencedImageAssetIds(
  activeAssetIds: Iterable<string>,
  presentAnnotations: readonly AnnotationItem[],
  past: readonly EditSnapshot[],
  future: readonly EditSnapshot[],
): string[] {
  const unreferenced = new Set<string>(activeAssetIds)
  if (unreferenced.size === 0) return []

  const scan = (items: readonly AnnotationItem[]): boolean => {
    for (const item of items) {
      if (item.type === 'image' && unreferenced.delete(item.assetId)) {
        if (unreferenced.size === 0) return true
      }
    }
    return false
  }

  if (!scan(presentAnnotations)) {
    let allFound = false
    for (let i = past.length - 1; i >= 0; i -= 1) {
      if (scan(past[i].annotations)) {
        allFound = true
        break
      }
    }
    if (!allFound) {
      for (const snap of future) {
        if (scan(snap.annotations)) break
      }
    }
  }

  return Array.from(unreferenced)
}

