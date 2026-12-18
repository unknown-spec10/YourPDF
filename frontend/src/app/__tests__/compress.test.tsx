import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ submitJob: vi.fn() }))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/compress',
}))

vi.mock('@/components/PdfPreviewModal', () => ({ default: () => <div /> }))

vi.mock('@/components/pdf/PdfFirstPage', () => ({
  default: ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="mock-pdf-first-page">{children}</div>
  ),
}))

vi.mock('@/components/compare/PdfBeforeAfter', () => ({
  default: ({ beforeLabel, afterLabel }: { beforeLabel?: string; afterLabel?: string }) => (
    <div data-testid="mock-pdf-before-after">
      {beforeLabel} vs {afterLabel}
    </div>
  ),
}))

import { BATCH_CONCURRENCY } from '@/lib/limits'
import CompressPage from '../compress/page'

function makeOkResponse(extraHeaders: Record<string, string> = {}) {
  const headers: Record<string, string> = {
    'content-type': 'application/pdf',
    'content-disposition': 'attachment; filename="compressed_doc.pdf"',
    ...extraHeaders,
  }
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => headers[name.toLowerCase()] ?? null,
    },
    blob: async () => new Blob(['%PDF-1.4 compressed'], { type: 'application/pdf' }),
    json: async () => ({}),
  }
}

