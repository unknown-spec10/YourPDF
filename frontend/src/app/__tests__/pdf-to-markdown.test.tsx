import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
  takeFile: vi.fn(),
  getDocument: vi.fn(),
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: mocks.getDocument,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/pdf-to-markdown',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  takeFile: mocks.takeFile,
  clearHandoff: vi.fn(),
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

import PdfToMarkdownPage from '../pdf-to-markdown/page'

function jsonResponse(data: unknown) {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null),
    },
    json: async () => data,
    blob: async () => new Blob(),
  }
}

function zipResponse() {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        if (name.toLowerCase() === 'content-type') return 'application/zip'
        if (name.toLowerCase() === 'content-disposition') return 'attachment; filename="doc.zip"'
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['zip'], { type: 'application/zip' }),
  }
}

function selectFile() {
  const file = new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' })
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, {
    dataTransfer: { files: [file], types: ['Files'] },
  })
  return file
}

describe('PDF to Markdown page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.takeFile.mockResolvedValue(null)
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 5, getPage: vi.fn() }),
      destroy: vi.fn(),
    }))
    mocks.submitJob.mockResolvedValue(
      jsonResponse({
        markdown: '# Heading\n\nBody',
        page_count: 1,
        word_count: 2,
        scanned_pages: [],
        warnings: [],
      }),
    )
    URL.createObjectURL = vi.fn(() => 'blob:test')
    URL.revokeObjectURL = vi.fn()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn() },
    })
  })

  it('submits the form values and renders/copies/downloads Markdown', async () => {
    render(<PdfToMarkdownPage />)
    selectFile()

    fireEvent.click(await screen.findByRole('button', { name: 'Convert to Markdown' }))

    await screen.findByText('Markdown ready')
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(form.get('pages')).toBe('all')
    expect(form.get('include_images')).toBe('false')
    expect(form.get('page_separators')).toBe('true')

    fireEvent.click(screen.getByRole('tab', { name: /Raw/ }))
    expect(screen.getByTestId('markdown-raw').textContent).toContain('# Heading')

    fireEvent.click(screen.getByRole('button', { name: /Copy Markdown/ }))
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('# Heading\n\nBody')

    fireEvent.click(screen.getByRole('button', { name: /Download \.md/ }))
    expect(URL.createObjectURL).toHaveBeenCalled()
  })

  it('shows the OCR handoff when every page is scanned', async () => {
    mocks.submitJob.mockResolvedValue(
      jsonResponse({
        markdown: '',
        page_count: 1,
        word_count: 0,
        scanned_pages: [0],
        warnings: ['SCANNED_PAGES'],
        message: 'No selectable text found. Run OCR PDF first.',
      }),
    )

    render(<PdfToMarkdownPage />)
    const file = selectFile()
    fireEvent.click(await screen.findByRole('button', { name: 'Convert to Markdown' }))

    await screen.findByText(/Run OCR first/i)
    fireEvent.click(screen.getByRole('button', { name: /Run OCR first/i }))

    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledWith('/ocr', file))
    expect(mocks.push).toHaveBeenCalledWith('/ocr?returnTo=%2Fpdf-to-markdown')
  })

  it('warns about legacy Indic fonts and hands the file to OCR', async () => {
    mocks.submitJob.mockResolvedValue(
      jsonResponse({
        markdown: 'garbled text',
        page_count: 1,
        word_count: 2,
        scanned_pages: [],
        warnings: ['LEGACY_INDIC_FONT'],
      }),
    )

    render(<PdfToMarkdownPage />)
    const file = selectFile()
    fireEvent.click(await screen.findByRole('button', { name: 'Convert to Markdown' }))

    await screen.findByText(/Legacy non-Unicode Indic font detected/i)
    expect(screen.queryByText('LEGACY_INDIC_FONT')).toBeNull()
    expect(screen.queryByTestId('markdown-warning-pill')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Open OCR PDF/i }))

    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledWith('/ocr', file))
    expect(mocks.push).toHaveBeenCalledWith('/ocr?returnTo=%2Fpdf-to-markdown')
  })

  it('disables OCR handoff buttons while busy and shows a dismissible error on failure or oversize files', async () => {
    mocks.submitJob.mockResolvedValue(
      jsonResponse({
        markdown: '',
        page_count: 1,
        word_count: 0,
        scanned_pages: [0],
        warnings: ['SCANNED_PAGES', 'LEGACY_INDIC_FONT'],
      }),
    )

    let rejectStash!: (reason?: unknown) => void
    mocks.stashFile.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectStash = reject
        }),
    )

    render(<PdfToMarkdownPage />)
    selectFile()
    fireEvent.click(await screen.findByRole('button', { name: 'Convert to Markdown' }))

    await screen.findByRole('button', { name: /Run OCR first/i })
    fireEvent.click(screen.getByRole('button', { name: /Run OCR first/i }))

    const busyButtons = await screen.findAllByRole('button', { name: /Opening OCR PDF.../i })
    expect(busyButtons).toHaveLength(2)
    for (const btn of busyButtons) {
      expect(btn).toBeDisabled()
    }

    rejectStash(new Error('quota exceeded'))

    const alertText = await screen.findByText(/Could not send this file to OCR PDF/i)
    expect(alertText.closest('[role="alert"]')).toBeInTheDocument()
    expect(mocks.push).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }))
    expect(screen.queryByText(/Could not send this file to OCR PDF/i)).not.toBeInTheDocument()
  })

  it('blocks oversize files during OCR handoff with an inline error', async () => {
    mocks.submitJob.mockResolvedValue(
      jsonResponse({
        markdown: '',
        page_count: 1,
        word_count: 0,
        scanned_pages: [0],
        warnings: ['SCANNED_PAGES'],
      }),
    )

    render(<PdfToMarkdownPage />)
    const file = selectFile()

    fireEvent.click(await screen.findByRole('button', { name: 'Convert to Markdown' }))
    await screen.findByRole('button', { name: /Run OCR first/i })

    Object.defineProperty(file, 'size', { value: 31 * 1024 * 1024 })
    fireEvent.click(screen.getByRole('button', { name: /Run OCR first/i }))

    const alertText = await screen.findByText(/over the 30 MB handoff limit/i)
    expect(alertText.closest('[role="alert"]')).toBeInTheDocument()
    expect(mocks.stashFile).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('renders plain-language warning pill and notes from warning_details without raw codes', async () => {
    mocks.submitJob.mockResolvedValue(
      jsonResponse({
        markdown: '# Report\n\nSome content',
        page_count: 2,
        word_count: 3,
        scanned_pages: [1],
        warnings: ['SCANNED_PAGES', 'TABLE_PARSE_FAILED', 'IMAGE_LIMIT'],
        warning_details: [
          {
            code: 'SCANNED_PAGES',
            message: 'Some pages have no text layer. Run OCR PDF first for those pages.',
          },
          {
            code: 'TABLE_PARSE_FAILED',
            message: 'Some tables could not be read and were kept as text.',
          },
          {
            code: 'IMAGE_LIMIT',
            message: 'Only the first 200 images were included.',
          },
        ],
      }),
    )

    render(<PdfToMarkdownPage />)
    selectFile()
    fireEvent.click(await screen.findByRole('button', { name: 'Convert to Markdown' }))

    await screen.findByText('Markdown ready')
    // SCANNED_PAGES is already handled by the OCR banner, so only the 2 remaining notes appear.
    expect(screen.getByTestId('markdown-warning-pill')).toHaveTextContent('2 warnings')
    const list = screen.getByTestId('markdown-warning-list')
    expect(list).toHaveTextContent('Some tables could not be read and were kept as text.')
    expect(list).toHaveTextContent('Only the first 200 images were included.')
    expect(screen.queryByText(/TABLE_PARSE_FAILED/)).toBeNull()
    expect(screen.queryByText(/IMAGE_LIMIT/)).toBeNull()
  })

  it('offers the ZIP download when images are bundled', async () => {
    mocks.submitJob.mockResolvedValue(zipResponse())

    render(<PdfToMarkdownPage />)
    selectFile()
    fireEvent.click(await screen.findByRole('button', { name: 'Convert to Markdown' }))

    await screen.findByText('Download .zip')
    expect(screen.getByText('Markdown ready!')).toBeInTheDocument()
  })

  it('validates malformed ranges, out-of-range pages, open-start ranges, and MAX_SOURCE_PAGES inline', async () => {
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 350, getPage: vi.fn() }),
      destroy: vi.fn(),
    }))

    render(<PdfToMarkdownPage />)
    selectFile()

    const pagesInput = await screen.findByLabelText(/Page range/i)
    const submitBtn = screen.getByRole('button', { name: 'Convert to Markdown' })
    await waitFor(() => expect(submitBtn).toBeDisabled())
    expect(screen.getByText(/300 or fewer/i)).toHaveAttribute('role', 'alert')

    fireEvent.change(pagesInput, { target: { value: '1--3' } })
    expect(pagesInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText(/Could not parse range/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    fireEvent.change(pagesInput, { target: { value: 'abc' } })
    expect(screen.getByText(/Could not parse/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    fireEvent.change(pagesInput, { target: { value: '400' } })
    expect(screen.getByText(/out of range/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    fireEvent.change(pagesInput, { target: { value: '-5' } })
    expect(pagesInput).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByText(/Could not parse|out of range|300 or fewer/i)).toBeNull()
    expect(submitBtn).not.toBeDisabled()
  })
})
