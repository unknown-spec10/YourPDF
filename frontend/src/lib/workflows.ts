/**
 * Custom workflow recipes: built-in presets, browser-local persistence and URL-hash sharing.
 *
 * Passwords are never persisted or shared. They are stripped before a recipe is written to
 * localStorage or encoded into `#r=...`; the runner asks for them again in the builder.
 */

import { TARGET_KB_MAX, TARGET_KB_MIN } from '@/lib/limits'
import {
  INVALID_PDF_NAME_RE,
  MAX_CUSTOM_METADATA_ENTRIES,
  MAX_CUSTOM_METADATA_KEY_LENGTH,
  MAX_CUSTOM_METADATA_VALUE_LENGTH,
  METADATA_MODE_OPTIONS,
  METADATA_RESERVED_INFO_KEYS,
  METADATA_STANDARD_FIELDS,
} from '@/lib/metadata'
import {
  NUP_BORDER_COLOR_OPTIONS,
  NUP_MAX_MARGIN_PT,
  NUP_MAX_SPACING_PT,
  NUP_ORDER_OPTIONS,
  NUP_ORIENTATION_OPTIONS,
  NUP_PAGES_PER_SHEET_OPTIONS,
  NUP_PAPER_SIZE_OPTIONS,
  resolveNupSheetGeometry,
  type NupOrientation,
  type NupPagesPerSheet,
  type NupPaperSize,
} from '@/lib/nupLayout'
import {
  PAGE_NUMBER_BATES_AFFIX_MAX_LENGTH,
  PAGE_NUMBER_BATES_DIGITS_MAX,
  PAGE_NUMBER_BATES_DIGITS_MIN,
  PAGE_NUMBER_COLOR_OPTIONS,
  PAGE_NUMBER_DATE_FORMAT_OPTIONS,
  PAGE_NUMBER_FONT_OPTIONS,
  PAGE_NUMBER_FONT_SIZE_MAX,
  PAGE_NUMBER_FONT_SIZE_MIN,
  PAGE_NUMBER_FORMAT_MAX_LENGTH,
  PAGE_NUMBER_MARGIN_MAX,
  PAGE_NUMBER_MARGIN_MIN,
  PAGE_NUMBER_MODE_OPTIONS,
  PAGE_NUMBER_POSITION_OPTIONS,
  PAGE_NUMBER_SKIP_FIRST_MAX,
  PAGE_NUMBER_SLOT_TEMPLATE_MAX_LENGTH,
  PAGE_NUMBER_START_MAX,
  PAGE_NUMBER_START_MIN,
} from '@/lib/pageNumbers'
import { parsePageSpec } from '@/lib/pageRanges'
import {
  isValidProtectPermissionsFlag,
  protectPermissionsFlagRestricts,
} from '@/lib/protect'
import {
  RESIZE_MAX_CUSTOM_PT,
  RESIZE_MAX_MARGIN_PT,
  RESIZE_MIN_CUSTOM_PT,
  RESIZE_ORIENTATION_OPTIONS,
  RESIZE_PAPER_DIMENSIONS_PT,
  RESIZE_PAPER_PRESETS,
  RESIZE_SCALE_MODE_OPTIONS,
  RESIZE_UNIT_OPTIONS,
  toPoints,
  type ResizePresetPaperSize,
  type ResizeUnit,
} from '@/lib/resizeLayout'
import {
  PDF_WATERMARK_COLOR_OPTIONS,
  POSITION_OPTIONS,
  WATERMARK_FONT_OPTIONS,
  WATERMARK_FONT_SIZE_MAX,
  WATERMARK_FONT_SIZE_MIN,
  WATERMARK_IMAGE_SCALE_MAX,
  WATERMARK_IMAGE_SCALE_MIN,
  WATERMARK_LAYER_OPTIONS,
  WATERMARK_ROTATION_MAX,
  WATERMARK_ROTATION_MIN,
} from '@/lib/watermark'
import { normalizeHexColor } from '@/lib/watermarkTypography'

