import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as bookmarksLib from '@/lib/bookmarks'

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

  it('shows inline validation and blocks Save Bookmarks submission when a title is empty or page is out of range', async () => {
    mocks.submitJob.mockResolvedValueOnce(jsonResponse(MOCK_INSPECT_RESPONSE))

    render(<BookmarksPage />)
    uploadSamplePdf()

    await waitFor(() => {
      expect(screen.getByDisplayValue('Executive Summary')).toBeInTheDocument()
    })

    const saveBtn = screen.getByRole('button', { name: 'Save Bookmarks' })
    expect(saveBtn).toBeDisabled()

    // A real edit with a valid value enables Save; clearing the title disables it again
    fireEvent.change(screen.getByDisplayValue('Executive Summary'), {
      target: { value: 'Executive Summary Updated' },
    })
    expect(saveBtn).not.toBeDisabled()
    fireEvent.change(screen.getByDisplayValue('Executive Summary Updated'), {
      target: { value: '   ' },
    })
    expect(screen.getByText(/needs a title/i)).toBeInTheDocument()
    expect(screen.getByTestId('bookmark-validation-summary')).toHaveTextContent('1 issue to fix')
    expect(saveBtn).toBeDisabled()

    // Restore title, set out-of-range page
    fireEvent.change(screen.getByLabelText('Bookmark title 1'), {
      target: { value: 'Executive Summary' },
    })
    const pageInput = screen.getByLabelText('Target page for Executive Summary')
    fireEvent.change(pageInput, { target: { value: '99' } })
    expect(screen.getByText(/between 1 and 24/i)).toBeInTheDocument()
    expect(saveBtn).toBeDisabled()
    expect(mocks.submitJob).toHaveBeenCalledTimes(1)
  })

  it('shows collapsed error badges and expands, scrolls, and focuses hidden invalid rows from the footer summary action', async () => {
    mocks.submitJob.mockResolvedValueOnce(jsonResponse(MOCK_INSPECT_RESPONSE))

    render(<BookmarksPage />)
    uploadSamplePdf()

    await waitFor(() => {
      expect(screen.getByDisplayValue('Q4 Revenue Breakdown')).toBeInTheDocument()
    })

    // Invalidate the child bookmark, then collapse its parent
    const childTitleInput = screen.getByDisplayValue('Q4 Revenue Breakdown')
    fireEvent.change(childTitleInput, { target: { value: '   ' } })
    expect(
      screen.getByDisplayValue('Executive Summary').closest('[data-row-height]'),
    ).toHaveAttribute('data-row-height', '40')
    expect(childTitleInput.closest('[data-row-height]')).toHaveAttribute('data-row-height', '60')

    const financialRow = screen
      .getByDisplayValue('Financial Results')
      .closest('[data-testid="bookmark-row"]') as HTMLElement
    fireEvent.click(within(financialRow).getByRole('button', { name: 'Collapse section' }))

    // Child row is hidden, collapsed parent displays accessible error badge, footer summary appears
    expect(screen.queryByLabelText('Bookmark title 3')).not.toBeInTheDocument()
    const badge = within(financialRow).getByTestId('collapsed-error-badge')
    expect(badge).toHaveTextContent('1')
    expect(badge).toHaveAttribute('aria-label', '1 error in collapsed section')
    expect(screen.getByTestId('bookmark-validation-summary')).toHaveTextContent('1 issue to fix')

    // The badge is visual rather than a repeated live region; Save stays disabled while invalid
    expect(badge).not.toHaveAttribute('role')
    const saveBtn = screen.getByRole('button', { name: 'Save Bookmarks' })
    expect(saveBtn).toBeDisabled()

    // Footer "Jump to issue" expands the collapsed ancestor, focuses the invalid input
    fireEvent.click(screen.getByRole('button', { name: /Jump to issue/i }))
    await waitFor(() => {
      expect(screen.getByLabelText('Bookmark title 3')).toBeInTheDocument()
    })
    expect(document.activeElement).toBe(screen.getByLabelText('Bookmark title 3'))
    expect(screen.getByText(/Bookmark #3 needs a title/i)).toBeInTheDocument()
    expect(mocks.submitJob).toHaveBeenCalledTimes(1)
  })

  it('cycles through every issue on a multi-issue bookmark from the footer action', async () => {
    mocks.submitJob.mockResolvedValueOnce(jsonResponse(MOCK_INSPECT_RESPONSE))

    render(<BookmarksPage />)
    uploadSamplePdf()

    await waitFor(() => {
      expect(screen.getByDisplayValue('Executive Summary')).toBeInTheDocument()
    })

    const titleInput = screen.getByLabelText('Bookmark title 1') as HTMLInputElement
    const pageInput = screen.getByLabelText(
      'Target page for Executive Summary',
    ) as HTMLInputElement
    fireEvent.change(titleInput, { target: { value: '   ' } })
    fireEvent.change(pageInput, { target: { value: '99' } })

    expect(screen.getByTestId('bookmark-validation-summary')).toHaveTextContent('2 issues to fix')
    const nextIssue = screen.getByRole('button', { name: 'Next issue' })

    fireEvent.click(nextIssue)
    await waitFor(() => expect(document.activeElement).toBe(titleInput))
    fireEvent.click(nextIssue)
    await waitFor(() => expect(document.activeElement).toBe(pageInput))
    fireEvent.click(nextIssue)
    await waitFor(() => expect(document.activeElement).toBe(titleInput))
  })

  it('holds an empty page input draft while focused without showing an inline error until blur', async () => {
    mocks.submitJob.mockResolvedValueOnce(jsonResponse(MOCK_INSPECT_RESPONSE))

    render(<BookmarksPage />)
    uploadSamplePdf()

    await waitFor(() => {
      expect(screen.getByDisplayValue('Executive Summary')).toBeInTheDocument()
    })

    const pageInput = screen.getByLabelText('Target page for Executive Summary') as HTMLInputElement
    const saveBtn = screen.getByRole('button', { name: 'Save Bookmarks' })
    fireEvent.focus(pageInput)
    fireEvent.change(pageInput, { target: { value: '' } })

    // While focused with an empty draft, no inline error should render or shift row height,
    // and Save stays disabled because the pending draft is invalid
    expect(pageInput.value).toBe('')
    expect(screen.queryByText(/between 1 and 24/i)).not.toBeInTheDocument()
    expect(saveBtn).toBeDisabled()

    // Retyping a valid page number commits cleanly without ever showing an error
    fireEvent.change(pageInput, { target: { value: '7' } })
    expect(pageInput.value).toBe('7')
    expect(screen.getByTestId('preview-page-indicator')).toHaveTextContent('Page 7 of 24')
    expect(screen.queryByText(/between 1 and 24/i)).not.toBeInTheDocument()
    expect(saveBtn).not.toBeDisabled()

    // Clearing again and blurring commits the invalid empty value and shows the inline error
    fireEvent.change(pageInput, { target: { value: '' } })
    expect(screen.queryByText(/between 1 and 24/i)).not.toBeInTheDocument()
    expect(saveBtn).toBeDisabled()
    fireEvent.blur(pageInput)
    expect(screen.getByText(/between 1 and 24/i)).toBeInTheDocument()

    // Clearing a page input disables Save without committing an error until the field blurs
    fireEvent.change(pageInput, { target: { value: '3' } })
    expect(screen.queryByText(/between 1 and 24/i)).not.toBeInTheDocument()
    expect(saveBtn).not.toBeDisabled()
    fireEvent.change(pageInput, { target: { value: '' } })
    expect(screen.queryByText(/between 1 and 24/i)).not.toBeInTheDocument()
    expect(saveBtn).toBeDisabled()
    fireEvent.click(saveBtn)
    expect(screen.queryByText(/between 1 and 24/i)).not.toBeInTheDocument()
    expect(mocks.submitJob).toHaveBeenCalledTimes(1)
    fireEvent.blur(pageInput)
    expect(screen.getAllByText(/between 1 and 24/i).length).toBeGreaterThanOrEqual(1)
  })

  it('scopes drag initiation to the grip handle, ignores descendant dragOver, and avoids undo history pollution on no-op drops', async () => {
    mocks.submitJob.mockResolvedValueOnce(jsonResponse(MOCK_INSPECT_RESPONSE))

    render(<BookmarksPage />)
    uploadSamplePdf()

    await waitFor(() => {
      expect(screen.getByTestId('bookmark-count')).toHaveTextContent('4 bookmarks')
    })

    const rows = screen.getAllByTestId('bookmark-row')
    const handles = screen.getAllByTestId('bookmark-drag-handle')
    expect(rows).toHaveLength(4)
    expect(handles).toHaveLength(4)

    // Outer rows are not draggable; grip handles are draggable
    for (const row of rows) {
      expect(row).not.toHaveAttribute('draggable')
    }
    for (const handle of handles) {
      expect(handle).toHaveAttribute('draggable', 'true')
    }

    // Dragging inside title or page inputs does not trigger row dragStart
    const titleInput = screen.getByDisplayValue('Financial Results')
    const pageInput = screen.getByLabelText('Target page for Financial Results')
    const noopTransfer = {
      effectAllowed: '',
      dropEffect: '',
      setData: vi.fn(),
      setDragImage: vi.fn(),
    }
    fireEvent.dragStart(titleInput, { dataTransfer: noopTransfer })
    fireEvent.dragStart(pageInput, { dataTransfer: noopTransfer })
    expect(noopTransfer.setData).not.toHaveBeenCalled()
    expect(rows[1].className).not.toContain('opacity-50')

    // Dragging the grip handle starts drag and sets the full row as drag image
    const dragTransfer = {
      effectAllowed: '',
      dropEffect: '',
      setData: vi.fn(),
      setDragImage: vi.fn(),
    }
    fireEvent.dragStart(handles[1], { dataTransfer: dragTransfer })
    expect(dragTransfer.setData).toHaveBeenCalledWith('text/plain', '1')
    expect(dragTransfer.setDragImage).toHaveBeenCalledWith(rows[1], expect.any(Number), expect.any(Number))
    expect(rows[1].className).toContain('opacity-50')

    // Hovering over self or descendant (index 2: Q4 Revenue Breakdown) does not allow drop or highlight dropInside
    const childDragOver = new Event('dragover', { bubbles: true, cancelable: true })
    Object.defineProperty(childDragOver, 'dataTransfer', { value: dragTransfer })
    rows[2].dispatchEvent(childDragOver)
    expect(childDragOver.defaultPrevented).toBe(false)
    expect(rows[2].className).not.toContain('bg-accent-subtle')

    // Dropping onto descendant leaves Undo disabled (zero history snapshots pushed)
    fireEvent.drop(rows[2], { dataTransfer: dragTransfer })
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled()

    // Dragging Appendix (index 3) via its grip handle and dropping before Executive Summary (index 0) reorders it
    const reorderTransfer = {
      effectAllowed: '',
      dropEffect: '',
      setData: vi.fn(),
      setDragImage: vi.fn(),
    }
    vi.spyOn(rows[0], 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 40,
      left: 0,
      right: 300,
      width: 300,
      height: 40,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    fireEvent.dragStart(handles[3], { dataTransfer: reorderTransfer })
    const beforeDragOver = new Event('dragover', { bubbles: true, cancelable: true })
    Object.defineProperty(beforeDragOver, 'clientY', { value: 2 })
    Object.defineProperty(beforeDragOver, 'dataTransfer', { value: reorderTransfer })
    fireEvent(rows[0], beforeDragOver)
    fireEvent.drop(rows[0], { dataTransfer: reorderTransfer })

    const reorderedTitles = screen
      .getAllByLabelText(/^Bookmark title \d+$/)
      .map((input) => (input as HTMLInputElement).value)
    expect(reorderedTitles).toEqual([
      'Appendix',
      'Executive Summary',
      'Financial Results',
      'Q4 Revenue Breakdown',
    ])
    expect(screen.getByRole('button', { name: 'Undo' })).not.toBeDisabled()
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

  it('virtualizes a 2,000-bookmark outline when the scroll container has layout height and scrolls to focus newly added bookmarks', async () => {
    const manyBookmarks = Array.from({ length: bookmarksLib.MAX_BOOKMARKS }, (_, i) => ({
      level: 1,
      title: `Bookmark ${i + 1}`,
      page: i + 1,
    }))

    mocks.submitJob.mockResolvedValueOnce(
      jsonResponse({
        num_pages: bookmarksLib.MAX_BOOKMARKS,
        has_signatures: false,
        bookmarks: manyBookmarks,
        detected_headings: [],
      }),
    )

    const originalClientHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'clientHeight',
    )
    const originalScrollHeight = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'scrollHeight',
    )
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.getAttribute('aria-label') === 'Bookmark outline list') {
          return 540
        }
        return originalClientHeight?.get ? originalClientHeight.get.call(this) : 0
      },
    })
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.getAttribute('aria-label') === 'Bookmark outline list') {
          return 80000
        }
        return originalScrollHeight?.get ? originalScrollHeight.get.call(this) : 0
      },
    })

    try {
      render(<BookmarksPage />)
      uploadSamplePdf('large.pdf')

      await waitFor(() => {
        expect(screen.getByTestId('bookmark-count')).toHaveTextContent('2000 bookmarks')
      })

      const outlineRegion = screen.getByRole('region', { name: 'Bookmark outline list' })
      const initialRows = screen.getAllByTestId('bookmark-row')
      expect(initialRows.length).toBeGreaterThan(10)
      expect(initialRows.length).toBeLessThanOrEqual(35)
      expect(screen.getByDisplayValue('Bookmark 1')).toBeInTheDocument()
      expect(screen.queryByDisplayValue('Bookmark 1000')).not.toBeInTheDocument()

      // Scrolling down mounts the target window while keeping DOM count bounded
      outlineRegion.scrollTop = 40000
      fireEvent.scroll(outlineRegion)

      await waitFor(() => {
        expect(screen.getByDisplayValue('Bookmark 1001')).toBeInTheDocument()
      })
      expect(screen.queryByDisplayValue('Bookmark 1')).not.toBeInTheDocument()
      expect(screen.getAllByTestId('bookmark-row').length).toBeLessThanOrEqual(35)

      // Select Bookmark 1001, delete Bookmark 1002 so count is 1,999 (below MAX_BOOKMARKS),
      // then scroll back to the top so Bookmark 1001 is unmounted
      const row1002 = screen
        .getByDisplayValue('Bookmark 1002')
        .closest('[data-testid="bookmark-row"]') as HTMLElement
      fireEvent.click(within(row1002).getByRole('button', { name: 'Delete bookmark' }))
      expect(screen.getByTestId('bookmark-count')).toHaveTextContent('1999 bookmarks')

      const row1001 = screen
        .getByDisplayValue('Bookmark 1001')
        .closest('[data-testid="bookmark-row"]')!
      fireEvent.click(row1001)

      outlineRegion.scrollTop = 0
      fireEvent.scroll(outlineRegion)
      await waitFor(() => {
        expect(screen.queryByDisplayValue('Bookmark 1001')).not.toBeInTheDocument()
      })

      // Clicking "Add bookmark" inserts after Bookmark 1001, scrolls it into view, and focuses its title input
      fireEvent.click(screen.getByRole('button', { name: 'Add bookmark' }))

      await waitFor(() => {
        const addedInput = screen.getByDisplayValue('Page 1001') as HTMLInputElement
        expect(addedInput).toBeInTheDocument()
        expect(document.activeElement).toBe(addedInput)
      })
      expect(screen.getByTestId('bookmark-count')).toHaveTextContent('2000 bookmarks')
      expect(outlineRegion.scrollTop).toBeGreaterThan(0)
    } finally {
      if (originalClientHeight) {
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight)
      } else {
        delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
      }
      if (originalScrollHeight) {
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight)
      } else {
        delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight
      }
    }
  })

  it('bounds rendered bookmark rows to an initial window when viewport height is unavailable', async () => {
    const sixtyBookmarks = Array.from({ length: 60 }, (_, i) => ({
      level: 1,
      title: `Item ${i + 1}`,
      page: i + 1,
    }))
    mocks.submitJob.mockResolvedValueOnce(
      jsonResponse({
        num_pages: 60,
        has_signatures: false,
        bookmarks: sixtyBookmarks,
        detected_headings: [],
      }),
    )

    render(<BookmarksPage />)
    uploadSamplePdf('unmeasured.pdf')

    await waitFor(() => {
      expect(screen.getByTestId('bookmark-count')).toHaveTextContent('60 bookmarks')
    })

    const rows = screen.getAllByTestId('bookmark-row')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.length).toBeLessThanOrEqual(24)
    expect(screen.getByDisplayValue('Item 1')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('Item 60')).not.toBeInTheDocument()
  })

  it('updates inline validation and Save Bookmarks synchronously on keystrokes without calling bookmarksSignature', async () => {
    const signatureSpy = vi.spyOn(bookmarksLib, 'bookmarksSignature')
    mocks.submitJob.mockResolvedValueOnce(jsonResponse(MOCK_INSPECT_RESPONSE))

    try {
      render(<BookmarksPage />)
      uploadSamplePdf()

      await waitFor(() => {
        expect(screen.getByDisplayValue('Executive Summary')).toBeInTheDocument()
      })

      const saveBtn = screen.getByRole('button', { name: 'Save Bookmarks' })
      expect(saveBtn).toBeDisabled()

      fireEvent.change(screen.getByDisplayValue('Executive Summary'), {
        target: { value: '   ' },
      })
      expect(screen.getByText(/needs a title/i)).toBeInTheDocument()
      expect(saveBtn).toBeDisabled()

      fireEvent.change(screen.getByLabelText('Bookmark title 1'), {
        target: { value: 'Executive Summary Revised' },
      })
      expect(screen.queryByText(/needs a title/i)).not.toBeInTheDocument()
      expect(saveBtn).not.toBeDisabled()

      const pageInput = screen.getByLabelText('Target page for Executive Summary Revised')
      fireEvent.change(pageInput, { target: { value: '99' } })
      expect(screen.getByText(/between 1 and 24/i)).toBeInTheDocument()
      expect(saveBtn).toBeDisabled()

      fireEvent.change(pageInput, { target: { value: '2' } })
      expect(screen.queryByText(/between 1 and 24/i)).not.toBeInTheDocument()
      expect(saveBtn).not.toBeDisabled()

      expect(signatureSpy).not.toHaveBeenCalled()
    } finally {
      signatureSpy.mockRestore()
    }
  })
})
