'use client'

import { useCallback, useMemo, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import {
  formatLanguageCodes,
  formatLanguageLabels,
  useOcrLanguages,
  type InlineOcrMode,
  type OcrLanguageOption,
  type UseOcrLanguagesOptions,
} from '@/lib/ocr'

export interface InlineOcrSubmissionFields {
  language: string
  ocrMode: InlineOcrMode
  preprocess: boolean
}

export interface UseInlineOcrOptionsReturn {
  availableLanguages: OcrLanguageOption[]
  maxLanguages: number
  loadedFromServer: boolean
  languagesLoading: boolean
  selectedLanguages: string[]
  setSelectedLanguages: Dispatch<SetStateAction<string[]>>
  ocrMode: InlineOcrMode
  setOcrMode: (nextMode: InlineOcrMode) => void
  preprocess: boolean
  setPreprocess: Dispatch<SetStateAction<boolean>>
  ocrDisabled: boolean
  preprocessDisabled: boolean
  languageCode: string
  plusLanguageLabels: string
  missingLanguage: boolean
  validationError: string | null
  hasChanges: boolean
  submissionFields: InlineOcrSubmissionFields
  formatSummary: (offLabel?: string) => string
  reset: () => void
}

export function useInlineOcrOptions(
  options?: UseOcrLanguagesOptions,
): UseInlineOcrOptionsReturn {
  const languagesEnabled = options?.enabled ?? true
  const {
    languages: availableLanguages,
    maxLanguages,
    loadedFromServer,
    resolved,
  } = useOcrLanguages(options)
  const [selectedLanguages, setSelectedLanguages] = useState<string[]>(['eng'])
  const [ocrMode, setOcrModeState] = useState<InlineOcrMode>('auto')
  const [preprocess, setPreprocess] = useState(true)

  const setOcrMode = useCallback((nextMode: InlineOcrMode) => {
    setOcrModeState(nextMode)
    if (nextMode === 'always') {
      setPreprocess(false)
    }
  }, [])

  const ocrDisabled = ocrMode === 'off'
  const preprocessDisabled = ocrDisabled || ocrMode === 'always'
  const languageCode = formatLanguageCodes(selectedLanguages)
  const plusLanguageLabels = formatLanguageLabels(selectedLanguages, availableLanguages, ' + ')
  const missingLanguage = !ocrDisabled && selectedLanguages.length === 0
  const validationError = missingLanguage ? 'Select at least one document language.' : null
  const hasChanges =
    ocrMode !== 'auto' ||
    preprocess !== true ||
    selectedLanguages.length !== 1 ||
    selectedLanguages[0] !== 'eng'

  const effectiveLanguage = languageCode || 'eng'
  const effectivePreprocess = preprocessDisabled ? false : preprocess

  const submissionFields = useMemo<InlineOcrSubmissionFields>(
    () => ({
      language: effectiveLanguage,
      ocrMode,
      preprocess: effectivePreprocess,
    }),
    [effectiveLanguage, ocrMode, effectivePreprocess],
  )

  const formatSummary = useCallback(
    (offLabel = 'No OCR') =>
      ocrMode === 'off'
        ? offLabel
        : `${ocrMode === 'always' ? 'Always OCR' : 'Auto OCR'} · ${plusLanguageLabels || 'No language'}${effectivePreprocess ? ' · Clean scans' : ''}`,
    [ocrMode, plusLanguageLabels, effectivePreprocess],
  )

  const reset = useCallback(() => {
    setSelectedLanguages(['eng'])
    setOcrModeState('auto')
    setPreprocess(true)
  }, [])

  return {
    availableLanguages,
    maxLanguages,
    loadedFromServer,
    languagesLoading: languagesEnabled && !resolved,
    selectedLanguages,
    setSelectedLanguages,
    ocrMode,
    setOcrMode,
    preprocess,
    setPreprocess,
    ocrDisabled,
    preprocessDisabled,
    languageCode,
    plusLanguageLabels,
    missingLanguage,
    validationError,
    hasChanges,
    submissionFields,
    formatSummary,
    reset,
  }
}
