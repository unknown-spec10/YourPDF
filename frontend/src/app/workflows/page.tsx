'use client'

import { useCallback, useEffect, useId, useMemo, useRef, useState, type DragEvent } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  Download,
  FileText,
  GripVertical,
  Link2,
  Loader2,
  Play,
  Plus,
  RotateCcw,
  Save,
  Trash2,
  Unlock,
  Upload,
  Workflow as WorkflowIcon,
  Wrench,
  X,
} from 'lucide-react'

import DropZone from '@/components/DropZone'
import FilePickerButton from '@/components/FilePickerButton'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import ProgressBar from '@/components/ProgressBar'
import AlertBanner from '@/components/tool/AlertBanner'
import BatchQueuePanel from '@/components/tool/BatchQueuePanel'
import ConfirmDialog from '@/components/tool/ConfirmDialog'
import DisclosureSection from '@/components/tool/DisclosureSection'
import LiveStatusRegion from '@/components/tool/LiveStatusRegion'
import ResultCompletionCard, { useEditableFileName } from '@/components/tool/ResultCompletionCard'
import ToolPageLayout from '@/components/tool/ToolPageLayout'
import FormField from '@/components/tool/FormField'
import { useBatchJob, type BatchItem } from '@/hooks/useBatchJob'
import { useBatchZipStem } from '@/hooks/useBatchZipStem'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { useFileJob } from '@/hooks/useFileJob'
import { useJobFocus } from '@/hooks/useJobFocus'
import { isRecoveryCode, useToolHandoffs } from '@/hooks/useToolHandoffs'
import { submitJob } from '@/lib/api'
import { COMPRESSION_PRESETS } from '@/lib/compressionPresets'
import { buildEditedFileName } from '@/lib/filenames'
import { takeFiles } from '@/lib/handoff'
import {
  MAX_BATCH_FILES,
  MAX_FILE_SIZE_BYTES,
  MAX_FILE_SIZE_MB,
  MAX_TOTAL_UPLOAD_BYTES,
  MAX_TOTAL_UPLOAD_MB,
  TARGET_KB_MAX,
  TARGET_KB_MIN,
  fitToBudget,
  totalBytes,
} from '@/lib/limits'
import { formatBytes } from '@/lib/format'
import { getBatchChainableTools } from '@/lib/tools'
import OcrLanguagePicker from '@/components/ocr/OcrLanguagePicker'
import {
  CLEANUP_MODE_OPTIONS,
  ENHANCE_DPI_OPTIONS,
  OCR_MODE_OPTIONS,
  formatLanguageCodes,
  parseLanguageCodes,
  transitionOcrMode,
  transitionOcrPreprocess,
  useOcrLanguages,
  type OcrLanguageOption,
  type OcrMode,
} from '@/lib/ocr'
import {
  ALL_PROTECT_PERMISSIONS_FLAG,
  BUILTIN_RECIPES,
  MAX_WORKFLOW_STEPS,
  PAGE_NUMBER_COLOR_OPTIONS,
  PAGE_NUMBER_FONT_OPTIONS,
  PAGE_NUMBER_FONT_SIZE_MAX,
  PAGE_NUMBER_FONT_SIZE_MIN,
  PAGE_NUMBER_FORMAT_MAX_LENGTH,
  PAGE_NUMBER_FORMAT_PRESETS,
  PAGE_NUMBER_MARGIN_MAX,
  PAGE_NUMBER_MARGIN_MIN,
  PAGE_NUMBER_MODE_OPTIONS,
  PAGE_NUMBER_POSITION_OPTIONS,
  PAGE_NUMBER_START_MAX,
  PAGE_NUMBER_START_MIN,
  PROTECT_PERMISSION_OPTIONS,
  TOOL_LABELS,
  WATERMARK_COLOR_OPTIONS,
  WATERMARK_FONT_SIZE_MAX,
  WATERMARK_FONT_SIZE_MIN,
  WATERMARK_LAYER_OPTIONS,
  WATERMARK_POSITION_OPTIONS,
  WATERMARK_ROTATION_MAX,
  WATERMARK_ROTATION_MIN,
  cloneRecipe,
  decodeWorkflowHashResult,
  encodeWorkflowHash,
  loadCustomRecipes,
  makeId,
  makeStep,
  parseRecipeJson,
  persistCustomRecipes,
  reorderSteps,
  serializeRecipeJson,
  stripSecrets,
  validateSteps,
  validateStepsDetailed,
  workflowBatchConcurrency,
  workflowShareUrl,
  type StepFieldErrors,
  type WorkflowRecipe,
  type WorkflowStep,
  type WorkflowTool,
} from '@/lib/workflows'

/**
 * Custom workflow builder.
 *
 * Deliberately drives `useFileJob` directly instead of rendering `ToolShell`: the shell only
 * reveals its workspace after a file is selected, but a recipe has to be built first. The
 * header, progress, success and error states below mirror the shell so the page still looks and
 * behaves like the rest of the tools.
 */

const ADD_ORDER: WorkflowTool[] = [
  'merge',
  'split_range',
  'organize',
  'compress',
  'rotate',
  'watermark',
  'page_numbers',
  'ocr',
  'flatten',
  'unlock',
  'protect',
]

interface RunArgs {
  files: File[]
  steps: WorkflowStep[]
}

type NoticeTone = 'success' | 'warning' | 'danger'

interface FeedbackNotice {
  tone: NoticeTone
  text: string
}

const NOTICE_STYLES: Record<NoticeTone, string> = {
  success: 'border-success/40 bg-success-subtle text-success',
  warning: 'border-warning/40 bg-warning-subtle text-warning',
  danger: 'border-danger/40 bg-danger-subtle text-danger',
}

