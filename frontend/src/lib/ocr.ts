import { useEffect, useState } from 'react'

import { API_URL, apiKeyHeaders } from '@/lib/api'

export interface OcrLanguageOption {
  code: string
  label: string
}

export type OcrMode = 'skip' | 'force' | 'redo'
export type InlineOcrMode = 'auto' | 'always' | 'off'
export type OcrOutputFormat = 'pdf' | 'txt'
export type EnhanceCleanupMode = 'ocr_clean' | 'bw_print' | 'color_clean'
export type EnhanceDpi = 150 | 200 | 300

export const INLINE_OCR_MODE_OPTIONS: ReadonlyArray<{
  value: InlineOcrMode
  label: string
}> = [
  { value: 'auto', label: 'Auto' },
  { value: 'always', label: 'Always OCR' },
  { value: 'off', label: 'No OCR' },
]

export const MAX_OCR_LANGUAGES = 3

/** Curated 28-language fallback matching `web/Dockerfile`'s `TESSERACT_LANGS` bundle. */
const DEFAULT_OCR_LANGUAGES: readonly OcrLanguageOption[] = [
  { code: 'eng', label: 'English' },
  { code: 'ara', label: 'Arabic' },
  { code: 'ben', label: 'Bengali' },
  { code: 'chi_sim', label: 'Chinese (Simplified)' },
  { code: 'chi_tra', label: 'Chinese (Traditional)' },
  { code: 'ces', label: 'Czech' },
  { code: 'nld', label: 'Dutch' },
  { code: 'fra', label: 'French' },
  { code: 'deu', label: 'German' },
  { code: 'guj', label: 'Gujarati' },
  { code: 'heb', label: 'Hebrew' },
  { code: 'hin', label: 'Hindi' },
  { code: 'ind', label: 'Indonesian' },
  { code: 'ita', label: 'Italian' },
  { code: 'jpn', label: 'Japanese' },
  { code: 'kor', label: 'Korean' },
  { code: 'mar', label: 'Marathi' },
  { code: 'fas', label: 'Persian' },
  { code: 'pol', label: 'Polish' },
  { code: 'por', label: 'Portuguese' },
  { code: 'rus', label: 'Russian' },
  { code: 'spa', label: 'Spanish' },
  { code: 'tam', label: 'Tamil' },
  { code: 'tel', label: 'Telugu' },
  { code: 'tha', label: 'Thai' },
  { code: 'tur', label: 'Turkish' },
  { code: 'ukr', label: 'Ukrainian' },
  { code: 'vie', label: 'Vietnamese' },
] as const

export const OCR_LANGUAGE_LABELS: Record<string, string> = Object.fromEntries(
  DEFAULT_OCR_LANGUAGES.map(({ code, label }) => [code, label]),
)

export const OCR_MODE_OPTIONS: ReadonlyArray<{
  value: OcrMode
  label: string
  description: string
}> = [
  {
    value: 'skip',
    label: 'Skip text',
    description: 'Only recognize pages that do not already have selectable text.',
  },
  {
    value: 'force',
    label: 'Force OCR',
    description: 'Run text recognition on every page, even if selectable text already exists.',
  },
  {
    value: 'redo',
    label: 'Redo OCR',
    description: 'Replace an existing text layer with fresh text recognition.',
  },
]

export const OCR_OUTPUT_FORMAT_OPTIONS: ReadonlyArray<{
  value: OcrOutputFormat
  label: string
}> = [
  { value: 'pdf', label: 'Searchable PDF' },
  { value: 'txt', label: 'Plain text (.txt)' },
]

export const CLEANUP_MODE_OPTIONS: ReadonlyArray<{
  value: EnhanceCleanupMode
  label: string
}> = [
  { value: 'ocr_clean', label: 'Clean Grayscale' },
  { value: 'bw_print', label: 'Black & White' },
  { value: 'color_clean', label: 'Color Clean' },
]

export const ENHANCE_DPI_OPTIONS: readonly EnhanceDpi[] = [150, 200, 300]

export interface OcrOptionState {
  ocrMode: OcrMode
  preprocess: boolean
}

type OcrOptionAutoSwitchReason =
  | 'preprocess_disabled_for_mode'
  | 'mode_reset_for_preprocess'
  | null

export interface OcrOptionTransitionResult extends OcrOptionState {
  autoSwitchReason: OcrOptionAutoSwitchReason
  notice: string | null
}

/**
 * Transition OCR mode while enforcing mutual exclusivity with scan cleanup (`preprocess`).
 * Scan cleanup preserves digital pages untouched, so non-skip modes (`force` / `redo`)
 * automatically disable `preprocess`.
 */
export function transitionOcrMode(
  current: OcrOptionState,
  nextMode: OcrMode,
): OcrOptionTransitionResult {
  if (nextMode !== 'skip' && current.preprocess) {
    const modeLabel =
      OCR_MODE_OPTIONS.find((option) => option.value === nextMode)?.label ?? nextMode
    return {
      ocrMode: nextMode,
      preprocess: false,
      autoSwitchReason: 'preprocess_disabled_for_mode',
      notice: `Turned off automatically for ${modeLabel}. Switch to Skip text to clean scans while keeping digital pages untouched.`,
    }
  }
  return {
    ocrMode: nextMode,
    preprocess: nextMode === 'skip' ? current.preprocess : false,
    autoSwitchReason: null,
    notice: null,
  }
}

