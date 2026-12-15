import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useImagePreview } from '@/hooks/useImagePreview'

const originalCreate = URL.createObjectURL
const originalRevoke = URL.revokeObjectURL

describe('useImagePreview', () => {
  beforeEach(() => {
    let seq = 0
    URL.createObjectURL = vi.fn(() => `blob:preview-${++seq}`)
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    URL.createObjectURL = originalCreate
    URL.revokeObjectURL = originalRevoke
    vi.restoreAllMocks()
  })

  it('returns idle when file is null and ready when native object URL is created', () => {
    const { result, rerender } = renderHook(({ file }: { file: File | null }) => useImagePreview(file), {
      initialProps: { file: null as File | null },
    })

    expect(result.current.status).toBe('idle')
    expect(result.current.src).toBeNull()
    expect(result.current.isLoading).toBe(false)
    expect(result.current.isFallbackUnavailable).toBe(false)

    const file = new File(['png-bytes'], 'photo.png', { type: 'image/png' })
    rerender({ file })

    expect(result.current.status).toBe('ready')
    expect(result.current.src).toBe('blob:preview-1')
    expect(result.current.isLoading).toBe(false)
    expect(result.current.isServerPreview).toBe(false)
  })

  it('transitions loading-server -> unavailable -> loading-server -> ready on retry', async () => {
    let resolveSecond!: (value: Response) => void
    const secondPromise = new Promise<Response>((resolve) => {
      resolveSecond = resolve
    })

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        headers: new Headers(),
      } as unknown as Response)
      .mockImplementationOnce(() => secondPromise)

    const heicFile = new File([new Uint8Array([0, 0, 0, 24])], 'IMG_4821.HEIC', {
      type: 'image/heic',
    })

    const { result } = renderHook(() => useImagePreview(heicFile))
    expect(result.current.status).toBe('ready')
    expect(result.current.formatLabel).toBe('HEIC')

    // Native decode fails -> server fallback runs and fails
    act(() => {
      result.current.handleImageError()
    })

    await waitFor(() => {
      expect(result.current.status).toBe('unavailable')
    })
    expect(result.current.isFallbackUnavailable).toBe(true)
    expect(result.current.isLoading).toBe(false)
    expect(result.current.src).toBeNull()
    expect(result.current.errorReason).toContain('500')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Retry transitions synchronously into loading-server and re-fetches
    act(() => {
      result.current.retry()
    })

    expect(result.current.status).toBe('loading-server')
    expect(result.current.isLoading).toBe(true)
    expect(result.current.isFallbackUnavailable).toBe(false)
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    // Resolve retry with server preview + original dimensions
    act(() => {
      resolveSecond({
        ok: true,
        status: 200,
        headers: new Headers({
          'X-Original-Width': '4032',
          'X-Original-Height': '3024',
        }),
        blob: async () => new Blob(['jpeg-bytes'], { type: 'image/jpeg' }),
      } as unknown as Response)
    })

    await waitFor(() => {
      expect(result.current.status).toBe('ready')
    })
    expect(result.current.isServerPreview).toBe(true)
    expect(result.current.src).toBe('blob:preview-2')
    expect(result.current.originalDimensions).toEqual({ width: 4032, height: 3024 })
    expect(result.current.errorReason).toBeUndefined()
  })

  it('aborts in-flight server preview request on unmount without leaking object URLs', async () => {
    let capturedSignal: AbortSignal | undefined
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      capturedSignal = init?.signal ?? undefined
      return new Promise(() => {})
    })

    const heicFile = new File([new Uint8Array([1, 2, 3])], 'IMG_0001.heic', {
      type: 'image/heic',
    })
    const { result, unmount } = renderHook(() => useImagePreview(heicFile))

    act(() => {
      result.current.handleImageError()
    })

    await waitFor(() => {
      expect(capturedSignal).toBeDefined()
    })
    expect(capturedSignal?.aborted).toBe(false)

    unmount()
    expect(capturedSignal?.aborted).toBe(true)
  })
})
