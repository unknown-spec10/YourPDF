/**
 * Custom workflow recipes: built-in presets, browser-local persistence and URL-hash sharing.
 *
 * Passwords are never persisted or shared. They are stripped before a recipe is written to
 * localStorage or encoded into `#r=...`; the runner asks for them again in the builder.
 */

import { TARGET_KB_MAX, TARGET_KB_MIN } from '@/lib/limits'
import { parsePageSpec } from '@/lib/pageRanges'

export type WorkflowTool =
  | 'merge'
  | 'split_range'
  | 'organize'
  | 'compress'
  | 'rotate'
  | 'watermark'
  | 'page_numbers'
  | 'ocr'
  | 'flatten'
  | 'unlock'
  | 'protect'

export interface WorkflowStep {
  id: string
  tool: WorkflowTool
  options: Record<string, string | number | boolean>
}

export interface WorkflowRecipe {
  id: string
  name: string
  steps: WorkflowStep[]
  builtin?: boolean
}

export const MAX_WORKFLOW_STEPS = 5
export const WORKFLOW_STORAGE_KEY = 'yourpdf.workflows.v1'

export const TOOL_LABELS: Record<WorkflowTool, string> = {
  merge: 'Merge',
  split_range: 'Extract Pages',
  organize: 'Organize Pages',
  compress: 'Compress',
  rotate: 'Rotate',
  watermark: 'Watermark',
  page_numbers: 'Page Numbers',
  ocr: 'OCR',
  flatten: 'Flatten',
  unlock: 'Unlock',
  protect: 'Protect',
}

export const WATERMARK_COLOR_OPTIONS = [
  { value: 'gray', label: 'Gray' },
  { value: 'red', label: 'Red' },
  { value: 'green', label: 'Green' },
  { value: 'blue', label: 'Blue' },
  { value: 'black', label: 'Black' },
] as const

export const WATERMARK_POSITION_OPTIONS = [
  { value: 'top-left', label: 'Top Left' },
  { value: 'top-center', label: 'Top Center' },
  { value: 'top-right', label: 'Top Right' },
  { value: 'middle-left', label: 'Middle Left' },
  { value: 'center', label: 'Center' },
  { value: 'middle-right', label: 'Middle Right' },
  { value: 'bottom-left', label: 'Bottom Left' },
  { value: 'bottom-center', label: 'Bottom Center' },
  { value: 'bottom-right', label: 'Bottom Right' },
] as const

export const WATERMARK_LAYER_OPTIONS = [
  { value: 'over', label: 'Over content' },
  { value: 'below', label: 'Behind content' },
] as const

export const WATERMARK_ROTATION_MIN = 0
export const WATERMARK_ROTATION_MAX = 359
export const WATERMARK_FONT_SIZE_MIN = 12
export const WATERMARK_FONT_SIZE_MAX = 200

export const PAGE_NUMBER_POSITION_OPTIONS = [
  { value: 'bottom-left', label: 'Footer left' },
  { value: 'bottom-center', label: 'Footer center' },
  { value: 'bottom-right', label: 'Footer right' },
  { value: 'top-left', label: 'Header left' },
  { value: 'top-center', label: 'Header center' },
  { value: 'top-right', label: 'Header right' },
] as const

export const PAGE_NUMBER_MODE_OPTIONS = [
  { value: 'single', label: 'Single page' },
  { value: 'facing', label: 'Facing pages' },
] as const

export const PAGE_NUMBER_FORMAT_PRESETS = [
  { value: 'Page {n} of {total}', label: 'Page {n} of {total}' },
  { value: '{n} / {total}', label: '{n} / {total}' },
  { value: '{n}', label: '{n}' },
  { value: 'Page {n}', label: 'Page {n}' },
] as const

export const PAGE_NUMBER_FONT_OPTIONS = [
  { value: 'Helvetica', label: 'Helvetica' },
  { value: 'Helvetica-Bold', label: 'Helvetica Bold' },
  { value: 'Times-Roman', label: 'Times Roman' },
  { value: 'Times-Bold', label: 'Times Bold' },
  { value: 'Courier', label: 'Courier' },
  { value: 'Courier-Bold', label: 'Courier Bold' },
] as const

export const PAGE_NUMBER_COLOR_OPTIONS = [
  { value: 'gray', label: 'Gray' },
  { value: 'black', label: 'Black' },
  { value: 'dark-blue', label: 'Dark Blue' },
  { value: 'blue', label: 'Blue' },
  { value: 'red', label: 'Red' },
] as const

