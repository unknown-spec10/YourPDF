'use client'

import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Download,
  Eye,
  FileText,
  Link2,
  Loader2,
  Play,
  RotateCcw,
  Save,
  Trash2,
  Workflow as WorkflowIcon,
  X,
} from 'lucide-react'

import DropZone from '@/components/DropZone'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import ProgressBar from '@/components/ProgressBar'
import ChainBar from '@/components/tool/ChainBar'
import LiveStatusRegion from '@/components/tool/LiveStatusRegion'
import ToolPageLayout from '@/components/tool/ToolPageLayout'
import FormField from '@/components/tool/FormField'
import { useFileJob } from '@/hooks/useFileJob'
import { useJobFocus } from '@/hooks/useJobFocus'
import { submitJob } from '@/lib/api'
import { handoffResultFile } from '@/lib/chainHandoff'
import { takeFile } from '@/lib/handoff'
import {
  MAX_TOTAL_UPLOAD_BYTES,
  MAX_TOTAL_UPLOAD_MB,
  TARGET_KB_MAX,
  TARGET_KB_MIN,
  fitToBudget,
  totalBytes,
} from '@/lib/limits'
import { formatBytes } from '@/lib/format'
import OcrLanguagePicker from '@/components/ocr/OcrLanguagePicker'
import {
  OCR_MODE_OPTIONS,
  formatLanguageCodes,
  parseLanguageCodes,
  useOcrLanguages,
  type OcrLanguageOption,
} from '@/lib/ocr'
import {
  BUILTIN_RECIPES,
  MAX_WORKFLOW_STEPS,
  TOOL_LABELS,
  cloneRecipe,
  decodeWorkflowHash,
  encodeWorkflowHash,
  loadCustomRecipes,
  makeId,
  makeStep,
  persistCustomRecipes,
  stripSecrets,
  validateSteps,
  workflowShareUrl,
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
  'unlock',
  'protect',
]

const PAGE_NUMBER_POSITIONS = [
  ['bottom-left', 'Footer left'],
  ['bottom-center', 'Footer center'],
  ['bottom-right', 'Footer right'],
  ['top-left', 'Header left'],
  ['top-center', 'Header center'],
  ['top-right', 'Header right'],
] as const

interface RunArgs {
  files: File[]
  steps: WorkflowStep[]
}

const submitter = ({ files, steps }: RunArgs) => {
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
        return { tool, options: normalized }
      }),
    ),
  )
  return submitJob('/api/v1/workflow/run', form)
}