describe('Compress PDF page', () => {
  beforeEach(() => {
    mocks.submitJob.mockReset()
    URL.createObjectURL = vi.fn(() => 'blob:mock')
    URL.revokeObjectURL = vi.fn()
    mocks.submitJob.mockResolvedValue(makeOkResponse())
  })

  function uploadFiles(names: string[]) {
    const files = names.map((name) => new File(['%PDF-1.4 content'], name, { type: 'application/pdf' }))
    const dropzone = screen.getByRole('button', { name: /drop/i })
    fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
  }

  it('keeps Advanced options collapsed by default and forwards grayscale and linearize in preset and target modes', async () => {
    render(<CompressPage />)
    uploadFiles(['scan.pdf'])

    const disclosure = await screen.findByRole('button', { name: 'Advanced options' })
    expect(disclosure).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('checkbox', { name: /Convert to grayscale/i })).not.toBeInTheDocument()
    expect(
      screen.queryByRole('checkbox', { name: /Optimize for Fast Web View/i }),
    ).not.toBeInTheDocument()

    // Expand Advanced options
    fireEvent.click(disclosure)
    expect(disclosure).toHaveAttribute('aria-expanded', 'true')

    const grayscaleCb = screen.getByRole('checkbox', { name: /Convert to grayscale/i })
    const linearizeCb = screen.getByRole('checkbox', { name: /Optimize for Fast Web View/i })
    expect(grayscaleCb).not.toBeChecked()
    expect(linearizeCb).not.toBeChecked()

    // Toggle both options on and check fileMeta reflects them
    fireEvent.click(grayscaleCb)
    fireEvent.click(linearizeCb)
    expect(grayscaleCb).toBeChecked()
    expect(linearizeCb).toBeChecked()
    expect(screen.getByText(/Grayscale · Fast Web View/)).toBeInTheDocument()

    // Submit in preset mode
    fireEvent.click(screen.getByRole('button', { name: /Compress PDF/ }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/compress')
    expect(form.get('quality')).toBe('medium')
    expect(form.get('grayscale')).toBe('true')
    expect(form.get('linearize')).toBe('true')

    // Start over resets flags and collapses Advanced options
    fireEvent.click(await screen.findByRole('button', { name: /Start over/i }))
    uploadFiles(['report.pdf'])

    const resetDisclosure = await screen.findByRole('button', { name: 'Advanced options' })
    expect(resetDisclosure).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(resetDisclosure)
    expect(screen.getByRole('checkbox', { name: /Convert to grayscale/i })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: /Optimize for Fast Web View/i })).not.toBeChecked()

    // Switch to target size mode, enable only grayscale, and submit
    fireEvent.click(screen.getByRole('button', { name: 'Target size' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /Convert to grayscale/i }))
    fireEvent.click(screen.getByRole('button', { name: /Compress to target/ }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(2))
    const [, targetForm] = mocks.submitJob.mock.calls[1]
    expect(targetForm.get('target_kb')).toBe('200')
    expect(targetForm.get('grayscale')).toBe('true')
    expect(targetForm.get('linearize')).toBe('false')
  })

  it('forwards grayscale and linearize in batch mode', async () => {
    const fetchMock = vi.fn().mockResolvedValue(makeOkResponse())
    vi.stubGlobal('fetch', fetchMock)

    try {
      render(<CompressPage />)
      uploadFiles(['a.pdf', 'b.pdf'])

      const disclosure = await screen.findByRole('button', { name: 'Advanced options' })
      fireEvent.click(disclosure)
      fireEvent.click(screen.getByRole('checkbox', { name: /Convert to grayscale/i }))
      fireEvent.click(screen.getByRole('checkbox', { name: /Optimize for Fast Web View/i }))

      fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

      await waitFor(() => {
        const calls = fetchMock.mock.calls.filter(([url]) =>
          String(url).includes('/api/v1/compress'),
        )
        expect(calls).toHaveLength(2)
      })
      const batchCalls = fetchMock.mock.calls.filter(([url]) =>
        String(url).includes('/api/v1/compress'),
      )
      for (const [, init] of batchCalls) {
        const form = (init as RequestInit).body as FormData
        expect(form.get('grayscale')).toBe('true')
        expect(form.get('linearize')).toBe('true')
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shows PdfBeforeAfter when grayscale is enabled even if the result reports lossless strategy', async () => {
    mocks.submitJob.mockResolvedValue(
      makeOkResponse({ 'x-compression-strategy': 'lossless_pypdf' }),
    )

    render(<CompressPage />)
    uploadFiles(['text.pdf'])

    const disclosure = await screen.findByRole('button', { name: 'Advanced options' })
    fireEvent.click(disclosure)
    fireEvent.click(screen.getByRole('checkbox', { name: /Convert to grayscale/i }))
    fireEvent.click(screen.getByRole('button', { name: /Compress PDF/ }))

    expect(await screen.findByTestId('mock-pdf-before-after')).toBeInTheDocument()
  })

  it('caps in-flight batch /api/v1/compress requests at BATCH_CONCURRENCY', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const pending: Array<() => void> = []

    const fetchMock = vi.fn((url: string | URL | Request) => {
      if (!String(url).includes('/api/v1/compress')) {
        return Promise.resolve(makeOkResponse())
      }
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      return new Promise((resolve) => {
        pending.push(() => {
          inFlight -= 1
          resolve(makeOkResponse())
        })
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    try {
      render(<CompressPage />)
      uploadFiles(['one.pdf', 'two.pdf', 'three.pdf', 'four.pdf'])

      fireEvent.click(await screen.findByRole('button', { name: 'Process 4 files' }))

      // Wait until the initial worker pool has dispatched its requests.
      await waitFor(() => {
        expect(pending.length).toBeGreaterThanOrEqual(BATCH_CONCURRENCY)
      })
      // Flush microtasks so any extra worker beyond BATCH_CONCURRENCY would also have fired.
      await Promise.resolve()
      expect(maxInFlight).toBe(BATCH_CONCURRENCY)

      // Drain all 4 files one by one while verifying concurrency never exceeds BATCH_CONCURRENCY.
      let completed = 0
      while (completed < 4) {
        await waitFor(() => {
          expect(pending.length).toBeGreaterThan(0)
        })
        expect(inFlight).toBeLessThanOrEqual(BATCH_CONCURRENCY)
        const finish = pending.shift()!
        finish()
        completed += 1
      }

      await waitFor(() => {
        const compressCalls = fetchMock.mock.calls.filter(([url]) =>
          String(url).includes('/api/v1/compress'),
        )
        expect(compressCalls).toHaveLength(4)
        expect(inFlight).toBe(0)
      })
      expect(maxInFlight).toBe(BATCH_CONCURRENCY)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
