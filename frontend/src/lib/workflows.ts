/**
 * Custom workflow recipes: built-in presets, browser-local persistence and URL-hash sharing.
 *
 * Passwords are never persisted or shared. They are stripped before a recipe is written to
 * localStorage or encoded into `#r=...`; the runner asks for them again in the builder.
 */

import { TARGET_KB_MAX, TARGET_KB_MIN } from '@/lib/limits'

export type WorkflowTool =
  | 'merge'
  | 'split_range'
  | 'organize'
  | 'compress'
  | 'rotate'
  | 'watermark'
  | 'page_numbers'
  | 'ocr'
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
  unlock: 'Unlock',
  protect: 'Protect',
}

const TOOLS = new Set<WorkflowTool>(Object.keys(TOOL_LABELS) as WorkflowTool[])

export function makeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `wf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`
}

export function defaultOptions(tool: WorkflowTool): WorkflowStep['options'] {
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
      return { text: 'CONFIDENTIAL', opacity: 0.3, pages: 'all' }
    case 'page_numbers':
      return { position: 'bottom-center' }
    case 'ocr':
      return { language: 'eng', preprocess: true }
    case 'unlock':
    case 'protect':
      return { password: '' }
  }
}

export function makeStep(tool: WorkflowTool): WorkflowStep {
  return { id: makeId(), tool, options: defaultOptions(tool) }
}

export function validateSteps(steps: WorkflowStep[]): string | null {
  if (steps.length === 0) return 'Add at least one workflow step.'
  if (steps.length > MAX_WORKFLOW_STEPS) {
    return `A workflow may contain at most ${MAX_WORKFLOW_STEPS} steps.`
  }
  const mergeIndex = steps.findIndex((step) => step.tool === 'merge')
  if (mergeIndex > 0) return 'Merge can only be the first workflow step.'
  const protectIndex = steps.findIndex((step) => step.tool === 'protect')
  if (protectIndex !== -1 && protectIndex !== steps.length - 1) {
    return 'Protect PDF must be the final workflow step.'
  }
  for (const step of steps) {
    if (!TOOLS.has(step.tool)) return 'A workflow contains an unknown step.'
    if (step.tool === 'split_range' && !String(step.options.pages ?? '').trim()) {
      return 'Extract Pages needs a page range (e.g. 1-3, 5).'
    }
    if (step.tool === 'organize' && !String(step.options.page_order ?? '').trim()) {
      return 'Organize Pages needs a page order (e.g. 2, 1, 3-).'
    }
    if (step.tool === 'watermark' && !String(step.options.text ?? '').trim()) {
      return 'Watermark needs some text.'
    }
    if (step.tool === 'compress' && step.options.target_kb !== undefined) {
      const target = Number(step.options.target_kb)
      if (!Number.isInteger(target) || target < TARGET_KB_MIN || target > TARGET_KB_MAX) {
        return `Target size must be between ${TARGET_KB_MIN} and ${TARGET_KB_MAX} KB.`
      }
    }
  }
  return null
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

export function decodeWorkflowHash(value: string): WorkflowRecipe | null {
  const match = value.match(/#?r=([^&]+)/)
  if (!match) return null
  try {
    const parsed = JSON.parse(base64UrlDecode(match[1])) as {
      id?: unknown
      name?: unknown
      steps?: unknown
    }
    if (!Array.isArray(parsed.steps) || typeof parsed.name !== 'string') return null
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
    return validateSteps(recipe.steps) ? null : recipe
  } catch {
    return null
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
