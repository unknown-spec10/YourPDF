import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  resetOcrLanguagesCache,
  transitionOcrMode,
  transitionOcrPreprocess,
  useOcrLanguages,
} from '@/lib/ocr'

describe('OCR option mutual-exclusivity transitions', () => {
  it('turns off preprocess with a notice when switching from skip+preprocess to force or redo', () => {
    const toForce = transitionOcrMode({ ocrMode: 'skip', preprocess: true }, 'force')
    expect(toForce).toEqual({
      ocrMode: 'force',
      preprocess: false,
      autoSwitchReason: 'preprocess_disabled_for_mode',
      notice:
        'Turned off automatically for Force OCR. Switch to Skip text to clean scans while keeping digital pages untouched.',
    })

    const toRedo = transitionOcrMode({ ocrMode: 'skip', preprocess: true }, 'redo')
    expect(toRedo).toEqual({
      ocrMode: 'redo',
      preprocess: false,
      autoSwitchReason: 'preprocess_disabled_for_mode',
      notice:
        'Turned off automatically for Redo OCR. Switch to Skip text to clean scans while keeping digital pages untouched.',
    })
  })

  it('does not emit a notice when switching modes while preprocess is already off', () => {
    expect(transitionOcrMode({ ocrMode: 'skip', preprocess: false }, 'force')).toEqual({
      ocrMode: 'force',
      preprocess: false,
      autoSwitchReason: null,
      notice: null,
    })

    expect(transitionOcrMode({ ocrMode: 'force', preprocess: false }, 'redo')).toEqual({
      ocrMode: 'redo',
      preprocess: false,
      autoSwitchReason: null,
      notice: null,
    })

    expect(transitionOcrMode({ ocrMode: 'force', preprocess: false }, 'skip')).toEqual({
      ocrMode: 'skip',
      preprocess: false,
      autoSwitchReason: null,
      notice: null,
    })
  })

  it('resets ocrMode to skip with a notice when enabling preprocess from force or redo', () => {
    expect(transitionOcrPreprocess({ ocrMode: 'force', preprocess: false }, true)).toEqual({
      ocrMode: 'skip',
      preprocess: true,
      autoSwitchReason: 'mode_reset_for_preprocess',
      notice: 'Switched OCR Mode to Skip text so scan cleanup can keep digital pages untouched.',
    })

    expect(transitionOcrPreprocess({ ocrMode: 'redo', preprocess: false }, true)).toEqual({
      ocrMode: 'skip',
      preprocess: true,
      autoSwitchReason: 'mode_reset_for_preprocess',
      notice: 'Switched OCR Mode to Skip text so scan cleanup can keep digital pages untouched.',
    })
  })

  it('toggles preprocess without a notice when already in skip mode', () => {
    expect(transitionOcrPreprocess({ ocrMode: 'skip', preprocess: true }, false)).toEqual({
      ocrMode: 'skip',
      preprocess: false,
      autoSwitchReason: null,
      notice: null,
    })

    expect(transitionOcrPreprocess({ ocrMode: 'skip', preprocess: false }, true)).toEqual({
      ocrMode: 'skip',
      preprocess: true,
      autoSwitchReason: null,
      notice: null,
    })
  })
})

describe('useOcrLanguages caching and enabled gating', () => {
  const SERVER_LANGUAGES = [
    { code: 'eng', label: 'English' },
    { code: 'deu', label: 'German' },
    { code: 'fra', label: 'French' },
  ]

  beforeEach(() => {
    resetOcrLanguagesCache()
  })

  afterEach(() => {
    resetOcrLanguagesCache()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('caches successful server responses across mounts with a single fetch', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ languages: SERVER_LANGUAGES, max_languages: 3 }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const first = renderHook(() => useOcrLanguages())
    await waitFor(() => expect(first.result.current.loadedFromServer).toBe(true))
    expect(first.result.current.languages).toEqual(SERVER_LANGUAGES)
    expect(first.result.current.maxLanguages).toBe(3)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    first.unmount()

    const second = renderHook(() => useOcrLanguages())
    expect(second.result.current.loadedFromServer).toBe(true)
    expect(second.result.current.languages).toEqual(SERVER_LANGUAGES)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('deduplicates concurrent calls into one fetch and ignores single-consumer unmount', async () => {
    let resolveFetch!: (value: unknown) => void
    const fetchMock = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve
        }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const first = renderHook(() => useOcrLanguages())
    const second = renderHook(() => useOcrLanguages())

    expect(fetchMock).toHaveBeenCalledTimes(1)
    // Shared fetch must not receive a per-component AbortSignal.
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(init.signal).toBeUndefined()

    // Unmounting the first consumer must not cancel the shared request for the second consumer.
    first.unmount()

    resolveFetch({
      ok: true,
      json: async () => ({ languages: SERVER_LANGUAGES, max_languages: 2 }),
    })

    await waitFor(() => expect(second.result.current.loadedFromServer).toBe(true))
    expect(second.result.current.languages).toEqual(SERVER_LANGUAGES)
    expect(second.result.current.maxLanguages).toBe(2)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('syncs a response that resolved while disabled when enabled turns back on', async () => {
    let resolveFetch!: (value: unknown) => void
    const fetchMock = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve
        }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useOcrLanguages({ enabled }),
      { initialProps: { enabled: true } },
    )
    expect(result.current.resolved).toBe(false)

    rerender({ enabled: false })
    resolveFetch({
      ok: true,
      json: async () => ({ languages: SERVER_LANGUAGES, max_languages: 3 }),
    })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await Promise.resolve()
    expect(result.current.resolved).toBe(false)

    rerender({ enabled: true })
    await waitFor(() => expect(result.current.resolved).toBe(true))
    expect(result.current.loadedFromServer).toBe(true)
    expect(result.current.languages).toEqual(SERVER_LANGUAGES)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not cache failed responses and retries on the next activation', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({ detail: 'unavailable' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ languages: SERVER_LANGUAGES, max_languages: 3 }),
      })
    vi.stubGlobal('fetch', fetchMock)

    const first = renderHook(() => useOcrLanguages())
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(first.result.current.loadedFromServer).toBe(false)
    expect(first.result.current.languages.length).toBeGreaterThanOrEqual(25)
    first.unmount()

    const second = renderHook(() => useOcrLanguages())
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(second.result.current.loadedFromServer).toBe(false)
    second.unmount()

    const third = renderHook(() => useOcrLanguages())
    await waitFor(() => expect(third.result.current.loadedFromServer).toBe(true))
    expect(third.result.current.languages).toEqual(SERVER_LANGUAGES)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('performs zero fetches when enabled is false, fetches once when enabled, and still returns cached data when disabled', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ languages: SERVER_LANGUAGES, max_languages: 3 }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { enabled: boolean }) => useOcrLanguages({ enabled }),
      { initialProps: { enabled: false } },
    )

    expect(result.current.loadedFromServer).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()

    rerender({ enabled: true })
    await waitFor(() => expect(result.current.loadedFromServer).toBe(true))
    expect(result.current.languages).toEqual(SERVER_LANGUAGES)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    unmount()

    // Subsequent disabled mount still returns cached server data immediately with zero fetches.
    const cachedMount = renderHook(() => useOcrLanguages({ enabled: false }))
    expect(cachedMount.result.current.loadedFromServer).toBe(true)
    expect(cachedMount.result.current.languages).toEqual(SERVER_LANGUAGES)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