export const PAGE_NUMBER_FONT_SIZE_MIN = 6
export const PAGE_NUMBER_FONT_SIZE_MAX = 72
export const PAGE_NUMBER_MARGIN_MIN = 6
export const PAGE_NUMBER_MARGIN_MAX = 144
export const PAGE_NUMBER_START_MIN = 1
export const PAGE_NUMBER_START_MAX = 1_000_000
export const PAGE_NUMBER_SKIP_FIRST_MAX = 1_000_000
export const PAGE_NUMBER_FORMAT_MAX_LENGTH = 80

export const PROTECT_PERMISSION_OPTIONS = [
  { key: 'print', label: 'Allow printing', bits: 4 },
  { key: 'highResPrint', label: 'High-res printing', bits: 2048 },
  { key: 'copy', label: 'Copy text & images', bits: 16 | 512 },
  { key: 'modify', label: 'Edit document', bits: 8 },
  { key: 'comments', label: 'Add comments', bits: 32 },
  { key: 'fillForms', label: 'Fill forms', bits: 256 },
  { key: 'assemble', label: 'Assemble pages', bits: 1024 },
] as const

export const ALL_PROTECT_PERMISSIONS_FLAG = PROTECT_PERMISSION_OPTIONS.reduce(
  (mask, option) => mask | option.bits,
  0,
)

export function isValidPermissionsFlag(flag: number): boolean {
  if (!Number.isInteger(flag) || flag < 0) return false
  return (flag & ~ALL_PROTECT_PERMISSIONS_FLAG) === 0 || flag === 0xffffffff
}

export function permissionsFlagRestricts(flag: number): boolean {
  return (flag & ALL_PROTECT_PERMISSIONS_FLAG) !== ALL_PROTECT_PERMISSIONS_FLAG
}

const WATERMARK_COLORS = new Set<string>(WATERMARK_COLOR_OPTIONS.map((o) => o.value))
const WATERMARK_POSITIONS = new Set<string>(WATERMARK_POSITION_OPTIONS.map((o) => o.value))
const WATERMARK_LAYERS = new Set<string>(WATERMARK_LAYER_OPTIONS.map((o) => o.value))
const PAGE_NUMBER_POSITIONS = new Set<string>(PAGE_NUMBER_POSITION_OPTIONS.map((o) => o.value))
const PAGE_NUMBER_MODES = new Set<string>(PAGE_NUMBER_MODE_OPTIONS.map((o) => o.value))
const PAGE_NUMBER_FONTS = new Set<string>(PAGE_NUMBER_FONT_OPTIONS.map((o) => o.value))
const PAGE_NUMBER_COLORS = new Set<string>(PAGE_NUMBER_COLOR_OPTIONS.map((o) => o.value))
const OCR_MODES = new Set(['skip', 'force', 'redo'])
const OCR_CLEANUP_MODES = new Set(['ocr_clean', 'bw_print', 'color_clean'])
const OCR_ENHANCE_DPI_MIN = 150
const OCR_ENHANCE_DPI_MAX = 300

const TOOLS = new Set<WorkflowTool>(Object.keys(TOOL_LABELS) as WorkflowTool[])

