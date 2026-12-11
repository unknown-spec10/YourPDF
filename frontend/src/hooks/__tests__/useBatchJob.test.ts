import { act, renderHook, waitFor } from '@testing-library/react'
import { unzipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useBatchJob } from '../useBatchJob'

const objectUrls = new Map<string, Blob>()

function jsonHeaders(type = 'application/json') {
  return {
    get: (name: string) => {
      const lower = name.toLowerCase()
      if (lower === 'content-type') return type
      return null
    },
  }
}

function fileResponse(name = 'compressed_doc.pdf') {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (header: string) => {
        const lower = header.toLowerCase()
        if (lower === 'content-type') return 'application/pdf'
        if (lower === 'content-disposition') return `attachment; filename="${name}"`
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
  }
}

function errorResponse(status: number, detail: string) {
  return {
    ok: false,
    status,
    headers: jsonHeaders(),
    json: async () => ({ detail, code: 'ENCRYPTED_PDF' }),
    blob: async () => new Blob(),
  }
}

function files(count: number, prefix = 'file'): File[] {
  return Array.from(
    { length: count },
    (_, index) => new File(['%PDF-1.4'], `${prefix}-${index + 1}.pdf`, { type: 'application/pdf' }),
  )
}

function formBuilder(file: File): FormData {
  const form = new FormData()
  form.append('file', file)
  return form
}

function config(overrides: Partial<Parameters<typeof useBatchJob>[0]> = {}) {
  return {
    endpoint: '/api/compress',
    buildFormData: formBuilder,
    concurrency: 2,
    operation: 'compressed',
    ...overrides,
  }
}

