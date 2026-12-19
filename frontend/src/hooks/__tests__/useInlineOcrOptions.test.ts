import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useInlineOcrOptions } from '@/hooks/useInlineOcrOptions'
import { resetOcrLanguagesCache } from '@/lib/ocr'

const SERVER_LANGUAGES = [
  { code: 'eng', label: 'English' },
  { code: 'deu', label: 'German' },
  { code: 'fra', label: 'French' },
]

describe('useInlineOcrOptions', () => {
  beforeEach(() => {
    resetOcrLanguagesCache()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ languages: SERVER_LANGUAGES, max_languages: 3 }),
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('initializes with Auto OCR, English, preprocess enabled, and loads server languages', async () => {
    const { result } = renderHook(() => useInlineOcrOptions())

    expect(result.current.ocrMode).toBe('auto')
    expect(result.current.selectedLanguages).toEqual(['eng'])
    expect(result.current.preprocess).toBe(true)
    expect(result.current.ocrDisabled).toBe(false)
    expect(result.current.preprocessDisabled).toBe(false)
    expect(result.current.languageCode).toBe('eng')
    expect(result.current.plusLanguageLabels).toBe('English')
    expect(result.current.missingLanguage).toBe(false)
    expect(result.current.validationError).toBeNull()
    expect(result.current.hasChanges).toBe(false)
    expect(result.current.submissionFields).toEqual({
      language: 'eng',
      ocrMode: 'auto',
      preprocess: true,
    })
    expect(result.current.formatSummary()).toBe('Auto OCR · English · Clean scans')

    await waitFor(() => expect(result.current.loadedFromServer).toBe(true))
    expect(result.current.availableLanguages).toEqual(SERVER_LANGUAGES)
    expect(result.current.maxLanguages).toBe(3)
  })

  it('disables and clears preprocess when selecting always mode', async () => {
    const { result } = renderHook(() => useInlineOcrOptions())
    await waitFor(() => expect(result.current.loadedFromServer).toBe(true))

    act(() => {
      result.current.setSelectedLanguages(['eng', 'deu'])
      result.current.setOcrMode('always')
    })

    expect(result.current.ocrMode).toBe('always')
    expect(result.current.preprocess).toBe(false)
    expect(result.current.hasChanges).toBe(true)
    expect(result.current.ocrDisabled).toBe(false)
    expect(result.current.preprocessDisabled).toBe(true)
    expect(result.current.languageCode).toBe('eng+deu')
    expect(result.current.plusLanguageLabels).toBe('English + German')
    expect(result.current.submissionFields).toEqual({
      language: 'eng+deu',
      ocrMode: 'always',
      preprocess: false,
    })
    expect(result.current.formatSummary()).toBe('Always OCR · English + German')

    // Returning to auto keeps preprocess false until explicitly re-enabled or reset
    act(() => {
      result.current.setOcrMode('auto')
    })
    expect(result.current.preprocess).toBe(false)
    expect(result.current.preprocessDisabled).toBe(false)
    expect(result.current.hasChanges).toBe(true)
    expect(result.current.formatSummary()).toBe('Auto OCR · English + German')
  })

  it('validates missing language in active OCR modes and allows submission in off mode', async () => {
    const { result } = renderHook(() => useInlineOcrOptions())
    await waitFor(() => expect(result.current.loadedFromServer).toBe(true))

    act(() => {
      result.current.setSelectedLanguages([])
    })

    expect(result.current.missingLanguage).toBe(true)
    expect(result.current.validationError).toBe('Select at least one document language.')
    expect(result.current.languageCode).toBe('')
    expect(result.current.submissionFields.language).toBe('eng')
    expect(result.current.formatSummary()).toBe('Auto OCR · No language · Clean scans')

    act(() => {
      result.current.setOcrMode('off')
    })

    expect(result.current.ocrDisabled).toBe(true)
    expect(result.current.preprocessDisabled).toBe(true)
    expect(result.current.missingLanguage).toBe(false)
    expect(result.current.validationError).toBeNull()
    expect(result.current.submissionFields).toEqual({
      language: 'eng',
      ocrMode: 'off',
      preprocess: false,
    })
    expect(result.current.formatSummary()).toBe('No OCR')
    expect(result.current.formatSummary('No OCR · converts to .docx')).toBe(
      'No OCR · converts to .docx',
    )
  })

  it('restores defaults when reset() is called', async () => {
    const { result } = renderHook(() => useInlineOcrOptions())
    await waitFor(() => expect(result.current.loadedFromServer).toBe(true))

    act(() => {
      result.current.setSelectedLanguages(['fra', 'deu'])
      result.current.setOcrMode('always')
    })
    expect(result.current.selectedLanguages).toEqual(['fra', 'deu'])
    expect(result.current.ocrMode).toBe('always')
    expect(result.current.preprocess).toBe(false)

    act(() => {
      result.current.reset()
    })

    expect(result.current.selectedLanguages).toEqual(['eng'])
    expect(result.current.ocrMode).toBe('auto')
    expect(result.current.preprocess).toBe(true)
    expect(result.current.hasChanges).toBe(false)
    expect(result.current.submissionFields).toEqual({
      language: 'eng',
      ocrMode: 'auto',
      preprocess: true,
    })
  })

  it('defers fetching OCR languages while enabled is false and fetches when enabled', async () => {
    const fetchMock = vi.mocked(globalThis.fetch)
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useInlineOcrOptions({ enabled }),
      { initialProps: { enabled: false } },
    )

    expect(result.current.loadedFromServer).toBe(false)
    expect(result.current.languagesLoading).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()

    rerender({ enabled: true })
    expect(result.current.languagesLoading).toBe(true)

    await waitFor(() => expect(result.current.loadedFromServer).toBe(true))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.current.availableLanguages).toEqual(SERVER_LANGUAGES)
    expect(result.current.languagesLoading).toBe(false)
  })

  it('picks up cached server languages when re-enabled after the fetch resolved while disabled', async () => {
    let resolveFetch!: (value: unknown) => void
    const fetchMock = vi.fn().mockReturnValue(
      new Promise((resolve) => {
        resolveFetch = resolve
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useInlineOcrOptions({ enabled }),
      { initialProps: { enabled: true } },
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(result.current.languagesLoading).toBe(true)

    rerender({ enabled: false })
    expect(result.current.languagesLoading).toBe(false)

    await act(async () => {
      resolveFetch({
        ok: true,
        json: async () => ({ languages: SERVER_LANGUAGES, max_languages: 3 }),
      })
    })
    expect(result.current.loadedFromServer).toBe(false)

    rerender({ enabled: true })
    await waitFor(() => expect(result.current.loadedFromServer).toBe(true))
    expect(result.current.availableLanguages).toEqual(SERVER_LANGUAGES)
    expect(result.current.languagesLoading).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
