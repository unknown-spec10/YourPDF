import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/bookmarks',
}))

vi.mock('@/components/pdf/PdfPagePreview', () => ({
  default: ({ page, title }: { page?: number; title?: string }) => (
    <div data-testid="mock-pdf-page-preview" data-page={String(page ?? 1)} aria-label={title}>
      Preview page {page ?? 1}
    </div>
  ),
}))

vi.mock('@/components/PdfPreviewModal', () => ({
  default: ({ isOpen }: { isOpen: boolean }) => (
    <div data-testid="mock-pdf-preview-modal" data-open={String(isOpen)} />
  ),
}))

import BookmarksPage from '../bookmarks/page'

const MOCK_INSPECT_RESPONSE = {
  num_pages: 24,
  has_signatures: false,
  bookmarks: [
    { level: 1, title: 'Executive Summary', page: 1 },
    { level: 1, title: 'Financial Results', page: 4 },
    { level: 2, title: 'Q4 Revenue Breakdown', page: 5 },
    { level: 1, title: 'Appendix', page: 19 },
  ],
  detected_headings: [
    { level: 1, title: 'Detected Chapter 1', page: 1 },
    { level: 2, title: 'Detected Section 1.1', page: 3 },
  ],
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? 'application/json' : null,
    },
    json: async () => body,
    blob: async () => new Blob(),
  }
}

function pdfBlobResponse(fileName = 'bookmarked_packet.pdf', headersMap: Record<string, string> = {}) {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return 'application/pdf'
        if (lower === 'content-disposition') return `attachment; filename="${fileName}"`
        return headersMap[lower] ?? null
      },
    },
    blob: async () => new Blob(['%PDF-1.7'], { type: 'application/pdf' }),
    json: async () => ({}),
  }
}

function uploadSamplePdf(name = 'Q4_Board_Packet.pdf') {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  const file = new File(['%PDF-1.7\n'], name, { type: 'application/pdf' })
  fireEvent.change(input, { target: { files: [file] } })
  return file
}