describe('useBatchJob', () => {
  beforeEach(() => {
    objectUrls.clear()
    let index = 0
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      const url = `blob:batch-${index++}`
      objectUrls.set(url, blob as Blob)
      return url
    })
    URL.revokeObjectURL = vi.fn()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('never runs more than the configured concurrency', async () => {
    let active = 0
    let peak = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 5))
        active -= 1
        return fileResponse()
      }),
    )

    const { result } = renderHook(() => useBatchJob(config({ concurrency: 2 })))
    act(() => {
      result.current.addFiles(files(6))
    })
    await act(async () => {
      await result.current.start()
    })

    expect(global.fetch).toHaveBeenCalledTimes(6)
    expect(peak).toBe(2)
    expect(result.current.summary).toMatchObject({ total: 6, done: 6, failed: 0 })
  })

  it('keeps the settings captured at start for files that have not begun', async () => {
    // A page rebuilds `buildFormData` from live state on every render (compress/page.tsx closes
    // over `quality`). A change made mid-run must not reach the files that are still queued.
    let quality = 'low'
    const builderFor = (value: string) => (file: File) => {
      const form = new FormData()
      form.append('file', file)
      form.append('quality', value)
      return form
    }
    const seen: Array<{ name: string; quality: string }> = []
    let releaseFirst: () => void = () => undefined
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const form = init?.body as FormData
        const file = form.get('file') as File
        seen.push({ name: file.name, quality: String(form.get('quality')) })
        if (file.name === 'file-1.pdf') await firstHeld
        return fileResponse(`compressed_${file.name}`)
      }),
    )

    const { result, rerender } = renderHook(
      ({ buildFormData }: { buildFormData: (file: File) => FormData }) =>
        useBatchJob(config({ buildFormData, concurrency: 1 })),
      { initialProps: { buildFormData: builderFor(quality) } },
    )
    act(() => {
      result.current.addFiles(files(3))
    })

    let running: Promise<void> = Promise.resolve()
    act(() => {
      running = result.current.start()
    })
    await waitFor(() => expect(seen).toHaveLength(1))

    // The user moves the control while the first file is still in flight.
    quality = 'high'
    rerender({ buildFormData: builderFor(quality) })
    releaseFirst()
    await act(async () => {
      await running
    })

    expect(seen.map((entry) => entry.quality)).toEqual(['low', 'low', 'low'])
    expect(result.current.summary).toMatchObject({ done: 3, failed: 0 })
  })

  it('isolates a failed file and retries only that file', async () => {
    let failB = true
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const file = (init?.body as FormData).get('file') as File
        calls.push(file.name)
        if (file.name === 'b.pdf' && failB) {
          return errorResponse(422, 'Unlock this PDF before running this workflow.')
        }
        return fileResponse(`compressed_${file.name}`)
      }),
    )

    const { result } = renderHook(() => useBatchJob(config()))
    act(() => {
      result.current.addFiles([
        new File(['x'], 'a.pdf', { type: 'application/pdf' }),
        new File(['x'], 'b.pdf', { type: 'application/pdf' }),
        new File(['x'], 'c.pdf', { type: 'application/pdf' }),
      ])
    })
    await act(async () => {
      await result.current.start()
    })

    expect(result.current.summary).toMatchObject({ done: 2, failed: 1 })
    expect(result.current.items[1].error).toContain('Unlock this PDF')

    failB = false
    await act(async () => {
      await result.current.retryFailed()
    })

    expect(result.current.summary).toMatchObject({ done: 3, failed: 0 })
    expect(calls.filter((name) => name === 'a.pdf')).toHaveLength(1)
    expect(calls.filter((name) => name === 'c.pdf')).toHaveLength(1)
    expect(calls.filter((name) => name === 'b.pdf')).toHaveLength(2)
  })

  it('aborts in-flight requests and marks the queue cancelled', async () => {
    const signals: AbortSignal[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            const signal = init?.signal as AbortSignal
            signals.push(signal)
            signal.addEventListener('abort', () => {
              reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
            })
          }),
      ),
    )

    const { result } = renderHook(() => useBatchJob(config({ concurrency: 2 })))
    act(() => {
      result.current.addFiles(files(3))
    })

    let running: Promise<void>
    act(() => {
      running = result.current.start()
    })
    await waitFor(() => expect(signals).toHaveLength(2))

    act(() => {
      result.current.cancel()
    })
    await act(async () => {
      await running
    })

    expect(signals.every((signal) => signal.aborted)).toBe(true)
    expect(result.current.items.map((item) => item.status)).toEqual([
      'cancelled',
      'cancelled',
      'cancelled',
    ])
  })

  it('resumes cancelled items without re-running completed files and includes newly added files', async () => {
    const calls: string[] = []
    let blockSecond = true
    let secondStarted!: () => void
    const secondInFlight = new Promise<void>((resolve) => {
      secondStarted = resolve
    })

    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        const file = (init?.body as FormData).get('file') as File
        calls.push(file.name)
        if (file.name === 'b.pdf' && blockSecond) {
          secondStarted()
          return new Promise((_resolve, reject) => {
            const signal = init?.signal as AbortSignal
            signal.addEventListener('abort', () => {
              reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
            })
          })
        }
        return Promise.resolve(fileResponse(`compressed_${file.name}`))
      }),
    )

    const { result } = renderHook(() => useBatchJob(config({ concurrency: 1 })))
    act(() => {
      result.current.addFiles([
        new File(['x'], 'a.pdf', { type: 'application/pdf' }),
        new File(['x'], 'b.pdf', { type: 'application/pdf' }),
        new File(['x'], 'c.pdf', { type: 'application/pdf' }),
      ])
    })

    let firstRun: Promise<void>
    act(() => {
      firstRun = result.current.start()
    })
    await secondInFlight

    act(() => {
      result.current.cancel()
    })
    await act(async () => {
      await firstRun
    })

    expect(result.current.summary).toMatchObject({
      total: 3,
      done: 1,
      failed: 0,
      queued: 0,
      processing: 0,
      cancelled: 2,
    })

    act(() => {
      result.current.addFiles([new File(['x'], 'd.pdf', { type: 'application/pdf' })])
    })
    expect(result.current.summary).toMatchObject({
      total: 4,
      done: 1,
      queued: 1,
      cancelled: 2,
    })

    blockSecond = false
    await act(async () => {
      await result.current.start()
    })

    expect(result.current.summary).toMatchObject({
      total: 4,
      done: 4,
      failed: 0,
      queued: 0,
      processing: 0,
      cancelled: 0,
    })
    expect(calls.filter((name) => name === 'a.pdf')).toHaveLength(1)
    expect(calls.filter((name) => name === 'b.pdf')).toHaveLength(2)
    expect(calls.filter((name) => name === 'c.pdf')).toHaveLength(1)
    expect(calls.filter((name) => name === 'd.pdf')).toHaveLength(1)
  })

  it('applies updated settings when resuming cancelled items', async () => {
    const builderFor = (value: string) => (file: File) => {
      const form = new FormData()
      form.append('file', file)
      form.append('quality', value)
      return form
    }
    const seen: Array<{ name: string; quality: string }> = []
    let abortFirstRun = true

    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        const form = init?.body as FormData
        const file = form.get('file') as File
        seen.push({ name: file.name, quality: String(form.get('quality')) })
        if (abortFirstRun) {
          return new Promise((_resolve, reject) => {
            const signal = init?.signal as AbortSignal
            signal.addEventListener('abort', () => {
              reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
            })
          })
        }
        return Promise.resolve(fileResponse(`compressed_${file.name}`))
      }),
    )

    const { result, rerender } = renderHook(
      ({ buildFormData }: { buildFormData: (file: File) => FormData }) =>
        useBatchJob(config({ buildFormData, concurrency: 1 })),
      { initialProps: { buildFormData: builderFor('low') } },
    )
    act(() => {
      result.current.addFiles(files(2))
    })

    let firstRun: Promise<void>
    act(() => {
      firstRun = result.current.start()
    })
    await waitFor(() => expect(seen).toHaveLength(1))

    act(() => {
      result.current.cancel()
    })
    await act(async () => {
      await firstRun
    })

    abortFirstRun = false
    seen.length = 0
    rerender({ buildFormData: builderFor('high') })

    await act(async () => {
      await result.current.start()
    })

    expect(seen).toEqual([
      { name: 'file-1.pdf', quality: 'high' },
      { name: 'file-2.pdf', quality: 'high' },
    ])
    expect(result.current.summary).toMatchObject({ done: 2, cancelled: 0 })
  })

  it('ignores stale abort rejections after an item has been restarted', async () => {
    let rejectStale!: (reason?: unknown) => void
    let resolveRestarted!: (value: unknown) => void
    let callCount = 0

    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        callCount += 1
        if (callCount === 1) {
          return new Promise((_resolve, reject) => {
            rejectStale = reject
          })
        }
        return new Promise((resolve) => {
          resolveRestarted = resolve
        })
      }),
    )

    const { result } = renderHook(() => useBatchJob(config({ concurrency: 1 })))
    act(() => {
      result.current.addFiles(files(1))
    })

    let firstRun: Promise<void>
    act(() => {
      firstRun = result.current.start()
    })
    await waitFor(() => expect(callCount).toBe(1))

    act(() => {
      result.current.cancel()
    })
    expect(result.current.items[0].status).toBe('cancelled')

    let secondRun: Promise<void>
    act(() => {
      secondRun = result.current.start()
    })
    await waitFor(() => expect(callCount).toBe(2))
    expect(result.current.items[0].status).toBe('processing')

    await act(async () => {
      rejectStale(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      await firstRun
    })

    expect(result.current.items[0].status).toBe('processing')

    resolveRestarted(fileResponse('compressed_file-1.pdf'))
    await act(async () => {
      await secondRun
    })

    expect(result.current.items[0].status).toBe('done')
    expect(result.current.summary).toMatchObject({
      total: 1,
      done: 1,
      failed: 0,
      queued: 0,
      processing: 0,
      cancelled: 0,
    })
  })

  it('bundles succeeded files and deduplicates colliding names', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => fileResponse('compressed_same.pdf')))

    const { result } = renderHook(() => useBatchJob(config()))
    act(() => {
      result.current.addFiles(files(2))
    })
    await act(async () => {
      await result.current.start()
    })
    await act(async () => {
      await result.current.downloadAllZip('batch.zip')
    })

    const zipUrls = [...objectUrls.entries()].filter(([, blob]) => blob.type === 'application/zip')
    expect(zipUrls).toHaveLength(1)
    const archived = new Uint8Array(await zipUrls[0][1].arrayBuffer())
    const entries = Object.keys(unzipSync(archived)).sort()
    expect(entries).toEqual(['compressed_same (1).pdf', 'compressed_same.pdf'])
  })

  it('turns a JSON markdown response into a downloadable .md Blob', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: jsonHeaders(),
        json: async () => ({ markdown: '# Hello', page_count: 1 }),
        blob: async () => new Blob(),
      })),
    )

    const { result } = renderHook(() =>
      useBatchJob(
        config({
          endpoint: '/api/pdf-to-markdown',
          operation: 'markdown',
          jsonName: (file) => `markdown_${file.name.replace(/\.pdf$/, '')}.md`,
        }),
      ),
    )
    act(() => {
      result.current.addFiles([new File(['x'], 'source.pdf', { type: 'application/pdf' })])
    })
    await act(async () => {
      await result.current.start()
    })

    const item = result.current.items[0]
    expect(item.status).toBe('done')
    expect(item.resultText).toBe('# Hello')
    expect(item.downloadName).toBe('markdown_source.md')
    expect(item.resultBlob?.type).toBe('text/markdown;charset=utf-8')
  })

  it('caps a batch at 20 files and explains why', () => {
    const { result } = renderHook(() => useBatchJob(config()))
    let outcome: ReturnType<typeof result.current.addFiles> | undefined
    act(() => {
      outcome = result.current.addFiles(files(25))
    })

    expect(result.current.items).toHaveLength(20)
    expect(outcome).toMatchObject({ added: 20, rejected: 5 })
    expect(result.current.addMessage).toContain('Only 20 files')
  })

  it('rejects a single file over the per-file cap', () => {
    const oversized = new File(['x'], 'huge.pdf', { type: 'application/pdf' })
    Object.defineProperty(oversized, 'size', { value: 31 * 1024 * 1024 })
    const { result } = renderHook(() => useBatchJob(config()))

    act(() => {
      result.current.addFiles([oversized])
    })

    expect(result.current.items).toEqual([])
    expect(result.current.addMessage).toContain('30 MB')
  })
})
