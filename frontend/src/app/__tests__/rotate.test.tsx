import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  stashFile: vi.fn(),
  takeFile: vi.fn(),
  clearHandoff: vi.fn(),
  usePdfDocument: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/rotate',
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  takeFile: mocks.takeFile,
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: (source: unknown) => mocks.usePdfDocument(source),
}))

vi.mock('@/components/pdf/PdfPagePreview', () => ({
  default: ({ page }: { page: number }) => <div data-testid={`preview-page-${page}`}>Page {page}</div>,
}))

import RotatePage from '../rotate/page'

function dropPdf(file: File) {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')
  expect(input).toBeTruthy()
  fireEvent.change(input!, { target: { files: [file] } })
}

describe('Rotate PDF recovery controls', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.takeFile.mockResolvedValue(null)
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.usePdfDocument.mockReturnValue({
      doc: null,
      pageCount: 0,
      error: null,
      isEncrypted: false,
      loading: false,
    })
    URL.createObjectURL = vi.fn(() => 'blob:rotate-test')
    URL.revokeObjectURL = vi.fn()
  })

  it('shows AlertBanner with Unlock this PDF handoff for password-protected PDFs', async () => {
    mocks.usePdfDocument.mockImplementation((source: unknown) => {
      if (!source) {
        return { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false }
      }
      return {
        doc: null,
        pageCount: 0,
        error: 'This PDF is password-protected. Unlock it first before continuing.',
        isEncrypted: true,
        loading: false,
      }
    })

    render(<RotatePage />)
    const file = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
    dropPdf(file)

    const alertText = await screen.findByText(/password-protected/i)
    expect(alertText.closest('[role="alert"]')).toBeTruthy()
    expect(screen.queryByText('No document loaded')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Unlock this PDF/i }))

    await waitFor(() => {
      expect(mocks.stashFile).toHaveBeenCalledWith('/unlock', file)
      expect(mocks.push).toHaveBeenCalledWith('/unlock?returnTo=%2Frotate')
    })
  })

  it('shows fallback link to /unlock when IndexedDB handoff fails', async () => {
    mocks.stashFile.mockRejectedValueOnce(new Error('IndexedDB unavailable'))
    mocks.usePdfDocument.mockImplementation((source: unknown) => {
      if (!source) {
        return { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false }
      }
      return {
        doc: null,
        pageCount: 0,
        error: 'This PDF is password-protected.',
        isEncrypted: true,
        loading: false,
      }
    })

    render(<RotatePage />)
    const file = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
    dropPdf(file)

    fireEvent.click(await screen.findByRole('button', { name: /Unlock this PDF/i }))

    const fallbackLink = await screen.findByRole('link', { name: 'Open Unlock PDF' })
    expect(fallbackLink).toHaveAttribute('href', '/unlock?returnTo=%2Frotate')
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('shows AlertBanner with parse error and Choose another file for malformed PDFs', async () => {
    mocks.usePdfDocument.mockImplementation((source: unknown) => {
      if (!source) {
        return { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false }
      }
      return {
        doc: null,
        pageCount: 0,
        error: 'Invalid PDF structure.',
        isEncrypted: false,
        loading: false,
      }
    })

    render(<RotatePage />)
    const file = new File(['not-a-pdf'], 'broken.pdf', { type: 'application/pdf' })
    dropPdf(file)

    const alertText = await screen.findByText('Invalid PDF structure.')
    expect(alertText.closest('[role="alert"]')).toBeTruthy()
    expect(screen.queryByText('No document loaded')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Unlock this PDF/i })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Choose another file' }))

    await waitFor(() => {
      expect(screen.queryByText('Invalid PDF structure.')).not.toBeInTheDocument()
    })
  })
})