function NoticeCallout({
  notice,
  politeness = 'polite',
  className = '',
}: {
  notice: FeedbackNotice | null
  politeness?: 'polite' | 'assertive'
  className?: string
}) {
  const Icon = notice?.tone === 'success' ? CheckCircle2 : AlertTriangle
  return (
    <LiveStatusRegion
      politeness={politeness}
      visuallyHidden={!notice}
      className={notice ? className : ''}
    >
      {notice ? (
        <p
          className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs leading-relaxed ${NOTICE_STYLES[notice.tone]}`}
        >
          <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{notice.text}</span>
        </p>
      ) : null}
    </LiveStatusRegion>
  )
}

function opacityDecimalToPercent(value: string | number | boolean | undefined): string {
  if (value === undefined) return '30'
  const raw = String(value).trim()
  if (raw === '') return ''
  const numeric = Number(raw)
  if (!Number.isFinite(numeric)) return raw
  return String(Math.round(numeric * 10000) / 100)
}

function opacityPercentToDecimal(raw: string): string | number {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  const numeric = Number(trimmed)
  if (!Number.isFinite(numeric)) return trimmed
  return Math.round(numeric * 100) / 10000
}

function buildWorkflowFormData(files: File[], steps: WorkflowStep[]): FormData {
  const form = new FormData()
  for (const file of files) form.append('files', file)
  form.append(
    'steps',
    JSON.stringify(
      steps.map(({ tool, options }) => {
        const normalized: Record<string, string | number | boolean> = { ...options }
        if (tool === 'compress' && normalized.target_kb !== undefined) {
          // The input keeps raw text while editing; the API contract expects a number.
          normalized.target_kb = Number(normalized.target_kb)
        }
        if (tool === 'watermark') {
          if (normalized.opacity !== undefined) {
            const rawOpacity = Number(normalized.opacity)
            normalized.opacity =
              rawOpacity > 1 ? Math.round(rawOpacity * 100) / 10000 : rawOpacity
          }
          if (normalized.rotation !== undefined) {
            normalized.rotation = Number(normalized.rotation)
          }
          if (normalized.font_size !== undefined) {
            normalized.font_size = Number(normalized.font_size)
          }
        }
        if (tool === 'page_numbers') {
          if (normalized.skip_first !== undefined) {
            normalized.skip_first = Number(normalized.skip_first)
          }
          if (normalized.start_number !== undefined) {
            normalized.start_number = Number(normalized.start_number)
          }
          if (normalized.font_size !== undefined) {
            normalized.font_size = Number(normalized.font_size)
          }
          if (normalized.margin !== undefined) {
            normalized.margin = Number(normalized.margin)
          }
        }
        if (tool === 'ocr' && normalized.dpi !== undefined) {
          normalized.dpi = Number(normalized.dpi)
        }
        if (tool === 'protect') {
          if (normalized.owner_password === '') {
            delete normalized.owner_password
          }
          if (normalized.password === '' && normalized.owner_password) {
            delete normalized.password
          }
          if (normalized.permissions_flag !== undefined) {
            normalized.permissions_flag = Number(normalized.permissions_flag)
          }
        }
        return { tool, options: normalized }
      }),
    ),
  )
  return form
}

const submitter = ({ files, steps }: RunArgs) =>
  submitJob('/api/v1/workflow/run', buildWorkflowFormData(files, steps))

const EMPTY_FIELD_ERRORS: StepFieldErrors = {}

const WATERMARK_ADVANCED_FIELDS = ['position', 'layer', 'tile'] as const
const PAGE_NUMBERS_ADVANCED_FIELDS = [
  'page_mode',
  'format_template',
  'start_number',
  'skip_first',
  'pages',
  'font_name',
  'font_size',
  'color',
  'margin',
] as const
const OCR_CLEANUP_FIELDS = [
  'mode',
  'dpi',
  'deskew',
  'remove_shadows',
  'only_scanned_pages',
] as const
const PROTECT_ADVANCED_FIELDS = ['owner_password', 'permissions_flag'] as const

const STEP_ERROR_CLASS = 'text-[11px] leading-snug text-danger'

function countFieldErrors(fieldErrors: StepFieldErrors, keys: readonly string[]): number {
  let count = 0
  for (const key of keys) {
    if (fieldErrors[key]) count += 1
  }
  return count
}

function controlBorderClass(hasError: boolean): string {
  return hasError
    ? 'border-danger focus:outline-none focus:ring-1 focus:ring-danger'
    : 'border-input-border'
}

function formatStepIssuesSummary(
  steps: WorkflowStep[],
  stepErrors: Record<string, StepFieldErrors>,
): string | null {
  let totalIssues = 0
  const invalidSteps: string[] = []
  steps.forEach((step, index) => {
    const errors = stepErrors[step.id]
    if (!errors) return
    const count = Object.keys(errors).length
    if (count > 0) {
      totalIssues += count
      invalidSteps.push(`Step ${index + 1}`)
    }
  })
  if (totalIssues === 0) return null
  const stepList =
    invalidSteps.length === 1
      ? invalidSteps[0]
      : invalidSteps.length === 2
        ? `${invalidSteps[0]} and ${invalidSteps[1]}`
        : `${invalidSteps.slice(0, -1).join(', ')}, and ${invalidSteps[invalidSteps.length - 1]}`
  return `Fix ${totalIssues} ${totalIssues === 1 ? 'issue' : 'issues'} in ${stepList} before running.`
}

function StepOptions({
  step,
  fieldErrors,
  onChange,
  ocrLanguages,
  maxOcrLanguages,
}: {
  step: WorkflowStep
  fieldErrors: StepFieldErrors
  onChange: (key: string, value: string | number | boolean) => void
  ocrLanguages: readonly OcrLanguageOption[]
  maxOcrLanguages: number
}) {
  const preprocessId = useId()
  const preprocessErrorId = useId()
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [customFormatMode, setCustomFormatMode] = useState(false)

  const disclosureButtonClass =
    'flex w-full flex-row-reverse items-center justify-between gap-2 pt-1.5 text-left text-[11px] font-medium text-accent hover:text-foreground transition-colors cursor-pointer'
  const disclosurePanelClass = 'mt-2 flex flex-col gap-2 border-t border-border pt-2'

  if (step.tool === 'merge') {
    return (
      <p className="text-[11px] text-muted">
        Combines every uploaded PDF in the order you list them.
      </p>
    )
  }

  if (step.tool === 'split_range') {
    return (
      <FormField
        label="Pages"
        layout="inline"
        error={fieldErrors.pages}
        className={fieldErrors.pages ? 'flex flex-col gap-1 min-w-0' : undefined}
        labelClassName="text-[11px] text-muted shrink-0"
        errorClassName={STEP_ERROR_CLASS}
      >
        {(fieldProps) => (
          <input
            {...fieldProps}
            aria-label="Extract pages range"
            value={String(step.options.pages ?? '')}
            onChange={(event) => onChange('pages', event.target.value)}
            placeholder="e.g. 1-3, 5"
            className={`h-8 w-28 rounded-md border bg-background px-2 font-mono text-xs text-foreground ${controlBorderClass(Boolean(fieldErrors.pages))}`}
          />
        )}
      </FormField>
    )
  }

  if (step.tool === 'organize') {
    return (
      <FormField
        label="Page order"
        layout="inline"
        hint={
          <>
            Use commas and ranges — e.g. <span className="font-mono">2, 1, 3-</span> puts page 2
            first, then 1, then page 3 to the end (or <span className="font-mono">all</span>).
          </>
        }
        error={fieldErrors.page_order}
        className="flex flex-col gap-1 min-w-0"
        labelClassName="text-[11px] text-muted shrink-0"
        hintClassName="text-[10px] leading-relaxed text-muted"
        errorClassName={STEP_ERROR_CLASS}
      >
        {(fieldProps) => (
          <input
            {...fieldProps}
            aria-label="Organize page order"
            value={String(step.options.page_order ?? '')}
            onChange={(event) => onChange('page_order', event.target.value)}
            placeholder="e.g. 2, 1, 3-"
            className={`h-8 w-28 rounded-md border bg-background px-2 font-mono text-xs text-foreground ${controlBorderClass(Boolean(fieldErrors.page_order))}`}
          />
        )}
      </FormField>
    )
  }

  if (step.tool === 'compress') {
    const isTarget = step.options.target_kb !== undefined
    return (
      <div className="flex flex-col gap-1.5">
        <FormField
          label="Compression"
          layout="inline"
          labelClassName="text-[11px] text-muted shrink-0"
        >
          {(fieldProps) => (
            <select
              {...fieldProps}
              aria-label="Step compression mode"
              value={isTarget ? 'target' : 'level'}
              onChange={(event) => onChange('__compress_mode', event.target.value)}
              className="h-8 rounded-md border border-input-border bg-background px-2 text-xs text-foreground"
            >
              <option value="level">Preset</option>
              <option value="target">Target size</option>
            </select>
          )}
        </FormField>
        {isTarget ? (
          <FormField
            label="Target (KB)"
            layout="inline"
            error={fieldErrors.target_kb}
            className={fieldErrors.target_kb ? 'flex flex-col gap-1 min-w-0' : undefined}
            labelClassName="text-[11px] text-muted shrink-0"
            errorClassName={STEP_ERROR_CLASS}
          >
            {(fieldProps) => (
              <input
                {...fieldProps}
                type="number"
                min={TARGET_KB_MIN}
                max={TARGET_KB_MAX}
                value={step.options.target_kb === undefined ? '' : String(step.options.target_kb)}
                onChange={(event) => onChange('target_kb', event.target.value)}
                className={`h-8 w-24 rounded-md border bg-background px-2 text-xs text-foreground tabular-nums ${controlBorderClass(Boolean(fieldErrors.target_kb))}`}
              />
            )}
          </FormField>
        ) : (
          <FormField
            label="Level"
            layout="inline"
            error={fieldErrors.level}
            className={fieldErrors.level ? 'flex flex-col gap-1 min-w-0' : undefined}
            labelClassName="text-[11px] text-muted shrink-0"
            errorClassName={STEP_ERROR_CLASS}
          >
            {(fieldProps) => (
              <select
                {...fieldProps}
                aria-label="Step compression level"
                value={String(step.options.level ?? 'medium')}
                onChange={(event) => onChange('level', event.target.value)}
                className={`h-8 rounded-md border bg-background px-2 text-xs text-foreground ${controlBorderClass(Boolean(fieldErrors.level))}`}
              >
                {COMPRESSION_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.pdfLevel}>
                    {preset.workflowLabel}
                  </option>
                ))}
              </select>
            )}
          </FormField>
        )}
      </div>
    )
  }

  if (step.tool === 'rotate') {
    return (
      <FormField
        label="Angle (all pages)"
        layout="inline"
        error={fieldErrors.angle}
        className={fieldErrors.angle ? 'flex flex-col gap-1 min-w-0' : undefined}
        labelClassName="text-[11px] text-muted"
        errorClassName={STEP_ERROR_CLASS}
      >
        {(fieldProps) => (
          <select
            {...fieldProps}
            value={String(step.options.angle ?? 90)}
            onChange={(event) => onChange('angle', Number(event.target.value))}
            className={`h-8 rounded-md border bg-background px-2 text-xs text-foreground ${controlBorderClass(Boolean(fieldErrors.angle))}`}
          >
            <option value="90">90°</option>
            <option value="180">180°</option>
            <option value="270">270°</option>
          </select>
        )}
      </FormField>
    )
  }

  if (step.tool === 'flatten') {
    const flattenForms = step.options.flatten_forms !== false
    const flattenAnnotations = step.options.flatten_annotations !== false
    return (
      <div className="flex flex-col gap-1.5">
        <label className="flex items-center gap-2 text-[11px] text-foreground cursor-pointer select-none">
          <input
            type="checkbox"
            checked={flattenForms}
            onChange={(event) => onChange('flatten_forms', event.target.checked)}
            className="h-3.5 w-3.5 rounded border border-input-border bg-background accent-accent cursor-pointer"
          />
          <span>Flatten form fields</span>
        </label>
        <label className="flex items-center gap-2 text-[11px] text-foreground cursor-pointer select-none">
          <input
            type="checkbox"
            checked={flattenAnnotations}
            onChange={(event) => onChange('flatten_annotations', event.target.checked)}
            className="h-3.5 w-3.5 rounded border border-input-border bg-background accent-accent cursor-pointer"
          />
          <span>Flatten annotations &amp; comments</span>
        </label>
      </div>
    )
  }

  if (step.tool === 'watermark') {
    const watermarkAdvancedErrors = countFieldErrors(fieldErrors, WATERMARK_ADVANCED_FIELDS)
    return (
      <div className="flex flex-col gap-1.5">
        <FormField
          label="Watermark text"
          error={fieldErrors.text}
          className="flex flex-col gap-1 min-w-0"
          labelClassName="text-[10px] text-muted"
          errorClassName={STEP_ERROR_CLASS}
        >
          {(fieldProps) => (
            <input
              {...fieldProps}
              value={String(step.options.text ?? '')}
              onChange={(event) => onChange('text', event.target.value)}
              placeholder="Watermark text"
              className={`h-8 rounded-md border bg-background px-2 text-xs ${controlBorderClass(Boolean(fieldErrors.text))}`}
            />
          )}
        </FormField>
        <div className="grid grid-cols-2 gap-1.5">
          <FormField
            label="Opacity (%)"
            error={fieldErrors.opacity}
            className="flex flex-col gap-1 min-w-0"
            labelClassName="text-[10px] text-muted"
            errorClassName={STEP_ERROR_CLASS}
          >
            {(fieldProps) => (
              <input
                {...fieldProps}
                type="number"
                min={0}
                max={100}
                step={5}
                value={opacityDecimalToPercent(step.options.opacity)}
                onChange={(event) =>
                  onChange('opacity', opacityPercentToDecimal(event.target.value))
                }
                className={`h-7 w-full rounded-md border bg-background px-1.5 text-xs tabular-nums ${controlBorderClass(Boolean(fieldErrors.opacity))}`}
              />
            )}
          </FormField>
          <FormField
            label="Pages"
            error={fieldErrors.pages}
            className="flex flex-col gap-1 min-w-0"
            labelClassName="text-[10px] text-muted"
            errorClassName={STEP_ERROR_CLASS}
          >
            {(fieldProps) => (
              <input
                {...fieldProps}
                value={String(step.options.pages ?? 'all')}
                onChange={(event) => onChange('pages', event.target.value)}
                placeholder="pages: all"
                className={`h-7 w-full rounded-md border bg-background px-1.5 font-mono text-[10px] ${controlBorderClass(Boolean(fieldErrors.pages))}`}
              />
            )}
          </FormField>
        </div>
        <div className="grid grid-cols-2 gap-1.5">
          <FormField
            label="Color"
            error={fieldErrors.color}
            className="flex flex-col gap-1 min-w-0"
            labelClassName="text-[10px] text-muted"
            errorClassName={STEP_ERROR_CLASS}
          >
            {(fieldProps) => (
              <select
                {...fieldProps}
                value={String(step.options.color ?? 'gray')}
                onChange={(event) => onChange('color', event.target.value)}
                className={`h-7 w-full rounded-md border bg-background px-1.5 text-xs text-foreground ${controlBorderClass(Boolean(fieldErrors.color))}`}
              >
                {WATERMARK_COLOR_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            )}
          </FormField>
          <FormField
            label="Rotation (°)"
            error={fieldErrors.rotation}
            className="flex flex-col gap-1 min-w-0"
            labelClassName="text-[10px] text-muted"
            errorClassName={STEP_ERROR_CLASS}
          >
            {(fieldProps) => (
              <input
                {...fieldProps}
                type="number"
                min={WATERMARK_ROTATION_MIN}
                max={WATERMARK_ROTATION_MAX}
                step={1}
                value={step.options.rotation === undefined ? '45' : String(step.options.rotation)}
                onChange={(event) => onChange('rotation', event.target.value)}
                className={`h-7 w-full rounded-md border bg-background px-1.5 text-xs tabular-nums ${controlBorderClass(Boolean(fieldErrors.rotation))}`}
              />
            )}
          </FormField>
        </div>
        <FormField
          label="Font size (pt)"
          error={fieldErrors.font_size}
          className="flex flex-col gap-1 min-w-0"
          labelClassName="text-[10px] text-muted"
          errorClassName={STEP_ERROR_CLASS}
        >
          {(fieldProps) => (
            <input
              {...fieldProps}
              type="number"
              min={WATERMARK_FONT_SIZE_MIN}
              max={WATERMARK_FONT_SIZE_MAX}
              step={1}
              value={step.options.font_size === undefined ? '48' : String(step.options.font_size)}
              onChange={(event) => onChange('font_size', event.target.value)}
              className={`h-7 w-full rounded-md border bg-background px-1.5 text-xs tabular-nums ${controlBorderClass(Boolean(fieldErrors.font_size))}`}
            />
          )}
        </FormField>
        {(() => {
          const currentPos = String(step.options.position ?? 'center')
          const currentLayer = String(step.options.layer ?? 'over')
          const isTiled = Boolean(step.options.tile ?? false)
          const posLabel =
            WATERMARK_POSITION_OPTIONS.find((opt) => opt.value === currentPos)?.label ?? 'Center'
          const layerLabel =
            WATERMARK_LAYER_OPTIONS.find((opt) => opt.value === currentLayer)?.label ??
            'Over content'
          return (
            <DisclosureSection
              open={advancedOpen}
              onToggle={() => setAdvancedOpen((prev) => !prev)}
              label={
                advancedOpen
                  ? 'Advanced options'
                  : `Advanced options: ${isTiled ? 'Tiled' : posLabel}, ${layerLabel}`
              }
              errorCount={watermarkAdvancedErrors}
              icon={
                <ChevronDown
                  className={`h-3.5 w-3.5 shrink-0 transition-transform ${advancedOpen ? 'rotate-180' : ''}`}
                  aria-hidden="true"
                />
              }
              buttonClassName={disclosureButtonClass}
              panelClassName={disclosurePanelClass}
            >
              <div className="grid grid-cols-2 gap-1.5">
                <FormField
                  label="Position"
                  error={fieldErrors.position}
                  className="flex flex-col gap-1 min-w-0"
                  labelClassName="text-[10px] text-muted"
                  errorClassName={STEP_ERROR_CLASS}
                >
                  {(fieldProps) => (
                    <select
                      {...fieldProps}
                      aria-label="Watermark position"
                      disabled={isTiled}
                      value={currentPos}
                      onChange={(event) => onChange('position', event.target.value)}
                      className={`h-7 w-full rounded-md border bg-background px-1.5 text-xs text-foreground disabled:opacity-50 ${controlBorderClass(Boolean(fieldErrors.position))}`}
                    >
                      {WATERMARK_POSITION_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  )}
                </FormField>
                <FormField
                  label="Layer"
                  error={fieldErrors.layer}
                  className="flex flex-col gap-1 min-w-0"
                  labelClassName="text-[10px] text-muted"
                  errorClassName={STEP_ERROR_CLASS}
                >
                  {(fieldProps) => (
                    <select
                      {...fieldProps}
                      aria-label="Watermark layer"
                      value={currentLayer}
                      onChange={(event) => onChange('layer', event.target.value)}
                      className={`h-7 w-full rounded-md border bg-background px-1.5 text-xs text-foreground ${controlBorderClass(Boolean(fieldErrors.layer))}`}
                    >
                      {WATERMARK_LAYER_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  )}
                </FormField>
              </div>
              <label className="flex items-center gap-2 text-[11px] text-muted cursor-pointer">
                <input
                  type="checkbox"
                  aria-label="Tile watermark across page"
                  aria-invalid={fieldErrors.tile ? true : undefined}
                  checked={isTiled}
                  onChange={(event) => onChange('tile', event.target.checked)}
                  className="h-3.5 w-3.5 accent-accent"
                />
                <span>Tile across page (3×3 mosaic)</span>
              </label>
              {fieldErrors.tile && <p className={STEP_ERROR_CLASS}>{fieldErrors.tile}</p>}
            </DisclosureSection>
          )
        })()}
      </div>
    )
  }

  if (step.tool === 'page_numbers') {
    const currentPageMode = String(step.options.page_mode ?? 'single')
    const currentTemplate = String(step.options.format_template ?? 'Page {n} of {total}')
    const isPresetFormat = PAGE_NUMBER_FORMAT_PRESETS.some(
      (preset) => preset.value === currentTemplate,
    )
    const showCustomFormat = customFormatMode || !isPresetFormat
    const formatSelectValue = showCustomFormat ? '__custom__' : currentTemplate
    const pageNumbersAdvancedErrors = countFieldErrors(fieldErrors, PAGE_NUMBERS_ADVANCED_FIELDS)

    return (
      <div className="flex flex-col gap-1.5">
        <FormField
          label="Position"
          layout="inline"
          error={fieldErrors.position}
          className={fieldErrors.position ? 'flex flex-col gap-1 min-w-0' : undefined}
          labelClassName="text-[11px] text-muted shrink-0"
          errorClassName={STEP_ERROR_CLASS}
        >
          {(fieldProps) => (
            <select
              {...fieldProps}
              aria-label="Page number position"
              value={String(step.options.position ?? 'bottom-center')}
              onChange={(event) => onChange('position', event.target.value)}
              className={`h-8 rounded-md border bg-background px-2 text-xs text-foreground ${controlBorderClass(Boolean(fieldErrors.position))}`}
            >
              {PAGE_NUMBER_POSITION_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          )}
        </FormField>
        <DisclosureSection
          open={advancedOpen}
          onToggle={() => setAdvancedOpen((prev) => !prev)}
          label="Advanced options"
          errorCount={pageNumbersAdvancedErrors}
          icon={
            <ChevronDown
              className={`h-3.5 w-3.5 shrink-0 transition-transform ${advancedOpen ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          }
          buttonClassName={disclosureButtonClass}
          panelClassName={disclosurePanelClass}
        >
          <div className="flex flex-col gap-1">
            <span className="text-[10px] text-muted">Page mode</span>
            <div
              role="group"
              aria-label="Page number mode"
              className={`grid grid-cols-2 rounded-md border bg-surface p-0.5 ${controlBorderClass(Boolean(fieldErrors.page_mode))}`}
            >
              {PAGE_NUMBER_MODE_OPTIONS.map((option) => {
                const active = currentPageMode === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onChange('page_mode', option.value)}
                    className={`rounded py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                      active
                        ? 'bg-background text-foreground shadow-xs'
                        : 'text-muted hover:text-foreground'
                    }`}
                  >
                    {option.label}
                  </button>
                )
              })}
            </div>
            {fieldErrors.page_mode && <p className={STEP_ERROR_CLASS}>{fieldErrors.page_mode}</p>}
          </div>
          <FormField
            label="Format"
            error={!showCustomFormat ? fieldErrors.format_template : undefined}
            className="flex flex-col gap-1 min-w-0"
            labelClassName="text-[10px] text-muted"
            errorClassName={STEP_ERROR_CLASS}
          >
            {(fieldProps) => (
              <select
                {...fieldProps}
                aria-label="Page number format"
                value={formatSelectValue}
                onChange={(event) => {
                  const val = event.target.value
                  if (val === '__custom__') {
                    setCustomFormatMode(true)
                  } else {
                    setCustomFormatMode(false)
                    onChange('format_template', val)
                  }
                }}
                className={`h-7 w-full rounded-md border bg-background px-1.5 text-xs text-foreground ${controlBorderClass(!showCustomFormat && Boolean(fieldErrors.format_template))}`}
              >
                {PAGE_NUMBER_FORMAT_PRESETS.map((preset) => (
                  <option key={preset.value} value={preset.value}>
                    {preset.label}
                  </option>
                ))}
                <option value="__custom__">Custom…</option>
              </select>
            )}
          </FormField>
          {showCustomFormat && (
            <FormField
              label="Custom format"
              error={fieldErrors.format_template}
              className="flex flex-col gap-1 min-w-0"
              labelClassName="text-[10px] text-muted"
              errorClassName={STEP_ERROR_CLASS}
            >
              {(fieldProps) => (
                <input
                  {...fieldProps}
                  aria-label="Custom page number format"
                  maxLength={PAGE_NUMBER_FORMAT_MAX_LENGTH}
                  value={currentTemplate}
                  onChange={(event) => onChange('format_template', event.target.value)}
                  placeholder="Page {n} of {total}"
                  className={`h-7 w-full rounded-md border bg-background px-1.5 text-xs ${controlBorderClass(Boolean(fieldErrors.format_template))}`}
                />
              )}
            </FormField>
          )}
          <div className="grid grid-cols-2 gap-1.5">
            <FormField
              label="Start number"
              error={fieldErrors.start_number}
              className="flex flex-col gap-1 min-w-0"
              labelClassName="text-[10px] text-muted"
              errorClassName={STEP_ERROR_CLASS}
            >
              {(fieldProps) => (
                <input
                  {...fieldProps}
                  aria-label="Page number start"
                  type="number"
                  min={PAGE_NUMBER_START_MIN}
                  max={PAGE_NUMBER_START_MAX}
                  step={1}
                  value={
                    step.options.start_number === undefined
                      ? '1'
                      : String(step.options.start_number)
                  }
                  onChange={(event) => onChange('start_number', event.target.value)}
                  className={`h-7 w-full rounded-md border bg-background px-1.5 text-xs tabular-nums ${controlBorderClass(Boolean(fieldErrors.start_number))}`}
                />
              )}
            </FormField>
            <FormField
              label="Skip first"
              error={fieldErrors.skip_first}
              className="flex flex-col gap-1 min-w-0"
              labelClassName="text-[10px] text-muted"
              errorClassName={STEP_ERROR_CLASS}
            >
              {(fieldProps) => (
                <input
                  {...fieldProps}
                  aria-label="Page number skip first"
                  type="number"
                  min={0}
                  step={1}
                  value={
                    step.options.skip_first === undefined ? '0' : String(step.options.skip_first)
                  }
                  onChange={(event) => onChange('skip_first', event.target.value)}
                  className={`h-7 w-full rounded-md border bg-background px-1.5 text-xs tabular-nums ${controlBorderClass(Boolean(fieldErrors.skip_first))}`}
                />
              )}
            </FormField>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <FormField
              label="Pages"
              error={fieldErrors.pages}
              className="flex flex-col gap-1 min-w-0"
              labelClassName="text-[10px] text-muted"
              errorClassName={STEP_ERROR_CLASS}
            >
              {(fieldProps) => (
                <input
                  {...fieldProps}
                  aria-label="Page number pages"
                  value={String(step.options.pages ?? 'all')}
                  onChange={(event) => onChange('pages', event.target.value)}
                  placeholder="all"
                  className={`h-7 w-full rounded-md border bg-background px-1.5 font-mono text-xs ${controlBorderClass(Boolean(fieldErrors.pages))}`}
                />
              )}
            </FormField>
            <FormField
              label="Font"
              error={fieldErrors.font_name}
              className="flex flex-col gap-1 min-w-0"
              labelClassName="text-[10px] text-muted"
              errorClassName={STEP_ERROR_CLASS}
            >
              {(fieldProps) => (
                <select
                  {...fieldProps}
                  aria-label="Page number font"
                  value={String(step.options.font_name ?? 'Helvetica')}
                  onChange={(event) => onChange('font_name', event.target.value)}
                  className={`h-7 w-full rounded-md border bg-background px-1.5 text-xs text-foreground ${controlBorderClass(Boolean(fieldErrors.font_name))}`}
                >
                  {PAGE_NUMBER_FONT_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              )}
            </FormField>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <FormField
              label="Font size"
              error={fieldErrors.font_size}
              className="flex flex-col gap-1 min-w-0"
              labelClassName="text-[10px] text-muted"
              errorClassName={STEP_ERROR_CLASS}
            >
              {(fieldProps) => (
                <input
                  {...fieldProps}
                  aria-label="Page number font size"
                  type="number"
                  min={PAGE_NUMBER_FONT_SIZE_MIN}
                  max={PAGE_NUMBER_FONT_SIZE_MAX}
                  step={1}
                  value={
                    step.options.font_size === undefined ? '10' : String(step.options.font_size)
                  }
                  onChange={(event) => onChange('font_size', event.target.value)}
                  className={`h-7 w-full rounded-md border bg-background px-1.5 text-xs tabular-nums ${controlBorderClass(Boolean(fieldErrors.font_size))}`}
                />
              )}
            </FormField>
            <FormField
              label="Color"
              error={fieldErrors.color}
              className="flex flex-col gap-1 min-w-0"
              labelClassName="text-[10px] text-muted"
              errorClassName={STEP_ERROR_CLASS}
            >
              {(fieldProps) => (
                <select
                  {...fieldProps}
                  aria-label="Page number color"
                  value={String(step.options.color ?? 'gray')}
                  onChange={(event) => onChange('color', event.target.value)}
                  className={`h-7 w-full rounded-md border bg-background px-1.5 text-xs text-foreground ${controlBorderClass(Boolean(fieldErrors.color))}`}
                >
                  {PAGE_NUMBER_COLOR_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              )}
            </FormField>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <FormField
              label="Margin (pt)"
              error={fieldErrors.margin}
              className="flex flex-col gap-1 min-w-0"
              labelClassName="text-[10px] text-muted"
              errorClassName={STEP_ERROR_CLASS}
            >
              {(fieldProps) => (
                <input
                  {...fieldProps}
                  aria-label="Page number margin"
                  type="number"
                  min={PAGE_NUMBER_MARGIN_MIN}
                  max={PAGE_NUMBER_MARGIN_MAX}
                  step={1}
                  value={step.options.margin === undefined ? '36' : String(step.options.margin)}
                  onChange={(event) => onChange('margin', event.target.value)}
                  className={`h-7 w-full rounded-md border bg-background px-1.5 text-xs tabular-nums ${controlBorderClass(Boolean(fieldErrors.margin))}`}
                />
              )}
            </FormField>
          </div>
        </DisclosureSection>
      </div>
    )
  }

  if (step.tool === 'ocr') {
    const selectedLangs = parseLanguageCodes(String(step.options.language ?? 'eng'))
    const currentOcrMode = String(step.options.ocr_mode ?? 'skip')
    const activeOcrMode =
      OCR_MODE_OPTIONS.find((option) => option.value === currentOcrMode) ?? OCR_MODE_OPTIONS[0]
    const preprocessEnabled = step.options.preprocess !== false
    const ocrCleanupErrors = countFieldErrors(fieldErrors, OCR_CLEANUP_FIELDS)
    return (
      <div className="flex flex-col gap-2">
        <div className="flex flex-col gap-1 text-[11px] text-muted">
          <span>Languages</span>
          <OcrLanguagePicker
            languages={ocrLanguages}
            selected={selectedLangs}
            onChange={(next) => onChange('language', formatLanguageCodes(next) || 'eng')}
            maxLanguages={maxOcrLanguages}
            inputId={`workflow-ocr-lang-${step.id}`}
            ariaLabel="OCR language"
            compact
          />
        </div>
        <FormField
          label="OCR mode"
          layout="inline"
          hint={activeOcrMode.description}
          error={fieldErrors.ocr_mode}
          className="flex flex-col gap-1 min-w-0"
          labelClassName="text-[11px] text-muted shrink-0"
          hintClassName="text-[10px] leading-relaxed text-muted"
          errorClassName={STEP_ERROR_CLASS}
        >
          {(fieldProps) => (
            <select
              {...fieldProps}
              aria-label="Workflow OCR mode"
              value={currentOcrMode}
              onChange={(event) => onChange('ocr_mode', event.target.value)}
              className={`h-8 rounded-md border bg-background px-2 text-xs text-foreground ${controlBorderClass(Boolean(fieldErrors.ocr_mode))}`}
            >
              {OCR_MODE_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          )}
        </FormField>
        <label className="flex items-center gap-2 text-[11px] text-muted">
          <input
            type="checkbox"
            aria-label="Auto-rotate pages in workflow OCR"
            checked={Boolean(step.options.auto_rotate ?? false)}
            onChange={(event) => onChange('auto_rotate', event.target.checked)}
            className="h-3.5 w-3.5 accent-accent"
          />
          <span>Auto-rotate pages</span>
        </label>
        <div className="flex flex-col gap-1">
          <label htmlFor={preprocessId} className="flex items-center gap-2 text-[11px] text-muted">
            <input
              id={preprocessId}
              type="checkbox"
              aria-invalid={fieldErrors.preprocess ? true : undefined}
              aria-describedby={fieldErrors.preprocess ? preprocessErrorId : undefined}
              checked={preprocessEnabled}
              onChange={(event) => onChange('preprocess', event.target.checked)}
              className="h-3.5 w-3.5 accent-accent"
            />
            <span>Straighten pages and remove shadows first</span>
          </label>
          {fieldErrors.preprocess && (
            <p id={preprocessErrorId} className={STEP_ERROR_CLASS}>
              {fieldErrors.preprocess}
            </p>
          )}
        </div>
        <DisclosureSection
          open={advancedOpen}
          onToggle={() => setAdvancedOpen((prev) => !prev)}
          label="Scan cleanup options"
          errorCount={ocrCleanupErrors}
          icon={
            <ChevronDown
              className={`h-3.5 w-3.5 shrink-0 transition-transform ${advancedOpen ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          }
          buttonClassName={disclosureButtonClass}
          panelClassName={disclosurePanelClass}
        >
          {!preprocessEnabled && (
            <p className="text-[10px] leading-relaxed text-muted">
              Enable scan cleanup above (in Skip text mode) to apply these settings.
            </p>
          )}
          <div className="grid grid-cols-2 gap-1.5">
            <FormField
              label="Cleanup mode"
              error={fieldErrors.mode}
              className="flex flex-col gap-1 min-w-0"
              labelClassName="text-[10px] text-muted"
              errorClassName={STEP_ERROR_CLASS}
            >
              {(fieldProps) => (
                <select
                  {...fieldProps}
                  aria-label="OCR cleanup mode"
                  disabled={!preprocessEnabled}
                  value={String(step.options.mode ?? 'ocr_clean')}
                  onChange={(event) => onChange('mode', event.target.value)}
                  className={`h-7 w-full rounded-md border bg-background px-1.5 text-xs text-foreground disabled:opacity-50 ${controlBorderClass(Boolean(fieldErrors.mode))}`}
                >
                  {CLEANUP_MODE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              )}
            </FormField>
            <FormField
              label="Cleanup DPI"
              error={fieldErrors.dpi}
              className="flex flex-col gap-1 min-w-0"
              labelClassName="text-[10px] text-muted"
              errorClassName={STEP_ERROR_CLASS}
            >
              {(fieldProps) => (
                <select
                  {...fieldProps}
                  aria-label="OCR cleanup DPI"
                  disabled={!preprocessEnabled}
                  value={String(step.options.dpi ?? 300)}
                  onChange={(event) => onChange('dpi', Number(event.target.value))}
                  className={`h-7 w-full rounded-md border bg-background px-1.5 text-xs text-foreground disabled:opacity-50 ${controlBorderClass(Boolean(fieldErrors.dpi))}`}
                >
                  {ENHANCE_DPI_OPTIONS.map((dpi) => (
                    <option key={dpi} value={String(dpi)}>
                      {dpi} DPI
                    </option>
                  ))}
                </select>
              )}
            </FormField>
          </div>
          <label className="flex items-center gap-2 text-[11px] text-muted">
            <input
              type="checkbox"
              aria-label="Deskew scanned pages"
              disabled={!preprocessEnabled}
              checked={step.options.deskew !== false}
              onChange={(event) => onChange('deskew', event.target.checked)}
              className="h-3.5 w-3.5 accent-accent disabled:opacity-50"
            />
            <span>Deskew pages</span>
          </label>
          <label className="flex items-center gap-2 text-[11px] text-muted">
            <input
              type="checkbox"
              aria-label="Remove scan shadows"
              disabled={!preprocessEnabled}
              checked={step.options.remove_shadows !== false}
              onChange={(event) => onChange('remove_shadows', event.target.checked)}
              className="h-3.5 w-3.5 accent-accent disabled:opacity-50"
            />
            <span>Remove shadows</span>
          </label>
          <label className="flex items-center gap-2 text-[11px] text-muted">
            <input
              type="checkbox"
              aria-label="Only clean scanned pages"
              disabled={!preprocessEnabled}
              checked={step.options.only_scanned_pages !== false}
              onChange={(event) => onChange('only_scanned_pages', event.target.checked)}
              className="h-3.5 w-3.5 accent-accent disabled:opacity-50"
            />
            <span>Only scanned pages</span>
          </label>
        </DisclosureSection>
      </div>
    )
  }

  if (step.tool === 'protect') {
    const currentFlag =
      step.options.permissions_flag !== undefined
        ? Number(step.options.permissions_flag)
        : ALL_PROTECT_PERMISSIONS_FLAG
    const openPw = String(step.options.password ?? '')
    const ownerPw = String(step.options.owner_password ?? '')
    const protectAdvancedErrors = countFieldErrors(fieldErrors, PROTECT_ADVANCED_FIELDS)

    const togglePermission = (bits: number) => {
      const enabled = (currentFlag & bits) === bits
      const nextFlag = enabled ? currentFlag & ~bits : currentFlag | bits
      onChange('permissions_flag', nextFlag)
    }

    return (
      <div className="flex flex-col gap-1.5">
        <FormField
          label="Open password (never saved or shared)"
          error={fieldErrors.password}
          className="flex flex-col gap-1 min-w-0"
          labelClassName="text-[11px] text-muted"
          errorClassName={STEP_ERROR_CLASS}
        >
          {(fieldProps) => (
            <input
              {...fieldProps}
              type="password"
              aria-label="Protect password"
              value={openPw}
              onChange={(event) => onChange('password', event.target.value)}
              placeholder="Never saved or shared"
              className={`h-8 rounded-md border bg-background px-2 text-xs ${controlBorderClass(Boolean(fieldErrors.password))}`}
            />
          )}
        </FormField>
        <DisclosureSection
          open={advancedOpen}
          onToggle={() => setAdvancedOpen((prev) => !prev)}
          label="Permissions & owner password"
          errorCount={protectAdvancedErrors}
          icon={
            <ChevronDown
              className={`h-3.5 w-3.5 shrink-0 transition-transform ${advancedOpen ? 'rotate-180' : ''}`}
              aria-hidden="true"
            />
          }
          buttonClassName={disclosureButtonClass}
          panelClassName={disclosurePanelClass}
        >
          <FormField
            label="Permissions password (never saved or shared)"
            error={fieldErrors.owner_password}
            className="flex flex-col gap-1 min-w-0"
            labelClassName="text-[11px] text-muted"
            errorClassName={STEP_ERROR_CLASS}
          >
            {(fieldProps) => (
              <input
                {...fieldProps}
                type="password"
                aria-label="Protect permissions password"
                value={ownerPw}
                onChange={(event) => onChange('owner_password', event.target.value)}
                placeholder="Optional owner password"
                className={`h-8 rounded-md border bg-background px-2 text-xs ${controlBorderClass(Boolean(fieldErrors.owner_password))}`}
              />
            )}
          </FormField>
          <div className="flex flex-col gap-1.5 pt-0.5">
            {PROTECT_PERMISSION_OPTIONS.map((option) => {
              const checked = (currentFlag & option.bits) === option.bits
              return (
                <label
                  key={option.key}
                  className="flex items-center gap-2 text-[11px] text-foreground cursor-pointer"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => togglePermission(option.bits)}
                    className="h-3.5 w-3.5 accent-accent"
                  />
                  <span>{option.label}</span>
                </label>
              )
            })}
          </div>
          {fieldErrors.permissions_flag && (
            <p className={STEP_ERROR_CLASS}>{fieldErrors.permissions_flag}</p>
          )}
        </DisclosureSection>
      </div>
    )
  }

  return (
    <FormField
      label="Password (never saved or shared)"
      error={fieldErrors.password}
      className="flex flex-col gap-1 min-w-0"
      labelClassName="text-[11px] text-muted"
      errorClassName={STEP_ERROR_CLASS}
    >
      {(fieldProps) => (
        <input
          {...fieldProps}
          type="password"
          aria-label={`${TOOL_LABELS[step.tool]} password`}
          value={String(step.options.password ?? '')}
          onChange={(event) => onChange('password', event.target.value)}
          placeholder="Enter when running"
          className={`h-8 rounded-md border bg-background px-2 text-xs ${controlBorderClass(Boolean(fieldErrors.password))}`}
        />
      )}
    </FormField>
  )
}

function Pipeline({
  steps,
  stepErrors,
}: {
  steps: WorkflowStep[]
  stepErrors?: Record<string, StepFieldErrors>
}) {
  if (!steps.length) {
    return (
      <p className="text-xs text-muted">
        Choose a preset or add a step above to build your pipeline.
      </p>
    )
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5" aria-label="Workflow pipeline">
      {steps.map((step, index) => {
        const hasError = Boolean(
          stepErrors?.[step.id] && Object.keys(stepErrors[step.id]).length > 0,
        )
        return (
          <span key={step.id} className="flex items-center gap-1.5">
            <span
              data-invalid={hasError ? 'true' : undefined}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold ${
                hasError
                  ? 'border-danger/70 bg-danger-subtle text-foreground'
                  : 'border-border bg-surface'
              }`}
            >
              {hasError && (
                <AlertTriangle className="h-3 w-3 shrink-0 text-danger" aria-hidden="true" />
              )}
              {index + 1}. {TOOL_LABELS[step.tool]}
            </span>
            {index < steps.length - 1 && <span className="text-muted">→</span>}
          </span>
        )
      })}
    </div>
  )
}

