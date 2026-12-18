import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useFileJob } from '../useFileJob'

/**
 * The hook shared by every single-file tool: single-flight submits, JSON vs file branching,
 * the object-URL lifecycle and the notice headers. Each of those fails silently in the UI,
 * so they are pinned here rather than through a page.
 */

function headers(entries: Record<string, string>) {
  return {
    get: (name: string) => {
      const lower = name.toLowerCase()
      return Object.entries(entries).find(([key]) => key.toLowerCase() === lower)?.[1] ?? null
    },
  }
}

function fileResponse(name = 'compressed_doc.pdf', extra: Record<string, string> = {}): Response {
  return {
    ok: true,
    status: 200,
    headers: headers({
      'content-type': 'application/pdf',
      'content-disposition': `attachment; filename="${name}"`,
      ...extra,
    }),
    json: async () => ({}),
    blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
  } as unknown as Response
}

function jsonResponse(body: Record<string, unknown>): Response {
  return {
    ok: true,
    status: 200,
    headers: headers({ 'content-type': 'application/json' }),
    json: async () => body,
    blob: async () => new Blob(),
  } as unknown as Response
}

function errorResponse(status: number, body: unknown): Response {
  return {
    ok: false,
    status,
    headers: headers({ 'content-type': 'application/json' }),
    json: async () => body,
    blob: async () => new Blob(),
  } as unknown as Response
}