export type WorkflowTool =
  | 'merge'
  | 'split_range'
  | 'organize'
  | 'compress'
  | 'rotate'
  | 'crop'
  | 'nup'
  | 'resize'
  | 'watermark'
  | 'page_numbers'
  | 'ocr'
  | 'flatten'
  | 'metadata'
  | 'repair'
  | 'unlock'
  | 'protect'

export type WorkflowOptionValue =
  | string
  | number
  | boolean
  | Record<string, string | number | boolean>

export interface WorkflowStep {
  id: string
  tool: WorkflowTool
  options: Record<string, WorkflowOptionValue>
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
  crop: 'Crop',
  nup: 'Multiple Pages per Sheet',
  resize: 'Resize Pages',
  watermark: 'Watermark',
  page_numbers: 'Page Numbers',
  ocr: 'OCR',
  flatten: 'Flatten',
  metadata: 'Metadata',
  repair: 'Repair',
  unlock: 'Unlock',
  protect: 'Protect',
}

export const REPAIR_MODE_OPTIONS = [
  { value: 'auto', label: 'Auto (fast + deep fallback)' },
  { value: 'deep', label: 'Deep rebuild' },
] as const

const WATERMARK_COLORS = new Set<string>(PDF_WATERMARK_COLOR_OPTIONS.map((o) => o.value))
const WATERMARK_FONTS = new Set<string>(WATERMARK_FONT_OPTIONS.map((o) => o.value))
const WATERMARK_POSITIONS = new Set<string>(POSITION_OPTIONS.map((o) => o.value))
const WATERMARK_LAYERS = new Set<string>(WATERMARK_LAYER_OPTIONS.map((o) => o.value))
const REPAIR_MODES = new Set<string>(REPAIR_MODE_OPTIONS.map((o) => o.value))
const METADATA_MODES = new Set<string>(METADATA_MODE_OPTIONS.map((o) => o.value))
const METADATA_STANDARD_FIELD_SET = new Set<string>(METADATA_STANDARD_FIELDS.map((f) => f.key))
const ASCII_DIGITS_RE = /^[0-9]+$/
const ROTATE_SCALAR_ANGLES = new Set([90, 180, 270])
const PAGE_NUMBER_POSITIONS = new Set<string>(PAGE_NUMBER_POSITION_OPTIONS.map((o) => o.value))
const PAGE_NUMBER_MODES = new Set<string>(PAGE_NUMBER_MODE_OPTIONS.map((o) => o.value))
const PAGE_NUMBER_FONTS = new Set<string>(PAGE_NUMBER_FONT_OPTIONS.map((o) => o.value))
const PAGE_NUMBER_COLORS = new Set<string>(PAGE_NUMBER_COLOR_OPTIONS.map((o) => o.value))
const PAGE_NUMBER_DATE_FORMATS = new Set<string>([
  ...PAGE_NUMBER_DATE_FORMAT_OPTIONS.map((o) => o.value),
  '%Y-%m-%d',
  '%m/%d/%Y',
  '%d/%m/%Y',
  '%b %d, %Y',
  '%B %d, %Y',
])
const OCR_MODES = new Set(['skip', 'force', 'redo'])
const OCR_CLEANUP_MODES = new Set(['ocr_clean', 'bw_print', 'color_clean'])
const OCR_ENHANCE_DPI_MIN = 150
const OCR_ENHANCE_DPI_MAX = 300
const NUP_PAGES_SET = new Set<number>(NUP_PAGES_PER_SHEET_OPTIONS)
const NUP_PAPERS = new Set<string>(NUP_PAPER_SIZE_OPTIONS.map((o) => o.value))
const NUP_ORIENTATIONS = new Set<string>(NUP_ORIENTATION_OPTIONS.map((o) => o.value))
const NUP_ORDERS = new Set<string>(NUP_ORDER_OPTIONS.map((o) => o.value))
const NUP_BORDER_COLORS = new Set<string>(NUP_BORDER_COLOR_OPTIONS.map((o) => o.value))
const RESIZE_PAPERS = new Set<string>(RESIZE_PAPER_PRESETS.map((o) => o.value))
const RESIZE_UNITS = new Set<string>(RESIZE_UNIT_OPTIONS.map((o) => o.value))
const RESIZE_ORIENTATIONS = new Set<string>(RESIZE_ORIENTATION_OPTIONS.map((o) => o.value))
const RESIZE_SCALE_MODES = new Set<string>(RESIZE_SCALE_MODE_OPTIONS.map((o) => o.value))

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
    case 'crop':
      return { x0: 0.05, y0: 0.05, x1: 0.95, y1: 0.95, pages: 'all' }
    case 'nup':
      return {
        pages_per_sheet: 4,
        paper_size: 'a4',
        orientation: 'auto',
        order: 'ltr',
        margin: 18,
        spacing: 12,
        border: false,
        border_color: 'gray',
        pages: 'all',
      }
    case 'resize':
      return {
        paper_size: 'a4',
        unit: 'mm',
        orientation: 'auto',
        scale_mode: 'fit',
        margin: 0,
        pages: 'all',
      }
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
    case 'metadata':
      return { mode: 'scrub' }
    case 'repair':
      return { mode: 'auto' }
    case 'unlock':
    case 'protect':
      return { password: '' }
  }
}

