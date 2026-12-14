import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  pathname: '/rotate',
  stashFile: vi.fn(),
  takeFile: vi.fn(),
  clearHandoff: vi.fn(),
  usePdfDocument: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => mocks.pathname,
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFile: mocks.takeFile,
  takeFiles: async (path: string) => {
    const file = await mocks.takeFile(path)
    return file ? [file] : []
  },
  clearHandoff: mocks.clearHandoff,
}))

const mockPdfDoc = {
  getPage: vi.fn(async () => ({
    getViewport: () => ({ width: 600, height: 800 }),
  })),
}

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: (source: unknown) => mocks.usePdfDocument(source),
}))

vi.mock('@/components/pdf/PdfPagePreview', () => ({
  default: ({ page }: { page: number }) => <div data-testid={`pdf-page-${page}`}>Page {page}</div>,
}))

vi.mock('@/components/PdfPreviewModal', () => ({
  default: () => null,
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

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

function getAddMoreInput(): HTMLInputElement {
  const addMoreBtn = screen.getByRole('button', { name: 'Add more files' })
  const input = addMoreBtn.nextElementSibling as HTMLInputElement | null
  if (!input || input.tagName !== 'INPUT') {
    throw new Error('Expected sibling file input after Add more files button')
  }
  return input
}

describe('RotatePage single-file batch escalation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.pathname = '/rotate'
    mocks.takeFile.mockResolvedValue(null)
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    mocks.usePdfDocument.mockImplementation((url: unknown) => ({
      doc: url ? mockPdfDoc : null,
      pageCount: url ? 2 : 0,
      error: null,
      isEncrypted: false,
      loading: false,
    }))
    URL.createObjectURL = vi.fn(() => 'blob:rotate-doc')
    URL.revokeObjectURL = vi.fn()
  })

  it('switches to batch controls and carries non-zero single-file rotation and custom angle', async () => {
    render(<RotatePage />)

    const first = new File(['%PDF-1.4'], 'first.pdf', { type: 'application/pdf', lastModified: 100 })
    const second = new File(['%PDF-1.4'], 'second.pdf', { type: 'application/pdf', lastModified: 200 })

    dropFiles([first])
    expect(await screen.findByText('first.pdf')).toBeInTheDocument()
    expect(await screen.findByTestId('pdf-page-1')).toBeInTheDocument()
    expect(screen.getByText('Apply to')).toBeInTheDocument()

    // Rotate 180° + 15° custom angle in single-file mode
    fireEvent.click(screen.getByRole('button', { name: '180°' }))
    fireEvent.change(screen.getByLabelText('Custom rotation angle in degrees (clockwise)'), {
      target: { value: '15' },
    })

    // Escalate via Add more files
    fireEvent.change(getAddMoreInput(), { target: { files: [second] } })

    const queue = await screen.findByTestId('batch-queue')
    expect(queue.children).toHaveLength(2)
    expect(screen.getByText('first.pdf')).toBeInTheDocument()
    expect(screen.getByText('second.pdf')).toBeInTheDocument()

    // Single-file "Apply to" switches to batch rotation readout showing 195°
    await waitFor(() => {
      expect(screen.queryByText('Apply to')).toBeNull()
      expect(screen.getByText('Batch rotation')).toBeInTheDocument()
      expect(screen.getByText('195°')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Process 2 files' })).not.toBeDisabled()
  })

  it('falls back to 90° batch default when escalating with no single-file rotation set', async () => {
    render(<RotatePage />)

    const first = new File(['%PDF-1.4'], 'first.pdf', { type: 'application/pdf', lastModified: 100 })
    const second = new File(['%PDF-1.4'], 'second.pdf', { type: 'application/pdf', lastModified: 200 })

    dropFiles([first])
    expect(await screen.findByText('first.pdf')).toBeInTheDocument()

    fireEvent.change(getAddMoreInput(), { target: { files: [second] } })

    await waitFor(() => {
      expect(screen.getByTestId('batch-queue').children).toHaveLength(2)
      expect(screen.getByText('Batch rotation')).toBeInTheDocument()
      expect(screen.getByText('90°')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Process 2 files' })).not.toBeDisabled()
  })
})
