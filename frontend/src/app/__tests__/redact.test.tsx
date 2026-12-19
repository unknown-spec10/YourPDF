import React from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  scrollToPage: vi.fn(() => true),
  pageRenderCounts: new Map<number, number>(),
  capturedViewerProps: null as {
    mode?: string
    onDrawBox?: unknown
    onTextSelection?: unknown
    onDocumentLoaded?: unknown
    onActivePageChange?: (pageIndex: number) => void
    pageOverlayData?: ReadonlyMap<number, unknown>
    renderPageOverlay?: (
      pageIndex: number,
      width: number,
      height: number,
      data: unknown,
    ) => React.ReactNode
  } | null,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/redact',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

const MockMemoPage = React.memo(function MockMemoPage({
  pageIndex,
  overlayData,
  renderPageOverlay,
  renderOverlay,
}: {
  pageIndex: number
  overlayData?: unknown
  renderPageOverlay?: (
    pageIndex: number,
    width: number,
    height: number,
    data: unknown,
  ) => React.ReactNode
  renderOverlay?: (pageIndex: number, width: number, height: number) => React.ReactNode
}) {
  mocks.pageRenderCounts.set(pageIndex, (mocks.pageRenderCounts.get(pageIndex) ?? 0) + 1)
  return (
    <div data-testid={`mock-page-${pageIndex}`}>
      {renderPageOverlay
        ? renderPageOverlay(pageIndex, 595, 842, overlayData)
        : renderOverlay?.(pageIndex, 595, 842)}
    </div>
  )
})

vi.mock('@/components/pdf/PdfCanvasViewer', () => ({
  default: ({
    mode,
    renderOverlay,
    pageOverlayData,
    renderPageOverlay,
    onDrawBox,
    onTextSelection,
    onDocumentLoaded,
    onActivePageChange,
    registerCommitTextSelection,
    registerScrollToPage,
  }: {
    mode?: string
    renderOverlay?: (pageIndex: number, width: number, height: number) => React.ReactNode
    pageOverlayData?: ReadonlyMap<number, unknown>
    renderPageOverlay?: (
      pageIndex: number,
      width: number,
      height: number,
      data: unknown,
    ) => React.ReactNode
    onDrawBox?: (page: number, rect: { x0: number; y0: number; x1: number; y1: number }) => void
    onTextSelection?: (page: number, rects: { x0: number; y0: number; x1: number; y1: number }[]) => void
    onDocumentLoaded?: (pageCount: number) => void
    onActivePageChange?: (pageIndex: number) => void
    registerCommitTextSelection?: (commit: (() => boolean) | null) => void
    registerScrollToPage?: (scrollToPage: ((pageIndex: number) => boolean) | null) => void
  }) => {
    mocks.capturedViewerProps = {
      mode,
      onDrawBox,
      onTextSelection,
      onDocumentLoaded,
      onActivePageChange,
      pageOverlayData,
      renderPageOverlay,
    }
    registerCommitTextSelection?.(() => {
      onTextSelection?.(0, [{ x0: 0.2, y0: 0.2, x1: 0.4, y1: 0.3 }])
      return true
    })
    registerScrollToPage?.(mocks.scrollToPage)
    return (
      <div>
        <button
          type="button"
          onClick={() => onDocumentLoaded?.(3)}
        >
          mock load 3 pages
        </button>
        <button
          type="button"
          onClick={() => onDrawBox?.(0, { x0: 0.1, y0: 0.1, x1: 0.3, y1: 0.2 })}
        >
          mock draw
        </button>
        <button
          type="button"
          onClick={() => onTextSelection?.(0, [{ x0: 0.2, y0: 0.2, x1: 0.4, y1: 0.3 }])}
        >
          mock text selection
        </button>
        {[0, 1, 2].map((pageIndex) => (
          <MockMemoPage
            key={pageIndex}
            pageIndex={pageIndex}
            overlayData={pageOverlayData?.get(pageIndex)}
            renderPageOverlay={renderPageOverlay}
            renderOverlay={renderPageOverlay ? undefined : renderOverlay}
          />
        ))}
      </div>
    )
  },
}))

import RedactPage from '../redact/page'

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

function pdfResponse() {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        if (name.toLowerCase() === 'content-type') return 'application/pdf'
        if (name.toLowerCase() === 'content-disposition') return 'attachment; filename="doc_redacted.pdf"'
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['pdf'], { type: 'application/pdf' }),
  }
}

function selectFile() {
  const file = new File(['%PDF-1.4'], 'doc.pdf', { type: 'application/pdf' })
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
  return file
}