/**
 * Transition scan cleanup (`preprocess`) while enforcing mutual exclusivity with non-skip
 * OCR modes. Enabling `preprocess` while `force` or `redo` is active resets `ocrMode` to `'skip'`.
 */
export function transitionOcrPreprocess(
  current: OcrOptionState,
  nextPreprocess: boolean,
): OcrOptionTransitionResult {
  if (nextPreprocess && current.ocrMode !== 'skip') {
    return {
      ocrMode: 'skip',
      preprocess: true,
      autoSwitchReason: 'mode_reset_for_preprocess',
      notice: 'Switched OCR Mode to Skip text so scan cleanup can keep digital pages untouched.',
    }
  }
  return {
    ocrMode: current.ocrMode,
    preprocess: nextPreprocess,
    autoSwitchReason: null,
    notice: null,
  }
}

export function parseLanguageCodes(value: string): string[] {
  const seen = new Set<string>()
  const codes: string[] = []
  for (const part of value.split('+')) {
    const code = part.trim().toLowerCase()
    if (code && !seen.has(code)) {
      seen.add(code)
      codes.push(code)
    }
  }
  return codes.slice(0, MAX_OCR_LANGUAGES)
}

export function formatLanguageCodes(codes: readonly string[]): string {
  return codes.join('+')
}

export function formatLanguageLabels(
  codes: readonly string[],
  languages: readonly OcrLanguageOption[] = DEFAULT_OCR_LANGUAGES,
  separator = ' + ',
): string {
  const byCode = new Map(languages.map((item) => [item.code, item.label]))
  return codes
    .map((code) => byCode.get(code) ?? OCR_LANGUAGE_LABELS[code] ?? code)
    .join(separator)
}

export interface OcrLanguagesPayload {
  languages: OcrLanguageOption[]
  maxLanguages: number
  loadedFromServer: boolean
  /** False until the initial server fetch either succeeds or falls back. */
  resolved: boolean
}

export interface UseOcrLanguagesOptions {
  enabled?: boolean
}

let cachedOcrLanguages: OcrLanguagesPayload | null = null
let inFlightOcrLanguages: Promise<OcrLanguagesPayload> | null = null
let ocrLanguagesCacheGeneration = 0

function fallbackOcrLanguages(resolved = false): OcrLanguagesPayload {
  return {
    languages: [...DEFAULT_OCR_LANGUAGES],
    maxLanguages: MAX_OCR_LANGUAGES,
    loadedFromServer: false,
    resolved,
  }
}

/** Test-only helper to clear the in-memory OCR languages cache and in-flight request. */
export function resetOcrLanguagesCache(): void {
  ocrLanguagesCacheGeneration += 1
  cachedOcrLanguages = null
  inFlightOcrLanguages = null
}

/** Fetch installed OCR languages from the server, falling back to the curated static list. */
async function fetchOcrLanguages(): Promise<OcrLanguagesPayload> {
  if (cachedOcrLanguages) return cachedOcrLanguages
  if (inFlightOcrLanguages) return inFlightOcrLanguages

  const generation = ocrLanguagesCacheGeneration
  const request = (async (): Promise<OcrLanguagesPayload> => {
    try {
      const response = await fetch(`${API_URL}/api/v1/ocr/languages`, {
        method: 'GET',
        headers: apiKeyHeaders(),
      })
      if (!response.ok) {
        return fallbackOcrLanguages(true)
      }
      const payload = (await response.json()) as {
        languages?: unknown
        max_languages?: unknown
      }
      if (!Array.isArray(payload?.languages) || payload.languages.length === 0) {
        return fallbackOcrLanguages(true)
      }
      const parsed: OcrLanguageOption[] = []
      for (const item of payload.languages) {
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as { code?: unknown }).code === 'string' &&
          typeof (item as { label?: unknown }).label === 'string'
        ) {
          parsed.push({
            code: (item as { code: string }).code,
            label: (item as { label: string }).label,
          })
        }
      }
      if (parsed.length === 0) {
        return fallbackOcrLanguages(true)
      }
      const maxLanguages =
        typeof payload.max_languages === 'number' && payload.max_languages > 0
          ? payload.max_languages
          : MAX_OCR_LANGUAGES
      const result: OcrLanguagesPayload = {
        languages: parsed,
        maxLanguages,
        loadedFromServer: true,
        resolved: true,
      }
      if (generation === ocrLanguagesCacheGeneration) {
        cachedOcrLanguages = result
      }
      return result
    } catch {
      return fallbackOcrLanguages(true)
    } finally {
      if (generation === ocrLanguagesCacheGeneration) {
        inFlightOcrLanguages = null
      }
    }
  })()

  inFlightOcrLanguages = request
  return request
}

export function useOcrLanguages(options?: UseOcrLanguagesOptions): OcrLanguagesPayload {
  const enabled = options?.enabled ?? true
  const [state, setState] = useState<OcrLanguagesPayload>(
    () => cachedOcrLanguages ?? fallbackOcrLanguages(),
  )

  useEffect(() => {
    if (!enabled) return
    if (cachedOcrLanguages) {
      setState(cachedOcrLanguages)
      return
    }
    let active = true
    void fetchOcrLanguages().then((result) => {
      if (active) setState(result)
    })
    return () => {
      active = false
    }
  }, [enabled])

  return state
}