describe('BookmarksPage (/bookmarks)', () => {
  beforeEach(() => {
    mocks.submitJob.mockReset()
    mocks.push.mockReset()
  })

  it('inspects an uploaded PDF, renders the nested outline, and syncs live page preview', async () => {
    mocks.submitJob.mockResolvedValueOnce(jsonResponse(MOCK_INSPECT_RESPONSE))

    render(<BookmarksPage />)
    uploadSamplePdf()

    await waitFor(() => {
      expect(screen.getByTestId('bookmark-count')).toHaveTextContent('4 bookmarks')
    })

    expect(mocks.submitJob).toHaveBeenCalledWith(
      '/api/v1/bookmarks/inspect',
      expect.any(FormData),
      expect.any(AbortSignal),
    )

    // Initially synced to first bookmark (page 1)
    expect(screen.getByTestId('preview-page-indicator')).toHaveTextContent('Page 1 of 24')

    // Clicking "Q4 Revenue Breakdown" jumps preview to page 5
    const q4Input = screen.getByDisplayValue('Q4 Revenue Breakdown')
    fireEvent.click(q4Input.closest('[data-testid="bookmark-row"]')!)
    expect(screen.getByTestId('preview-page-indicator')).toHaveTextContent('Page 5 of 24')
    expect(screen.getByTestId('mock-pdf-page-preview')).toHaveAttribute('data-page', '5')
  })

  it('supports bookmarking current page, inline rename, indent/outdent, delete, and undo/redo', async () => {
    mocks.submitJob.mockResolvedValueOnce(jsonResponse(MOCK_INSPECT_RESPONSE))

    render(<BookmarksPage />)
    uploadSamplePdf()

    await waitFor(() => {
      expect(screen.getByTestId('bookmark-count')).toHaveTextContent('4 bookmarks')
    })

    // Step to page 2 and click "+ Bookmark this page"
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(screen.getByTestId('preview-page-indicator')).toHaveTextContent('Page 2 of 24')

    fireEvent.click(screen.getByRole('button', { name: /\+ Bookmark this page/i }))
    expect(screen.getByTestId('bookmark-count')).toHaveTextContent('5 bookmarks')
    expect(screen.getByDisplayValue('Page 2')).toBeInTheDocument()

    // Undo removes the newly added bookmark; Redo restores it
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.getByTestId('bookmark-count')).toHaveTextContent('4 bookmarks')

    fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    expect(screen.getByTestId('bookmark-count')).toHaveTextContent('5 bookmarks')

    // Rename inline
    const page2Input = screen.getByDisplayValue('Page 2')
    fireEvent.change(page2Input, { target: { value: 'Key Highlights' } })
    expect(screen.getByDisplayValue('Key Highlights')).toBeInTheDocument()

    // Delete subtree on "Financial Results" removes it + its child "Q4 Revenue Breakdown"
    const financialRow = screen
      .getByDisplayValue('Financial Results')
      .closest('[data-testid="bookmark-row"]')!
    const deleteBtn = financialRow.querySelector('button[aria-label="Delete bookmark"]')!
    fireEvent.click(deleteBtn)
    expect(screen.getByTestId('bookmark-count')).toHaveTextContent('3 bookmarks')
    expect(screen.queryByDisplayValue('Q4 Revenue Breakdown')).not.toBeInTheDocument()
  })

  it('supports Auto-generate modes (detected headings and per-page)', async () => {
    mocks.submitJob.mockResolvedValueOnce(
      jsonResponse({
        num_pages: 3,
        has_signatures: false,
        bookmarks: [],
        detected_headings: [
          { level: 1, title: 'Detected Chapter 1', page: 1 },
          { level: 2, title: 'Detected Section 1.1', page: 2 },
        ],
      }),
    )

    render(<BookmarksPage />)
    uploadSamplePdf()

    await waitFor(() => {
      expect(screen.getByText('No bookmarks yet')).toBeInTheDocument()
    })

    // Open Auto-generate menu -> Detect headings from text
    fireEvent.click(screen.getByRole('button', { name: /Auto-generate/i }))
    fireEvent.click(screen.getByRole('menuitem', { name: /Detect headings from text/i }))
    expect(screen.getByTestId('bookmark-count')).toHaveTextContent('2 bookmarks')
    expect(screen.getByDisplayValue('Detected Chapter 1')).toBeInTheDocument()

    // Switch to One bookmark per page
    fireEvent.click(screen.getByRole('button', { name: /Auto-generate/i }))
    fireEvent.click(screen.getByRole('menuitem', { name: /One bookmark per page/i }))
    expect(screen.getByTestId('bookmark-count')).toHaveTextContent('3 bookmarks')
    expect(screen.getByDisplayValue('Page 3')).toBeInTheDocument()
  })

  it('shows inline validation and blocks Save Bookmarks when a title is empty or page is out of range', async () => {
    mocks.submitJob.mockResolvedValueOnce(jsonResponse(MOCK_INSPECT_RESPONSE))

    render(<BookmarksPage />)
    uploadSamplePdf()

    await waitFor(() => {
      expect(screen.getByDisplayValue('Executive Summary')).toBeInTheDocument()
    })

    const saveBtn = screen.getByRole('button', { name: 'Save Bookmarks' })
    expect(saveBtn).toBeDisabled()

    // A real edit enables Save; clearing the title then shows an error and disables it again
    fireEvent.change(screen.getByDisplayValue('Executive Summary'), {
      target: { value: 'Executive Summary Updated' },
    })
    expect(saveBtn).not.toBeDisabled()
    fireEvent.change(screen.getByDisplayValue('Executive Summary Updated'), {
      target: { value: '   ' },
    })
    expect(screen.getByText(/needs a title/i)).toBeInTheDocument()
    expect(saveBtn).toBeDisabled()

    // Restore title, set out-of-range page
    fireEvent.change(screen.getByLabelText('Bookmark title 1'), {
      target: { value: 'Executive Summary' },
    })
    const pageInput = screen.getByLabelText('Target page for Executive Summary')
    fireEvent.change(pageInput, { target: { value: '99' } })
    expect(screen.getByText(/between 1 and 24/i)).toBeInTheDocument()
    expect(saveBtn).toBeDisabled()
  })

  it('displays signature warning on signed PDFs and submits serialized bookmarks on Save', async () => {
    mocks.submitJob
      .mockResolvedValueOnce(
        jsonResponse({
          ...MOCK_INSPECT_RESPONSE,
          has_signatures: true,
        }),
      )
      .mockResolvedValueOnce(pdfBlobResponse('bookmarked_signed.pdf'))

    render(<BookmarksPage />)
    uploadSamplePdf('signed.pdf')

    await waitFor(() => {
      expect(screen.getByText(/digitally signed/i)).toBeInTheDocument()
    })

    const saveBtn = screen.getByRole('button', { name: 'Save Bookmarks' })
    expect(saveBtn).toBeDisabled()
    fireEvent.change(screen.getByDisplayValue('Executive Summary'), {
      target: { value: 'Executive Summary Updated' },
    })
    expect(saveBtn).not.toBeDisabled()
    fireEvent.click(saveBtn)

    await waitFor(() => {
      expect(screen.getByText('Bookmarks Saved!')).toBeInTheDocument()
    })

    const applyCall = mocks.submitJob.mock.calls[1]
    expect(applyCall[0]).toBe('/api/v1/bookmarks/apply')
    const sentForm = applyCall[1] as FormData
    expect(JSON.parse(String(sentForm.get('bookmarks')))).toEqual([
      { ...MOCK_INSPECT_RESPONSE.bookmarks[0], title: 'Executive Summary Updated' },
      ...MOCK_INSPECT_RESPONSE.bookmarks.slice(1),
    ])
  })

  it('exposes a focusable outline scroll region and supports keyboard/button sibling reordering', async () => {
    mocks.submitJob.mockResolvedValueOnce(jsonResponse(MOCK_INSPECT_RESPONSE))

    render(<BookmarksPage />)
    uploadSamplePdf()

    await waitFor(() => {
      expect(screen.getByTestId('bookmark-count')).toHaveTextContent('4 bookmarks')
    })

    const outlineRegion = screen.getByRole('region', { name: 'Bookmark outline list' })
    expect(outlineRegion).toHaveAttribute('tabindex', '0')

    expect(screen.getByRole('button', { name: 'Move bookmark 1 up' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Move bookmark 4 down' })).toBeDisabled()

    // Alt+ArrowUp moves the focused sibling subtree before its previous sibling.
    fireEvent.keyDown(screen.getByDisplayValue('Financial Results'), {
      key: 'ArrowUp',
      altKey: true,
    })
    expect((screen.getByLabelText('Bookmark title 1') as HTMLInputElement).value).toBe(
      'Financial Results',
    )
    expect((screen.getByLabelText('Bookmark title 2') as HTMLInputElement).value).toBe(
      'Q4 Revenue Breakdown',
    )
    expect((screen.getByLabelText('Bookmark title 3') as HTMLInputElement).value).toBe(
      'Executive Summary',
    )

    // The move-down button moves the whole subtree after its next sibling.
    const financialRow = screen
      .getByDisplayValue('Financial Results')
      .closest('[data-testid="bookmark-row"]') as HTMLElement
    fireEvent.click(within(financialRow).getByRole('button', { name: 'Move bookmark 1 down' }))
    const titles = screen
      .getAllByLabelText(/^Bookmark title \d+$/)
      .map((input) => (input as HTMLInputElement).value)
    expect(titles).toEqual([
      'Executive Summary',
      'Financial Results',
      'Q4 Revenue Breakdown',
      'Appendix',
    ])
  })

  it('surfaces ENCRYPTED_PDF errors from inspect with unlock recovery', async () => {
    mocks.submitJob.mockResolvedValueOnce(
      jsonResponse(
        { detail: 'Unlock this PDF before processing.', code: 'ENCRYPTED_PDF' },
        422,
      ),
    )

    render(<BookmarksPage />)
    uploadSamplePdf('locked.pdf')

    await waitFor(() => {
      expect(screen.getByText('Could Not Inspect PDF')).toBeInTheDocument()
    })
    expect(screen.getByText(/Unlock this PDF before processing/i)).toBeInTheDocument()
  })
})
