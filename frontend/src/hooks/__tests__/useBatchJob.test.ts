import { act, renderHook, waitFor } from '@testing-library/react'
import { unzipSync } from 'fflate'
import type { AsyncZippable, FlateCallback } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const zipSpy = vi.hoisted(() => ({
  fn: vi.fn(),
}))

vi.mock('fflate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fflate')>()
  zipSpy.fn.mockImplementation((...args: Parameters<typeof actual.zip>) => actual.zip(...args))
  return {
    ...actual,
    zip: (...args: Parameters<typeof actual.zip>) => zipSpy.fn(...args),
  }
})

import { useBatchJob, zipLevelForFilename } from '../useBatchJob'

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
    endpoint: '/api/v1/compress',
    buildFormData: formBuilder,
    concurrency: 2,
    operation: 'compressed',
    ...overrides,
  }
}

describe('useBatchJob', () => {
  beforeEach(async () => {
    const actualFflate = await vi.importActual<typeof import('fflate')>('fflate')
    zipSpy.fn.mockReset()
    zipSpy.fn.mockImplementation((...args: Parameters<typeof actualFflate.zip>) =>
      actualFflate.zip(...args),
    )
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

  it('falls back to synchronous zip when async workers are unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => fileResponse('compressed_doc.pdf')))
    // Simulate blocked/unavailable fflate workers: async zip errors every time.
    zipSpy.fn.mockImplementation((...args: unknown[]) => {
      const cb = args[1] as (err: Error) => void
      cb(new Error('workers unavailable'))
    })

    const { result } = renderHook(() => useBatchJob(config()))
    act(() => {
      result.current.addFiles(files(2))
    })
    await act(async () => {
      await result.current.start()
    })
    let downloaded = false
    await act(async () => {
      downloaded = await result.current.downloadAllZip('batch.zip')
    })

    expect(downloaded).toBe(true)
    const zipUrls = [...objectUrls.entries()].filter(([, blob]) => blob.type === 'application/zip')
    expect(zipUrls).toHaveLength(1)
    const archived = new Uint8Array(await zipUrls[0][1].arrayBuffer())
    const entries = Object.keys(unzipSync(archived)).sort()
    expect(entries).toEqual(['compressed_doc (1).pdf', 'compressed_doc.pdf'])
    expect(result.current.isZipping).toBe(false)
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
          endpoint: '/api/v1/pdf-to-markdown',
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

  it('requeues completed, failed, and cancelled items on rerunAll with latest settings', async () => {
    let quality = 'medium'
    const seenQualities: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const form = init?.body as FormData
        seenQualities.push(String(form.get('quality')))
        return fileResponse('compressed_doc.pdf')
      }),
    )

    const builderFor = (value: string) => (file: File) => {
      const form = new FormData()
      form.append('file', file)
      form.append('quality', value)
      return form
    }

    const { result, rerender } = renderHook(
      ({ buildFormData }: { buildFormData: (file: File) => FormData }) =>
        useBatchJob(config({ buildFormData, concurrency: 2 })),
      { initialProps: { buildFormData: builderFor(quality) } },
    )

    act(() => {
      result.current.addFiles(files(2))
    })
    await act(async () => {
      await result.current.start()
    })
    expect(seenQualities).toEqual(['medium', 'medium'])
    expect(result.current.summary).toMatchObject({ total: 2, done: 2 })

    quality = 'high'
    rerender({ buildFormData: builderFor(quality) })

    await act(async () => {
      await result.current.rerunAll()
    })

    expect(seenQualities).toEqual(['medium', 'medium', 'high', 'high'])
    expect(result.current.summary).toMatchObject({ total: 2, done: 2, failed: 0 })
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2)
  })

  it('chooses level 0 for already-compressed formats and level 6 for compressible text', () => {
    expect(zipLevelForFilename('doc.pdf', 'application/pdf')).toBe(0)
    expect(
      zipLevelForFilename(
        'report.docx',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      ),
    ).toBe(0)
    expect(zipLevelForFilename('bundle.zip', 'application/zip')).toBe(0)
    expect(
      zipLevelForFilename(
        'deck.pptx',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      ),
    ).toBe(0)
    expect(zipLevelForFilename('scan.png', 'image/png')).toBe(0)
    expect(zipLevelForFilename('photo.jpg', 'image/jpeg')).toBe(0)
    expect(zipLevelForFilename('photo.jpeg', 'image/jpeg')).toBe(0)
    expect(zipLevelForFilename('img.webp', 'image/webp')).toBe(0)

    expect(zipLevelForFilename('notes.md', 'text/markdown;charset=utf-8')).toBe(6)
    expect(zipLevelForFilename('NOTES.MD', '')).toBe(6)
    expect(zipLevelForFilename('readme.txt', 'text/plain')).toBe(6)
    expect(zipLevelForFilename('data.json', 'application/json;charset=utf-8')).toBe(6)
    expect(zipLevelForFilename('output.bin', 'text/csv;charset=utf-8')).toBe(6)
    expect(zipLevelForFilename('payload.bin', 'application/json')).toBe(6)
    // SVG is XML text under image/svg+xml (not text/*) — deflate by extension/MIME.
    expect(zipLevelForFilename('drawing.svg', 'image/svg+xml')).toBe(6)
    expect(zipLevelForFilename('data.xml', 'application/xml')).toBe(6)
    expect(zipLevelForFilename('page.html', 'text/html')).toBe(6)
  })

  it('uses level 0 for .pdf and .docx entries and level 6 for .md entries', async () => {
    const docxMime =
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const file = (init?.body as FormData).get('file') as File
        if (file.name === 'a.pdf') {
          return fileResponse('compressed_a.pdf')
        }
        if (file.name === 'b.pdf') {
          return {
            ok: true,
            status: 200,
            headers: {
              get: (header: string) => {
                const lower = header.toLowerCase()
                if (lower === 'content-type') return docxMime
                if (lower === 'content-disposition') {
                  return 'attachment; filename="converted_b.docx"'
                }
                return null
              },
            },
            json: async () => ({}),
            blob: async () => new Blob(['PK\x03\x04docx'], { type: docxMime }),
          }
        }
        return {
          ok: true,
          status: 200,
          headers: jsonHeaders(),
          json: async () => ({ markdown: '# Heading\n\nBody text' }),
          blob: async () => new Blob(),
        }
      }),
    )

    const { result } = renderHook(() =>
      useBatchJob(
        config({
          operation: 'out',
          jsonName: (file) => `markdown_${file.name.replace(/\.pdf$/, '')}.md`,
        }),
      ),
    )
    act(() => {
      result.current.addFiles([
        new File(['a'], 'a.pdf', { type: 'application/pdf' }),
        new File(['b'], 'b.pdf', { type: 'application/pdf' }),
        new File(['c'], 'c.pdf', { type: 'application/pdf' }),
      ])
    })
    await act(async () => {
      await result.current.start()
    })
    await act(async () => {
      await result.current.downloadAllZip('mixed.zip')
    })

    expect(zipSpy.fn).toHaveBeenCalledTimes(1)
    const entries = zipSpy.fn.mock.calls[0][0] as AsyncZippable
    const pdfEntry = entries['compressed_a.pdf'] as [Uint8Array, { level?: number }]
    const docxEntry = entries['converted_b.docx'] as [Uint8Array, { level?: number }]
    const mdEntry = entries['markdown_c.md'] as [Uint8Array, { level?: number }]

    expect(pdfEntry[1]).toEqual({ level: 0 })
    expect(docxEntry[1]).toEqual({ level: 0 })
    expect(mdEntry[1]).toEqual({ level: 6 })
  })

  it('toggles isZipping during archive creation and ignores concurrent calls', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => fileResponse('compressed_doc.pdf')))

    let finishZip!: () => void
    zipSpy.fn.mockImplementationOnce((_data: AsyncZippable, cb: FlateCallback) => {
      finishZip = () => cb(null, new Uint8Array([80, 75, 5, 6]))
      return () => {}
    })

    const { result } = renderHook(() => useBatchJob(config()))
    act(() => {
      result.current.addFiles(files(1))
    })
    await act(async () => {
      await result.current.start()
    })
    expect(result.current.isZipping).toBe(false)

    let firstCall!: Promise<boolean>
    act(() => {
      firstCall = result.current.downloadAllZip('batch.zip')
    })

    await waitFor(() => expect(result.current.isZipping).toBe(true))
    await waitFor(() => expect(zipSpy.fn).toHaveBeenCalledTimes(1))

    let secondResult = true
    await act(async () => {
      secondResult = await result.current.downloadAllZip('batch.zip')
    })
    expect(secondResult).toBe(false)
    expect(zipSpy.fn).toHaveBeenCalledTimes(1)

    await act(async () => {
      finishZip()
      const firstResult = await firstCall
      expect(firstResult).toBe(true)
    })

    expect(result.current.isZipping).toBe(false)
  })

  it('recovers via synchronous zip when async zipping rejects and resets isZipping', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => fileResponse('compressed_doc.pdf')))

    zipSpy.fn.mockImplementationOnce((_data: AsyncZippable, cb: FlateCallback) => {
      cb(Object.assign(new Error('Worker failed'), { code: 1 }), new Uint8Array())
      return () => {}
    })

    const { result } = renderHook(() => useBatchJob(config()))
    act(() => {
      result.current.addFiles(files(1))
    })
    await act(async () => {
      await result.current.start()
    })

    // Async worker failure no longer rejects: downloadAllZip falls back to
    // zipSync and resolves true; isZipping still resets in finally.
    let downloaded = false
    await act(async () => {
      downloaded = await result.current.downloadAllZip('batch.zip')
    })
    expect(downloaded).toBe(true)

    expect(result.current.isZipping).toBe(false)
  })

  it('resolves image/bmp, image/tiff, image/gif, and image/svg+xml extensions without Content-Disposition', async () => {
    const cases = [
      { input: 'photo-bmp.png', mime: 'image/bmp', expected: 'converted_photo-bmp.bmp' },
      { input: 'photo-tiff.png', mime: 'image/tiff', expected: 'converted_photo-tiff.tiff' },
      { input: 'photo-gif.png', mime: 'image/gif', expected: 'converted_photo-gif.gif' },
      { input: 'vector-logo.png', mime: 'image/svg+xml', expected: 'converted_vector-logo.svg' },
    ]
    const mimeByName = new Map(cases.map((entry) => [entry.input, entry.mime]))

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const file = (init?.body as FormData).get('file') as File
        const mime = mimeByName.get(file.name) ?? 'application/octet-stream'
        return {
          ok: true,
          status: 200,
          headers: {
            get: (header: string) =>
              header.toLowerCase() === 'content-type' ? mime : null,
          },
          json: async () => ({}),
          blob: async () => new Blob(['image-bytes'], { type: mime }),
        }
      }),
    )

    const { result } = renderHook(() =>
      useBatchJob(
        config({
          endpoint: '/api/v1/image/convert',
          operation: 'converted',
        }),
      ),
    )

    act(() => {
      result.current.addFiles(
        cases.map((entry) => new File(['x'], entry.input, { type: 'image/png' })),
      )
    })
    await act(async () => {
      await result.current.start()
    })

    expect(result.current.items.map((item) => item.downloadName)).toEqual(
      cases.map((entry) => entry.expected),
    )

    await act(async () => {
      await result.current.downloadAllZip('converted_photo-bmp.zip')
    })

    const zipUrls = [...objectUrls.entries()].filter(([, blob]) => blob.type === 'application/zip')
    expect(zipUrls).toHaveLength(1)
    const archived = new Uint8Array(await zipUrls[0][1].arrayBuffer())
    const entries = Object.keys(unzipSync(archived)).sort()
    expect(entries).toEqual(cases.map((entry) => entry.expected).sort())
  })

  it('resolves .xlsx with parameters/case normalization and falls back to .bin for unknown MIME types without Content-Disposition', async () => {
    const xlsxMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    const cases = [
      { input: 'budget.pdf', mime: xlsxMime, expected: 'converted_budget.xlsx' },
      {
        input: 'ledger.pdf',
        mime: ` ${xlsxMime.toUpperCase()} ; charset=binary`,
        expected: 'converted_ledger.xlsx',
      },
      {
        input: 'unknown.pdf',
        mime: 'application/x-unknown-binary',
        expected: 'converted_unknown.bin',
      },
    ]
    const mimeByName = new Map(cases.map((entry) => [entry.input, entry.mime]))

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const file = (init?.body as FormData).get('file') as File
        const mime = mimeByName.get(file.name) ?? 'application/octet-stream'
        return {
          ok: true,
          status: 200,
          headers: {
            get: (header: string) =>
              header.toLowerCase() === 'content-type' ? mime : null,
          },
          json: async () => ({}),
          blob: async () => new Blob(['xlsx-bytes'], { type: mime }),
        }
      }),
    )

    const { result } = renderHook(() =>
      useBatchJob(
        config({
          endpoint: '/api/v1/pdf-to-xlsx',
          operation: 'converted',
        }),
      ),
    )

    act(() => {
      result.current.addFiles(
        cases.map((entry) => new File(['%PDF-1.4'], entry.input, { type: 'application/pdf' })),
      )
    })
    await act(async () => {
      await result.current.start()
    })

    expect(result.current.items.map((item) => item.downloadName)).toEqual(
      cases.map((entry) => entry.expected),
    )

    await act(async () => {
      await result.current.downloadAllZip('converted_spreadsheets.zip')
    })

    const zipUrls = [...objectUrls.entries()].filter(([, blob]) => blob.type === 'application/zip')
    expect(zipUrls).toHaveLength(1)
    const archived = new Uint8Array(await zipUrls[0][1].arrayBuffer())
    const entries = Object.keys(unzipSync(archived)).sort()
    expect(entries).toEqual(cases.map((entry) => entry.expected).sort())
  })

  it('stores errorCode on failed batch items and clears it on retry', async () => {
    let failLocked = true
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const file = (init?.body as FormData).get('file') as File
        if (file.name === 'locked.pdf' && failLocked) {
          return errorResponse(422, 'Unlock this PDF before compressing it.')
        }
        return fileResponse(`compressed_${file.name}`)
      }),
    )

    const { result } = renderHook(() => useBatchJob(config()))
    act(() => {
      result.current.addFiles([
        new File(['%PDF-1.4'], 'normal.pdf', { type: 'application/pdf' }),
        new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' }),
      ])
    })

    await act(async () => {
      await result.current.start()
    })

    const lockedItem = result.current.items.find((item) => item.file.name === 'locked.pdf')
    const normalItem = result.current.items.find((item) => item.file.name === 'normal.pdf')
    expect(normalItem?.status).toBe('done')
    expect(normalItem?.errorCode).toBeNull()
    expect(lockedItem?.status).toBe('error')
    expect(lockedItem?.error).toBe('Unlock this PDF before compressing it.')
    expect(lockedItem?.errorCode).toBe('ENCRYPTED_PDF')

    failLocked = false
    await act(async () => {
      await result.current.retryFailed()
    })

    const retried = result.current.items.find((item) => item.file.name === 'locked.pdf')
    expect(retried?.status).toBe('done')
    expect(retried?.errorCode).toBeNull()
  })

  it('turns a JSON extract-text response into a downloadable .txt Blob', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: jsonHeaders(),
        json: async () => ({ text: 'Hello extracted world' }),
        blob: async () => new Blob(),
      })),
    )

    const { result } = renderHook(() =>
      useBatchJob(
        config({
          endpoint: '/api/v1/extract-text',
          operation: 'extracted',
        }),
      ),
    )

    act(() => {
      result.current.addFiles([new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' })])
    })
    await act(async () => {
      await result.current.start()
    })

    const item = result.current.items[0]
    expect(item.status).toBe('done')
    expect(item.resultText).toBe('Hello extracted world')
    expect(item.downloadName).toBe('extracted_report.txt')
    expect(item.resultBlob?.type).toBe('text/plain;charset=utf-8')
  })

  it('normalizes fetch network rejections to plain recovery copy instead of raw TypeError text', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const file = (init?.body as FormData).get('file') as File
        if (file.name === 'offline.pdf') {
          throw new TypeError('Failed to fetch')
        }
        return errorResponse(422, 'Unlock this PDF before compressing it.')
      }),
    )

    const { result } = renderHook(() => useBatchJob(config()))
    act(() => {
      result.current.addFiles([
        new File(['%PDF-1.4'], 'offline.pdf', { type: 'application/pdf' }),
        new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' }),
      ])
    })

    await act(async () => {
      await result.current.start()
    })

    const offlineItem = result.current.items.find((item) => item.file.name === 'offline.pdf')
    const lockedItem = result.current.items.find((item) => item.file.name === 'locked.pdf')

    expect(offlineItem?.status).toBe('error')
    expect(offlineItem?.error).toBe(
      'Could not reach the server. Check your connection and try again.',
    )
    expect(offlineItem?.error).not.toMatch(/failed to fetch/i)
    expect(offlineItem?.errorCode).toBeNull()

    expect(lockedItem?.status).toBe('error')
    expect(lockedItem?.error).toBe('Unlock this PDF before compressing it.')
    expect(lockedItem?.errorCode).toBe('ENCRYPTED_PDF')
  })

  it('rejects unsupported file types when accept is configured and reports them in addMessage', () => {
    const { result } = renderHook(() =>
      useBatchJob(config({ accept: { 'application/pdf': ['.pdf'] } })),
    )

    let res: ReturnType<typeof result.current.addFiles>
    act(() => {
      res = result.current.addFiles([
        new File(['%PDF-1.4'], 'valid.pdf', { type: 'application/pdf' }),
        new File(['hello'], 'notes.txt', { type: 'text/plain' }),
      ])
    })

    expect(res!.added).toBe(1)
    expect(res!.rejected).toBe(1)
    expect(result.current.items.map((item) => item.file.name)).toEqual(['valid.pdf'])
    expect(result.current.addMessage).toContain('notes.txt')
    expect(result.current.addMessage).toContain('.PDF')
  })

  it('tracks downloadedIds, undownloadedDoneCount, and hasUnprotectedResults across downloads and resets', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => fileResponse()))

    const { result } = renderHook(() => useBatchJob(config()))
    act(() => {
      result.current.addFiles(files(2))
    })
    expect(result.current.undownloadedDoneCount).toBe(0)
    expect(result.current.hasUnprotectedResults).toBe(false)

    await act(async () => {
      await result.current.start()
    })

    expect(result.current.undownloadedDoneCount).toBe(2)
    expect(result.current.hasUnprotectedResults).toBe(true)

    const [firstId, secondId] = result.current.items.map((item) => item.id)
    act(() => {
      result.current.markDownloaded([firstId])
    })
    expect(result.current.downloadedIds.has(firstId)).toBe(true)
    expect(result.current.undownloadedDoneCount).toBe(1)
    expect(result.current.hasUnprotectedResults).toBe(true)

    act(() => {
      result.current.markDownloaded([secondId])
    })
    expect(result.current.undownloadedDoneCount).toBe(0)
    expect(result.current.hasUnprotectedResults).toBe(false)

    // Re-running clears downloaded state again
    await act(async () => {
      await result.current.rerunAll()
    })
    expect(result.current.downloadedIds.size).toBe(0)
    expect(result.current.undownloadedDoneCount).toBe(2)
    expect(result.current.hasUnprotectedResults).toBe(true)

    // Successful downloadAllZip marks all finished items downloaded
    let zipOk = false
    await act(async () => {
      zipOk = await result.current.downloadAllZip('batch.zip')
    })
    expect(zipOk).toBe(true)
    expect(result.current.undownloadedDoneCount).toBe(0)
    expect(result.current.hasUnprotectedResults).toBe(false)
    expect(result.current.zipError).toBeNull()
  })

  it('sets zipError when ZIP creation fails and clears it on clearZipError, start, retryItem, or reset', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => fileResponse()))
    zipSpy.fn.mockImplementation((_entries: AsyncZippable, cb: FlateCallback) => {
      cb(new Error('async zip failed') as unknown as Parameters<FlateCallback>[0], new Uint8Array())
      return () => {}
    })

    const { result } = renderHook(() => useBatchJob(config()))
    act(() => {
      result.current.addFiles(files(2))
    })
    await act(async () => {
      await result.current.start()
    })

    // Force arrayBuffer failure so both async & sync zip fail cleanly
    Object.defineProperty(result.current.items[0].resultBlob!, 'arrayBuffer', {
      value: () => Promise.reject(new Error('read error')),
    })

    let zipOk = true
    await act(async () => {
      zipOk = await result.current.downloadAllZip('batch.zip')
    })
    expect(zipOk).toBe(false)
    expect(result.current.zipError).toContain('Could not create the ZIP archive')
    expect(result.current.undownloadedDoneCount).toBe(2)

    act(() => {
      result.current.clearZipError()
    })
    expect(result.current.zipError).toBeNull()

    await act(async () => {
      await result.current.downloadAllZip('batch.zip')
    })
    expect(result.current.zipError).not.toBeNull()

    act(() => {
      result.current.reset()
    })
    expect(result.current.zipError).toBeNull()
    expect(result.current.downloadedIds.size).toBe(0)
  })

  it('retryItem retries only the targeted failed item without touching other failed items', async () => {
    let failFirst = true
    const calls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const file = (init?.body as FormData).get('file') as File
        calls.push(file.name)
        if (file.name === 'a.pdf' && failFirst) {
          return errorResponse(500, 'Transient error')
        }
        if (file.name === 'b.pdf') {
          return errorResponse(422, 'Still broken')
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

    expect(result.current.summary).toMatchObject({ done: 1, failed: 2 })
    const itemA = result.current.items.find((item) => item.file.name === 'a.pdf')!
    const itemB = result.current.items.find((item) => item.file.name === 'b.pdf')!

    failFirst = false
    await act(async () => {
      await result.current.retryItem(itemA.id)
    })

    expect(result.current.summary).toMatchObject({ done: 2, failed: 1 })
    expect(result.current.items.find((item) => item.id === itemA.id)?.status).toBe('done')
    expect(result.current.items.find((item) => item.id === itemB.id)?.status).toBe('error')
    expect(calls.filter((name) => name === 'a.pdf')).toHaveLength(2)
    expect(calls.filter((name) => name === 'b.pdf')).toHaveLength(1)
    expect(calls.filter((name) => name === 'c.pdf')).toHaveLength(1)
  })

  it('cancel() during retryItem cancels the retried item and a concurrent retryItem is a no-op', async () => {
    const calls: string[] = []
    const signals: AbortSignal[] = []
    let callCount = 0
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        const file = (init?.body as FormData).get('file') as File
        calls.push(file.name)
        callCount += 1
        if (callCount === 1) {
          return Promise.resolve(errorResponse(500, 'Transient error'))
        }
        return new Promise((_resolve, reject) => {
          const signal = init?.signal as AbortSignal
          signals.push(signal)
          signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
          })
        })
      }),
    )

    const { result } = renderHook(() => useBatchJob(config()))
    act(() => {
      result.current.addFiles([new File(['x'], 'a.pdf', { type: 'application/pdf' })])
    })
    await act(async () => {
      await result.current.start()
    })
    expect(result.current.items[0].status).toBe('error')
    const itemId = result.current.items[0].id

    let retrying: Promise<void>
    act(() => {
      retrying = result.current.retryItem(itemId)
    })
    await waitFor(() => expect(signals).toHaveLength(1))

    // While the retry run is active, a second retryItem must not start another run.
    await act(async () => {
      await result.current.retryItem(itemId)
    })
    expect(calls).toHaveLength(2)

    act(() => {
      result.current.cancel()
    })
    await act(async () => {
      await retrying!
    })

    expect(result.current.items[0].status).toBe('cancelled')
    expect(result.current.summary).toMatchObject({ failed: 0, cancelled: 1 })
    expect(result.current.isRunning).toBe(false)
    expect(calls).toHaveLength(2)
  })

  it('addFiles accept matching covers extension-only, wildcard MIME, and rejects others', () => {
    const { result } = renderHook(() =>
      useBatchJob(config({ accept: { 'image/*': ['.png'] } })),
    )

    act(() => {
      result.current.addFiles([
        // extension-only match (empty MIME)
        new File(['x'], 'by-extension.png', { type: '' }),
        // wildcard MIME match (extension not listed)
        new File(['x'], 'by-wildcard.gif', { type: 'image/gif' }),
        // exact MIME via wildcard prefix also covers jpeg
        new File(['x'], 'photo.jpg', { type: 'image/jpeg' }),
        // rejected: neither extension nor MIME matches
        new File(['x'], 'notes.txt', { type: 'text/plain' }),
        // rejected: no extension and no MIME
        new File(['x'], 'noext', { type: '' }),
        // rejected: leading-dot name has no extension by the dot>0 rule
        new File(['x'], '.hidden', { type: '' }),
      ])
    })

    expect(result.current.items.map((item) => item.file.name)).toEqual([
      'by-extension.png',
      'by-wildcard.gif',
      'photo.jpg',
    ])
    expect(result.current.addMessage).toMatch(/3.*not|not.*3|skipped|rejected/i)
  })

  it('replaceFile swaps the File in place, revokes prior object URL, clears errors, preserves order and other results, and allows single-item retryItem', async () => {
    const seenNames: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const file = (init?.body as FormData).get('file') as File
        seenNames.push(file.name)
        if (file.name === 'locked.pdf' && file.size < 10) {
          return errorResponse(422, 'Unlock this PDF before compressing it.')
        }
        return fileResponse(`compressed_${file.name}`)
      }),
    )

    const { result } = renderHook(() => useBatchJob(config()))
    const fileA = new File(['%PDF-1.4 a'], 'first.pdf', { type: 'application/pdf' })
    const lockedFile = new File(['%PDF'], 'locked.pdf', { type: 'application/pdf' })
    const fileC = new File(['%PDF-1.4 c'], 'third.pdf', { type: 'application/pdf' })

    act(() => {
      result.current.addFiles([fileA, lockedFile, fileC])
    })

    await act(async () => {
      await result.current.start()
    })

    expect(result.current.summary).toMatchObject({ total: 3, done: 2, failed: 1 })
    const firstItem = result.current.items[0]
    const lockedItem = result.current.items[1]
    const thirdItem = result.current.items[2]
    expect(lockedItem.status).toBe('error')
    expect(lockedItem.errorCode).toBe('ENCRYPTED_PDF')

    // Mark first item as downloaded and replace the done item's url check separately
    const firstUrlBefore = firstItem.downloadUrl
    const thirdUrlBefore = thirdItem.downloadUrl
    expect(firstUrlBefore).toBeTruthy()
    expect(thirdUrlBefore).toBeTruthy()

    const unlockedFile = new File(['%PDF-1.4 unlocked content'], 'locked.pdf', {
      type: 'application/pdf',
    })

    act(() => {
      result.current.replaceFile(lockedItem.id, unlockedFile)
    })

    // Queue order and other completed results are preserved; replaced item resets to queued.
    expect(result.current.items.map((item) => item.id)).toEqual([
      firstItem.id,
      lockedItem.id,
      thirdItem.id,
    ])
    expect(result.current.items[0].status).toBe('done')
    expect(result.current.items[0].downloadUrl).toBe(firstUrlBefore)
    expect(result.current.items[2].status).toBe('done')
    expect(result.current.items[2].downloadUrl).toBe(thirdUrlBefore)

    const replaced = result.current.items[1]
    expect(replaced.file).toBe(unlockedFile)
    expect(replaced.status).toBe('queued')
    expect(replaced.error).toBeUndefined()
    expect(replaced.errorCode).toBeUndefined()

    // Single-item retryItem runs only the newly unlocked queued row.
    await act(async () => {
      await result.current.retryItem(lockedItem.id)
    })

    expect(result.current.summary).toMatchObject({ total: 3, done: 3, failed: 0 })
    expect(result.current.items[1].status).toBe('done')
    expect(seenNames.filter((name) => name === 'first.pdf')).toHaveLength(1)
    expect(seenNames.filter((name) => name === 'third.pdf')).toHaveLength(1)
    expect(seenNames.filter((name) => name === 'locked.pdf')).toHaveLength(2)

    // Replacing a done item revokes its prior object URL and removes it from downloadedIds.
    const replacedUrl = result.current.items[1].downloadUrl!
    act(() => {
      result.current.markDownloaded([lockedItem.id])
    })
    expect(result.current.downloadedIds.has(lockedItem.id)).toBe(true)

    const newerFile = new File(['%PDF-1.4 v2'], 'locked-v2.pdf', { type: 'application/pdf' })
    act(() => {
      result.current.replaceFile(lockedItem.id, newerFile)
    })
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(replacedUrl)
    expect(result.current.downloadedIds.has(lockedItem.id)).toBe(false)
    expect(result.current.items[1].file).toBe(newerFile)
    expect(result.current.items[1].status).toBe('queued')
  })

  it('replaceFile replaces a queued row during an active run so workers process the new file, and remains a no-op for processing or missing rows', async () => {
    let resolveFirst!: (value: unknown) => void
    const seenUploads: Array<{ name: string; content: string }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = init?.body as FormData
        const file = body.get('file') as File
        const content = await file.text()
        seenUploads.push({ name: file.name, content })
        if (file.name === 'a.pdf') {
          return await new Promise((resolve) => {
            resolveFirst = resolve
          })
        }
        if (content === '%PDF-1.4 locked') {
          return new Response(
            JSON.stringify({ detail: 'This PDF is password-protected.', code: 'ENCRYPTED_PDF' }),
            { status: 422, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return fileResponse(`compressed_${file.name}`)
      }),
    )

    const { result } = renderHook(() => useBatchJob(config({ concurrency: 1 })))
    const originalA = new File(['%PDF-1.4 a'], 'a.pdf', { type: 'application/pdf' })
    const originalB = new File(['%PDF-1.4 locked'], 'b.pdf', { type: 'application/pdf' })

    act(() => {
      result.current.addFiles([originalA, originalB])
    })

    let running!: Promise<void>
    act(() => {
      running = result.current.start()
    })
    await waitFor(() => expect(result.current.items[0].status).toBe('processing'))
    expect(result.current.items[1].status).toBe('queued')

    const replacementA = new File(['%PDF-1.4 a-new'], 'a.pdf', { type: 'application/pdf' })
    const replacementB = new File(['%PDF-1.4 unlocked'], 'b.pdf', { type: 'application/pdf' })

    // Processing row and missing row must remain untouched.
    let processingReplaced = true
    let missingReplaced = true
    act(() => {
      processingReplaced = result.current.replaceFile(result.current.items[0].id, replacementA)
      missingReplaced = result.current.replaceFile('missing-id', replacementA)
    })
    expect(processingReplaced).toBe(false)
    expect(missingReplaced).toBe(false)
    expect(result.current.items[0].file).toBe(originalA)
    expect(result.current.items[0].status).toBe('processing')

    // Still-queued row updates immediately while the run is active.
    let queuedReplaced = false
    act(() => {
      queuedReplaced = result.current.replaceFile(result.current.items[1].id, replacementB)
    })
    expect(queuedReplaced).toBe(true)
    expect(result.current.items[1].file).toBe(replacementB)
    expect(result.current.items[1].status).toBe('queued')

    resolveFirst(fileResponse('compressed_a.pdf'))
    await act(async () => {
      await running
    })

    expect(result.current.summary).toMatchObject({ total: 2, done: 2, failed: 0 })
    expect(seenUploads).toEqual([
      { name: 'a.pdf', content: '%PDF-1.4 a' },
      { name: 'b.pdf', content: '%PDF-1.4 unlocked' },
    ])
  })

  it('retryItems retries multiple targeted error/queued rows concurrently up to concurrency without touching other rows', async () => {
    let inFlight = 0
    let maxInFlight = 0
    let releaseRetry!: () => void
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve
    })
    const retriedNames: string[] = []
    let retryPhase = false

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = init?.body as FormData
        const file = body.get('file') as File
        if (!retryPhase) {
          if (file.name === 'ok.pdf') return fileResponse('compressed_ok.pdf')
          if (file.name.startsWith('locked')) {
            return new Response(
              JSON.stringify({ detail: 'Password required.', code: 'ENCRYPTED_PDF' }),
              { status: 422, headers: { 'Content-Type': 'application/json' } },
            )
          }
          return new Response(JSON.stringify({ detail: 'Corrupt PDF.' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          })
        }

        retriedNames.push(file.name)
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await retryGate
        inFlight -= 1
        return fileResponse(`compressed_${file.name}`)
      }),
    )

    const { result } = renderHook(() => useBatchJob(config({ concurrency: 2 })))
    const okFile = new File(['%PDF-1.4 ok'], 'ok.pdf', { type: 'application/pdf' })
    const locked1 = new File(['%PDF-1.4 locked1'], 'locked1.pdf', { type: 'application/pdf' })
    const locked2 = new File(['%PDF-1.4 locked2'], 'locked2.pdf', { type: 'application/pdf' })
    const badFile = new File(['%PDF-1.4 bad'], 'bad.pdf', { type: 'application/pdf' })

    act(() => {
      result.current.addFiles([okFile, locked1, locked2, badFile])
    })

    await act(async () => {
      await result.current.start()
    })

    expect(result.current.summary).toMatchObject({ total: 4, done: 1, failed: 3 })
    const [okItem, item1, item2, badItem] = result.current.items

    // Replace locked1 (now queued) and leave locked2 as error to verify both statuses work together.
    act(() => {
      result.current.replaceFile(
        item1.id,
        new File(['%PDF-1.4 unlocked1'], 'locked1.pdf', { type: 'application/pdf' }),
      )
    })

    retryPhase = true
    let retryPromise!: Promise<void>
    act(() => {
      // Include duplicate IDs, a done item, and a missing ID to verify filtering and deduplication.
      retryPromise = result.current.retryItems([
        item1.id,
        item2.id,
        item1.id,
        okItem.id,
        'missing-id',
      ])
    })

    await waitFor(() => expect(maxInFlight).toBe(2))
    // Concurrent retryItems while running must be a no-op.
    await act(async () => {
      await result.current.retryItems([badItem.id])
    })

    releaseRetry()
    await act(async () => {
      await retryPromise
    })

    expect(retriedNames.sort()).toEqual(['locked1.pdf', 'locked2.pdf'])
    expect(result.current.items[0].status).toBe('done')
    expect(result.current.items[1].status).toBe('done')
    expect(result.current.items[2].status).toBe('done')
    expect(result.current.items[3].status).toBe('error')
  })

  it('cancel() during retryItems cancels in-flight and remaining targeted rows', async () => {
    let resolveFirst!: (value: unknown) => void
    let fetchCount = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        fetchCount += 1
        return new Promise((resolve) => {
          resolveFirst = resolve
        })
      }),
    )

    const { result } = renderHook(() => useBatchJob(config({ concurrency: 1 })))
    act(() => {
      result.current.addFiles([
        new File(['%PDF-1.4 1'], 'one.pdf', { type: 'application/pdf' }),
        new File(['%PDF-1.4 2'], 'two.pdf', { type: 'application/pdf' }),
      ])
    })
    const [first, second] = result.current.items

    let retryPromise!: Promise<void>
    act(() => {
      retryPromise = result.current.retryItems([first.id, second.id])
    })
    await waitFor(() => expect(result.current.items[0].status).toBe('processing'))

    act(() => {
      result.current.cancel()
    })
    resolveFirst(fileResponse('compressed_one.pdf'))
    await act(async () => {
      await retryPromise
    })

    expect(fetchCount).toBe(1)
    expect(result.current.isRunning).toBe(false)
    expect(result.current.items[0].status).toBe('cancelled')
    expect(result.current.items[1].status).toBe('cancelled')
  })
})
