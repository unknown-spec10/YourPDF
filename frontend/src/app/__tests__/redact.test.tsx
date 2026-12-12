import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
  takeFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/redact',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  takeFile: mocks.takeFile,
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('@/components/pdf/PdfCanvasViewer', () => ({
  default: ({
    renderOverlay,
    onDrawBox,
    onTextSelection,
    onDocumentLoaded,
    registerCommitTextSelection,
  }: {
    renderOverlay?: (pageIndex: number, width: number, height: number) => React.ReactNode
    onDrawBox?: (page: number, rect: { x0: number; y0: number; x1: number; y1: number }) => void
    onTextSelection?: (page: number, rects: { x0: number; y0: number; x1: number; y1: number }[]) => void
    onDocumentLoaded?: (pageCount: number) => void
    registerCommitTextSelection?: (commit: (() => boolean) | null) => void
  }) => {
    registerCommitTextSelection?.(() => {
      onTextSelection?.(0, [{ x0: 0.2, y0: 0.2, x1: 0.4, y1: 0.3 }])
      return true
    })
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
        <div>{renderOverlay?.(0, 595, 842)}</div>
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
    mocks.takeFile.mockResolvedValue(null)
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

  it('detects PII, exposes masked matches, and hands scanned pages to OCR', async () => {
    render(<RedactPage />)
    const file = selectFile()
    await screen.findByRole('button', { name: /Apply Redaction/ })

    fireEvent.click(screen.getByRole('button', { name: /Scan for sensitive info/ }))
    expect(await screen.findByText('j***@example.com')).toBeInTheDocument()
    expect(screen.getByText(/1\/500 boxes/)).toBeInTheDocument()
    expect(screen.getByText(/Pages 2 are scanned/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Run OCR first/ }))
    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledWith('/ocr', file))
    expect(mocks.push).toHaveBeenCalledWith('/ocr')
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
    expect(removeButton).toHaveClass('h-6', 'w-6', 'min-h-6', 'min-w-6', '-right-3', '-top-3')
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
})
