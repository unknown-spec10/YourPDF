import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  getDocument: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: mocks.getDocument,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/test',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    submitJob: mocks.submitJob,
  }
})

vi.mock('@/components/pdf/PdfFirstPage', () => ({
  default: () => <div data-testid="pdf-first-page" />,
}))

vi.mock('@/components/pdf/PdfPagePreview', () => ({
  default: () => <div data-testid="pdf-page-preview" />,
}))

import BookmarksPage from '@/app/bookmarks/page'
import ExtractTextPage from '@/app/extract-text/page'
import WatermarkPage from '@/app/watermark/page'
import WorkflowsPage from '@/app/workflows/page'

function dropPdf(name = 'doc.pdf') {
  const file = new File(['%PDF-1.4'], name, { type: 'application/pdf' })
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
  return file
}

function getLiveRegionsContaining(container: HTMLElement, text: string): HTMLElement[] {
  const candidates = Array.from(
    container.querySelectorAll<HTMLElement>('[role="status"], [role="alert"], [aria-live]'),
  )
  return candidates.filter((el) => el.textContent?.includes(text))
}

describe('Standalone pages accessibility', () => {
  let urlSeq = 0

  beforeEach(() => {
    vi.clearAllMocks()
    urlSeq = 0
    window.localStorage.clear()
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 5, getPage: vi.fn() }),
      destroy: vi.fn(),
    }))
    URL.createObjectURL = vi.fn(() => `blob:test-${++urlSeq}`)
    URL.revokeObjectURL = vi.fn()
  })

  it('/watermark/ exposes polite status region and links #watermark-pages via aria-invalid and aria-describedby', async () => {
    const { container } = render(<WatermarkPage />)
    dropPdf('sample.pdf')

    const pagesInput = await screen.findByLabelText(/Pages to stamp/i)
    await screen.findAllByText(/5 pages/i)

    fireEvent.change(pagesInput, { target: { value: '99-100' } })

    expect(pagesInput).toHaveAttribute('aria-invalid', 'true')
    expect(pagesInput.getAttribute('aria-describedby')?.split(' ')).toContain(
      'watermark-pages-error',
    )

    const status = document.getElementById('watermark-pages-error')
    expect(status).toHaveAttribute('role', 'status')
    expect(status).toHaveAttribute('aria-live', 'polite')
    expect(status?.textContent).toBeTruthy()
    expect(getLiveRegionsContaining(container, status!.textContent!)).toHaveLength(1)
  })

  it('/extract-text/ announces clipboard copy in exactly one persistent polite live region', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    mocks.submitJob.mockResolvedValue({
      ok: true,
      status: 200,
      headers: {
        get: (header: string) =>
          header.toLowerCase() === 'content-type' ? 'application/json' : null,
      },
      json: async () => ({ text: 'Hello extracted PDF text' }),
    })

    const { container } = render(<ExtractTextPage />)
    dropPdf('notes.pdf')

    const submitBtn = await screen.findByRole('button', { name: 'Extract Text' })
    await waitFor(() => expect(submitBtn).not.toBeDisabled())
    fireEvent.click(submitBtn)

    const copyBtn = await screen.findByRole('button', { name: /^Copy Text$/ })
    fireEvent.click(copyBtn)

    expect(writeText).toHaveBeenCalledWith('Hello extracted PDF text')
    await waitFor(() => {
      const regions = getLiveRegionsContaining(container, 'Text copied to clipboard')
      expect(regions).toHaveLength(1)
      expect(regions[0]).toHaveAttribute('role', 'status')
      expect(regions[0]).toHaveAttribute('aria-live', 'polite')
    })
  })

  it('/bookmarks/ exposes a focusable outline region and announces the saved result in exactly one polite live region', async () => {
    mocks.submitJob
      .mockReset()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: async () => ({
          num_pages: 2,
          has_signatures: false,
          bookmarks: [{ level: 1, title: 'Intro', page: 1 }],
          detected_headings: [],
        }),
        blob: async () => new Blob(),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: {
          get: (header: string) => {
            const lower = header.toLowerCase()
            if (lower === 'content-type') return 'application/pdf'
            if (lower === 'content-disposition') {
              return 'attachment; filename="bookmarked_doc.pdf"'
            }
            return null
          },
        },
        json: async () => ({}),
        blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
      })

    const { container } = render(<BookmarksPage />)
    dropPdf('doc.pdf')

    const titleInput = await screen.findByLabelText('Bookmark title 1')
    expect(screen.getByRole('region', { name: 'Bookmark outline list' })).toHaveAttribute(
      'tabindex',
      '0',
    )

    fireEvent.change(titleInput, { target: { value: 'Introduction' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save Bookmarks' }))

    const doneHeading = await screen.findByRole('heading', { name: 'Bookmarks Saved!' })
    await waitFor(() => {
      expect(document.activeElement).toBe(doneHeading)
    })
    expect(
      getLiveRegionsContaining(container, 'Edit Bookmarks: Bookmarks Saved!'),
    ).toHaveLength(1)
  })

  it('/workflows/ announces save/share/busy/completion in exactly one live region per transition and focuses Workflow complete heading', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    let resolveSubmit!: (value: unknown) => void
    mocks.submitJob.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve
        }),
    )

    const { container } = render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))

    // Save workflow -> exactly one polite status region.
    fireEvent.click(screen.getByRole('button', { name: /Save Workflow/i }))
    await waitFor(() => {
      expect(getLiveRegionsContaining(container, 'Workflow saved.')).toHaveLength(1)
    })

    // Share link -> exactly one polite status region.
    fireEvent.click(screen.getByRole('button', { name: /Copy Share Link/i }))
    await waitFor(() => {
      expect(getLiveRegionsContaining(container, 'Share link copied.')).toHaveLength(1)
    })

    // Run workflow -> while submitting, exactly ONE live region announces busy message (no ProgressBar duplicate).
    dropPdf('workflow.pdf')
    await screen.findByText('workflow.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

    await waitFor(() => {
      const busyRegions = getLiveRegionsContaining(container, 'Running the workflow...')
      expect(busyRegions).toHaveLength(1)
      expect(busyRegions[0]).toHaveAttribute('role', 'status')
      expect(busyRegions[0]).toHaveAttribute('aria-live', 'polite')
    })

    // Resolve job -> exactly one polite live region announces completion and focus moves to heading.
    resolveSubmit({
      ok: true,
      status: 200,
      headers: {
        get: (header: string) => {
          const lower = header.toLowerCase()
          if (lower === 'content-type') return 'application/pdf'
          if (lower === 'content-disposition') return 'attachment; filename="done.pdf"'
          return null
        },
      },
      json: async () => ({}),
      blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
    })

    const doneHeading = await screen.findByRole('heading', { name: 'Workflow complete' })
    expect(doneHeading).toHaveAttribute('tabindex', '-1')
    await waitFor(() => {
      expect(document.activeElement).toBe(doneHeading)
    })
    expect(
      getLiveRegionsContaining(container, 'Workflow complete. Your PDF is ready to download.'),
    ).toHaveLength(1)
  })
})