function StepOptions({
  step,
  onChange,
  ocrLanguages,
  maxOcrLanguages,
}: {
  step: WorkflowStep
  onChange: (key: string, value: string | number | boolean) => void
  ocrLanguages: readonly OcrLanguageOption[]
  maxOcrLanguages: number
}) {
  const preprocessId = useId()

  if (step.tool === 'merge') {
    return (
      <p className="text-[11px] text-muted">
        Combines every uploaded PDF in the order you list them.
      </p>
    )
  }

  if (step.tool === 'split_range') {
    return (
      <label className="flex items-center justify-between gap-2 text-[11px] text-muted">
        <span>Pages</span>
        <input
          aria-label="Extract pages range"
          value={String(step.options.pages ?? '')}
          onChange={(event) => onChange('pages', event.target.value)}
          placeholder="e.g. 1-3, 5"
          className="h-8 w-28 rounded-md border border-input-border bg-background px-2 font-mono text-xs text-foreground"
        />
      </label>
    )
  }

  if (step.tool === 'organize') {
    return (
      <label className="flex items-center justify-between gap-2 text-[11px] text-muted">
        <span>Page order</span>
        <input
          aria-label="Organize page order"
          value={String(step.options.page_order ?? '')}
          onChange={(event) => onChange('page_order', event.target.value)}
          placeholder="e.g. 2, 1, 3-"
          className="h-8 w-28 rounded-md border border-input-border bg-background px-2 font-mono text-xs text-foreground"
        />
      </label>
    )
  }

  if (step.tool === 'compress') {
    const isTarget = step.options.target_kb !== undefined
    return (
      <div className="flex flex-col gap-1.5">
        <label className="flex items-center justify-between gap-2 text-[11px] text-muted">
          <span>Compression</span>
          <select
            aria-label="Step compression mode"
            value={isTarget ? 'target' : 'level'}
            onChange={(event) => onChange('__compress_mode', event.target.value)}
            className="h-8 rounded-md border border-input-border bg-background px-2 text-xs text-foreground"
          >
            <option value="level">Quality preset</option>
            <option value="target">Target size</option>
          </select>
        </label>
        {isTarget ? (
          <label className="flex items-center justify-between gap-2 text-[11px] text-muted">
            <span>Target (KB)</span>
            <input
              type="number"
              min={TARGET_KB_MIN}
              max={TARGET_KB_MAX}
              value={step.options.target_kb === undefined ? '' : String(step.options.target_kb)}
              onChange={(event) => onChange('target_kb', event.target.value)}
              className="h-8 w-24 rounded-md border border-input-border bg-background px-2 text-xs text-foreground tabular-nums"
            />
          </label>
        ) : (
          <label className="flex items-center justify-between gap-2 text-[11px] text-muted">
            <span>Level</span>
            <select
              aria-label="Step compression level"
              value={String(step.options.level ?? 'medium')}
              onChange={(event) => onChange('level', event.target.value)}
              className="h-8 rounded-md border border-input-border bg-background px-2 text-xs text-foreground"
            >
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </label>
        )}
      </div>
    )
  }

  if (step.tool === 'rotate') {
    return (
      <FormField
        label="Angle (all pages)"
        layout="inline"
        className="flex items-center justify-between gap-2 text-[11px] text-muted"
        labelClassName="text-[11px] text-muted"
      >
        {(fieldProps) => (
          <select
            {...fieldProps}
            value={String(step.options.angle ?? 90)}
            onChange={(event) => onChange('angle', Number(event.target.value))}
            className="h-8 rounded-md border border-input-border bg-background px-2 text-xs text-foreground"
          >
            <option value="90">90°</option>
            <option value="180">180°</option>
            <option value="270">270°</option>
          </select>
        )}
      </FormField>
    )
  }

  if (step.tool === 'watermark') {
    return (
      <div className="flex flex-col gap-1.5">
        <FormField
          label="Watermark text"
          className="flex flex-col gap-1 min-w-0"
          labelClassName="text-[10px] text-muted"
        >
          {(fieldProps) => (
            <input
              {...fieldProps}
              value={String(step.options.text ?? '')}
              onChange={(event) => onChange('text', event.target.value)}
              placeholder="Watermark text"
              className="h-8 rounded-md border border-input-border bg-background px-2 text-xs"
            />
          )}
        </FormField>
        <div className="grid grid-cols-2 gap-1.5">
          <FormField
            label="Opacity"
            className="flex flex-col gap-1 min-w-0"
            labelClassName="text-[10px] text-muted"
          >
            {(fieldProps) => (
              <input
                {...fieldProps}
                type="number"
                min={0.05}
                max={1}
                step={0.05}
                value={Number(step.options.opacity ?? 0.3)}
                onChange={(event) => onChange('opacity', Number(event.target.value))}
                className="h-7 w-full rounded-md border border-input-border bg-background px-1.5 text-xs"
              />
            )}
          </FormField>
          <FormField
            label="Pages"
            className="flex flex-col gap-1 min-w-0"
            labelClassName="text-[10px] text-muted"
          >
            {(fieldProps) => (
              <input
                {...fieldProps}
                value={String(step.options.pages ?? 'all')}
                onChange={(event) => onChange('pages', event.target.value)}
                placeholder="pages: all"
                className="h-7 w-full rounded-md border border-input-border bg-background px-1.5 text-[10px]"
              />
            )}
          </FormField>
        </div>
      </div>
    )
  }

  if (step.tool === 'page_numbers') {
    return (
      <label className="flex items-center justify-between gap-2 text-[11px] text-muted">
        <span>Position</span>
        <select
          aria-label="Page number position"
          value={String(step.options.position ?? 'bottom-center')}
          onChange={(event) => onChange('position', event.target.value)}
          className="h-8 rounded-md border border-input-border bg-background px-2 text-xs text-foreground"
        >
          {PAGE_NUMBER_POSITIONS.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
    )
  }

  if (step.tool === 'ocr') {
    const selectedLangs = parseLanguageCodes(String(step.options.language ?? 'eng'))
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
        <label className="flex items-center justify-between gap-2 text-[11px] text-muted">
          <span>OCR mode</span>
          <select
            aria-label="Workflow OCR mode"
            value={String(step.options.ocr_mode ?? 'skip')}
            onChange={(event) => onChange('ocr_mode', event.target.value)}
            className="h-8 rounded-md border border-input-border bg-background px-2 text-xs text-foreground"
          >
            {OCR_MODE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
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
        <label htmlFor={preprocessId} className="flex items-center gap-2 text-[11px] text-muted">
          <input
            id={preprocessId}
            type="checkbox"
            checked={step.options.preprocess !== false}
            onChange={(event) => onChange('preprocess', event.target.checked)}
            className="h-3.5 w-3.5 accent-accent"
          />
          <span>Deskew and remove shadows first</span>
        </label>
      </div>
    )
  }

  return (
    <label className="flex flex-col gap-1 text-[11px] text-muted">
      <span>Password (never saved or shared)</span>
      <input
        type="password"
        aria-label={`${TOOL_LABELS[step.tool]} password`}
        value={String(step.options.password ?? '')}
        onChange={(event) => onChange('password', event.target.value)}
        placeholder="Enter when running"
        className="h-8 rounded-md border border-input-border bg-background px-2 text-xs"
      />
    </label>
  )
}

function Pipeline({ steps }: { steps: WorkflowStep[] }) {
  if (!steps.length) {
    return <p className="text-xs text-muted">Add a step to see the pipeline.</p>
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5" aria-label="Workflow pipeline">
      {steps.map((step, index) => (
        <span key={step.id} className="flex items-center gap-1.5">
          <span className="inline-flex items-center rounded-full border border-border bg-surface px-2.5 py-1 text-[11px] font-semibold">
            {index + 1}. {TOOL_LABELS[step.tool]}
          </span>
          {index < steps.length - 1 && <span className="text-muted">→</span>}
        </span>
      ))}
    </div>
  )
}

export default function WorkflowsPage() {
  const router = useRouter()
  const { languages: ocrLanguages, maxLanguages: maxOcrLanguages } = useOcrLanguages()
  const [steps, setSteps] = useState<WorkflowStep[]>([])
  const [name, setName] = useState('')
  const [files, setFiles] = useState<File[]>([])
  const [customRecipes, setCustomRecipes] = useState<WorkflowRecipe[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [shared, setShared] = useState<WorkflowRecipe | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [shareMessage, setShareMessage] = useState<string | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [chainBusy, setChainBusy] = useState<string | null>(null)

  const job = useFileJob<RunArgs>(submitter)
  const sectionRef = useRef<HTMLElement>(null)
  const doneHeadingRef = useRef<HTMLHeadingElement>(null)
  const errorRef = useRef<HTMLParagraphElement>(null)
  const workspaceRef = useRef<HTMLDivElement>(null)

  useJobFocus({
    isSubmitting: job.isSubmitting,
    isDone: job.isDone && Boolean(job.downloadUrl),
    isError: job.isError,
    containerRef: sectionRef,
    targets: {
      done: doneHeadingRef,
      error: errorRef,
      idle: workspaceRef,
    },
  })

  const mergeFirst = steps[0]?.tool === 'merge'
  const activeFiles = useMemo(() => (mergeFirst ? files : files.slice(0, 1)), [mergeFirst, files])
  const pausedFiles = useMemo(() => (mergeFirst ? [] : files.slice(1)), [mergeFirst, files])
  const totalSize = totalBytes(activeFiles)
  const overBudget = totalSize > MAX_TOTAL_UPLOAD_BYTES

  const structuralError = validateSteps(steps)
  const missingPassword = steps.find(
    (step) =>
      (step.tool === 'unlock' || step.tool === 'protect') &&
      !String(step.options.password ?? '').trim(),
  )
  const fileError = steps.length
    ? mergeFirst
      ? activeFiles.length < 2
        ? 'Merge needs at least 2 PDFs.'
        : null
      : activeFiles.length !== 1
        ? 'This workflow starts with a single-PDF step, so upload exactly one PDF.'
        : null
    : null
  const runError =
    structuralError ??
    (missingPassword ? `${TOOL_LABELS[missingPassword.tool]} needs a password.` : null) ??
    fileError ??
    (overBudget
      ? `These files total ${formatBytes(totalSize)}, over the ${MAX_TOTAL_UPLOAD_MB} MB limit.`
      : null)

  const recipes = useMemo(
    () => [...BUILTIN_RECIPES, ...customRecipes],
    [customRecipes],
  )

  useEffect(() => {
    setCustomRecipes(loadCustomRecipes())

    const incoming = decodeWorkflowHash(window.location.hash)
    if (incoming) {
      setSteps(incoming.steps)
      setName(incoming.name)
      setShared(incoming)
      setEditingId(null)
      setSelectedId(null)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    void takeFile('/workflows').then((handed) => {
      if (!cancelled && handed) setFiles([handed])
    })
    return () => {
      cancelled = true
    }
  }, [])

  const addFiles = useCallback(
    (incoming: File[]) => {
      if (!incoming.length) return
      if (!mergeFirst) {
        setFiles((current) => [incoming[0], ...current.slice(1)])
        setMessage(null)
        return
      }
      const { accepted, skipped } = fitToBudget(files, incoming)
      if (accepted.length) setFiles((current) => [...current, ...accepted])
      setMessage(
        skipped.length
          ? `${skipped.length} file${skipped.length === 1 ? '' : 's'} not added — the request limit is ${MAX_TOTAL_UPLOAD_MB} MB.`
          : null,
      )
    },
    [files, mergeFirst],
  )

  const moveFile = (index: number, direction: -1 | 1) => {
    const target = index + direction
    if (target < 0 || target >= files.length) return
    setFiles((current) => {
      const next = [...current]
      ;[next[index], next[target]] = [next[target], next[index]]
      return next
    })
  }

  const removeExtraFiles = () => {
    setFiles((current) => current.slice(0, 1))
  }

  const selectRecipe = (recipe: WorkflowRecipe) => {
    const clone = cloneRecipe(recipe)
    setSteps(clone.steps)
    setName(recipe.name)
    setEditingId(recipe.builtin ? null : recipe.id)
    setSelectedId(recipe.id)
    setShared(null)
    setMessage(null)
    setShareMessage(null)
    job.reset()
    if (window.location.hash) {
      window.history.replaceState(null, '', window.location.pathname)
    }
  }

  const addStep = (tool: WorkflowTool) => {
    if (steps.length >= MAX_WORKFLOW_STEPS) {
      setMessage(`A workflow may contain at most ${MAX_WORKFLOW_STEPS} steps.`)
      return
    }
    if (tool === 'merge' && steps.length > 0) {
      setMessage('Merge can only be the first workflow step.')
      return
    }
    if (tool === 'protect' && steps.some((step) => step.tool === 'protect')) {
      setMessage('This workflow already has a Protect step.')
      return
    }
    if (steps[steps.length - 1]?.tool === 'protect') {
      setMessage('Protect PDF must remain the final step.')
      return
    }
    setSteps((current) => [...current, makeStep(tool)])
    setMessage(null)
    setShareMessage(null)
    job.reset()
  }

  const moveStep = (index: number, direction: -1 | 1) => {
    const target = index + direction
    if (target < 0 || target >= steps.length) return
    setSteps((current) => {
      const next = [...current]
      ;[next[index], next[target]] = [next[target], next[index]]
      return next
    })
    job.reset()
  }

  const removeStep = (index: number) => {
    setSteps((current) => current.filter((_, item) => item !== index))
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
          if (key === 'ocr_mode' && value !== 'skip') {
            // Scan cleanup preserves digital pages, so non-skip modes cannot combine with preprocess.
            return {
              ...step,
              options: { ...step.options, ocr_mode: value, preprocess: false },
            }
          }
          if (key === 'preprocess' && value === true && step.options.ocr_mode && step.options.ocr_mode !== 'skip') {
            return {
              ...step,
              options: { ...step.options, preprocess: true, ocr_mode: 'skip' },
            }
          }
        }
        return { ...step, options: { ...step.options, [key]: value } }
      }),
    )
  }

  const saveRecipe = () => {
    if (!name.trim()) {
      setMessage('Give this workflow a name first.')
      return
    }
    const problem = validateSteps(steps)
    if (problem) {
      setMessage(problem)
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
      setMessage('Could not save the workflow — browser storage may be full or blocked.')
      return
    }
    setCustomRecipes(next)
    setEditingId(id)
    setSelectedId(id)
    setMessage('Workflow saved. Passwords are not stored.')
  }

  const deleteRecipe = (id: string) => {
    const next = customRecipes.filter((recipe) => recipe.id !== id)
    if (!persistCustomRecipes(next)) {
      setMessage('Could not delete the workflow — browser storage is unavailable.')
      return
    }
    setCustomRecipes(next)
    if (editingId === id) {
      setEditingId(null)
      setSelectedId(null)
    }
    setMessage('Workflow deleted.')
  }

  const copyShareLink = async () => {
    if (validateSteps(steps)) {
      setMessage('Finish the workflow before sharing it.')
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
      setShareMessage('Share link copied. Passwords are not included.')
    } catch {
      setShareMessage('Could not access the clipboard. The link is in the address bar.')
    }
    window.history.replaceState(null, '', `#r=${encodeWorkflowHash(recipe)}`)
  }

  const importShared = () => {
    if (!shared) return
    const recipe: WorkflowRecipe = {
      id: makeId(),
      name: shared.name || 'Shared workflow',
      builtin: false,
      steps: shared.steps.map((step) => ({ ...step, id: makeId() })),
    }
    const next = [...customRecipes, recipe]
    if (!persistCustomRecipes(next)) {
      setMessage('Could not save the shared workflow — browser storage is unavailable.')
      return
    }
    setCustomRecipes(next)
    setSteps(recipe.steps)
    setName(recipe.name)
    setEditingId(recipe.id)
    setSelectedId(recipe.id)
    setShared(null)
    setMessage('Shared workflow saved to My Workflows.')
    window.history.replaceState(null, '', window.location.pathname)
  }

  const handleRun = () => {
    if (runError) {
      setMessage(runError)
      return
    }
    setMessage(null)
    void job.submit({ files: activeFiles, steps })
  }

  const chainTo = async (target: string) => {
    setChainBusy(target)
    setMessage(null)
    try {
      const handed = await handoffResultFile(
        target,
        job.resultBlob,
        job.fileName,
        (href) => router.push(href),
        'workflow.pdf',
      )
      if (!handed) {
        setMessage(
          'This result is too large for another tool (30 MB limit). Download it and open it there manually.',
        )
      }
    } catch {
      // IndexedDB quota/unavailable: surface instead of failing silently.
      setMessage(
        'Could not prepare this result for the next tool. Download it and open it there manually.',
      )
    } finally {
      setChainBusy(null)
    }
  }

  const startOver = () => {
    setFiles([])
    setPreviewOpen(false)
    job.reset()
  }

  const newWorkflow = () => {
    setSteps([])
    setName('')
    setFiles([])
    setEditingId(null)
    setSelectedId(null)
    setShared(null)
    setMessage(null)
    setShareMessage(null)
    setPreviewOpen(false)
    job.reset()
    window.history.replaceState(null, '', window.location.pathname)
  }

  const addDisabled =
    steps.length >= MAX_WORKFLOW_STEPS || steps[steps.length - 1]?.tool === 'protect'

  const recipesPanel = (
    <div className="rounded-xl border border-card-border bg-surface p-3 shadow-sm">
      <div className="flex items-center justify-between">
        <p className="text-[13px] font-semibold">My Workflows &amp; Presets</p>
        <span className="font-mono text-[10px] text-muted">{recipes.length}</span>
      </div>
      <div className="mt-2 flex max-h-72 flex-col gap-1.5 overflow-y-auto pr-1">
        {recipes.map((recipe) => (
          <div key={recipe.id} className="flex items-stretch gap-1">
            <button
              type="button"
              onClick={() => selectRecipe(recipe)}
              aria-pressed={selectedId === recipe.id}
              className={`min-w-0 flex-1 rounded-lg border px-2.5 py-2 text-left text-[11px] transition-colors ${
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
                onClick={() => deleteRecipe(recipe.id)}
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
        <p className="text-[13px] font-semibold">Step chain</p>
        <span className="font-mono text-[10px] text-muted">
          {steps.length}/{MAX_WORKFLOW_STEPS}
        </span>
      </div>

      <div className="mt-2 flex flex-col gap-2">
        {steps.map((step, index) => (
          <div key={step.id} className="rounded-lg border border-border bg-background p-2">
            <div className="flex items-center gap-1">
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
                className="flex h-6 w-6 items-center justify-center rounded border border-border text-muted disabled:opacity-30"
              >
                <ArrowUp className="h-3 w-3" />
              </button>
              <button
                type="button"
                aria-label={`Move step ${index + 1} down`}
                disabled={index === steps.length - 1}
                onClick={() => moveStep(index, 1)}
                className="flex h-6 w-6 items-center justify-center rounded border border-border text-muted disabled:opacity-30"
              >
                <ArrowDown className="h-3 w-3" />
              </button>
              <button
                type="button"
                aria-label={`Remove step ${index + 1}`}
                onClick={() => removeStep(index)}
                className="flex h-6 w-6 items-center justify-center rounded border border-border text-muted hover:border-danger/40 hover:text-danger"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
            <div className="mt-1.5">
              <StepOptions
                step={step}
                onChange={(key, value) => updateOption(index, key, value)}
                ocrLanguages={ocrLanguages}
                maxOcrLanguages={maxOcrLanguages}
              />
            </div>
          </div>
        ))}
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
        <LiveStatusRegion
          politeness="polite"
          visuallyHidden={!message}
          className={message ? 'text-[10px] leading-relaxed text-warning' : ''}
          message={message}
        />
        <LiveStatusRegion
          politeness="polite"
          visuallyHidden={!shareMessage}
          className={shareMessage ? 'text-[10px] leading-relaxed text-success' : ''}
          message={shareMessage}
        />
      </div>
    </div>
  )

  const inputPanel = job.isDone && job.downloadUrl ? (
    <div className="flex flex-col items-center rounded-xl border border-card-border bg-surface px-5 py-10 text-center shadow-sm">
      <div className="flex h-14 w-14 items-center justify-center rounded-full bg-success-subtle text-success">
        <Download className="h-7 w-7" />
      </div>
      <h2 ref={doneHeadingRef} tabIndex={-1} className="mt-4 text-xl font-bold focus:outline-none">
        Workflow complete
      </h2>
      <p className="mt-1 max-w-md text-xs text-muted">
        The final PDF is ready. Download it and check the result before sharing.
      </p>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
        <a
          href={job.downloadUrl}
          download={job.fileName ?? undefined}
          className="inline-flex h-10 items-center gap-1.5 rounded-lg bg-accent px-4 text-sm font-semibold text-accent-foreground hover:bg-accent-hover"
        >
          <Download className="h-4 w-4" />
          Download PDF
        </a>
        <button
          type="button"
          onClick={() => setPreviewOpen(true)}
          className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-border px-4 text-sm font-semibold hover:bg-surface-2"
        >
          <Eye className="h-4 w-4" />
          Preview
        </button>
        <button
          type="button"
          onClick={startOver}
          className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-border px-4 text-sm font-semibold hover:bg-surface-2"
        >
          <RotateCcw className="h-4 w-4" />
          Run another file
        </button>
        <button
          type="button"
          onClick={newWorkflow}
          className="inline-flex h-10 items-center gap-1.5 rounded-lg border border-border px-4 text-sm font-semibold hover:bg-surface-2"
        >
          New workflow
        </button>
      </div>
      {job.resultBlob && (
        <ChainBar
          route="/workflows"
          busyTarget={chainBusy}
          onChain={(href) => void chainTo(href)}
        />
      )}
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
          <p className="text-[13px] font-semibold">
            {mergeFirst ? 'Input PDFs' : 'Input PDF'}
          </p>
          <span className="font-mono text-[10px] text-muted">
            {formatBytes(totalSize)} / {MAX_TOTAL_UPLOAD_MB} MB
          </span>
        </div>
        <div className="mt-2">
          <DropZone
            onFileAccepted={(file) => addFiles([file])}
            onFilesAccepted={addFiles}
            multiple={mergeFirst}
            accept={{ 'application/pdf': ['.pdf'] }}
            placeholderText={
              mergeFirst ? 'Drop 2 or more PDFs for Merge' : 'Drop one PDF here'
            }
          />
        </div>
        <p className="mt-2 text-[11px] text-muted">
          {mergeFirst
            ? 'Merge is the first step, so this workflow accepts 2 or more PDFs. Switching to a single-PDF preset pauses extra files instead of deleting them.'
            : 'This workflow starts with a single-PDF step, so it accepts exactly one PDF.'}{' '}
          {MAX_TOTAL_UPLOAD_MB} MB combined limit.
        </p>
        {!mergeFirst && pausedFiles.length > 0 && (
          <div
            role="status"
            className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/40 bg-warning-subtle px-2.5 py-2 text-[11px] text-warning"
          >
            <span>
              {pausedFiles.length} extra file{pausedFiles.length === 1 ? '' : 's'} paused for
              this single-PDF workflow. Only <strong>{activeFiles[0]?.name}</strong> will run;
              switch back to Merge to re-enable all {files.length} files.
            </span>
            <button
              type="button"
              onClick={removeExtraFiles}
              className="inline-flex h-7 shrink-0 items-center rounded-md border border-warning/40 bg-background px-2.5 text-[11px] font-semibold text-foreground transition-colors hover:bg-surface-2 cursor-pointer"
            >
              Remove extra files
            </button>
          </div>
        )}
        {files.length > 0 && (
          <ul className="mt-2 flex flex-col gap-1">
            {files.map((file, index) => {
              const isPaused = !mergeFirst && index > 0
              return (
                <li
                  key={`${file.name}-${file.size}-${file.lastModified}-${index}`}
                  data-paused={isPaused ? 'true' : undefined}
                  className={`flex items-center gap-2 rounded-lg border border-border bg-background px-2 py-1.5 text-[11px] ${
                    isPaused ? 'opacity-60' : ''
                  }`}
                >
                  {mergeFirst ? (
                    <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-surface-2 font-mono text-[10px] font-semibold text-muted">
                      {index + 1}
                    </span>
                  ) : (
                    <FileText className="h-3.5 w-3.5 shrink-0 text-accent" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{file.name}</span>
                  {isPaused && (
                    <span className="shrink-0 rounded-full border border-warning/40 bg-warning-subtle px-2 py-0.5 text-[10px] font-semibold text-warning">
                      Paused
                    </span>
                  )}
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
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded border border-border text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:opacity-30 cursor-pointer"
                      >
                        <ArrowUp className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Move ${file.name} down`}
                        title="Move down"
                        disabled={index === files.length - 1}
                        onClick={() => moveFile(index, 1)}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded border border-border text-muted transition-colors hover:bg-surface-2 hover:text-foreground disabled:opacity-30 cursor-pointer"
                      >
                        <ArrowDown className="h-3 w-3" />
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    aria-label={`Remove ${file.name}`}
                    onClick={() =>
                      setFiles((current) => current.filter((_, item) => item !== index))
                    }
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted hover:text-danger cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </li>
              )
            })}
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
          <Pipeline steps={steps} />
        </div>
        <div className="mt-3 flex flex-col gap-2">
          <LiveStatusRegion politeness="polite" visuallyHidden={!runError}>
            {runError && (
              <p className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning-subtle px-3 py-2 text-[11px] text-warning">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{runError}</span>
              </p>
            )}
          </LiveStatusRegion>
          <button
            type="button"
            onClick={handleRun}
            disabled={Boolean(runError) || job.isSubmitting}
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
        <p
          ref={errorRef}
          tabIndex={-1}
          className="flex items-start gap-2 rounded-lg border border-danger/40 bg-danger-subtle px-3 py-2 text-xs font-semibold text-danger focus:outline-none"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{job.submitError || 'The workflow could not be completed.'}</span>
        </p>
      )}
    </div>
  )

  return (
    <>
      <ToolPageLayout
        icon={<WorkflowIcon className="h-5 w-5" />}
        title="Custom Workflows"
        subtitle="Chain PDF tools once, then upload a file and get the final PDF back."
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
          <aside className="flex min-w-0 flex-col gap-3">
            {recipesPanel}
            {builderPanel}
            <p className="text-center text-[10px] leading-relaxed text-muted">
              Workflows are stored only in this browser. Share links contain the step recipe,
              never passwords or files.
            </p>
          </aside>

          <section ref={sectionRef} className="min-w-0">
            {inputPanel}
          </section>
        </div>
      </ToolPageLayout>

      {job.isDone && job.downloadUrl && (
        <PdfPreviewModal
          isOpen={previewOpen}
          onClose={() => setPreviewOpen(false)}
          pdfUrl={job.downloadUrl}
          fileName={job.fileName ?? 'workflow.pdf'}
        />
      )}
    </>
  )
}