const WORKFLOW_PDF_ACCEPT = { 'application/pdf': ['.pdf'] } as const

function recipeSignature(recipeName: string, recipeSteps: WorkflowStep[]): string {
  return JSON.stringify({
    name: recipeName.trim(),
    steps: recipeSteps.map((step) => ({ tool: step.tool, options: step.options })),
  })
}

export default function WorkflowsPage() {
  const { languages: ocrLanguages, maxLanguages: maxOcrLanguages } = useOcrLanguages()
  const [steps, setSteps] = useState<WorkflowStep[]>([])
  const [name, setName] = useState('')
  const [savedBaseline, setSavedBaseline] = useState<string>(() => recipeSignature('', []))
  const [files, setFiles] = useState<File[]>([])
  const [customRecipes, setCustomRecipes] = useState<WorkflowRecipe[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [shared, setShared] = useState<WorkflowRecipe | null>(null)
  const [builderNotice, setBuilderNotice] = useState<FeedbackNotice | null>(null)
  const [uploadNotice, setUploadNotice] = useState<FeedbackNotice | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [stepDragIndex, setStepDragIndex] = useState<number | null>(null)
  const [stepDragOverIndex, setStepDragOverIndex] = useState<number | null>(null)
  const [focusedStepInputId, setFocusedStepInputId] = useState<string | null>(null)

  const {
    recovery,
    clearRecoveryErrors,
    chainBusy,
    busyChainAllTarget,
    chainError,
    clearChainError,
    chainResultFile,
    chainResultFiles,
  } = useToolHandoffs('/workflows')
  const chainNotice: FeedbackNotice | null = chainError
    ? { tone: 'danger', text: chainError }
    : null
  const { zipStem, resolvedZipName, setZipStem } = useBatchZipStem({
    rawStem: name.trim(),
    fallbackStem: 'workflow_batch',
  })

  const job = useFileJob<RunArgs>(submitter)
  const {
    currentStem: outputStem,
    extension: outputExtension,
    resolvedFileName: resolvedOutputFileName,
    setStem: setOutputStem,
    resetStem: resetOutputStem,
  } = useEditableFileName({
    downloadUrl: job.downloadUrl,
    fileName: job.fileName,
    mimeType: job.resultBlob?.type,
    fallbackStem: 'workflow',
    fallbackExtension: '.pdf',
  })
  const buildBatchFormData = useCallback(
    (file: File) => buildWorkflowFormData([file], steps),
    [steps],
  )
  const batchConcurrency = useMemo(() => workflowBatchConcurrency(steps), [steps])
  const batchJob = useBatchJob({
    endpoint: '/api/v1/workflow/run',
    buildFormData: buildBatchFormData,
    concurrency: batchConcurrency,
    operation: 'workflow',
    accept: WORKFLOW_PDF_ACCEPT,
  })
  const sectionRef = useRef<HTMLElement>(null)
  const doneHeadingRef = useRef<HTMLHeadingElement>(null)
  const errorRef = useRef<HTMLDivElement>(null)
  const workspaceRef = useRef<HTMLDivElement>(null)

  const mergeFirst = steps[0]?.tool === 'merge'
  const isBatchMode = !mergeFirst && batchJob.items.length > 0

  useJobFocus({
    isSubmitting: !isBatchMode && job.isSubmitting,
    isDone: !isBatchMode && job.isDone && Boolean(job.downloadUrl),
    isError: !isBatchMode && job.isError,
    containerRef: sectionRef,
    targets: {
      done: doneHeadingRef,
      error: errorRef,
      idle: workspaceRef,
    },
  })

  const totalSize = totalBytes(files)
  const batchTotalSize = useMemo(
    () => totalBytes(batchJob.items.map((item) => item.file)),
    [batchJob.items],
  )
  const overBudget = totalSize > MAX_TOTAL_UPLOAD_BYTES

  const structuralError = validateSteps(steps)
  const validation = useMemo(
    () => validateStepsDetailed(steps, { includePasswords: true }),
    [steps],
  )
  const stepSummaryError = useMemo(
    () => formatStepIssuesSummary(steps, validation.stepErrors),
    [steps, validation.stepErrors],
  )
  const hasSteps = steps.length > 0
  const batchRunError = validation.workflowError ?? stepSummaryError
  const activeStepError = hasSteps ? batchRunError : null
  const fileError = hasSteps
    ? mergeFirst
      ? files.length < 2
        ? 'Merge needs at least 2 PDFs.'
        : null
      : files.length === 0
        ? 'Upload at least one PDF to run this workflow.'
        : null
    : null
  const activeRunError =
    activeStepError ??
    fileError ??
    (overBudget
      ? `These files total ${formatBytes(totalSize)}, over the ${MAX_TOTAL_UPLOAD_MB} MB limit.`
      : null)
  const displayRunError = activeRunError
  const displayRunErrorIsDanger = Boolean(activeStepError)
  const canRunWorkflow = hasSteps && !activeRunError && !job.isSubmitting

  const recipes = useMemo(
    () => [...BUILTIN_RECIPES, ...customRecipes],
    [customRecipes],
  )
  const hasUnsavedSteps = useMemo(
    () => recipeSignature(name, steps) !== savedBaseline,
    [name, steps, savedBaseline],
  )
  const { guardAction, dialogProps: dirtyDialogProps } = useDirtyGuard({
    isDirty: hasUnsavedSteps,
  })

  useEffect(() => {
    setCustomRecipes(loadCustomRecipes())

    const { recipe: incoming, error: hashError } = decodeWorkflowHashResult(window.location.hash)
    if (incoming) {
      setSteps(incoming.steps)
      setName(incoming.name)
      setSavedBaseline(recipeSignature(incoming.name, incoming.steps))
      setShared(incoming)
      setEditingId(null)
      setSelectedId(null)
    } else if (hashError) {
      setBuilderNotice({ tone: 'danger', text: hashError })
    }
  }, [])

  const addFilesRef = useRef<(incoming: File[]) => void>(() => {})

  useEffect(() => {
    let cancelled = false
    void takeFiles('/workflows').then((handed) => {
      if (!cancelled && handed.length > 0) {
        addFilesRef.current(handed)
      }
    })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (!batchJob.hasUnprotectedResults) return
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault()
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [batchJob.hasUnprotectedResults])

  const syncFilesForSteps = useCallback(
    (nextSteps: WorkflowStep[], requeueExistingBatch = false) => {
      const wasMergeFirst = steps[0]?.tool === 'merge'
      const willMergeFirst = nextSteps[0]?.tool === 'merge'

      if (wasMergeFirst && !willMergeFirst) {
        if (files.length > 1) {
          const toTransfer = [...files]
          setFiles([])
          batchJob.reset()
          batchJob.addFiles(toTransfer)
        }
        return
      }

      if (!wasMergeFirst && willMergeFirst) {
        if (batchJob.items.length > 0) {
          const toTransfer = batchJob.items.map((item) => item.file)
          batchJob.reset()
          setFiles(toTransfer)
        }
        return
      }

      if (!wasMergeFirst && !willMergeFirst && requeueExistingBatch && batchJob.items.length > 0) {
        const existing = batchJob.items.map((item) => item.file)
        batchJob.reset()
        batchJob.addFiles(existing)
      }
    },
    [batchJob, files, steps],
  )

  const addFiles = useCallback(
    (incoming: File[]) => {
      if (!incoming.length) return
      if (!mergeFirst) {
        if (batchJob.items.length > 0) {
          batchJob.addFiles(incoming)
          setUploadNotice(null)
          return
        }
        if (files.length === 0 && incoming.length === 1) {
          setFiles([incoming[0]])
          setUploadNotice(null)
          return
        }
        const combined = [...files, ...incoming]
        setFiles([])
        batchJob.addFiles(combined)
        setUploadNotice(null)
        return
      }
      const { accepted, skipped } = fitToBudget(files, incoming)
      if (accepted.length) setFiles((current) => [...current, ...accepted])
      setUploadNotice(
        skipped.length
          ? {
              tone: 'warning',
              text: `${skipped.length} file${skipped.length === 1 ? '' : 's'} not added — the request limit is ${MAX_TOTAL_UPLOAD_MB} MB.`,
            }
          : null,
      )
    },
    [batchJob, files, mergeFirst],
  )

  useEffect(() => {
    addFilesRef.current = addFiles
  }, [addFiles])

  const moveFile = (index: number, direction: -1 | 1) => {
    const target = index + direction
    if (target < 0 || target >= files.length) return
    setFiles((current) => {
      const next = [...current]
      ;[next[index], next[target]] = [next[target], next[index]]
      return next
    })
  }

  const applySelectRecipe = (recipe: WorkflowRecipe) => {
    const clone = cloneRecipe(recipe)
    syncFilesForSteps(clone.steps, true)
    setSteps(clone.steps)
    setName(recipe.name)
    setSavedBaseline(recipeSignature(recipe.name, clone.steps))
    setEditingId(recipe.builtin ? null : recipe.id)
    setSelectedId(recipe.id)
    setShared(null)
    setBuilderNotice(null)
    setUploadNotice(null)
    clearChainError()
    job.reset()
    if (window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname)
    }
  }

  const selectRecipe = (recipe: WorkflowRecipe) => {
    guardAction(
      {
        title: 'Discard unsaved workflow changes?',
        description: `Switching to "${recipe.name}" will replace your unsaved workflow steps. You cannot undo this action.`,
        confirmLabel: 'Discard and switch',
        cancelLabel: 'Keep editing',
      },
      () => applySelectRecipe(recipe),
    )
  }

  const addStep = (tool: WorkflowTool) => {
    if (steps.length >= MAX_WORKFLOW_STEPS) {
      setBuilderNotice({
        tone: 'warning',
        text: `A workflow may contain at most ${MAX_WORKFLOW_STEPS} steps.`,
      })
      return
    }
    if (tool === 'merge' && steps.length > 0) {
      setBuilderNotice({ tone: 'warning', text: 'Merge can only be the first workflow step.' })
      return
    }
    if (tool === 'protect' && steps.some((step) => step.tool === 'protect')) {
      setBuilderNotice({ tone: 'warning', text: 'This workflow already has a Protect step.' })
      return
    }
    if (steps[steps.length - 1]?.tool === 'protect') {
      setBuilderNotice({ tone: 'warning', text: 'Protect PDF must remain the final step.' })
      return
    }
    const nextSteps = [...steps, makeStep(tool)]
    syncFilesForSteps(nextSteps)
    setSteps(nextSteps)
    setBuilderNotice(null)
    job.reset()
  }

  const applyStepReorder = useCallback(
    (fromIndex: number, toIndex: number) => {
      const result = reorderSteps(steps, fromIndex, toIndex)
      if (result.error || !result.steps) {
        setBuilderNotice({ tone: 'warning', text: result.error })
        return
      }
      // Same files sync as add/remove: a reorder that flips Merge-first (possible from a
      // crafted shared-hash state) must not strand batch items invisibly.
      syncFilesForSteps(result.steps)
      setSteps(result.steps)
      setBuilderNotice(null)
      job.reset()
    },
    [job, steps, syncFilesForSteps],
  )

  const moveStep = (index: number, direction: -1 | 1) => {
    const target = index + direction
    if (target < 0 || target >= steps.length) return
    applyStepReorder(index, target)
  }

  const handleStepDragStart = useCallback(
    (index: number, stepId: string, event: DragEvent<HTMLElement>) => {
      if (
        focusedStepInputId === stepId ||
        (event.target instanceof HTMLElement && event.target.closest('input, textarea, select'))
      ) {
        event.preventDefault()
        return
      }
      setStepDragIndex(index)
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', String(index))
    },
    [focusedStepInputId],
  )

  const handleStepDragOver = useCallback((index: number, event: DragEvent<HTMLElement>) => {
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    setStepDragOverIndex(index)
  }, [])

  const handleStepDrop = useCallback(
    (targetIndex: number, event: DragEvent<HTMLElement>) => {
      event.preventDefault()
      const raw = event.dataTransfer?.getData('text/plain')
      const from = stepDragIndex ?? (raw !== undefined && raw.trim() !== '' ? Number(raw) : NaN)
      setStepDragIndex(null)
      setStepDragOverIndex(null)
      if (Number.isInteger(from) && from !== targetIndex) {
        applyStepReorder(from, targetIndex)
      }
    },
    [applyStepReorder, stepDragIndex],
  )

  const handleStepDragEnd = useCallback(() => {
    setStepDragIndex(null)
    setStepDragOverIndex(null)
  }, [])

  const removeStep = (index: number) => {
    const nextSteps = steps.filter((_, item) => item !== index)
    syncFilesForSteps(nextSteps)
    setSteps(nextSteps)
    setBuilderNotice(null)
    job.reset()
  }

  const updateOption = (index: number, key: string, value: string | number | boolean) => {
    setSteps((current) =>
      current.map((step, item) => {
        if (item !== index) return step
        if (key === '__compress_mode') {
          // Level and target_kb are mutually exclusive in the backend contract.
          return {
            ...step,
            options: value === 'target' ? { target_kb: 200 } : { level: 'medium' },
          }
        }
        if (step.tool === 'ocr') {
          const currentMode = String(step.options.ocr_mode ?? 'skip') as OcrMode
          const currentPreprocess = Boolean(step.options.preprocess ?? false)
          if (key === 'ocr_mode') {
            const next = transitionOcrMode(
              { ocrMode: currentMode, preprocess: currentPreprocess },
              String(value) as OcrMode,
            )
            return {
              ...step,
              options: {
                ...step.options,
                ocr_mode: next.ocrMode,
                preprocess: next.preprocess,
              },
            }
          }
          if (key === 'preprocess') {
            const next = transitionOcrPreprocess(
              { ocrMode: currentMode, preprocess: currentPreprocess },
              Boolean(value),
            )
            return {
              ...step,
              options: {
                ...step.options,
                ocr_mode: next.ocrMode,
                preprocess: next.preprocess,
              },
            }
          }
        }
        return { ...step, options: { ...step.options, [key]: value } }
      }),
    )
  }

  const saveRecipe = () => {
    if (!name.trim()) {
      setBuilderNotice({ tone: 'warning', text: 'Give this workflow a name first.' })
      return
    }
    const problem = validateSteps(steps)
    if (problem) {
      setBuilderNotice({ tone: 'warning', text: problem })
      return
    }
    const safeSteps = stripSecrets(steps)
    let next: WorkflowRecipe[]
    let id = editingId
    if (editingId && customRecipes.some((recipe) => recipe.id === editingId)) {
      next = customRecipes.map((recipe) =>
        recipe.id === editingId ? { ...recipe, name: name.trim(), steps: safeSteps } : recipe,
      )
    } else {
      id = makeId()
      next = [
        ...customRecipes,
        { id, name: name.trim(), steps: safeSteps, builtin: false },
      ]
    }
    if (!persistCustomRecipes(next)) {
      setBuilderNotice({
        tone: 'danger',
        text: 'Could not save the workflow — browser storage may be full or blocked.',
      })
      return
    }
    setCustomRecipes(next)
    setEditingId(id)
    setSelectedId(id)
    setSavedBaseline(recipeSignature(name.trim(), steps))
    setBuilderNotice({ tone: 'success', text: 'Workflow saved. Passwords are not stored.' })
  }

  const deleteRecipe = (id: string) => {
    const next = customRecipes.filter((recipe) => recipe.id !== id)
    if (!persistCustomRecipes(next)) {
      setBuilderNotice({
        tone: 'danger',
        text: 'Could not delete the workflow — browser storage is unavailable.',
      })
      return
    }
    setCustomRecipes(next)
    if (editingId === id) {
      setEditingId(null)
      setSelectedId(null)
    }
    setBuilderNotice({ tone: 'success', text: 'Workflow deleted.' })
  }

  const copyShareLink = async () => {
    if (validateSteps(steps)) {
      setBuilderNotice({ tone: 'warning', text: 'Finish the workflow before sharing it.' })
      return
    }
    const recipe: WorkflowRecipe = {
      id: editingId ?? 'draft',
      name: name.trim() || 'Custom workflow',
      steps,
    }
    const url = workflowShareUrl(recipe)
    try {
      await navigator.clipboard.writeText(url)
      setBuilderNotice({
        tone: 'success',
        text: 'Share link copied. Passwords are not included.',
      })
    } catch {
      setBuilderNotice({
        tone: 'warning',
        text: 'Could not access the clipboard. The link is in the address bar.',
      })
    }
    window.history.replaceState(null, '', `#r=${encodeWorkflowHash(recipe)}`)
  }

  const importShared = () => {
    if (!shared) return
    guardAction(
      {
        title: 'Discard unsaved workflow changes?',
        description: `Importing "${shared.name}" will replace your unsaved workflow steps. You cannot undo this action.`,
        confirmLabel: 'Discard and import',
        cancelLabel: 'Keep editing',
      },
      applyImportShared,
    )
  }

  const applyImportShared = () => {
    if (!shared) return
    const recipe: WorkflowRecipe = {
      id: makeId(),
      name: shared.name || 'Shared workflow',
      builtin: false,
      steps: shared.steps.map((step) => ({ ...step, id: makeId() })),
    }
    const next = [...customRecipes, recipe]
    if (!persistCustomRecipes(next)) {
      setBuilderNotice({
        tone: 'danger',
        text: 'Could not save the shared workflow — browser storage is unavailable.',
      })
      return
    }
    setCustomRecipes(next)
    setSteps(recipe.steps)
    setName(recipe.name)
    setSavedBaseline(recipeSignature(recipe.name, recipe.steps))
    setEditingId(recipe.id)
    setSelectedId(recipe.id)
    setShared(null)
    setBuilderNotice({ tone: 'success', text: 'Shared workflow saved to My Workflows.' })
    window.history.replaceState(null, '', window.location.pathname)
  }

  const exportRecipeJson = () => {
    const problem = validateSteps(steps)
    if (problem) {
      setBuilderNotice({ tone: 'warning', text: problem })
      return
    }
    const recipe: WorkflowRecipe = {
      id: editingId ?? 'draft',
      name: name.trim() || 'Custom workflow',
      steps,
    }
    const json = serializeRecipeJson(recipe)
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = buildEditedFileName(recipe.name, '.json', 'workflow')
    link.style.display = 'none'
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 0)
    setBuilderNotice({
      tone: 'success',
      text: 'Workflow exported as JSON. Passwords are not included.',
    })
  }

  const handleImportJsonFiles = async (selected: File[]) => {
    const file = selected[0]
    if (!file) return
    if (file.size > 100 * 1024) {
      setBuilderNotice({
        tone: 'danger',
        text: 'This JSON file is too large to be a workflow recipe.',
      })
      return
    }
    let raw: string
    try {
      raw =
        typeof file.text === 'function'
          ? await file.text()
          : await new Promise<string>((resolve, reject) => {
              const reader = new FileReader()
              reader.onload = () => resolve(String(reader.result ?? ''))
              reader.onerror = () => reject(reader.error ?? new Error('Read failed'))
              reader.readAsText(file)
            })
    } catch {
      setBuilderNotice({ tone: 'danger', text: 'Could not read the selected JSON file.' })
      return
    }
    const { recipe, error } = parseRecipeJson(raw)
    if (error || !recipe) {
      setBuilderNotice({ tone: 'danger', text: error ?? 'Invalid workflow JSON file.' })
      return
    }
    const applyImportedRecipe = () => {
      const next = [...customRecipes, recipe]
      if (!persistCustomRecipes(next)) {
        setBuilderNotice({
          tone: 'danger',
          text: 'Could not save the imported workflow — browser storage is unavailable.',
        })
        return
      }
      syncFilesForSteps(recipe.steps, true)
      setCustomRecipes(next)
      setSteps(recipe.steps)
      setName(recipe.name)
      setSavedBaseline(recipeSignature(recipe.name, recipe.steps))
      setEditingId(recipe.id)
      setSelectedId(recipe.id)
      setShared(null)
      setBuilderNotice({
        tone: 'success',
        text: `Imported "${recipe.name}". Passwords are not included.`,
      })
      job.reset()
      if (window.location.hash) {
        window.history.replaceState(null, '', window.location.pathname)
      }
    }
    guardAction(
      {
        title: 'Discard unsaved workflow changes?',
        description: `Importing "${recipe.name}" will replace your unsaved workflow steps. You cannot undo this action.`,
        confirmLabel: 'Discard and import',
        cancelLabel: 'Keep editing',
      },
      applyImportedRecipe,
    )
  }

  const handleRun = () => {
    if (!hasSteps) return
    if (activeRunError) {
      setUploadNotice({ tone: 'warning', text: activeRunError })
      return
    }
    setUploadNotice(null)
    clearChainError()
    clearRecoveryErrors()
    void job.submit({ files, steps })
  }

  const clearBatch = useCallback(() => {
    batchJob.reset()
    setUploadNotice(null)
    clearChainError()
    clearRecoveryErrors()
  }, [batchJob, clearChainError, clearRecoveryErrors])

  const requestClearBatch = useCallback(() => {
    if (!batchJob.hasUnprotectedResults) {
      clearBatch()
      return
    }
    const running = batchJob.isRunning
    guardAction(
      {
        title: running ? 'Stop batch and clear queue?' : 'Discard undownloaded batch results?',
        description: running
          ? 'Files are still processing in Custom Workflows. Clearing the queue will cancel remaining files.'
          : `${batchJob.undownloadedDoneCount} finished ${
              batchJob.undownloadedDoneCount === 1 ? 'file has' : 'files have'
            } not been downloaded yet. Clearing the queue will discard ${
              batchJob.undownloadedDoneCount === 1 ? 'it' : 'them'
            }.`,
        confirmLabel: running ? 'Stop and clear' : 'Discard and clear',
        cancelLabel: running ? 'Keep processing' : 'Keep results',
      },
      clearBatch,
      { force: true },
    )
  }, [
    batchJob.hasUnprotectedResults,
    batchJob.isRunning,
    batchJob.undownloadedDoneCount,
    clearBatch,
    guardAction,
  ])

  const doneBatchItems = useMemo(
    () => batchJob.items.filter((item) => item.status === 'done' && Boolean(item.resultBlob)),
    [batchJob.items],
  )
  const batchChainTools = useMemo(() => {
    if (
      doneBatchItems.length === 0 ||
      doneBatchItems.length > MAX_BATCH_FILES ||
      doneBatchItems.some((item) => (item.resultBlob?.size ?? 0) > MAX_FILE_SIZE_BYTES)
    ) {
      return []
    }
    return getBatchChainableTools({
      route: '/workflows',
      files: doneBatchItems.map((item) => ({
        mimeType: item.resultBlob?.type,
        fileName: item.downloadName ?? item.file.name,
      })),
      totalBytes: doneBatchItems.reduce((sum, item) => sum + (item.resultBlob?.size ?? 0), 0),
    }).all
  }, [doneBatchItems])

  const handleBatchChain = useCallback(
    (item: BatchItem, target: string) =>
      chainResultFile({
        target,
        blob: item.resultBlob ?? null,
        fileName: item.downloadName ?? item.file.name,
        busyKey: `${item.id}:${target}`,
        fallbackName: 'workflow.pdf',
      }),
    [chainResultFile],
  )

  const handleBatchChainAll = useCallback(
    async (items: BatchItem[], target: string) => {
      const filesToStash = items
        .filter(
          (item): item is BatchItem & { resultBlob: Blob } =>
            item.status === 'done' && Boolean(item.resultBlob),
        )
        .map((item) => {
          const itemFileName = item.downloadName ?? item.file.name
          return new File([item.resultBlob], itemFileName, {
            type: item.resultBlob.type || 'application/pdf',
          })
        })
      if (filesToStash.length === 0) return
      await chainResultFiles({
        target,
        files: filesToStash,
        busyKey: `all:${target}`,
      })
    },
    [chainResultFiles],
  )

  const chainTo = useCallback(
    (target: string) =>
      chainResultFile({
        target,
        blob: job.resultBlob,
        fileName: resolvedOutputFileName,
        fallbackName: 'workflow.pdf',
      }),
    [chainResultFile, job.resultBlob, resolvedOutputFileName],
  )

  const handleAdjustSettings = () => {
    setPreviewOpen(false)
    clearChainError()
    job.reset()
  }

  const startOver = () => {
    setFiles([])
    setUploadNotice(null)
    clearChainError()
    resetOutputStem()
    setPreviewOpen(false)
    job.reset()
    batchJob.reset()
  }

  const newWorkflow = () => {
    guardAction(
      {
        title: 'Discard unsaved workflow changes?',
        description:
          'Starting a new workflow will discard your unsaved workflow steps and files. You cannot undo this action.',
        confirmLabel: 'Discard and start new',
        cancelLabel: 'Keep editing',
      },
      applyNewWorkflow,
    )
  }

  const applyNewWorkflow = () => {
    setSteps([])
    setName('')
    setSavedBaseline(recipeSignature('', []))
    setFiles([])
    setEditingId(null)
    setSelectedId(null)
    setShared(null)
    setBuilderNotice(null)
    setUploadNotice(null)
    clearChainError()
    resetOutputStem()
    setPreviewOpen(false)
    job.reset()
    batchJob.reset()
    window.history.replaceState(null, '', window.location.pathname)
  }

  const addDisabled =
    steps.length >= MAX_WORKFLOW_STEPS || steps[steps.length - 1]?.tool === 'protect'
  const isDraftEmpty =
    steps.length === 0 && !name.trim() && files.length === 0 && batchJob.items.length === 0

  const recipesPanel = (
    <div className="rounded-xl border border-card-border bg-surface p-3 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <p className="text-[13px] font-semibold">My Workflows &amp; Presets</p>
          <span className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-muted tabular-nums">
            {recipes.length}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <FilePickerButton
            accept="application/json,.json"
            ariaLabel="Import JSON"
            onFilesSelected={(selected) => void handleImportJsonFiles(selected)}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2 text-[10px] font-semibold text-muted transition-colors hover:bg-surface-2 hover:text-foreground cursor-pointer"
          >
            <Upload className="h-3 w-3" aria-hidden="true" />
            <span>Import JSON</span>
          </FilePickerButton>
          <button
            type="button"
            onClick={exportRecipeJson}
            disabled={Boolean(structuralError)}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-background px-2 text-[10px] font-semibold text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
          >
            <Download className="h-3 w-3" aria-hidden="true" />
            <span>Export JSON</span>
          </button>
        </div>
      </div>
      <div className="mt-2 flex gap-2 overflow-x-auto pb-1 lg:max-h-72 lg:flex-col lg:gap-1.5 lg:overflow-x-visible lg:overflow-y-auto lg:pb-0 lg:pr-1">
        {recipes.map((recipe) => (
          <div key={recipe.id} className="flex shrink-0 items-stretch gap-1 lg:shrink">
            <button
              type="button"
              onClick={() => selectRecipe(recipe)}
              aria-pressed={selectedId === recipe.id}
              className={`min-w-0 flex-1 rounded-full border px-3.5 py-1.5 text-left text-[11px] transition-colors lg:rounded-lg lg:px-2.5 lg:py-2 ${
                selectedId === recipe.id
                  ? 'border-accent bg-accent/10 text-foreground'
                  : 'border-border bg-background hover:bg-surface-2'
              }`}
            >
              <span className="block truncate font-semibold">{recipe.name}</span>
              <span className="mt-0.5 block truncate text-[10px] text-muted">
                {recipe.builtin ? 'Preset' : 'Saved'} · {recipe.steps.length} step
                {recipe.steps.length === 1 ? '' : 's'}
              </span>
            </button>
            {!recipe.builtin && (
              <button
                type="button"
                aria-label={`Delete ${recipe.name}`}
                onClick={() =>
                  guardAction(
                    {
                      title: 'Delete saved workflow?',
                      description: `"${recipe.name}" will be permanently removed from this browser. You cannot undo this action.`,
                      confirmLabel: 'Delete workflow',
                      cancelLabel: 'Keep workflow',
                    },
                    () => deleteRecipe(recipe.id),
                    { force: true },
                  )
                }
                className="flex w-8 shrink-0 items-center justify-center rounded-lg border border-border text-muted hover:border-danger/40 hover:bg-danger-subtle hover:text-danger"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  )

  const builderPanel = (
    <div className="rounded-xl border border-card-border bg-surface p-3 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <p className="text-[13px] font-semibold">Step chain</p>
          <span className="font-mono text-[10px] text-muted tabular-nums">
            {steps.length}/{MAX_WORKFLOW_STEPS}
          </span>
        </div>
        <button
          type="button"
          onClick={newWorkflow}
          disabled={isDraftEmpty}
          className="inline-flex h-9 sm:h-7 items-center rounded-md border border-border bg-background px-2 text-[11px] font-semibold text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
        >
          New workflow
        </button>
      </div>

      <div className="mt-2 flex flex-col gap-2">
        {steps.map((step, index) => {
          const isDragging = stepDragIndex === index
          const isDragTarget = stepDragOverIndex === index
          const isEditingInput = focusedStepInputId === step.id
          const stepFieldErrors = validation.stepErrors[step.id] ?? EMPTY_FIELD_ERRORS
          const hasStepError = Object.keys(stepFieldErrors).length > 0
          return (
            <div
              key={step.id}
              data-testid={`workflow-step-card-${index}`}
              data-invalid={hasStepError ? 'true' : undefined}
              draggable={!isEditingInput}
              onDragStart={(event) => handleStepDragStart(index, step.id, event)}
              onDragOver={(event) => handleStepDragOver(index, event)}
              onDrop={(event) => handleStepDrop(index, event)}
              onDragEnd={handleStepDragEnd}
              onFocusCapture={(event) => {
                if (
                  event.target instanceof HTMLElement &&
                  event.target.closest('input, textarea, select')
                ) {
                  setFocusedStepInputId(step.id)
                }
              }}
              onBlurCapture={(event) => {
                const nextTarget = event.relatedTarget
                if (
                  !(nextTarget instanceof HTMLElement) ||
                  !event.currentTarget.contains(nextTarget) ||
                  !nextTarget.closest('input, textarea, select')
                ) {
                  setFocusedStepInputId((current) => (current === step.id ? null : current))
                }
              }}
              className={`rounded-lg border bg-background p-2 transition-colors ${
                isDragTarget
                  ? 'border-accent ring-2 ring-accent/25'
                  : hasStepError
                    ? 'border-danger/60'
                    : 'border-border'
              } ${isDragging ? 'opacity-60 cursor-grabbing' : isEditingInput ? '' : 'cursor-grab'}`}
            >
              <div className="flex items-center gap-1">
                <span
                  aria-hidden="true"
                  className={`shrink-0 transition-colors ${
                    isDragTarget || isDragging
                      ? 'text-accent cursor-grabbing'
                      : 'text-muted/70 cursor-grab'
                  }`}
                >
                  <GripVertical className="h-3.5 w-3.5" aria-hidden="true" />
                </span>
                {hasStepError && (
                  <AlertCircle className="h-3.5 w-3.5 shrink-0 text-danger" aria-hidden="true" />
                )}
                <span
                  data-testid="workflow-step-tool"
                  className="min-w-0 flex-1 truncate text-[11px] font-semibold"
                >
                  {index + 1}. {TOOL_LABELS[step.tool]}
                </span>
                <button
                  type="button"
                  aria-label={`Move step ${index + 1} up`}
                  disabled={index === 0}
                  onClick={() => moveStep(index, -1)}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded border border-border text-muted disabled:opacity-30 cursor-pointer sm:h-7 sm:w-7"
                >
                  <ArrowUp className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={`Move step ${index + 1} down`}
                  disabled={index === steps.length - 1}
                  onClick={() => moveStep(index, 1)}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded border border-border text-muted disabled:opacity-30 cursor-pointer sm:h-7 sm:w-7"
                >
                  <ArrowDown className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  aria-label={`Remove step ${index + 1}`}
                  onClick={() => removeStep(index)}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded border border-border text-muted hover:border-danger/40 hover:text-danger cursor-pointer sm:h-7 sm:w-7"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="mt-1.5">
                <StepOptions
                  step={step}
                  fieldErrors={stepFieldErrors}
                  onChange={(key, value) => updateOption(index, key, value)}
                  ocrLanguages={ocrLanguages}
                  maxOcrLanguages={maxOcrLanguages}
                />
              </div>
            </div>
          )
        })}
      </div>

      <select
        aria-label="Add step"
        value=""
        disabled={addDisabled}
        onChange={(event) => {
          if (event.target.value) addStep(event.target.value as WorkflowTool)
          event.target.value = ''
        }}
        className="mt-2 h-9 w-full rounded-lg border border-input-border bg-background px-2 text-xs disabled:opacity-50"
      >
        <option value="">Add a step…</option>
        {ADD_ORDER.map((tool) => (
          <option
            key={tool}
            value={tool}
            disabled={
              (tool === 'merge' && steps.length > 0) ||
              (tool === 'protect' && steps.some((step) => step.tool === 'protect'))
            }
          >
            {TOOL_LABELS[tool]}
          </option>
        ))}
      </select>

      <div className="mt-3 flex flex-col gap-2 border-t border-border pt-3">
        <FormField
          label="Workflow name"
          className="flex flex-col gap-1 min-w-0"
          labelClassName="text-[11px] font-medium text-muted"
        >
          {(fieldProps) => (
            <input
              {...fieldProps}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Name this workflow"
              className="h-9 rounded-lg border border-input-border bg-background px-2.5 text-xs"
            />
          )}
        </FormField>
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={saveRecipe}
            className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-border bg-surface px-2 text-[11px] font-semibold hover:bg-surface-2"
          >
            <Save className="h-3.5 w-3.5" />
            {editingId ? 'Update' : 'Save Workflow'}
          </button>
          <button
            type="button"
            onClick={() => void copyShareLink()}
            disabled={Boolean(validateSteps(steps))}
            className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-border bg-surface px-2 text-[11px] font-semibold hover:bg-surface-2 disabled:opacity-50"
          >
            <Link2 className="h-3.5 w-3.5" />
            Copy Share Link
          </button>
        </div>
        <NoticeCallout notice={builderNotice} />
      </div>
    </div>
  )

  const inputPanel = isBatchMode ? (
    <div
      ref={workspaceRef}
      tabIndex={-1}
      role="region"
      aria-label="Workflow batch workspace"
      className="flex flex-col gap-3 focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
    >
      <div className="rounded-xl border border-card-border bg-surface px-3.5 py-2.5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-semibold text-muted">Pipeline</span>
            <Pipeline steps={steps} stepErrors={validation.stepErrors} />
          </div>
          <span className="font-mono text-[10px] text-muted">
            {batchJob.isRunning
              ? 'Running'
              : batchJob.summary.done === batchJob.summary.total && batchJob.summary.total > 0
                ? 'Done'
                : 'Ready'}
          </span>
        </div>
      </div>

      <BatchQueuePanel
        batchJob={batchJob}
        canStart={!batchRunError}
        disabledReason={batchRunError}
        zipStem={zipStem}
        onZipStemChange={setZipStem}
        resolvedZipName={resolvedZipName}
        onClear={requestClearBatch}
        onRemove={batchJob.removeFile}
        route="/workflows"
        chainableTools={batchChainTools}
        busyChainAllTarget={busyChainAllTarget}
        onChainAll={(href) => void handleBatchChainAll(doneBatchItems, href)}
        busyChainKey={chainBusy}
        busyRecoveryItemId={recovery.busyItemId}
        onChainItem={(batchItem, href) => void handleBatchChain(batchItem, href)}
        onRecoverItem={(batchItem, code) =>
          void recovery.handoff(code, batchItem.file, `batch:${batchItem.id}`)
        }
        recoveryError={recovery.error}
        onDismissRecoveryError={() => recovery.clearError()}
        chainError={chainError}
        onDismissChainError={clearChainError}
        listClassName="flex max-h-[60vh] flex-col gap-2 overflow-y-auto p-3"
        queueHeader={
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
            <div className="flex items-center gap-2">
              <p className="text-[13px] font-semibold">Batch queue</p>
              <span className="font-mono text-[10px] text-muted tabular-nums">
                {formatBytes(batchTotalSize)} total
              </span>
            </div>
            <span className="font-mono text-[10px] text-muted">
              Up to {MAX_FILE_SIZE_MB} MB per file · {MAX_BATCH_FILES} files max
            </span>
          </div>
        }
        queueFooter={
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-background/50 px-3.5 py-2.5">
            <FilePickerButton
              accept="application/pdf,.pdf"
              multiple
              disabled={batchJob.isRunning}
              onFilesSelected={(incoming) => batchJob.addFiles(incoming)}
              className={`inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 text-[11px] font-semibold transition-colors ${
                batchJob.isRunning
                  ? 'cursor-not-allowed opacity-50'
                  : 'cursor-pointer hover:bg-surface-2'
              }`}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Add more PDFs</span>
            </FilePickerButton>
            <span className="text-[10px] text-muted">
              One request per file. Concurrency: {batchConcurrency}.
            </span>
          </div>
        }
      />
    </div>
  ) : job.isDone && job.downloadUrl ? (
    <div className="rounded-xl border border-card-border bg-surface px-5 py-10 text-center shadow-sm">
      <ResultCompletionCard
        route="/workflows"
        title="Workflow complete"
        body="The final PDF is ready. Download it and check the result before sharing."
        headingRef={doneHeadingRef}
        downloadUrl={job.downloadUrl}
        downloadLabel="Download PDF"
        resultBlob={job.resultBlob}
        stem={outputStem}
        extension={outputExtension}
        resolvedFileName={resolvedOutputFileName}
        onStemChange={setOutputStem}
        onPreview={() => setPreviewOpen(true)}
        previewLabel="Preview"
        onAdjustSettings={handleAdjustSettings}
        secondaryActions={
          <>
            <button
              type="button"
              onClick={startOver}
              className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl border border-border px-4 text-sm font-semibold hover:bg-surface-2 transition-colors cursor-pointer"
            >
              <RotateCcw className="h-4 w-4" aria-hidden="true" />
              <span>Run another file</span>
            </button>
            <button
              type="button"
              onClick={newWorkflow}
              className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl px-4 text-sm font-medium text-muted hover:text-foreground hover:bg-surface-2 transition-colors cursor-pointer"
            >
              <span>New workflow</span>
            </button>
          </>
        }
        busyChainTarget={chainBusy}
        onChain={(href) => void chainTo(href)}
        footer={<NoticeCallout notice={chainNotice} className="mt-3 w-full max-w-md text-left" />}
      />
    </div>
  ) : job.isSubmitting ? (
    <div className="rounded-xl border border-card-border bg-surface px-4 py-4 shadow-sm">
      <ProgressBar message="Running the workflow..." />
    </div>
  ) : (
    <div
      ref={workspaceRef}
      tabIndex={-1}
      role="region"
      aria-label="Workflow workspace"
      className="flex flex-col gap-3 focus:outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
    >
      <div className="rounded-xl border border-card-border bg-surface p-3 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-[13px] font-semibold">Input PDFs</p>
          <span className="font-mono text-[10px] text-muted">
            {mergeFirst
              ? `${formatBytes(totalSize)} / ${MAX_TOTAL_UPLOAD_MB} MB`
              : `Up to ${MAX_FILE_SIZE_MB} MB per file · ${MAX_BATCH_FILES} files max`}
          </span>
        </div>
        <div className="mt-2">
          <DropZone
            onFileAccepted={(file) => addFiles([file])}
            onFilesAccepted={addFiles}
            multiple
            accept={{ 'application/pdf': ['.pdf'] }}
            placeholderText={
              mergeFirst ? 'Drop 2 or more PDFs for Merge' : 'Drop one or more PDFs here'
            }
          />
        </div>
        <p className="mt-2 text-[11px] text-muted">
          {mergeFirst
            ? `Merge is the first step, so this workflow accepts 2 or more PDFs. ${MAX_TOTAL_UPLOAD_MB} MB combined limit.`
            : `Drop 1 PDF for a single run, or 2–${MAX_BATCH_FILES} PDFs to run a batch queue (${MAX_FILE_SIZE_MB} MB per file).`}
        </p>
        <NoticeCallout notice={uploadNotice} className="mt-2" />
        {files.length > 0 && (
          <ul className="mt-2 flex flex-col gap-1">
            {files.map((file, index) => (
              <li
                key={`${file.name}-${file.size}-${file.lastModified}-${index}`}
                className="flex items-center gap-2 rounded-lg border border-border bg-background px-2 py-1.5 text-[11px]"
              >
                {mergeFirst ? (
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-surface-2 font-mono text-[10px] font-semibold text-muted">
                    {index + 1}
                  </span>
                ) : (
                  <FileText className="h-3.5 w-3.5 shrink-0 text-accent" />
                )}
                <span className="min-w-0 flex-1 truncate">{file.name}</span>
                <span className="shrink-0 font-mono text-[10px] text-muted">
                  {formatBytes(file.size)}
                </span>
                {mergeFirst && (
                  <>
                    <button
                      type="button"
                      aria-label={`Move ${file.name} up`}
                      title="Move up"
                      disabled={index === 0}
                      onClick={() => moveFile(index, -1)}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded border border-border text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:opacity-30 cursor-pointer sm:h-7 sm:w-7"
                    >
                      <ArrowUp className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Move ${file.name} down`}
                      title="Move down"
                      disabled={index === files.length - 1}
                      onClick={() => moveFile(index, 1)}
                      className="flex h-9 w-9 shrink-0 items-center justify-center rounded border border-border text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:opacity-30 cursor-pointer sm:h-7 sm:w-7"
                    >
                      <ArrowDown className="h-3.5 w-3.5" />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  aria-label={`Remove ${file.name}`}
                  onClick={() => {
                    setFiles((current) => current.filter((_, item) => item !== index))
                    setUploadNotice(null)
                  }}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded border border-border text-muted transition-colors hover:border-danger/40 hover:text-danger cursor-pointer sm:h-7 sm:w-7"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="rounded-xl border border-card-border bg-surface p-3 shadow-sm">
        <div className="flex items-center justify-between gap-2">
          <p className="text-[13px] font-semibold">Pipeline</p>
          <span className="font-mono text-[10px] text-muted">
            {steps.length} step{steps.length === 1 ? '' : 's'}
          </span>
        </div>
        <div className="mt-2">
          <Pipeline steps={steps} stepErrors={validation.stepErrors} />
        </div>
        <div className="mt-3 flex flex-col gap-2">
          <LiveStatusRegion politeness="polite" visuallyHidden={!displayRunError}>
            {displayRunError && (
              <p
                className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-[11px] ${
                  displayRunErrorIsDanger
                    ? 'border-danger/40 bg-danger-subtle text-danger'
                    : 'border-warning/40 bg-warning-subtle text-warning'
                }`}
              >
                {displayRunErrorIsDanger ? (
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                )}
                <span>{displayRunError}</span>
              </p>
            )}
          </LiveStatusRegion>
          <button
            type="button"
            onClick={handleRun}
            disabled={!canRunWorkflow}
            className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 text-sm font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-50"
          >
            {job.isSubmitting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Play className="h-4 w-4" />
            )}
            {job.isSubmitting ? 'Running workflow…' : 'Run Workflow'}
          </button>
          <p className="text-center text-[10px] text-muted">
            One synchronous request. Intermediate files are deleted as the chain advances.
          </p>
        </div>
      </div>

      {job.isError && (
        <div
          ref={errorRef}
          tabIndex={-1}
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-danger/40 bg-danger-subtle px-3 py-2 text-xs font-semibold text-danger focus:outline-none"
        >
          <p className="flex min-w-0 flex-1 items-start gap-2">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{job.submitError || 'The workflow could not be completed.'}</span>
          </p>
          {isRecoveryCode(job.errorCode) && !mergeFirst && files.length === 1 && (() => {
            const recoveryCode = job.errorCode
            const isRepair = recoveryCode === 'CORRUPT_PDF'
            const RecoveryIcon = isRepair ? Wrench : Unlock
            const busyLabel = isRepair ? 'Opening Repair PDF...' : 'Opening Unlock PDF...'
            const idleLabel = isRepair ? 'Repair PDF' : 'Unlock this PDF'
            return (
              <button
                type="button"
                disabled={recovery.busyKey !== null}
                onClick={() => void recovery.handoff(recoveryCode, files[0], 'single')}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-accent px-3 text-[11px] font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
              >
                <RecoveryIcon className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{recovery.busyKey === 'single' ? busyLabel : idleLabel}</span>
              </button>
            )
          })()}
        </div>
      )}
      {job.isError && recovery.error && (
        <AlertBanner onDismiss={() => recovery.clearError()}>{recovery.error}</AlertBanner>
      )}
    </div>
  )

  return (
    <>
      <ToolPageLayout
        icon={<WorkflowIcon className="h-5 w-5" />}
        title="Custom Workflows"
        subtitle="Chain PDF tools once, then run them across one or many PDFs."
        active
      >
        <LiveStatusRegion
          politeness="polite"
          message={
            job.isSubmitting
              ? 'Running the workflow...'
              : job.isDone && job.downloadUrl
                ? 'Workflow complete. Your PDF is ready to download.'
                : ''
          }
        />
        <LiveStatusRegion
          politeness="assertive"
          message={
            job.isError
              ? `Workflow failed. ${job.submitError || 'The workflow could not be completed.'}`
              : ''
          }
        />
        {shared && (
          <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-accent/40 bg-accent-subtle px-3 py-2.5 text-xs">
            <span className="min-w-0 flex-1">
              Shared workflow <strong>{shared.name}</strong> loaded. Passwords are not included.
            </span>
            <button
              type="button"
              onClick={importShared}
              className="inline-flex h-8 items-center rounded-lg bg-accent px-3 text-[11px] font-semibold text-accent-foreground"
            >
              Save to My Workflows
            </button>
            <button
              type="button"
              onClick={() => {
                setShared(null)
                if (window.location.hash) {
                  window.history.replaceState(null, '', window.location.pathname)
                }
              }}
              className="inline-flex h-8 items-center rounded-lg border border-border px-3 text-[11px] font-semibold"
            >
              Dismiss
            </button>
          </div>
        )}

        <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-[360px_minmax(0,1fr)]">
          {/* The shell's scrollport is the only one: the recipe list used to nest its own
              sticky max-height region, which scrolled independently of the workspace. */}
          <aside className="order-1 flex min-w-0 flex-col gap-3">
            {recipesPanel}
            {builderPanel}
            <p className="text-center text-[10px] leading-relaxed text-muted">
              Workflows are stored only in this browser. Share links contain the step recipe,
              never passwords or files.
            </p>
          </aside>

          <section ref={sectionRef} className="order-2 min-w-0">
            {inputPanel}
          </section>
        </div>
      </ToolPageLayout>

      {job.isDone && job.downloadUrl && (
        <PdfPreviewModal
          isOpen={previewOpen}
          onClose={() => setPreviewOpen(false)}
          pdfUrl={job.downloadUrl}
          fileName={resolvedOutputFileName}
        />
      )}

      <ConfirmDialog {...dirtyDialogProps} />
    </>
  )
}
