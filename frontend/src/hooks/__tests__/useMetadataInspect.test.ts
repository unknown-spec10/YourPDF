import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

import {
  overlayInspectError,
  useMetadataInspect,
  type InspectOverlayJob,
} from '../useMetadataInspect'
import { NETWORK_ERROR_MESSAGE } from '@/lib/job-errors'

interface SampleAudit {
  title: string
  pages: number
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? 'application/json' : null,
    },
    json: async () => body,
  } as unknown as Response
}

function makeFile(name = 'sample.pdf'): File {
  return new File(['%PDF-1.7'], name, { type: 'application/pdf' })
}

describe('useMetadataInspect', () => {
  beforeEach(() => {
    mocks.submitJob.mockReset()
  })

  it('posts FormData with an AbortSignal, tracks isInspecting, calls latest onSuccess, and keeps inspect stable', async () => {
    let resolveFetch!: (res: Response) => void
    let capturedSignal: AbortSignal | undefined
    mocks.submitJob.mockImplementation(
      (_endpoint: string, _formData: FormData, signal?: AbortSignal) => {
        capturedSignal = signal
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve
        })
      },
    )

    const onSuccessFirst = vi.fn()
    const onSuccessSecond = vi.fn()

    const { result, rerender } = renderHook(
      ({ onSuccess }: { onSuccess?: (payload: SampleAudit) => void }) =>
        useMetadataInspect<SampleAudit>('/api/v1/metadata/inspect', { onSuccess }),
      { initialProps: { onSuccess: onSuccessFirst } },
    )

    const initialInspect = result.current.inspect
    rerender({ onSuccess: onSuccessSecond })
    expect(result.current.inspect).toBe(initialInspect)

    const file = makeFile('report.pdf')
    let pending!: Promise<void>
    act(() => {
      pending = result.current.inspect(file)
    })

    await waitFor(() => expect(result.current.isInspecting).toBe(true))
    expect(mocks.submitJob).toHaveBeenCalledTimes(1)
    const [endpoint, formData, signal] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/metadata/inspect')
    expect((formData as FormData).get('file')).toBe(file)
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(capturedSignal?.aborted).toBe(false)

    await act(async () => {
      resolveFetch(jsonResponse({ title: 'Quarterly Report', pages: 4 }))
      await pending
    })

    expect(result.current.isInspecting).toBe(false)
    expect(result.current.data).toEqual({ title: 'Quarterly Report', pages: 4 })
    expect(result.current.error).toBeNull()
    expect(result.current.errorCode).toBeNull()
    expect(onSuccessFirst).not.toHaveBeenCalled()
    expect(onSuccessSecond).toHaveBeenCalledWith({ title: 'Quarterly Report', pages: 4 })
  })

  it('parses HTTP error detail and errorCode and does not call onSuccess', async () => {
    mocks.submitJob.mockResolvedValueOnce(
      jsonResponse(
        {
          detail: 'This PDF is password-protected. Unlock it first.',
          code: 'ENCRYPTED_PDF',
        },
        422,
      ),
    )

    const onSuccess = vi.fn()
    const { result } = renderHook(() =>
      useMetadataInspect<SampleAudit>('/api/v1/metadata/inspect', { onSuccess }),
    )

    await act(async () => {
      await result.current.inspect(makeFile('locked.pdf'))
    })

    expect(result.current.isInspecting).toBe(false)
    expect(result.current.data).toBeNull()
    expect(result.current.error).toBe('This PDF is password-protected. Unlock it first.')
    expect(result.current.errorCode).toBe('ENCRYPTED_PDF')
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('maps non-abort thrown errors to networkErrorMessage and clears errorCode', async () => {
    mocks.submitJob.mockRejectedValueOnce(new TypeError('Failed to fetch'))

    const { result } = renderHook(() =>
      useMetadataInspect<SampleAudit>('/api/v1/metadata/inspect'),
    )

    await act(async () => {
      await result.current.inspect(makeFile())
    })

    expect(result.current.isInspecting).toBe(false)
    expect(result.current.data).toBeNull()
    expect(result.current.error).toBe(NETWORK_ERROR_MESSAGE)
    expect(result.current.errorCode).toBeNull()
  })

  it('aborts in-flight request on reset and suppresses late resolution or error', async () => {
    let resolveFetch!: (res: Response) => void
    let rejectFetch!: (err: unknown) => void
    let firstSignal: AbortSignal | undefined
    let secondSignal: AbortSignal | undefined

    mocks.submitJob
      .mockImplementationOnce((_endpoint: string, _formData: FormData, signal?: AbortSignal) => {
        firstSignal = signal
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve
        })
      })
      .mockImplementationOnce((_endpoint: string, _formData: FormData, signal?: AbortSignal) => {
        secondSignal = signal
        return new Promise<Response>((_resolve, reject) => {
          rejectFetch = reject
        })
      })

    const onSuccess = vi.fn()
    const { result } = renderHook(() =>
      useMetadataInspect<SampleAudit>('/api/v1/metadata/inspect', { onSuccess }),
    )

    // Case 1: reset before fetch resolves
    let firstPending!: Promise<void>
    act(() => {
      firstPending = result.current.inspect(makeFile('first.pdf'))
    })
    await waitFor(() => expect(result.current.isInspecting).toBe(true))

    act(() => {
      result.current.reset()
    })
    expect(firstSignal?.aborted).toBe(true)
    expect(result.current.isInspecting).toBe(false)

    await act(async () => {
      resolveFetch(jsonResponse({ title: 'Stale', pages: 1 }))
      await firstPending
    })
    expect(result.current.data).toBeNull()
    expect(result.current.error).toBeNull()
    expect(onSuccess).not.toHaveBeenCalled()

    // Case 2: reset before fetch rejects with a non-AbortError exception
    let secondPending!: Promise<void>
    act(() => {
      secondPending = result.current.inspect(makeFile('second.pdf'))
    })
    await waitFor(() => expect(result.current.isInspecting).toBe(true))

    act(() => {
      result.current.reset()
    })
    expect(secondSignal?.aborted).toBe(true)

    await act(async () => {
      rejectFetch(new Error('Connection closed'))
      await secondPending
    })
    expect(result.current.error).toBeNull()
    expect(result.current.isInspecting).toBe(false)
  })

  it('aborts in-flight request on unmount', async () => {
    let capturedSignal: AbortSignal | undefined
    let resolveFetch!: (res: Response) => void
    mocks.submitJob.mockImplementationOnce(
      (_endpoint: string, _formData: FormData, signal?: AbortSignal) => {
        capturedSignal = signal
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve
        })
      },
    )

    const onSuccess = vi.fn()
    const { result, unmount } = renderHook(() =>
      useMetadataInspect<SampleAudit>('/api/v1/metadata/inspect', { onSuccess }),
    )

    let pending!: Promise<void>
    act(() => {
      pending = result.current.inspect(makeFile())
    })
    await waitFor(() => expect(result.current.isInspecting).toBe(true))

    unmount()
    expect(capturedSignal?.aborted).toBe(true)

    await act(async () => {
      resolveFetch(jsonResponse({ title: 'After Unmount', pages: 2 }))
      await pending
    })
    expect(onSuccess).not.toHaveBeenCalled()
  })

  it('suppresses stale responses when a newer inspect supersedes an in-flight request', async () => {
    let resolveFirstJson!: (body: SampleAudit) => void
    let resolveSecondFetch!: (res: Response) => void
    let firstSignal: AbortSignal | undefined

    mocks.submitJob
      .mockImplementationOnce((_endpoint: string, _formData: FormData, signal?: AbortSignal) => {
        firstSignal = signal
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: () =>
            new Promise<SampleAudit>((resolve) => {
              resolveFirstJson = resolve
            }),
        } as unknown as Response)
      })
      .mockImplementationOnce(() => {
        return new Promise<Response>((resolve) => {
          resolveSecondFetch = resolve
        })
      })

    const onSuccess = vi.fn()
    const { result } = renderHook(() =>
      useMetadataInspect<SampleAudit>('/api/v1/metadata/inspect', { onSuccess }),
    )

    let firstPending!: Promise<void>
    act(() => {
      firstPending = result.current.inspect(makeFile('first.pdf'))
    })
    await waitFor(() => expect(resolveFirstJson).toBeDefined())

    // Start second inspect while first is awaiting res.json()
    let secondPending!: Promise<void>
    act(() => {
      secondPending = result.current.inspect(makeFile('second.pdf'))
    })

    expect(firstSignal?.aborted).toBe(true)
    expect(result.current.isInspecting).toBe(true)

    // Resolving the first (aborted) request must not clear isInspecting or write stale data
    await act(async () => {
      resolveFirstJson({ title: 'Stale First', pages: 1 })
      await firstPending
    })
    expect(result.current.isInspecting).toBe(true)
    expect(result.current.data).toBeNull()
    expect(onSuccess).not.toHaveBeenCalled()

    // Resolving the second request writes the fresh data
    await act(async () => {
      resolveSecondFetch(jsonResponse({ title: 'Fresh Second', pages: 9 }))
      await secondPending
    })
    expect(result.current.isInspecting).toBe(false)
    expect(result.current.data).toEqual({ title: 'Fresh Second', pages: 9 })
    expect(onSuccess).toHaveBeenCalledTimes(1)
    expect(onSuccess).toHaveBeenCalledWith({ title: 'Fresh Second', pages: 9 })
  })
})