describe('Redact page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.submitJob.mockImplementation((endpoint: string) => {
      if (endpoint.includes('detect-pii')) {
        return Promise.resolve(
          jsonResponse({
            page_count: 2,
            scanned_pages: [1],
            truncated: false,
            matches: [
              {
                id: 'm_0',
                category: 'email',
                preview: 'j***@example.com',
                page: 0,
                rects: [[0.2, 0.2, 0.4, 0.3]],
                bbox: [0.2, 0.2, 0.4, 0.3],
              },
            ],
          }),
        )
      }
      return Promise.resolve(pdfResponse())
    })
    URL.createObjectURL = vi.fn(() => 'blob:test')
    URL.revokeObjectURL = vi.fn()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.style.overflow = ''
  })

  it('draws boxes, applies redactions, and sends normalized JSON', async () => {
    render(<RedactPage />)
    selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    fireEvent.click(await screen.findByRole('button', { name: 'mock draw' }))
    expect(screen.getByText(/1\/500 boxes/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Apply Redaction/ }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())

    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/redact/apply')
    const redactions = JSON.parse((form as FormData).get('redactions') as string)
    expect(redactions).toEqual([{ page: 0, x0: 0.1, y0: 0.1, x1: 0.3, y1: 0.2 }])
    expect((form as FormData).get('strip_metadata')).toBe('true')
    expect((form as FormData).get('fill_color')).toBe('#000000')
  })

  it('undoes and redoes boxes', async () => {
    render(<RedactPage />)
    selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    fireEvent.click(await screen.findByRole('button', { name: 'mock draw' }))
    fireEvent.click(screen.getByRole('button', { name: 'mock text selection' }))
    expect(screen.getByText(/2\/500 boxes/)).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Undo'))
    expect(screen.getByText(/1\/500 boxes/)).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Redo'))
    expect(screen.getByText(/2\/500 boxes/)).toBeInTheDocument()
  })

  it('explains a zero-match PII scan instead of leaving a dead end', async () => {
    mocks.submitJob.mockResolvedValueOnce(
      jsonResponse({
        page_count: 1,
        scanned_pages: [],
        truncated: false,
        matches: [],
      }),
    )

    render(<RedactPage />)
    selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    fireEvent.click(screen.getByRole('button', { name: /Scan for sensitive info/ }))

    expect(
      await screen.findByText(/No sensitive information found for the selected categories/),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Apply Redaction/ })).toBeDisabled()
  })

  it('detects PII, exposes masked matches, and confirms before discarding boxes on OCR handoff', async () => {
    render(<RedactPage />)
    const file = selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    fireEvent.click(screen.getByRole('button', { name: /Scan for sensitive info/ }))
    expect(await screen.findByText('j***@example.com')).toBeInTheDocument()
    expect(screen.getByText(/1\/500 boxes/)).toBeInTheDocument()
    expect(screen.getByText(/Pages 2 are scanned/)).toBeInTheDocument()

    // With 1 unsaved box, clicking Run OCR first opens ConfirmDialog
    fireEvent.click(screen.getByRole('button', { name: /Run OCR first/ }))
    expect(
      await screen.findByRole('heading', { name: 'Open OCR PDF and discard redactions?' }),
    ).toBeInTheDocument()
    expect(mocks.stashFile).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()

    // Cancelling preserves the box and does not navigate
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(
      screen.queryByRole('heading', { name: 'Open OCR PDF and discard redactions?' }),
    ).not.toBeInTheDocument()
    expect(screen.getByText(/1\/500 boxes/)).toBeInTheDocument()
    expect(mocks.stashFile).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()

    // Confirming stashes and navigates with ?returnTo=%2Fredact
    fireEvent.click(screen.getByRole('button', { name: /Run OCR first/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard and open OCR' }))
    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledWith('/ocr', file))
    expect(mocks.push).toHaveBeenCalledWith('/ocr?returnTo=%2Fredact')
  })

  it('navigates immediately to /ocr?returnTo=%2Fredact when zero redaction boxes exist', async () => {
    mocks.submitJob.mockResolvedValueOnce(
      jsonResponse({
        page_count: 1,
        scanned_pages: [0],
        truncated: false,
        matches: [],
      }),
    )

    render(<RedactPage />)
    const file = selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    fireEvent.click(screen.getByRole('button', { name: /Scan for sensitive info/ }))
    expect(await screen.findByText(/Pages 1 are scanned/)).toBeInTheDocument()
    expect(screen.getByText(/0\/500 boxes/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Run OCR first/ }))
    expect(
      screen.queryByRole('heading', { name: 'Open OCR PDF and discard redactions?' }),
    ).not.toBeInTheDocument()
    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledWith('/ocr', file))
    expect(mocks.push).toHaveBeenCalledWith('/ocr?returnTo=%2Fredact')
  })

  it('disables Run OCR first while busy and shows dismissible inline error on stash failure or oversize files', async () => {
    mocks.submitJob.mockResolvedValueOnce(
      jsonResponse({
        page_count: 1,
        scanned_pages: [0],
        truncated: false,
        matches: [],
      }),
    )

    let rejectStash!: (reason?: unknown) => void
    mocks.stashFile.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectStash = reject
        }),
    )

    render(<RedactPage />)
    selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    fireEvent.click(screen.getByRole('button', { name: /Scan for sensitive info/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Run OCR first/ }))

    const busyBtn = await screen.findByRole('button', { name: /Opening OCR PDF.../ })
    expect(busyBtn).toBeDisabled()

    rejectStash(new Error('IndexedDB unavailable'))

    const alertText = await screen.findByText(/Could not send this file to OCR PDF/i)
    expect(alertText.closest('[role="alert"]')).toBeInTheDocument()
    expect(mocks.push).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }))
    expect(screen.queryByText(/Could not send this file to OCR PDF/i)).not.toBeInTheDocument()
  })

  it('blocks oversize files during OCR handoff in True Redact with an inline error', async () => {
    mocks.submitJob.mockResolvedValueOnce(
      jsonResponse({
        page_count: 1,
        scanned_pages: [0],
        truncated: false,
        matches: [],
      }),
    )

    render(<RedactPage />)
    const file = selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    fireEvent.click(screen.getByRole('button', { name: /Scan for sensitive info/ }))
    await screen.findByRole('button', { name: /Run OCR first/ })

    Object.defineProperty(file, 'size', { value: 31 * 1024 * 1024 })
    fireEvent.click(screen.getByRole('button', { name: /Run OCR first/ }))

    const alertText = await screen.findByText(/over the 30 MB handoff limit/i)
    expect(alertText.closest('[role="alert"]')).toBeInTheDocument()
    expect(mocks.stashFile).not.toHaveBeenCalled()
    expect(mocks.push).not.toHaveBeenCalled()
  })

  it('adds a focused redaction box, moves and resizes it via keyboard and sidebar controls, supports undo/redo, and deletes with Delete', async () => {
    render(<RedactPage />)
    selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    fireEvent.click(screen.getByRole('button', { name: /Add redaction box/ }))
    expect(screen.getByText(/1\/500 boxes/)).toBeInTheDocument()

    const box = await screen.findByRole('group', { name: /Redaction box on page 1/ })
    expect(box).toHaveAttribute('tabindex', '0')
    expect(box).toHaveFocus()

    // Initial centered box: 37.5% x 45%, 25% wide x 10% tall
    expect(screen.getByLabelText('X (%)')).toHaveValue(37.5)
    expect(screen.getByLabelText('Y (%)')).toHaveValue(45)
    expect(screen.getByLabelText('Width (%)')).toHaveValue(25)
    expect(screen.getByLabelText('Height (%)')).toHaveValue(10)

    // Keyboard move (ArrowRight = +1%, Shift+ArrowDown = +5%)
    fireEvent.keyDown(box, { key: 'ArrowRight' })
    expect(screen.getByLabelText('X (%)')).toHaveValue(38.5)
    fireEvent.keyDown(box, { key: 'ArrowDown', shiftKey: true })
    expect(screen.getByLabelText('Y (%)')).toHaveValue(50)

    // Consecutive moves are one coalesced gesture: a single Undo reverts both
    // (pre-fix each keydown committed its own history entry).
    fireEvent.click(screen.getByLabelText('Undo'))
    expect(screen.getByLabelText('X (%)')).toHaveValue(37.5)
    expect(screen.getByLabelText('Y (%)')).toHaveValue(45)
    fireEvent.click(screen.getByLabelText('Redo'))
    expect(screen.getByLabelText('X (%)')).toHaveValue(38.5)
    expect(screen.getByLabelText('Y (%)')).toHaveValue(50)

    // Keyboard resize (Alt+ArrowRight = +1% width, Alt+ArrowDown = +1% height)
    fireEvent.keyDown(box, { key: 'ArrowRight', altKey: true })
    fireEvent.keyDown(box, { key: 'ArrowDown', altKey: true })
    expect(screen.getByLabelText('Width (%)')).toHaveValue(26)
    expect(screen.getByLabelText('Height (%)')).toHaveValue(11)

    // Undo and redo box edit
    fireEvent.click(screen.getByLabelText('Undo'))
    expect(screen.getByLabelText('Height (%)')).toHaveValue(10)
    fireEvent.click(screen.getByLabelText('Redo'))
    expect(screen.getByLabelText('Height (%)')).toHaveValue(11)

    // Sidebar nudge button and numeric input
    fireEvent.click(screen.getByRole('button', { name: 'Move redaction box left' }))
    expect(screen.getByLabelText('X (%)')).toHaveValue(37.5)
    fireEvent.change(screen.getByLabelText('Width (%)'), { target: { value: '30' } })
    expect(screen.getByLabelText('Width (%)')).toHaveValue(30)

    // Delete key removes the box
    fireEvent.keyDown(box, { key: 'Delete' })
    expect(screen.getByText(/0\/500 boxes/)).toBeInTheDocument()
  })

  it('commits selected text via the Redact selected text button in select-text mode', async () => {
    render(<RedactPage />)
    selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    fireEvent.click(screen.getByRole('button', { name: /Select text/ }))
    const commitBtn = await screen.findByRole('button', { name: /Redact selected text/ })
    fireEvent.click(commitBtn)

    expect(screen.getByText(/1\/500 boxes/)).toBeInTheDocument()
  })

  it('enforces 24px accessible targets for PII checkboxes, metadata checkbox, and remove button', async () => {
    render(<RedactPage />)
    selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    for (const labelText of ['Email', 'Phone', 'Card', 'SSN', 'Aadhaar', 'PAN', 'IP']) {
      const checkbox = screen.getByLabelText(labelText)
      expect(checkbox).toHaveClass('h-4', 'w-4')
      const label = checkbox.closest('label')
      expect(label).toHaveClass('min-h-6', 'cursor-pointer')
    }

    const metadataCheckbox = screen.getByLabelText('Strip metadata & thumbnails')
    expect(metadataCheckbox).toHaveClass('h-4', 'w-4')
    expect(metadataCheckbox.closest('label')).toHaveClass('min-h-6')

    fireEvent.click(await screen.findByRole('button', { name: 'mock draw' }))
    const removeButton = screen.getByRole('button', { name: 'Remove redaction box' })
    expect(removeButton).toHaveClass('h-6', 'w-6', 'min-h-6', 'min-w-6', '-right-3', '-top-9')
    for (const corner of ['nw', 'ne', 'sw', 'se']) {
      expect(screen.getByTestId(`resize-handle-${corner}`)).toHaveClass(
        'h-6',
        'w-6',
        'min-h-6',
        'min-w-6',
        'touch-none',
      )
    }
  })

  it('adds custom term chips via Enter and multiline paste without splitting commas, and submits match-mode flags', async () => {
    render(<RedactPage />)
    selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    const input = screen.getByLabelText('Custom terms')
    fireEvent.change(input, { target: { value: 'John' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByText('John')).toBeInTheDocument()

    // Comma quantifiers in regex and commas in names stay intact inside a single chip
    fireEvent.paste(input, {
      clipboardData: {
        getData: () => 'DE\\d{2}\\s?\\d{4,18}\nSmith, John\n',
      },
    })
    expect(screen.getByText('DE\\d{2}\\s?\\d{4,18}')).toBeInTheDocument()
    expect(screen.getByText('Smith, John')).toBeInTheDocument()

    // Remove a chip via its close button
    fireEvent.click(screen.getByRole('button', { name: 'Remove Smith, John' }))
    expect(screen.queryByText('Smith, John')).not.toBeInTheDocument()

    // Toggle Whole word, Case sensitive, and Use regex
    fireEvent.click(screen.getByLabelText('Whole word'))
    fireEvent.click(screen.getByLabelText('Case sensitive'))
    fireEvent.click(screen.getByLabelText('Use regex'))

    fireEvent.click(screen.getByRole('button', { name: /Scan for sensitive info/ }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())

    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/redact/detect-pii')
    expect(JSON.parse((form as FormData).get('custom_terms') as string)).toEqual([
      'John',
      'DE\\d{2}\\s?\\d{4,18}',
    ])
    expect((form as FormData).get('whole_word')).toBe('true')
    expect((form as FormData).get('case_sensitive')).toBe('true')
    expect((form as FormData).get('use_regex')).toBe('true')
  })

  it('surfaces HTTP 400 regex syntax errors in detectError', async () => {
    mocks.submitJob.mockResolvedValueOnce({
      ok: false,
      status: 400,
      headers: {
        get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null),
      },
      json: async () => ({ detail: "Invalid regular expression '[unclosed': unterminated character set" }),
      blob: async () => new Blob(),
    })

    render(<RedactPage />)
    selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    const input = screen.getByLabelText('Custom terms')
    fireEvent.change(input, { target: { value: '[unclosed' } })
    fireEvent.click(screen.getByLabelText('Use regex'))
    fireEvent.click(screen.getByRole('button', { name: /Scan for sensitive info/ }))

    expect(
      await screen.findByText(/Invalid regular expression '\[unclosed'/),
    ).toBeInTheDocument()
  })

  it('keeps viewer callback identities stable across box additions and skips re-rendering unaffected pages on edits', async () => {
    mocks.submitJob.mockResolvedValueOnce(
      jsonResponse({
        page_count: 3,
        scanned_pages: [],
        truncated: false,
        matches: [
          {
            id: 'm_0',
            category: 'email',
            preview: 'a@example.com',
            page: 0,
            rects: [[0.1, 0.1, 0.3, 0.2]],
            bbox: [0.1, 0.1, 0.3, 0.2],
          },
          {
            id: 'm_1',
            category: 'email',
            preview: 'b@example.com',
            page: 1,
            rects: [[0.2, 0.2, 0.4, 0.3]],
            bbox: [0.2, 0.2, 0.4, 0.3],
          },
          {
            id: 'm_2',
            category: 'email',
            preview: 'c@example.com',
            page: 2,
            rects: [[0.3, 0.3, 0.5, 0.4]],
            bbox: [0.3, 0.3, 0.5, 0.4],
          },
        ],
      }),
    )

    render(<RedactPage />)
    selectFile()
    await screen.findByRole('button', { name: /Scan for sensitive info/ })

    const initialDraw = mocks.capturedViewerProps?.onDrawBox
    const initialTextSel = mocks.capturedViewerProps?.onTextSelection
    const initialDocLoaded = mocks.capturedViewerProps?.onDocumentLoaded
    const initialRenderPageOverlay = mocks.capturedViewerProps?.renderPageOverlay

    fireEvent.click(screen.getByRole('button', { name: /Scan for sensitive info/ }))
    await waitFor(() => expect(screen.getByText(/3\/500 boxes/)).toBeInTheDocument())

    // Callback identities stay stable after adding boxes
    fireEvent.click(screen.getByRole('button', { name: 'mock draw' }))
    expect(screen.getByText(/4\/500 boxes/)).toBeInTheDocument()
    expect(mocks.capturedViewerProps?.onDrawBox).toBe(initialDraw)
    expect(mocks.capturedViewerProps?.onTextSelection).toBe(initialTextSel)
    expect(mocks.capturedViewerProps?.onDocumentLoaded).toBe(initialDocLoaded)
    expect(mocks.capturedViewerProps?.renderPageOverlay).toBe(initialRenderPageOverlay)

    // Preserve unaffected page overlay object references and skip re-rendering pages 1 & 2
    const page1OverlayBefore = mocks.capturedViewerProps?.pageOverlayData?.get(1)
    const page2OverlayBefore = mocks.capturedViewerProps?.pageOverlayData?.get(2)
    mocks.pageRenderCounts.clear()

    const page1Box = screen.getAllByRole('group', { name: /Redaction box on page 1/ })[0]
    fireEvent.click(page1Box)
    fireEvent.keyDown(page1Box, { key: 'ArrowRight' })
    fireEvent.keyDown(page1Box, { key: 'ArrowRight', altKey: true })

    expect(mocks.capturedViewerProps?.pageOverlayData?.get(1)).toBe(page1OverlayBefore)
    expect(mocks.capturedViewerProps?.pageOverlayData?.get(2)).toBe(page2OverlayBefore)
    expect(mocks.pageRenderCounts.get(0)).toBeGreaterThan(0)
    expect(mocks.pageRenderCounts.get(1) ?? 0).toBe(0)
    expect(mocks.pageRenderCounts.get(2) ?? 0).toBe(0)
  })

  it('exposes Pan mode (idle) alongside Draw box and Select text', async () => {
    render(<RedactPage />)
    selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    expect(mocks.capturedViewerProps?.mode).toBe('draw')
    fireEvent.click(screen.getByRole('button', { name: 'Pan' }))
    expect(mocks.capturedViewerProps?.mode).toBe('idle')
    fireEvent.click(screen.getByRole('button', { name: /Select text/ }))
    expect(mocks.capturedViewerProps?.mode).toBe('select-text')
  })

  it('supports pointer drag-to-move and four-corner resize with one undo step per gesture', async () => {
    render(<RedactPage />)
    selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    // Initial drawn box: x0=0.1, y0=0.1, x1=0.3, y1=0.2 on a 595x842 mock page
    fireEvent.click(await screen.findByRole('button', { name: 'mock draw' }))
    const box = await screen.findByRole('group', { name: /Redaction box on page 1/ })
    expect(box).toHaveClass('touch-none', 'cursor-move')

    // Multi-event pointer drag-to-move: +59.5px (+10% X), +84.2px (+10% Y)
    fireEvent.pointerDown(box, { pointerId: 1, button: 0, pointerType: 'mouse', clientX: 100, clientY: 100 })
    fireEvent.pointerMove(box, { pointerId: 1, clientX: 129.75, clientY: 142.1 })
    fireEvent.pointerMove(box, { pointerId: 1, clientX: 159.5, clientY: 184.2 })
    fireEvent.pointerUp(box, { pointerId: 1, clientX: 159.5, clientY: 184.2 })

    expect(screen.getByLabelText('X (%)')).toHaveValue(20)
    expect(screen.getByLabelText('Y (%)')).toHaveValue(20)
    expect(screen.getByLabelText('Width (%)')).toHaveValue(20)
    expect(screen.getByLabelText('Height (%)')).toHaveValue(10)

    // Multi-event pointer corner resize on top-left (nw): -59.5px (-10% x0), -42.1px (-5% y0)
    const nwHandle = screen.getByTestId('resize-handle-nw')
    fireEvent.pointerDown(nwHandle, { pointerId: 2, button: 0, pointerType: 'touch', clientX: 200, clientY: 200 })
    fireEvent.pointerMove(nwHandle, { pointerId: 2, clientX: 170.25, clientY: 178.95 })
    fireEvent.pointerMove(nwHandle, { pointerId: 2, clientX: 140.5, clientY: 157.9 })
    fireEvent.pointerUp(nwHandle, { pointerId: 2, clientX: 140.5, clientY: 157.9 })

    expect(screen.getByLabelText('X (%)')).toHaveValue(10)
    expect(screen.getByLabelText('Y (%)')).toHaveValue(15)
    expect(screen.getByLabelText('Width (%)')).toHaveValue(30)
    expect(screen.getByLabelText('Height (%)')).toHaveValue(15)

    // Single Undo reverts the entire nw resize drag back to post-move coordinates
    fireEvent.click(screen.getByLabelText('Undo'))
    expect(screen.getByLabelText('X (%)')).toHaveValue(20)
    expect(screen.getByLabelText('Y (%)')).toHaveValue(20)
    expect(screen.getByLabelText('Width (%)')).toHaveValue(20)
    expect(screen.getByLabelText('Height (%)')).toHaveValue(10)

    // Second Undo reverts the entire move drag back to initial drawn coordinates
    fireEvent.click(screen.getByLabelText('Undo'))
    expect(screen.getByLabelText('X (%)')).toHaveValue(10)
    expect(screen.getByLabelText('Y (%)')).toHaveValue(10)
  })

  it('renders mobileQuickBar, sticky bottom bar, and MobileSettingsSheet on mobile viewports', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query.includes('1023px'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    )
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '')
      }
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open')
        this.dispatchEvent(new Event('close'))
      }
    }

    render(<RedactPage />)
    selectFile()

    const quickBar = await screen.findByTestId('redact-mobile-quick-bar')
    expect(quickBar).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Pan' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Draw' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Text' })).toBeInTheDocument()
    expect(screen.getByLabelText('Undo')).toBeDisabled()
    expect(screen.getByLabelText('Redo')).toBeDisabled()

    // Switch mode from mobileQuickBar
    fireEvent.click(screen.getByRole('button', { name: 'Pan' }))
    expect(mocks.capturedViewerProps?.mode).toBe('idle')
    expect(screen.getByRole('button', { name: 'Pan' })).toHaveAttribute('aria-pressed', 'true')

    // Sticky bottom bar shows Redaction tools and Apply Redaction
    const bottomBar = screen.getByTestId('mobile-bottom-bar')
    expect(bottomBar).toBeInTheDocument()
    const toolsBtn = screen.getByRole('button', { name: 'Redaction tools' })
    expect(screen.getByRole('button', { name: 'Apply Redaction' })).toBeDisabled()

    // Secondary panels stay out of the main DOM until Redaction tools sheet is opened
    expect(screen.queryByText('Auto-detect sensitive info')).not.toBeInTheDocument()
    fireEvent.click(toolsBtn)
    const sheet = screen.getByTestId('mobile-settings-sheet')
    expect(sheet).toHaveAttribute('open')
    expect(screen.getByText('Auto-detect sensitive info')).toBeInTheDocument()
    expect(screen.getByLabelText('Strip metadata & thumbnails')).toBeInTheDocument()
    expect(screen.getByLabelText('Clear all')).toBeInTheDocument()
  })

  it('resets undo/redo history on file replace or remove while keeping Clear all undoable', async () => {
    render(<RedactPage />)
    selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    // Add a box and verify Clear all is undoable
    fireEvent.click(await screen.findByRole('button', { name: 'mock draw' }))
    expect(screen.getByText(/1\/500 boxes/)).toBeInTheDocument()
    expect(screen.getByLabelText('Undo')).not.toBeDisabled()

    fireEvent.click(screen.getByLabelText('Clear all'))
    expect(screen.getByText(/0\/500 boxes/)).toBeInTheDocument()
    expect(screen.getByLabelText('Undo')).not.toBeDisabled()

    fireEvent.click(screen.getByLabelText('Undo'))
    expect(screen.getByText(/1\/500 boxes/)).toBeInTheDocument()

    // Replacing the file resets present, past, and future so Undo is disabled.
    // ToolShell's dirty guard confirms the replace first (unsaved boxes exist).
    const replaceInput = document.querySelector('input[type="file"]') as HTMLInputElement
    const secondFile = new File(['%PDF-1.4 second'], 'second.pdf', { type: 'application/pdf' })
    fireEvent.change(replaceInput, { target: { files: [secondFile] } })
    fireEvent.click(await screen.findByRole('button', { name: 'Discard and replace' }))

    await waitFor(() => expect(screen.getByText(/0\/500 boxes/)).toBeInTheDocument())
    expect(screen.getByLabelText('Undo')).toBeDisabled()
    expect(screen.getByLabelText('Redo')).toBeDisabled()

    // Ctrl+Z does not restore boxes from the previous file
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(screen.getByText(/0\/500 boxes/)).toBeInTheDocument()
  })

  it('exposes contextual text-commit and selected-box actions in mobileQuickBar and opens sheet to Selected box on Edit', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query.includes('1023px'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    )
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '')
      }
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open')
        this.dispatchEvent(new Event('close'))
      }
    }
    const scrollIntoViewSpy = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoViewSpy

    render(<RedactPage />)
    selectFile()

    const quickBar = await screen.findByTestId('redact-mobile-quick-bar')
    expect(within(quickBar).queryByTestId('redact-mobile-text-commit')).not.toBeInTheDocument()
    expect(within(quickBar).queryByTestId('redact-mobile-box-actions')).not.toBeInTheDocument()

    // Switch to Text mode: Redact selected text strip appears and commits text selection
    fireEvent.click(within(quickBar).getByRole('button', { name: 'Text' }))
    const textStrip = within(quickBar).getByTestId('redact-mobile-text-commit')
    const commitBtn = within(textStrip).getByRole('button', { name: /Redact selected text/ })
    fireEvent.click(commitBtn)

    // Newly created box is selected: contextual selected-box bar appears above preview
    const boxActions = within(quickBar).getByTestId('redact-mobile-box-actions')
    expect(within(boxActions).getByText('Page 1 box selected')).toBeInTheDocument()
    expect(screen.getByTestId('mobile-settings-sheet')).not.toHaveAttribute('open')

    // Tapping Edit opens MobileSettingsSheet, scrolls Selected box into view, and focuses it
    fireEvent.click(within(boxActions).getByRole('button', { name: 'Edit' }))
    const sheet = screen.getByTestId('mobile-settings-sheet')
    expect(sheet).toHaveAttribute('open')
    const selectedSection = within(sheet).getByTestId('selected-box-section')
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'start' })
    expect(selectedSection).toHaveFocus()

    // Close sheet and tap Remove in contextual bar: deletes box without opening sheet
    fireEvent.click(within(sheet).getByRole('button', { name: /Close redaction tools/i }))
    expect(sheet).not.toHaveAttribute('open')

    fireEvent.click(within(boxActions).getByRole('button', { name: 'Remove' }))
    expect(within(quickBar).queryByTestId('redact-mobile-box-actions')).not.toBeInTheDocument()
    expect(sheet).not.toHaveAttribute('open')
    expect(screen.getByRole('button', { name: /Apply Redaction/ })).toBeDisabled()
  })

  it('jumps to match page from Detected matches View button without toggling checkbox and closes mobile sheet', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query.includes('1023px'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    )
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '')
      }
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open')
        this.dispatchEvent(new Event('close'))
      }
    }

    mocks.submitJob.mockResolvedValueOnce(
      jsonResponse({
        page_count: 4,
        scanned_pages: [],
        truncated: false,
        matches: [
          {
            id: 'm_0',
            category: 'email',
            preview: 'a@example.com',
            page: 0,
            rects: [[0.1, 0.1, 0.3, 0.2]],
            bbox: [0.1, 0.1, 0.3, 0.2],
          },
          {
            id: 'm_3',
            category: 'phone',
            preview: '555-***-1234',
            page: 3,
            rects: [[0.2, 0.3, 0.5, 0.4]],
            bbox: [0.2, 0.3, 0.5, 0.4],
          },
        ],
      }),
    )

    render(<RedactPage />)
    selectFile()

    const toolsBtn = await screen.findByRole('button', { name: 'Redaction tools' })
    fireEvent.click(toolsBtn)
    const sheet = screen.getByTestId('mobile-settings-sheet')
    expect(sheet).toHaveAttribute('open')

    fireEvent.click(within(sheet).getByRole('button', { name: /Scan for sensitive info/ }))
    expect(await within(sheet).findByText('555-***-1234')).toBeInTheDocument()

    const phoneCheckbox = within(sheet).getByLabelText(/phone · page 4/i) as HTMLInputElement
    expect(phoneCheckbox.checked).toBe(true)

    // Click View on page 4 match: closes mobile sheet, scrolls to page index 3, selects active box, does NOT uncheck
    fireEvent.click(within(sheet).getByRole('button', { name: 'View phone match on page 4' }))
    expect(sheet).not.toHaveAttribute('open')
    expect(mocks.scrollToPage).toHaveBeenCalledWith(3)

    // Contextual selected-box strip reflects Page 4 box selected
    const quickBar = screen.getByTestId('redact-mobile-quick-bar')
    expect(within(quickBar).getByText('Page 4 box selected')).toBeInTheDocument()

    // Reopen sheet and verify checkbox stayed checked; uncheck it and verify View still jumps without re-checking
    fireEvent.click(toolsBtn)
    const phoneCheckboxAfter = within(sheet).getByLabelText(/phone · page 4/i) as HTMLInputElement
    expect(phoneCheckboxAfter.checked).toBe(true)

    fireEvent.click(phoneCheckboxAfter)
    expect(phoneCheckboxAfter.checked).toBe(false)

    mocks.scrollToPage.mockClear()
    fireEvent.click(within(sheet).getByRole('button', { name: 'View phone match on page 4' }))
    expect(sheet).not.toHaveAttribute('open')
    expect(mocks.scrollToPage).toHaveBeenCalledWith(3)

    fireEvent.click(toolsBtn)
    expect((within(sheet).getByLabelText(/phone · page 4/i) as HTMLInputElement).checked).toBe(false)
  })

  it('throttles redaction box drag and resize previews with rAF, commits once on pointerup, and restores on pointercancel/lostpointercapture', async () => {
    let nextRafId = 0
    const rafCallbacks = new Map<number, FrameRequestCallback>()
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      nextRafId += 1
      rafCallbacks.set(nextRafId, cb)
      return nextRafId
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      rafCallbacks.delete(id)
    })
    const flushRaf = (time: number) => {
      const entries = Array.from(rafCallbacks.entries())
      rafCallbacks.clear()
      for (const [, cb] of entries) cb(time)
    }

    try {
      render(<RedactPage />)
      selectFile()
      await screen.findByRole('button', { name: /Apply Redaction/ })

      fireEvent.click(await screen.findByRole('button', { name: 'mock draw' }))
      const box = await screen.findByRole('group', { name: /Redaction box on page 1/ })

      // Start move gesture: initial rect is x0=0.1, y0=0.1, x1=0.3, y1=0.2 (10%, 10%, 20%, 10%)
      fireEvent.pointerDown(box, { pointerId: 1, button: 0, pointerType: 'mouse', clientX: 100, clientY: 100 })
      const rendersBeforeMove = mocks.pageRenderCounts.get(0) ?? 0

      // Multiple pointermove events must NOT re-render the page or update reducer inputs
      fireEvent.pointerMove(box, { pointerId: 1, clientX: 129.75, clientY: 142.1 })
      fireEvent.pointerMove(box, { pointerId: 1, clientX: 159.5, clientY: 184.2 })
      expect(mocks.pageRenderCounts.get(0)).toBe(rendersBeforeMove)
      expect(screen.getByLabelText('X (%)')).toHaveValue(10)
      expect(screen.getByLabelText('Y (%)')).toHaveValue(10)

      // Flushing rAF applies inline DOM preview styles without triggering a React render
      expect(rafCallbacks.size).toBe(1)
      flushRaf(16)
      expect(box.style.left).toBe('20%')
      expect(box.style.top).toBe('20%')
      expect(mocks.pageRenderCounts.get(0)).toBe(rendersBeforeMove)

      // Single commit on pointerup
      fireEvent.pointerUp(box, { pointerId: 1, clientX: 159.5, clientY: 184.2 })
      expect(screen.getByLabelText('X (%)')).toHaveValue(20)
      expect(screen.getByLabelText('Y (%)')).toHaveValue(20)

      // Start a second drag and cancel via pointercancel -> restores styles and adds no undo entry
      fireEvent.pointerDown(box, { pointerId: 2, button: 0, pointerType: 'mouse', clientX: 100, clientY: 100 })
      fireEvent.pointerMove(box, { pointerId: 2, clientX: 219, clientY: 268.4 })
      flushRaf(32)
      expect(box.style.left).toBe('40%')
      fireEvent.pointerMove(box, { pointerId: 2, clientX: 225, clientY: 270 })
      fireEvent.pointerCancel(box, { pointerId: 2 })
      expect(cancelRafSpy).toHaveBeenCalled()
      expect(box.style.left).toBe('20%')
      expect(screen.getByLabelText('X (%)')).toHaveValue(20)

      // Start a resize drag and abort via lostpointercapture -> restores styles cleanly
      const seHandle = screen.getByTestId('resize-handle-se')
      fireEvent.pointerDown(seHandle, { pointerId: 3, button: 0, pointerType: 'mouse', clientX: 200, clientY: 200 })
      fireEvent.pointerMove(seHandle, { pointerId: 3, clientX: 259.5, clientY: 284.2 })
      flushRaf(48)
      expect(box.style.width).toBe('30%')
      fireEvent.lostPointerCapture(seHandle, { pointerId: 3 })
      expect(box.style.width).toBe('20%')
      expect(screen.getByLabelText('Width (%)')).toHaveValue(20)

      // Single Undo reverts the committed move back to (10%, 10%)
      fireEvent.click(screen.getByLabelText('Undo'))
      expect(screen.getByLabelText('X (%)')).toHaveValue(10)
      expect(screen.getByLabelText('Y (%)')).toHaveValue(10)
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })

  it('inserts manual redaction boxes on the active visible page, scrolls into view, and disables Clear all when empty', async () => {
    render(<RedactPage />)
    selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    // Clear all is disabled when zero boxes exist
    const clearAllBtn = screen.getByLabelText('Clear all')
    expect(clearAllBtn).toBeDisabled()
    expect(clearAllBtn).toHaveClass('disabled:opacity-40')

    // Load a 3-page PDF and report page index 2 (Page 3) as active visible page
    fireEvent.click(screen.getByRole('button', { name: 'mock load 3 pages' }))
    mocks.capturedViewerProps?.onActivePageChange?.(2)

    mocks.scrollToPage.mockClear()
    fireEvent.click(screen.getByRole('button', { name: /Add redaction box/ }))

    // Inserted onto Page 3 (index 2) and scrolled into view
    expect(screen.getByRole('group', { name: /Redaction box on page 3/ })).toBeInTheDocument()
    expect(mocks.scrollToPage).toHaveBeenCalledWith(2)

    // Clear all is now enabled; clicking it removes all boxes and re-disables Clear all
    expect(clearAllBtn).toBeEnabled()
    fireEvent.click(clearAllBtn)
    expect(clearAllBtn).toBeDisabled()
  })

  it('defers scrolling for manual redaction box insertion until mobile settings sheet closes', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query.includes('1023px'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    )
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '')
      }
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open')
        this.dispatchEvent(new Event('close'))
      }
    }

    render(<RedactPage />)
    selectFile()
    await screen.findByRole('button', { name: 'Redaction tools' })

    fireEvent.click(screen.getByRole('button', { name: 'mock load 3 pages' }))
    mocks.capturedViewerProps?.onActivePageChange?.(1)

    fireEvent.click(screen.getByRole('button', { name: 'Redaction tools' }))
    const sheet = screen.getByTestId('mobile-settings-sheet')
    expect(sheet).toHaveAttribute('open')

    mocks.scrollToPage.mockClear()
    fireEvent.click(within(sheet).getByRole('button', { name: /Add redaction box/ }))
    // Scroll is deferred while sheet is open
    expect(mocks.scrollToPage).not.toHaveBeenCalled()

    // Closing sheet flushes pendingJumpPageRef -> scrolls to page index 1
    fireEvent.keyDown(sheet, { key: 'Escape' })
    expect(sheet).not.toHaveAttribute('open')
    expect(mocks.scrollToPage).toHaveBeenCalledWith(1)
  })
})