export function isImageWatermarkStep(step: WorkflowStep): boolean {
  return (
    step.tool === 'watermark' &&
    (step.options.watermark_mode === 'image' ||
      (typeof step.options.asset_key === 'string' && step.options.asset_key.trim().length > 0))
  )
}

export function hasImageWatermarkStep(steps: WorkflowStep[]): boolean {
  return steps.some(isImageWatermarkStep)
}

export function isPlainRecord(
  value: unknown,
): value is Record<string, string | number | boolean> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
  /** Runtime-attached watermark image files keyed by step.id. When provided, image-mode watermark steps require an attached file. */
  stepAssets?: Record<string, File | undefined>
}

function validateStepFields(
  step: WorkflowStep,
  includePasswords: boolean,
  stepAssets?: Record<string, File | undefined>,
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
    const isImageMode = isImageWatermarkStep(step)
    if (isImageMode) {
      if (stepAssets !== undefined && !stepAssets[step.id]) {
        errors.image = 'Attach a PNG, JPG, or WEBP watermark image before running.'
      }
      if (step.options.image_scale !== undefined) {
        const raw = String(step.options.image_scale).trim()
        const scale = Number(step.options.image_scale)
        if (
          !raw ||
          typeof step.options.image_scale === 'boolean' ||
          !Number.isFinite(scale) ||
          scale < WATERMARK_IMAGE_SCALE_MIN ||
          scale > WATERMARK_IMAGE_SCALE_MAX
        ) {
          errors.image_scale = 'Watermark scale must be between 5% and 100%.'
        }
      }
    } else {
      if (!String(step.options.text ?? '').trim()) {
        errors.text = 'Watermark needs some text.'
      }
      if (step.options.color !== undefined) {
        const rawColor = String(step.options.color).trim()
        const lower = rawColor.toLowerCase()
        if (!rawColor || (!WATERMARK_COLORS.has(lower) && normalizeHexColor(rawColor) === null)) {
          errors.color = 'Watermark color must be a preset or #RGB/#RRGGBB hex.'
        }
      }
      if (step.options.font_name !== undefined) {
        const fontName = String(step.options.font_name).trim()
        if (!WATERMARK_FONTS.has(fontName)) {
          errors.font_name = 'Watermark font is invalid.'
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
    if (step.options.slots !== undefined && step.options.slots !== null) {
      const slots = step.options.slots
      if (typeof slots !== 'object' || Array.isArray(slots)) {
        errors.slots = 'Page Numbers header/footer zones must be an object mapping positions to templates.'
      } else {
        let hasText = false
        let invalidMessage: string | null = null
        for (const [key, value] of Object.entries(slots as Record<string, unknown>)) {
          if (!PAGE_NUMBER_POSITIONS.has(key)) {
            invalidMessage = `Page Numbers zone "${key}" is invalid.`
            break
          }
          if (value !== null && typeof value !== 'string') {
            invalidMessage = `Page Numbers zone "${key}" template must be a string.`
            break
          }
          if (typeof value === 'string') {
            if (value.length > PAGE_NUMBER_SLOT_TEMPLATE_MAX_LENGTH) {
              invalidMessage = `Page Numbers zone "${key}" template must be ${PAGE_NUMBER_SLOT_TEMPLATE_MAX_LENGTH} characters or fewer.`
              break
            }
            if (value.trim()) hasText = true
          }
        }
        if (invalidMessage) {
          errors.slots = invalidMessage
        } else if (!hasText) {
          errors.slots = 'At least one header or footer zone must contain text.'
        }
      }
    }
    if (step.options.bates_prefix !== undefined) {
      if (
        typeof step.options.bates_prefix !== 'string' ||
        step.options.bates_prefix.length > PAGE_NUMBER_BATES_AFFIX_MAX_LENGTH
      ) {
        errors.bates_prefix = `Page Numbers Bates prefix must be ${PAGE_NUMBER_BATES_AFFIX_MAX_LENGTH} characters or fewer.`
      }
    }
    if (step.options.bates_suffix !== undefined) {
      if (
        typeof step.options.bates_suffix !== 'string' ||
        step.options.bates_suffix.length > PAGE_NUMBER_BATES_AFFIX_MAX_LENGTH
      ) {
        errors.bates_suffix = `Page Numbers Bates suffix must be ${PAGE_NUMBER_BATES_AFFIX_MAX_LENGTH} characters or fewer.`
      }
    }
    if (step.options.bates_digits !== undefined) {
      const raw = String(step.options.bates_digits).trim()
      const digits = Number(step.options.bates_digits)
      if (
        !raw ||
        !Number.isInteger(digits) ||
        digits < PAGE_NUMBER_BATES_DIGITS_MIN ||
        digits > PAGE_NUMBER_BATES_DIGITS_MAX
      ) {
        errors.bates_digits = `Page Numbers Bates digits must be a whole number between ${PAGE_NUMBER_BATES_DIGITS_MIN} and ${PAGE_NUMBER_BATES_DIGITS_MAX}.`
      }
    }
    if (step.options.date_format !== undefined) {
      const dateFormat = String(step.options.date_format).trim()
      if (!dateFormat || dateFormat.length > 30 || !PAGE_NUMBER_DATE_FORMATS.has(dateFormat)) {
        errors.date_format = 'Page Numbers date format is invalid.'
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
      if (typeof step.options.permissions_flag === 'boolean' || !isValidProtectPermissionsFlag(flag)) {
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
        protectPermissionsFlagRestricts(Number(step.options.permissions_flag))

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

  if (step.tool === 'compress') {
    if (step.options.target_kb !== undefined) {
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
    if (step.options.grayscale !== undefined && typeof step.options.grayscale !== 'boolean') {
      errors.grayscale = 'Compress grayscale must be true or false.'
    }
    if (step.options.linearize !== undefined && typeof step.options.linearize !== 'boolean') {
      errors.linearize = 'Compress linearize must be true or false.'
    }
  }

  if (step.tool === 'rotate') {
    const rawAngle = step.options.angle
    const hasAngle = rawAngle !== undefined && String(rawAngle).trim() !== ''
    if (hasAngle) {
      const angle = Number(rawAngle)
      if (typeof rawAngle === 'boolean' || !Number.isInteger(angle) || !ROTATE_SCALAR_ANGLES.has(angle)) {
        errors.angle = 'Rotate angle must be 90, 180, or 270.'
      }
    }
    const rawOverrides = step.options.page_rotations
    let hasOverrides = false
    if (rawOverrides !== undefined) {
      if (!isPlainRecord(rawOverrides)) {
        errors.page_rotations = 'Per-page rotations must map page numbers to angles.'
      } else {
        const entries = Object.entries(rawOverrides)
        if (entries.length > 0) {
          hasOverrides = true
          for (const [pageKey, angleVal] of entries) {
            if (!ASCII_DIGITS_RE.test(pageKey) || Number(pageKey) < 1) {
              errors.page_rotations = `Invalid page number "${pageKey}" in per-page rotations.`
              break
            }
            const angleNum = Number(angleVal)
            if (
              String(angleVal).trim() === '' ||
              !Number.isFinite(angleNum) ||
              angleNum <= -360 ||
              angleNum >= 360 ||
              angleNum === 0
            ) {
              errors.page_rotations = `Rotation for page ${pageKey} must be a non-zero angle between -359° and 359°.`
              break
            }
          }
        }
      }
    }
    if (!hasAngle && !hasOverrides && !errors.page_rotations) {
      errors.angle = 'Rotate needs a default angle or at least one per-page override.'
    }
  }

  if (step.tool === 'crop') {
    const coords = {
      x0: Number(step.options.x0),
      y0: Number(step.options.y0),
      x1: Number(step.options.x1),
      y1: Number(step.options.y1),
    }
    for (const [key, val] of Object.entries(coords)) {
      const raw = step.options[key]
      if (
        raw === undefined ||
        String(raw).trim() === '' ||
        typeof raw === 'boolean' ||
        !Number.isFinite(val) ||
        val < 0 ||
        val > 1
      ) {
        errors[key] = 'Crop margins must be between 0% and 100%.'
      }
    }
    if (!errors.x0 && !errors.x1 && coords.x0 >= coords.x1) {
      errors.x1 = 'Left and right margins must total less than 100%.'
    }
    if (!errors.y0 && !errors.y1 && coords.y0 >= coords.y1) {
      errors.y1 = 'Top and bottom margins must total less than 100%.'
    }
    if (step.options.pages !== undefined) {
      const pages = String(step.options.pages).trim()
      if (!pages || pages.length > 200) {
        errors.pages = 'Crop pages must be 1 to 200 characters.'
      } else {
        const parsed = parsePageSpec(pages, null, { allowOpenStart: true })
        if (!parsed.valid && parsed.error) {
          errors.pages = parsed.error
        }
      }
    }
  }

  if (step.tool === 'metadata') {
    const mode = String(step.options.mode ?? 'edit').trim().toLowerCase()
    if (!METADATA_MODES.has(mode)) {
      errors.mode = "Metadata mode must be 'edit' or 'scrub'."
    }
    if (step.options.clear_xmp !== undefined && typeof step.options.clear_xmp !== 'boolean') {
      errors.clear_xmp = 'Metadata clear_xmp must be true or false.'
    }
    if (mode === 'edit') {
      if (step.options.standard_fields !== undefined) {
        if (!isPlainRecord(step.options.standard_fields)) {
          errors.standard_fields = 'Metadata standard fields must be an object.'
        } else {
          for (const [k, v] of Object.entries(step.options.standard_fields)) {
            if (!METADATA_STANDARD_FIELD_SET.has(k)) {
              errors.standard_fields = `Unknown standard metadata field "${k}".`
              break
            }
            if (typeof v !== 'string' || v.length > 2000) {
              errors.standard_fields = `Metadata field "${k}" must be 2000 characters or fewer.`
              break
            }
          }
        }
      }
      if (step.options.custom_fields !== undefined) {
        if (!isPlainRecord(step.options.custom_fields)) {
          errors.custom_fields = 'Metadata custom fields must be an object.'
        } else {
          const entries = Object.entries(step.options.custom_fields)
          if (entries.length > MAX_CUSTOM_METADATA_ENTRIES) {
            errors.custom_fields = `At most ${MAX_CUSTOM_METADATA_ENTRIES} custom metadata fields are allowed.`
          } else {
            for (const [rawKey, rawVal] of entries) {
              const k = rawKey.trim()
              if (!k) {
                errors.custom_fields = 'Custom metadata keys cannot be empty.'
                break
              }
              if (k.length > MAX_CUSTOM_METADATA_KEY_LENGTH) {
                errors.custom_fields = `Custom key "${k}" must be ${MAX_CUSTOM_METADATA_KEY_LENGTH} characters or fewer.`
                break
              }
              if (INVALID_PDF_NAME_RE.test(k)) {
                errors.custom_fields = `Custom key "${k}" can only use standard letters, numbers, and basic symbols without spaces.`
                break
              }
              if (METADATA_RESERVED_INFO_KEYS.has(k.toLowerCase())) {
                errors.custom_fields = `Custom key "${k}" conflicts with a standard document property.`
                break
              }
              if (typeof rawVal !== 'string' || rawVal.length > MAX_CUSTOM_METADATA_VALUE_LENGTH) {
                errors.custom_fields = `Custom value for "${k}" must be ${MAX_CUSTOM_METADATA_VALUE_LENGTH} characters or fewer.`
                break
              }
            }
          }
        }
      }
    }
  }

  if (step.tool === 'repair') {
    const mode = String(step.options.mode ?? 'auto').trim().toLowerCase()
    if (!REPAIR_MODES.has(mode)) {
      errors.mode = "Repair mode must be 'auto' or 'deep'."
    }
  }

  if (step.tool === 'nup') {
    if (step.options.pages_per_sheet !== undefined) {
      const raw = String(step.options.pages_per_sheet).trim()
      const count = Number(step.options.pages_per_sheet)
      if (!raw || typeof step.options.pages_per_sheet === 'boolean' || !NUP_PAGES_SET.has(count)) {
        errors.pages_per_sheet = 'Pages per sheet must be 2, 4, 6, 9, or 16.'
      }
    }
    if (step.options.paper_size !== undefined) {
      const paper = String(step.options.paper_size).trim().toLowerCase()
      if (!NUP_PAPERS.has(paper)) {
        errors.paper_size = 'Paper size must be A4, Letter, A3, or Auto.'
      }
    }
    if (step.options.orientation !== undefined) {
      const orient = String(step.options.orientation).trim().toLowerCase()
      if (!NUP_ORIENTATIONS.has(orient)) {
        errors.orientation = 'Orientation must be Auto, Portrait, or Landscape.'
      }
    }
    if (step.options.order !== undefined) {
      const ord = String(step.options.order).trim().toLowerCase()
      if (!NUP_ORDERS.has(ord)) {
        errors.order = 'Page order must be Left to right, Right to left, or Top to bottom.'
      }
    }
    if (step.options.margin !== undefined) {
      const raw = String(step.options.margin).trim()
      const margin = Number(step.options.margin)
      if (
        !raw ||
        typeof step.options.margin === 'boolean' ||
        !Number.isFinite(margin) ||
        margin < 0 ||
        margin > NUP_MAX_MARGIN_PT
      ) {
        errors.margin = `Margin must be between 0 and ${NUP_MAX_MARGIN_PT} pt.`
      }
    }
    if (step.options.spacing !== undefined) {
      const raw = String(step.options.spacing).trim()
      const spacing = Number(step.options.spacing)
      if (
        !raw ||
        typeof step.options.spacing === 'boolean' ||
        !Number.isFinite(spacing) ||
        spacing < 0 ||
        spacing > NUP_MAX_SPACING_PT
      ) {
        errors.spacing = `Spacing must be between 0 and ${NUP_MAX_SPACING_PT} pt.`
      }
    }
    if (step.options.border !== undefined && typeof step.options.border !== 'boolean') {
      errors.border = 'Draw page borders must be on or off.'
    }
    if (step.options.border_color !== undefined) {
      const color = String(step.options.border_color).trim().toLowerCase()
      if (!NUP_BORDER_COLORS.has(color)) {
        errors.border_color = 'Border color must be Gray, Black, Blue, or Red.'
      }
    }
    if (step.options.pages !== undefined) {
      const pages = String(step.options.pages).trim()
      if (!pages || pages.length > 200) {
        errors.pages = 'Pages must be a valid page range like 1-4, 7, or all.'
      } else {
        const parsed = parsePageSpec(pages, null, { allowOpenStart: false })
        if (!parsed.valid && parsed.error) {
          errors.pages = parsed.error
        }
      }
    }
    if (
      !errors.pages_per_sheet &&
      !errors.paper_size &&
      !errors.orientation &&
      !errors.margin &&
      !errors.spacing
    ) {
      const paperSize = (
        step.options.paper_size !== undefined
          ? String(step.options.paper_size).trim().toLowerCase()
          : 'a4'
      ) as NupPaperSize
      if (paperSize !== 'auto') {
        const pagesPerSheet = (
          step.options.pages_per_sheet !== undefined ? Number(step.options.pages_per_sheet) : 4
        ) as NupPagesPerSheet
        const orientation = (
          step.options.orientation !== undefined
            ? String(step.options.orientation).trim().toLowerCase()
            : 'auto'
        ) as NupOrientation
        const margin = step.options.margin !== undefined ? Number(step.options.margin) : 18
        const spacing = step.options.spacing !== undefined ? Number(step.options.spacing) : 12
        const geometry = resolveNupSheetGeometry({
          pagesPerSheet,
          paperSize,
          orientation,
          margin,
          spacing,
        })
        if (!geometry.valid) {
          errors.margin =
            'Margins and spacing leave no space for pages on the sheet. Reduce margins or spacing, or choose a larger paper size.'
        }
      }
    }
  }

  if (step.tool === 'resize') {
    const paper = String(step.options.paper_size ?? 'a4').trim().toLowerCase()
    if (!RESIZE_PAPERS.has(paper)) {
      errors.paper_size = 'Paper size must be A4, Letter, Legal, A3, A5, or Custom.'
    }
    const unit = String(step.options.unit ?? 'mm').trim().toLowerCase()
    if (!RESIZE_UNITS.has(unit)) {
      errors.unit = 'Unit must be mm, in, or pt.'
    }
    if (step.options.orientation !== undefined) {
      const orient = String(step.options.orientation).trim().toLowerCase()
      if (!RESIZE_ORIENTATIONS.has(orient)) {
        errors.orientation = 'Orientation must be Auto, Portrait, or Landscape.'
      }
    }
    if (step.options.scale_mode !== undefined) {
      const mode = String(step.options.scale_mode).trim().toLowerCase()
      if (!RESIZE_SCALE_MODES.has(mode)) {
        errors.scale_mode = 'Scaling mode must be fit, fill, or center.'
      }
    }
    let marginNum = 0
    if (step.options.margin !== undefined) {
      const raw = String(step.options.margin).trim()
      const margin = Number(step.options.margin)
      if (
        !raw ||
        typeof step.options.margin === 'boolean' ||
        !Number.isFinite(margin) ||
        margin < 0 ||
        margin > RESIZE_MAX_MARGIN_PT
      ) {
        errors.margin = `Margin must be between 0 and ${RESIZE_MAX_MARGIN_PT} pt.`
      } else {
        marginNum = margin
      }
    }
    if (paper === 'custom') {
      const validUnit = RESIZE_UNITS.has(unit) ? (unit as ResizeUnit) : 'mm'
      let wPt: number | null = null
      let hPt: number | null = null
      const rawW = step.options.width === undefined ? '' : String(step.options.width).trim()
      const numW = Number(step.options.width)
      if (!rawW || typeof step.options.width === 'boolean' || !Number.isFinite(numW) || numW <= 0) {
        errors.width = 'Width must be a positive number.'
      } else {
        wPt = toPoints(numW, validUnit)
        if (wPt < RESIZE_MIN_CUSTOM_PT || wPt > RESIZE_MAX_CUSTOM_PT) {
          errors.width = 'Width must be between 36 and 14400 pt.'
        }
      }
      const rawH = step.options.height === undefined ? '' : String(step.options.height).trim()
      const numH = Number(step.options.height)
      if (!rawH || typeof step.options.height === 'boolean' || !Number.isFinite(numH) || numH <= 0) {
        errors.height = 'Height must be a positive number.'
      } else {
        hPt = toPoints(numH, validUnit)
        if (hPt < RESIZE_MIN_CUSTOM_PT || hPt > RESIZE_MAX_CUSTOM_PT) {
          errors.height = 'Height must be between 36 and 14400 pt.'
        }
      }
      if (!errors.margin && wPt !== null && hPt !== null && (wPt - 2 * marginNum <= 0 || hPt - 2 * marginNum <= 0)) {
        errors.margin = 'Margins leave no drawable area on the target page.'
      }
    } else if (!errors.margin && RESIZE_PAPERS.has(paper)) {
      const [shortPt, longPt] = RESIZE_PAPER_DIMENSIONS_PT[paper as ResizePresetPaperSize]
      if (shortPt - 2 * marginNum <= 0 || longPt - 2 * marginNum <= 0) {
        errors.margin = 'Margins leave no drawable area on the target page.'
      }
    }
    if (step.options.pages !== undefined) {
      const pages = String(step.options.pages).trim()
      if (!pages || pages.length > 200) {
        errors.pages = 'Pages must be a valid page range like 1-4, 7, or all.'
      } else {
        const parsed = parsePageSpec(pages, null, { allowOpenStart: false })
        if (!parsed.valid && parsed.error) {
          errors.pages = parsed.error
        }
      }
    }
  }

  return errors
}

export function validateStepsDetailed(
  steps: WorkflowStep[],
  options?: ValidateStepsOptions,
): WorkflowValidationResult {
  const includePasswords = options?.includePasswords ?? false
  const stepAssets = options?.stepAssets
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
    const fieldErrors = validateStepFields(step, includePasswords, stepAssets)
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

function cloneOptions(
  options: Record<string, WorkflowOptionValue>,
): Record<string, WorkflowOptionValue> {
  const copy: Record<string, WorkflowOptionValue> = {}
  for (const [key, value] of Object.entries(options)) {
    copy[key] = isPlainRecord(value) ? { ...value } : value
  }
  return copy
}

function sanitizeImportedOptions(raw: Record<string, unknown>): Record<string, WorkflowOptionValue> {
  const options: Record<string, WorkflowOptionValue> = {}
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      options[key] = val
    } else if (isPlainRecord(val)) {
      const nested: Record<string, string | number | boolean> = {}
      for (const [nk, nv] of Object.entries(val)) {
        if (typeof nv === 'string' || typeof nv === 'number' || typeof nv === 'boolean') {
          nested[nk] = nv
        }
      }
      options[key] = nested
    }
  }
  return options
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
      options: cloneOptions(step.options),
    })),
  }
}

export function stripSecrets(steps: WorkflowStep[]): WorkflowStep[] {
  return steps.map((step) => {
    const options = cloneOptions(step.options)
    for (const key of Object.keys(options)) {
      if (key.toLowerCase().includes('password')) delete options[key]
    }
    if (step.tool === 'watermark' && isImageWatermarkStep(step)) {
      options.watermark_mode = 'image'
      delete options.asset_key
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
  crop: ['x0', 'y0', 'x1', 'y1'],
  nup: ['pages_per_sheet', 'margin', 'spacing'],
  watermark: ['opacity', 'rotation', 'font_size', 'image_scale'],
  page_numbers: ['skip_first', 'start_number', 'bates_digits', 'font_size', 'margin'],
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
    const options = sanitizeImportedOptions(rawOptions)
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
        step.options && typeof step.options === 'object' && !Array.isArray(step.options)
          ? sanitizeImportedOptions(step.options as Record<string, unknown>)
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
        step.options && typeof step.options === 'object' && !Array.isArray(step.options)
          ? sanitizeImportedOptions(step.options as Record<string, unknown>)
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