describe('useFileJob', () => {
  let index: number
  let revoked: string[]

  beforeEach(() => {
    index = 0
    revoked = []
    URL.createObjectURL = vi.fn(() => `blob:job-${index++}`)
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('ignores a second submit while the first is in flight', async () => {
    let release: (value: Response) => void = () => {}
    const submitter = vi.fn(
      () => new Promise<Response>((resolve) => {
        release = resolve
      }),
    )
    const { result } = renderHook(() => useFileJob(submitter))

    let first: Promise<boolean> | undefined
    act(() => {
      first = result.current.submit('a')
    })
    let second: boolean | undefined
    await act(async () => {
      second = await result.current.submit('b')
    })
    expect(second).toBe(false)
    expect(submitter).toHaveBeenCalledTimes(1)

    await act(async () => {
      release(fileResponse())
      await first
    })
    expect(result.current.isDone).toBe(true)
  })

  it('exposes a file result and revokes its URL on reset', async () => {
    const { result } = renderHook(() => useFileJob(async () => fileResponse('compressed_a.pdf')))

    await act(async () => {
      await result.current.submit('a')
    })
    expect(result.current.isDone).toBe(true)
    expect(result.current.downloadUrl).toBe('blob:job-0')
    expect(result.current.fileName).toBe('compressed_a.pdf')
    expect(result.current.resultBlob).not.toBeNull()

    act(() => {
      result.current.reset()
    })
    expect(revoked).toContain('blob:job-0')
    // The blob must go too, not only the URL: it keeps the whole upload in memory.
    expect(result.current.resultBlob).toBeNull()
    expect(result.current.downloadUrl).toBeNull()
    expect(result.current.isDone).toBe(false)
  })

  it('revokes the previous URL when a new submit starts', async () => {
    const { result } = renderHook(() => useFileJob(async () => fileResponse()))

    await act(async () => {
      await result.current.submit('a')
    })
    await act(async () => {
      await result.current.submit('b')
    })
    expect(revoked).toContain('blob:job-0')
    expect(result.current.downloadUrl).toBe('blob:job-1')
  })

  it('parses a JSON result and reports it through onDone without a download URL', async () => {
    const onDone = vi.fn()
    const { result } = renderHook(() =>
      useFileJob(async () => jsonResponse({ text: 'hello', page_count: 2 }), { onDone }),
    )

    await act(async () => {
      await result.current.submit('a')
    })
    expect(result.current.data).toEqual({ text: 'hello', page_count: 2 })
    expect(result.current.downloadUrl).toBeNull()
    expect(onDone).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'hello', downloadUrl: null, fileName: null }),
    )
  })

  it('captures the notice and its stable code', async () => {
    const { result } = renderHook(() =>
      useFileJob(async () =>
        fileResponse('a.pdf', {
          'x-job-notice': 'The target size could not be reached.',
          'x-job-code': 'TARGET_NOT_REACHED',
        }),
      ),
    )

    await act(async () => {
      await result.current.submit('a')
    })
    expect(result.current.notice).toBe('The target size could not be reached.')
    expect(result.current.noticeCode).toBe('TARGET_NOT_REACHED')
  })

  it('treats a cancel as a non-error and clears the result', async () => {
    const submitter = vi
      .fn()
      .mockResolvedValueOnce(fileResponse())
      .mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    const { result } = renderHook(() => useFileJob(submitter))

    await act(async () => {
      await result.current.submit('a')
    })
    let cancelled: boolean | undefined
    await act(async () => {
      cancelled = await result.current.submit('b')
    })
    expect(cancelled).toBe(true)
    expect(result.current.submitError).toBeNull()
    expect(result.current.isError).toBe(false)
    expect(result.current.downloadUrl).toBeNull()
    expect(result.current.resultBlob).toBeNull()
  })

  it('uses the server detail for a JSON error and the status text otherwise', async () => {
    const withDetail = vi.fn().mockResolvedValue(errorResponse(400, { detail: 'Target size must be between 10 and 20480 KB.' }))
    const { result } = renderHook(() => useFileJob(withDetail))
    await act(async () => {
      await result.current.submit('a')
    })
    expect(result.current.submitError).toBe('Target size must be between 10 and 20480 KB.')
    expect(result.current.isError).toBe(true)

    const htmlBody = vi.fn().mockResolvedValue({
      ok: false,
      status: 502,
      headers: headers({ 'content-type': 'text/html' }),
      json: async () => {
        throw new SyntaxError('not json')
      },
      blob: async () => new Blob(),
    })
    const second = renderHook(() => useFileJob(htmlBody))
    await act(async () => {
      await second.result.current.submit('a')
    })
    expect(second.result.current.submitError).toBeTruthy()
    expect(second.result.current.submitError).not.toMatch(/Request failed/i)
  })

  it('reports an unreachable server as a connection message', async () => {
    const { result } = renderHook(() =>
      useFileJob(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    await act(async () => {
      await result.current.submit('a')
    })
    expect(result.current.isError).toBe(true)
    expect(result.current.submitError).toMatch(/could not reach the server/i)
  })

  it('exposes isSubmitting only while the request runs', async () => {
    let release: (value: Response) => void = () => {}
    const submitter = vi.fn(
      () => new Promise<Response>((resolve) => {
        release = resolve
      }),
    )
    const { result } = renderHook(() => useFileJob(submitter))
    let pending: Promise<boolean> | undefined
    act(() => {
      pending = result.current.submit('a')
    })
    await waitFor(() => expect(result.current.isSubmitting).toBe(true))
    await act(async () => {
      release(fileResponse())
      await pending
    })
    expect(result.current.isSubmitting).toBe(false)
  })

  it('captures errorCode on failed JSON responses and clears it on reset and new submits', async () => {
    const submitter = vi
      .fn()
      .mockResolvedValueOnce(
        errorResponse(422, {
          detail: 'Unlock this PDF before compressing it.',
          code: 'ENCRYPTED_PDF',
        }),
      )
      .mockResolvedValueOnce(fileResponse())
    const { result } = renderHook(() => useFileJob(submitter))

    await act(async () => {
      await result.current.submit('locked')
    })
    expect(result.current.isError).toBe(true)
    expect(result.current.submitError).toBe('Unlock this PDF before compressing it.')
    expect(result.current.errorCode).toBe('ENCRYPTED_PDF')

    act(() => {
      result.current.reset()
    })
    expect(result.current.errorCode).toBeNull()

    await act(async () => {
      await result.current.submit('unlocked')
    })
    expect(result.current.isDone).toBe(true)
    expect(result.current.errorCode).toBeNull()
  })

  it('parses x-metadata-stripped and resets it on submit, abort, and reset', async () => {
    const submitter = vi
      .fn()
      .mockResolvedValueOnce(fileResponse('a.jpg', { 'x-metadata-stripped': 'true', 'x-metadata-present': 'true' }))
      .mockResolvedValueOnce(fileResponse('b.jpg', { 'x-metadata-stripped': 'false', 'x-metadata-present': 'true' }))
      .mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      .mockResolvedValueOnce(fileResponse('c.jpg'))
    const { result } = renderHook(() => useFileJob(submitter))

    expect(result.current.metadataStripped).toBeNull()
    expect(result.current.metadataPresent).toBeNull()

    await act(async () => {
      await result.current.submit('first')
    })
    expect(result.current.metadataStripped).toBe(true)
    expect(result.current.metadataPresent).toBe(true)

    await act(async () => {
      await result.current.submit('second')
    })
    expect(result.current.metadataStripped).toBe(false)
    expect(result.current.metadataPresent).toBe(true)

    await act(async () => {
      await result.current.submit('aborted')
    })
    expect(result.current.metadataStripped).toBeNull()
    expect(result.current.metadataPresent).toBeNull()

    await act(async () => {
      await result.current.submit('no-header')
    })
    expect(result.current.metadataStripped).toBeNull()

    submitter.mockResolvedValueOnce(fileResponse('d.jpg', { 'x-metadata-stripped': 'true' }))
    await act(async () => {
      await result.current.submit('fifth')
    })
    expect(result.current.metadataStripped).toBe(true)

    act(() => {
      result.current.reset()
    })
    expect(result.current.metadataStripped).toBeNull()
    expect(result.current.metadataPresent).toBeNull()
  })
})