export function makeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `wf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

function defaultOptions(tool: WorkflowTool): WorkflowStep['options'] {
  switch (tool) {
    case 'merge':
      return {}
    case 'split_range':
      return { pages: '1' }
    case 'organize':
      return { page_order: 'all' }
    case 'compress':
      return { level: 'medium' }
    case 'rotate':
      return { angle: 90 }
    case 'watermark':
      return {
        text: 'CONFIDENTIAL',
        color: 'gray',
        opacity: 0.3,
        rotation: 45,
        font_size: 48,
        pages: 'all',
      }
    case 'page_numbers':
      return { position: 'bottom-center' }
    case 'ocr':
      return { language: 'eng', preprocess: true }
    case 'flatten':
      return { flatten_forms: true, flatten_annotations: true }
    case 'unlock':
    case 'protect':
      return { password: '' }
  }
}

export function makeStep(tool: WorkflowTool): WorkflowStep {
  return { id: makeId(), tool, options: defaultOptions(tool) }
}

export type StepFieldErrors = Record<string, string>

export interface WorkflowValidationResult {
  workflowError: string | null
  stepErrors: Record<string, StepFieldErrors>
  firstError: string | null
}

export interface ValidateStepsOptions {
  /** Include runtime-only password checks (unlock/protect). Defaults to false so saved/shared recipes remain valid without secrets. */
  includePasswords?: boolean
}

function validateStepFields(
  step: WorkflowStep,
  includePasswords: boolean,
): StepFieldErrors {
  const errors: StepFieldErrors = {}

  if (!TOOLS.has(step.tool)) {
    errors._step = 'A workflow contains an unknown step.'
    return errors
  }

  if (step.tool === 'split_range') {
    const pages = String(step.options.pages ?? '').trim()
    if (!pages) {
      errors.pages = 'Extract Pages needs a page range (e.g. 1-3, 5).'
    } else if (pages.length > 200) {
      errors.pages = 'Extract Pages range must be 200 characters or fewer.'
    } else {
      const parsed = parsePageSpec(pages, null, { allowOpenStart: false })
      if (!parsed.valid && parsed.error) {
        errors.pages = parsed.error
      }
    }
  }

  if (step.tool === 'organize') {
    const pageOrder = String(step.options.page_order ?? '').trim()
    if (!pageOrder) {
      errors.page_order = 'Organize Pages needs a page order (e.g. 2, 1, 3-).'
    } else if (pageOrder.length > 500) {
      errors.page_order = 'Organize Pages page order must be 500 characters or fewer.'
    } else {
      const parsed = parsePageSpec(pageOrder, null, { allowOpenStart: false })
      if (!parsed.valid && parsed.error) {
        errors.page_order = parsed.error
      }
    }
  }

  if (step.tool === 'watermark') {
    if (!String(step.options.text ?? '').trim()) {
      errors.text = 'Watermark needs some text.'
    }
    if (step.options.color !== undefined) {
      const color = String(step.options.color).trim().toLowerCase()
      if (!color || !WATERMARK_COLORS.has(color)) {
        errors.color = 'Watermark color must be red, green, blue, gray, or black.'
      }
    }
    if (step.options.opacity !== undefined) {
      const raw = String(step.options.opacity).trim()
      const opacity = Number(step.options.opacity)
      if (!raw || !Number.isFinite(opacity) || opacity < 0 || opacity > 1) {
        errors.opacity = 'Watermark opacity must be between 0% and 100%.'
      }
    }
    if (step.options.rotation !== undefined) {
      const raw = String(step.options.rotation).trim()
      const rotation = Number(step.options.rotation)
      if (
        !raw ||
        !Number.isInteger(rotation) ||
        rotation < WATERMARK_ROTATION_MIN ||
        rotation > WATERMARK_ROTATION_MAX
      ) {
        errors.rotation = `Watermark rotation must be a whole number between ${WATERMARK_ROTATION_MIN} and ${WATERMARK_ROTATION_MAX}.`
      }
    }
    if (step.options.font_size !== undefined) {
      const raw = String(step.options.font_size).trim()
      const fontSize = Number(step.options.font_size)
      if (
        !raw ||
        !Number.isInteger(fontSize) ||
        fontSize < WATERMARK_FONT_SIZE_MIN ||
        fontSize > WATERMARK_FONT_SIZE_MAX
      ) {
        errors.font_size = `Watermark font size must be a whole number between ${WATERMARK_FONT_SIZE_MIN} and ${WATERMARK_FONT_SIZE_MAX}.`
      }
    }
    if (step.options.pages !== undefined) {
      const pages = String(step.options.pages).trim()
      if (!pages || pages.length > 200) {
        errors.pages = 'Watermark pages must be 1 to 200 characters.'
      } else {
        const parsed = parsePageSpec(pages, null, { allowOpenStart: true })
        if (!parsed.valid && parsed.error) {
          errors.pages = parsed.error
        }
      }
    }
    if (step.options.position !== undefined) {
      const position = String(step.options.position).trim()
      if (!WATERMARK_POSITIONS.has(position)) {
        errors.position = 'Watermark position is invalid.'
      }
    }
    if (step.options.tile !== undefined && typeof step.options.tile !== 'boolean') {
      errors.tile = 'Watermark tile must be true or false.'
    }
    if (step.options.layer !== undefined) {
      const layer = String(step.options.layer).trim().toLowerCase()
      if (!WATERMARK_LAYERS.has(layer)) {
        errors.layer = "Watermark layer must be 'over' or 'below'."
      }
    }
  }

  if (step.tool === 'page_numbers') {
    if (step.options.position !== undefined) {
      const position = String(step.options.position).trim()
      if (!PAGE_NUMBER_POSITIONS.has(position)) {
        errors.position = 'Page Numbers position is invalid.'
      }
    }
    if (step.options.page_mode !== undefined) {
      const mode = String(step.options.page_mode).trim().toLowerCase()
      if (!PAGE_NUMBER_MODES.has(mode)) {
        errors.page_mode = "Page Numbers page mode must be 'single' or 'facing'."
      }
    }
    if (step.options.pages !== undefined) {
      const pages = String(step.options.pages).trim()
      if (!pages || pages.length > 200) {
        errors.pages = 'Page Numbers pages must be 1 to 200 characters.'
      } else {
        const parsed = parsePageSpec(pages, null, { allowOpenStart: true })
        if (!parsed.valid && parsed.error) {
          errors.pages = parsed.error
        }
      }
    }
    if (step.options.skip_first !== undefined) {
      const raw = String(step.options.skip_first).trim()
      const skipFirst = Number(step.options.skip_first)
      if (
        !raw ||
        !Number.isInteger(skipFirst) ||
        skipFirst < 0 ||
        skipFirst > PAGE_NUMBER_SKIP_FIRST_MAX
      ) {
        errors.skip_first = `Page Numbers skip first must be a whole number between 0 and ${PAGE_NUMBER_SKIP_FIRST_MAX}.`
      }
    }
    if (step.options.start_number !== undefined) {
      const raw = String(step.options.start_number).trim()
      const startNumber = Number(step.options.start_number)
      if (
        !raw ||
        !Number.isInteger(startNumber) ||
        startNumber < PAGE_NUMBER_START_MIN ||
        startNumber > PAGE_NUMBER_START_MAX
      ) {
        errors.start_number = `Page Numbers start number must be between ${PAGE_NUMBER_START_MIN} and ${PAGE_NUMBER_START_MAX}.`
      }
    }
    if (step.options.format_template !== undefined) {
      const template = String(step.options.format_template)
      if (!template.trim() || template.length > PAGE_NUMBER_FORMAT_MAX_LENGTH) {
        errors.format_template = `Page Numbers format template must be 1 to ${PAGE_NUMBER_FORMAT_MAX_LENGTH} characters.`
      }
    }
    if (step.options.font_name !== undefined) {
      const fontName = String(step.options.font_name).trim()
      if (!PAGE_NUMBER_FONTS.has(fontName)) {
        errors.font_name = 'Page Numbers font is invalid.'
      }
    }
    if (step.options.font_size !== undefined) {
      const raw = String(step.options.font_size).trim()
      const fontSize = Number(step.options.font_size)
      if (
        !raw ||
        !Number.isInteger(fontSize) ||
        fontSize < PAGE_NUMBER_FONT_SIZE_MIN ||
        fontSize > PAGE_NUMBER_FONT_SIZE_MAX
      ) {
        errors.font_size = `Page Numbers font size must be between ${PAGE_NUMBER_FONT_SIZE_MIN} and ${PAGE_NUMBER_FONT_SIZE_MAX}.`
      }
    }
    if (step.options.color !== undefined) {
      const color = String(step.options.color).trim().toLowerCase()
      if (!PAGE_NUMBER_COLORS.has(color)) {
        errors.color = 'Page Numbers color is invalid.'
      }
    }
    if (step.options.margin !== undefined) {
      const raw = String(step.options.margin).trim()
      const margin = Number(step.options.margin)
      if (
        !raw ||
        !Number.isFinite(margin) ||
        margin < PAGE_NUMBER_MARGIN_MIN ||
        margin > PAGE_NUMBER_MARGIN_MAX
      ) {
        errors.margin = `Page Numbers margin must be between ${PAGE_NUMBER_MARGIN_MIN} and ${PAGE_NUMBER_MARGIN_MAX} points.`
      }
    }
  }

  if (step.tool === 'ocr') {
    const ocrMode =
      step.options.ocr_mode !== undefined ? String(step.options.ocr_mode).trim().toLowerCase() : 'skip'
    if (!OCR_MODES.has(ocrMode)) {
      errors.ocr_mode = "OCR mode must be 'skip', 'force', or 'redo'."
    }
    if (step.options.preprocess !== undefined && typeof step.options.preprocess !== 'boolean') {
      errors.preprocess = 'OCR preprocess must be true or false.'
    } else if (step.options.preprocess === true && ocrMode !== 'skip') {
      errors.preprocess =
        'OCR scan cleanup (preprocess) only supports Skip text mode. Disable scan cleanup or change OCR mode to Skip text.'
    }
    if (step.options.auto_rotate !== undefined && typeof step.options.auto_rotate !== 'boolean') {
      errors.auto_rotate = 'OCR auto_rotate must be true or false.'
    }
    if (step.options.mode !== undefined) {
      const cleanupMode = String(step.options.mode).trim().toLowerCase()
      if (!OCR_CLEANUP_MODES.has(cleanupMode)) {
        errors.mode = 'OCR cleanup mode must be ocr_clean, bw_print, or color_clean.'
      }
    }
    for (const boolKey of ['deskew', 'remove_shadows', 'only_scanned_pages'] as const) {
      if (step.options[boolKey] !== undefined && typeof step.options[boolKey] !== 'boolean') {
        errors[boolKey] = `OCR ${boolKey} must be true or false.`
      }
    }
    if (step.options.dpi !== undefined) {
      const raw = String(step.options.dpi).trim()
      const dpi = Number(step.options.dpi)
      if (
        !raw ||
        typeof step.options.dpi === 'boolean' ||
        !Number.isInteger(dpi) ||
        dpi < OCR_ENHANCE_DPI_MIN ||
        dpi > OCR_ENHANCE_DPI_MAX
      ) {
        errors.dpi = `OCR cleanup DPI must be a whole number between ${OCR_ENHANCE_DPI_MIN} and ${OCR_ENHANCE_DPI_MAX}.`
      }
    }
  }


  if (step.tool === 'flatten') {
    const flattenForms = step.options.flatten_forms ?? true
    const flattenAnnotations = step.options.flatten_annotations ?? true
    if (typeof flattenForms !== 'boolean') {
      errors.flatten_forms = 'Flatten flatten_forms must be true or false.'
    }
    if (typeof flattenAnnotations !== 'boolean') {
      errors.flatten_annotations = 'Flatten flatten_annotations must be true or false.'
    }
    if (flattenForms === false && flattenAnnotations === false) {
      errors.flatten_forms = 'Flatten needs Form fields or Annotations enabled.'
    }
  }

  if (step.tool === 'protect') {
    if (step.options.permissions_flag !== undefined) {
      const flag = Number(step.options.permissions_flag)
      if (typeof step.options.permissions_flag === 'boolean' || !isValidPermissionsFlag(flag)) {
        errors.permissions_flag = 'Protect permissions flag is invalid.'
      }
    }
    if (includePasswords) {
      const openPw = String(step.options.password ?? '')
      const ownerPw = String(step.options.owner_password ?? '')
      const hasOpen = Boolean(openPw.trim())
      const hasOwner = Boolean(ownerPw.trim())
      const hasRestrictions =
        step.options.permissions_flag !== undefined &&
        !errors.permissions_flag &&
        permissionsFlagRestricts(Number(step.options.permissions_flag))

      if (!hasOpen && !hasOwner) {
        errors.password = 'Protect needs a password.'
      }
      if (hasRestrictions && !hasOwner) {
        errors.owner_password = 'Protect needs a permissions password when restricting permissions.'
      } else if (hasOpen && hasOwner && openPw === ownerPw) {
        errors.owner_password = 'Open password and permissions password must be different.'
      }
    }
  }

  if (step.tool === 'unlock' && includePasswords) {
    if (!String(step.options.password ?? '').trim()) {
      errors.password = 'Unlock needs a password.'
    }
  }

  if (step.tool === 'compress' && step.options.target_kb !== undefined) {
    const raw = String(step.options.target_kb).trim()
    const target = Number(step.options.target_kb)
    if (
      !raw ||
      typeof step.options.target_kb === 'boolean' ||
      !Number.isInteger(target) ||
      target < TARGET_KB_MIN ||
      target > TARGET_KB_MAX
    ) {
      errors.target_kb = `Target size must be between ${TARGET_KB_MIN} and ${TARGET_KB_MAX} KB.`
    }
  }

  return errors
}

export function validateStepsDetailed(
  steps: WorkflowStep[],
  options?: ValidateStepsOptions,
): WorkflowValidationResult {
  const includePasswords = options?.includePasswords ?? false
  const stepErrors: Record<string, StepFieldErrors> = {}
  let workflowError: string | null = null

  if (steps.length === 0) {
    workflowError = 'Add at least one workflow step.'
  } else if (steps.length > MAX_WORKFLOW_STEPS) {
    workflowError = `A workflow may contain at most ${MAX_WORKFLOW_STEPS} steps.`
  } else {
    const mergeIndex = steps.findIndex((step) => step.tool === 'merge')
    if (mergeIndex > 0) {
      workflowError = 'Merge can only be the first workflow step.'
    } else {
      const protectIndex = steps.findIndex((step) => step.tool === 'protect')
      if (protectIndex !== -1 && protectIndex !== steps.length - 1) {
        workflowError = 'Protect PDF must be the final workflow step.'
      }
    }
  }

  let firstStepError: string | null = null
  for (const step of steps) {
    const fieldErrors = validateStepFields(step, includePasswords)
    const keys = Object.keys(fieldErrors)
    if (keys.length > 0) {
      stepErrors[step.id] = fieldErrors
      if (firstStepError === null) {
        firstStepError = fieldErrors[keys[0]]
      }
    }
  }

  return {
    workflowError,
    stepErrors,
    firstError: workflowError ?? firstStepError,
  }
}

export function validateSteps(steps: WorkflowStep[]): string | null {
  return validateStepsDetailed(steps).firstError
}

/** Deep clone, optionally assigning fresh step IDs for a new recipe. */
export function cloneRecipe(recipe: WorkflowRecipe, freshIds = true): WorkflowRecipe {
  return {
    ...recipe,
    id: freshIds && !recipe.builtin ? makeId() : recipe.id,
    builtin: recipe.builtin,
    steps: recipe.steps.map((step) => ({
      ...step,
      id: freshIds ? makeId() : step.id,
      options: { ...step.options },
    })),
  }
}

export function stripSecrets(steps: WorkflowStep[]): WorkflowStep[] {
  return steps.map((step) => {
    const options = { ...step.options }
    for (const key of Object.keys(options)) {
      if (key.toLowerCase().includes('password')) delete options[key]
    }
    return { ...step, options }
  })
}

/**
 * Every workflow chain runs in the backend heavy lane (1 active slot, 2 queued, 60s queue
 * timeout), so client batch concurrency is 1 for all chains: a second concurrent request only
 * queues server-side and can 503 on queue timeout under load, buying nothing.
 */
export function workflowBatchConcurrency(_steps: WorkflowStep[]): number {
  void _steps
  return 1
}

/**
 * Reorder a workflow step from `fromIndex` to `toIndex`, rejecting moves that
 * place Merge after step 1 or Protect before the final step.
 */
export function reorderSteps(
  steps: WorkflowStep[],
  fromIndex: number,
  toIndex: number,
): { steps: WorkflowStep[]; error: null } | { steps: null; error: string } {
  if (
    !Number.isInteger(fromIndex) ||
    !Number.isInteger(toIndex) ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= steps.length ||
    toIndex >= steps.length
  ) {
    return { steps, error: null }
  }
  if (fromIndex === toIndex) return { steps, error: null }
  const next = [...steps]
  const [moved] = next.splice(fromIndex, 1)
  next.splice(toIndex, 0, moved)

  const mergeIndex = next.findIndex((step) => step.tool === 'merge')
  if (mergeIndex > 0) {
    return { steps: null, error: 'Merge can only be the first workflow step.' }
  }
  const protectIndex = next.findIndex((step) => step.tool === 'protect')
  if (protectIndex !== -1 && protectIndex !== next.length - 1) {
    return { steps: null, error: 'Protect PDF must be the final workflow step.' }
  }
  return { steps: next, error: null }
}

const NUMERIC_OPTION_KEYS: Partial<Record<WorkflowTool, readonly string[]>> = {
  compress: ['target_kb'],
  watermark: ['opacity', 'rotation', 'font_size'],
  page_numbers: ['skip_first', 'start_number', 'font_size', 'margin'],
  ocr: ['dpi'],
  protect: ['permissions_flag'],
}

/** Serialize a workflow recipe to portable JSON with all password fields stripped. */
export function serializeRecipeJson(recipe: WorkflowRecipe): string {
  const payload = {
    version: 1,
    name: recipe.name.trim() || 'Custom workflow',
    // Numeric inputs may be edited as raw strings; export them as numbers (when parseable)
    // so the file matches the schema the run path sends. Unparseable values pass through for
    // import validation to reject with a clear error.
    steps: stripSecrets(recipe.steps).map((step) => {
      const numericKeys = NUMERIC_OPTION_KEYS[step.tool]
      if (!numericKeys) return { tool: step.tool, options: step.options }
      const options = { ...step.options }
      for (const key of numericKeys) {
        if (key in options && typeof options[key] !== 'boolean') {
          const raw = String(options[key]).trim()
          const value = Number(raw)
          if (raw !== '' && Number.isFinite(value)) options[key] = value
        }
      }
      return { tool: step.tool, options }
    }),
  }
  return JSON.stringify(payload, null, 2)
}

/** Parse and validate an imported JSON workflow recipe, stripping any password fields. */
export function parseRecipeJson(
  raw: string,
): { recipe: WorkflowRecipe; error: null } | { recipe: null; error: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      recipe: null,
      error: 'Invalid JSON file. Choose a valid YourPDF workflow recipe.',
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      recipe: null,
      error: 'Invalid workflow JSON: expected a recipe object with a steps array.',
    }
  }
  const value = parsed as { name?: unknown; steps?: unknown }
  if (!Array.isArray(value.steps)) {
    return {
      recipe: null,
      error: 'Invalid workflow JSON: missing a steps array.',
    }
  }
  if (value.name !== undefined && typeof value.name !== 'string') {
    return {
      recipe: null,
      error: 'Invalid workflow JSON: name must be a string.',
    }
  }

  const steps: WorkflowStep[] = []
  for (let index = 0; index < value.steps.length; index += 1) {
    const rawStep = value.steps[index]
    if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) {
      return {
        recipe: null,
        error: `Invalid workflow JSON: step ${index + 1} must be an object.`,
      }
    }
    const step = rawStep as { tool?: unknown; options?: unknown }
    if (typeof step.tool !== 'string' || !TOOLS.has(step.tool as WorkflowTool)) {
      return {
        recipe: null,
        error: `Invalid workflow JSON: step ${index + 1} has an unknown tool.`,
      }
    }
    if (
      step.options !== undefined &&
      (typeof step.options !== 'object' || step.options === null || Array.isArray(step.options))
    ) {
      return {
        recipe: null,
        error: `Invalid workflow JSON: step ${index + 1} options must be an object.`,
      }
    }
    const rawOptions = (step.options ?? {}) as Record<string, unknown>
    const options: Record<string, string | number | boolean> = {}
    for (const [key, val] of Object.entries(rawOptions)) {
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        options[key] = val
      }
    }
    steps.push({
      id: makeId(),
      tool: step.tool as WorkflowTool,
      options,
    })
  }

  const safeSteps = stripSecrets(steps)
  const validationError = validateSteps(safeSteps)
  if (validationError) {
    return { recipe: null, error: validationError }
  }

  return {
    recipe: {
      id: makeId(),
      name: (typeof value.name === 'string' ? value.name.trim() : '') || 'Imported workflow',
      steps: safeSteps,
      builtin: false,
    },
    error: null,
  }
}

function base64UrlEncode(value: string): string {
  const bytes = new TextEncoder().encode(value)
  let binary = ''
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte)
  })
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlDecode(value: string): string {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(
    value.length + ((4 - (value.length % 4)) % 4),
    '=',
  )
  const binary = atob(padded)
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  return new TextDecoder().decode(bytes)
}

/** Encode a recipe without password options, ready for `#r=...`. */
export function encodeWorkflowHash(recipe: WorkflowRecipe): string {
  const payload = {
    id: recipe.id,
    name: recipe.name,
    steps: stripSecrets(recipe.steps).map(({ tool, options }) => ({ tool, options })),
  }
  return base64UrlEncode(JSON.stringify(payload))
}

