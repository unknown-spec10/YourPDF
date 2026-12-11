import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  pdfPageCount: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/test',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  takeFile: mocks.takeFile,
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    submitJob: mocks.submitJob,
    pdfPageCount: mocks.pdfPageCount,
  }
})

vi.mock('@/components/pdf/PdfFirstPage', () => ({
  default: () => <div data-testid="pdf-first-page" />,
}))

vi.mock('@/components/pdf/PdfPagePreview', () => ({
  default: () => <div data-testid="pdf-page-preview" />,
}))

import ExtractTextPage from '@/app/extract-text/page'
import WatermarkPage from '@/app/watermark/page'
import WorkflowsPage from '@/app/workflows/page'

function dropPdf(name = 'doc.pdf') {
  const file = new File(['%PDF-1.4'], name, { type: 'application/pdf' })
  const dropzone = document.querySelector('[role="presentation"]') as HTMLElement
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
  return file
}

describe('Standalone pages accessibility', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    mocks.takeFile.mockResolvedValue(null)
    mocks.pdfPageCount.mockResolvedValue(5)
    URL.createObjectURL = vi.fn(() => 'blob:test')
    URL.revokeObjectURL = vi.fn()
  })

  it('/watermark/ exposes role="alert" and links #watermark-pages via aria-invalid and aria-describedby', async () => {
    render(<WatermarkPage />)
    dropPdf('sample.pdf')

    const pagesInput = await screen.findByLabelText(/Pages to stamp/i)
    await screen.findAllByText(/5 pages/i)

    fireEvent.change(pagesInput, { target: { value: '99-100' } })

    expect(pagesInput).toHaveAttribute('aria-invalid', 'true')
    expect(pagesInput).toHaveAttribute('aria-describedby', 'watermark-pages-error')

    const alert = document.getElementById('watermark-pages-error')
    expect(alert).toHaveAttribute('role', 'alert')
    expect(alert).toHaveAttribute('aria-live', 'assertive')
    expect(alert?.textContent).toBeTruthy()
  })

  it('/extract-text/ announces clipboard copy in a persistent polite live region', async () => {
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

    render(<ExtractTextPage />)
    dropPdf('notes.pdf')

    const submitBtn = await screen.findByRole('button', { name: 'Extract Text' })
    fireEvent.click(submitBtn)

    const copyBtn = await screen.findByRole('button', { name: /^Copy Text$/ })
    fireEvent.click(copyBtn)

    expect(writeText).toHaveBeenCalledWith('Hello extracted PDF text')
    await waitFor(() => {
      const statuses = screen.getAllByRole('status')
      expect(statuses.some((el) => el.textContent === 'Text copied to clipboard')).toBe(true)
    })
  })

  it('/workflows/ announces save/share/error messages and moves focus to Workflow complete heading', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    mocks.submitJob.mockResolvedValue({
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

    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))

    // Save workflow -> announces in polite status region.
    fireEvent.click(screen.getByRole('button', { name: /Save Workflow/i }))
    await waitFor(() => {
      const statuses = screen.getAllByRole('status')
      expect(statuses.some((el) => el.textContent?.includes('Workflow saved.'))).toBe(true)
    })

    // Share link -> announces in polite status region.
    fireEvent.click(screen.getByRole('button', { name: /Copy Share Link/i }))
    await waitFor(() => {
      const statuses = screen.getAllByRole('status')
      expect(statuses.some((el) => el.textContent?.includes('Share link copied.'))).toBe(true)
    })

    // Run workflow -> focuses "Workflow complete" heading on completion.
    dropPdf('workflow.pdf')
    await screen.findByText('workflow.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

    const doneHeading = await screen.findByRole('heading', { name: 'Workflow complete' })
    expect(doneHeading).toHaveAttribute('tabindex', '-1')
    await waitFor(() => {
      expect(document.activeElement).toBe(doneHeading)
    })
  })
})