describe('overlayInspectError', () => {
  function makeJob(overrides: Partial<InspectOverlayJob> = {}): InspectOverlayJob {
    return {
      isError: false,
      submitError: null,
      errorCode: null,
      reset: vi.fn(),
      ...overrides,
    }
  }

  it('overlays inspect error and errorCode when no job error is active and retries inspect', () => {
    const job = makeJob()
    const inspectFn = vi.fn().mockResolvedValue(undefined)
    const file = makeFile('locked.pdf')

    const overlay = overlayInspectError(
      job,
      {
        error: 'This PDF is password-protected.',
        errorCode: 'ENCRYPTED_PDF',
        inspect: inspectFn,
      },
      file,
    )

    expect(overlay.hasInspectError).toBe(true)
    expect(overlay.job).toEqual({
      ...job,
      isError: true,
      submitError: 'This PDF is password-protected.',
      errorCode: 'ENCRYPTED_PDF',
    })

    overlay.retry()
    expect(inspectFn).toHaveBeenCalledWith(file)
    expect(job.reset).not.toHaveBeenCalled()
  })

  it('falls back to job.reset() on retry when file is null', () => {
    const job = makeJob()
    const inspectFn = vi.fn().mockResolvedValue(undefined)

    const overlay = overlayInspectError(
      job,
      { error: 'Inspect failed', errorCode: null, inspect: inspectFn },
      null,
    )

    expect(overlay.hasInspectError).toBe(true)
    overlay.retry()
    expect(inspectFn).not.toHaveBeenCalled()
    expect(job.reset).toHaveBeenCalledTimes(1)
  })

  it('preserves active job error over inspect error and routes retry to job.reset()', () => {
    const job = makeJob({
      isError: true,
      submitError: 'Apply failed',
      errorCode: 'SERVER_ERROR',
    })
    const inspectFn = vi.fn().mockResolvedValue(undefined)
    const file = makeFile()

    const overlay = overlayInspectError(
      job,
      { error: 'Inspect error', errorCode: 'ENCRYPTED_PDF', inspect: inspectFn },
      file,
    )

    expect(overlay.hasInspectError).toBe(false)
    expect(overlay.job).toBe(job)

    overlay.retry()
    expect(inspectFn).not.toHaveBeenCalled()
    expect(job.reset).toHaveBeenCalledTimes(1)
  })

  it('returns the original job reference when neither inspect nor job has an error', () => {
    const job = makeJob()
    const inspectFn = vi.fn().mockResolvedValue(undefined)

    const overlay = overlayInspectError(
      job,
      { error: null, errorCode: null, inspect: inspectFn },
      makeFile(),
    )

    expect(overlay.hasInspectError).toBe(false)
    expect(overlay.job).toBe(job)
  })
})