export function decodeWorkflowHashResult(
  value: string,
): { recipe: WorkflowRecipe; error: null } | { recipe: null; error: string | null } {
  const match = value.match(/#?r=([^&]+)/)
  if (!match) return { recipe: null, error: null }
  try {
    const parsed = JSON.parse(base64UrlDecode(match[1])) as {
      id?: unknown
      name?: unknown
      steps?: unknown
    }
    if (!Array.isArray(parsed.steps) || typeof parsed.name !== 'string') {
      return { recipe: null, error: 'Invalid shared workflow link.' }
    }
    const steps: WorkflowStep[] = parsed.steps.map((raw) => {
      const step = raw as { tool?: unknown; options?: unknown }
      if (typeof step.tool !== 'string' || !TOOLS.has(step.tool as WorkflowTool)) {
        throw new Error('unknown tool')
      }
      const options =
        step.options && typeof step.options === 'object'
          ? { ...(step.options as Record<string, string | number | boolean>) }
          : {}
      for (const key of Object.keys(options)) {
        if (key.toLowerCase().includes('password')) delete options[key]
      }
      return {
        id: makeId(),
        tool: step.tool as WorkflowTool,
        options,
      }
    })
    const recipe: WorkflowRecipe = {
      id: typeof parsed.id === 'string' ? parsed.id : makeId(),
      name: parsed.name.trim() || 'Shared workflow',
      steps,
      builtin: false,
    }
    const validationError = validateSteps(recipe.steps)
    if (validationError) {
      return { recipe: null, error: validationError }
    }
    return { recipe, error: null }
  } catch {
    return { recipe: null, error: 'Invalid shared workflow link.' }
  }
}

export function decodeWorkflowHash(value: string): WorkflowRecipe | null {
  return decodeWorkflowHashResult(value).recipe
}

export function workflowShareUrl(recipe: WorkflowRecipe, origin?: string): string {
  const base =
    origin ??
    (typeof window !== 'undefined'
      ? `${window.location.origin}${window.location.pathname}`
      : '')
  return `${base}#r=${encodeWorkflowHash(recipe)}`
}

function shapeRecipe(raw: unknown): WorkflowRecipe | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as { id?: unknown; name?: unknown; steps?: unknown }
  if (typeof value.name !== 'string' || !Array.isArray(value.steps)) return null
  const steps: WorkflowStep[] = []
  for (const rawStep of value.steps) {
    if (!rawStep || typeof rawStep !== 'object') return null
    const step = rawStep as { id?: unknown; tool?: unknown; options?: unknown }
    if (typeof step.tool !== 'string' || !TOOLS.has(step.tool as WorkflowTool)) return null
    steps.push({
      id: typeof step.id === 'string' ? step.id : makeId(),
      tool: step.tool as WorkflowTool,
      options:
        step.options && typeof step.options === 'object'
          ? { ...(step.options as Record<string, string | number | boolean>) }
          : {},
    })
  }
  if (validateSteps(steps)) return null
  return {
    id: typeof value.id === 'string' ? value.id : makeId(),
    name: value.name.trim() || 'Untitled workflow',
    steps: stripSecrets(steps),
    builtin: false,
  }
}

export function loadCustomRecipes(): WorkflowRecipe[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(WORKFLOW_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .map(shapeRecipe)
      .filter((recipe): recipe is WorkflowRecipe => recipe !== null)
  } catch {
    return []
  }
}

export function persistCustomRecipes(recipes: WorkflowRecipe[]): boolean {
  if (typeof window === 'undefined') return false
  try {
    window.localStorage.setItem(
      WORKFLOW_STORAGE_KEY,
      JSON.stringify(
        recipes.map((recipe) => ({
          ...recipe,
          builtin: false,
          steps: stripSecrets(recipe.steps),
        })),
      ),
    )
    return true
  } catch {
    return false
  }
}

export const BUILTIN_RECIPES: WorkflowRecipe[] = [
  {
    id: 'builtin-merge-compress-numbers',
    name: 'Merge, Compress & Number',
    builtin: true,
    steps: [
      { id: 'b1-merge', tool: 'merge', options: {} },
      { id: 'b1-compress', tool: 'compress', options: { level: 'medium' } },
      {
        id: 'b1-numbers',
        tool: 'page_numbers',
        options: { position: 'bottom-center' },
      },
    ],
  },
  {
    id: 'builtin-ocr-compress',
    name: 'OCR English & Compress',
    builtin: true,
    steps: [
      { id: 'b2-ocr', tool: 'ocr', options: { language: 'eng', preprocess: true } },
      { id: 'b2-compress', tool: 'compress', options: { level: 'medium' } },
    ],
  },
  {
    id: 'builtin-compress-protect',
    name: 'Compress & Protect',
    builtin: true,
    steps: [
      { id: 'b3-compress', tool: 'compress', options: { level: 'medium' } },
      { id: 'b3-protect', tool: 'protect', options: { password: '' } },
    ],
  },
]
