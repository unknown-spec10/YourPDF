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
    onDrawBox,
    onTextSelection,
    renderOverlay,
  }: {
    onDrawBox?: (page: number, rect: { x0: number; y0: number; x1: number; y1: number }) => void
    onTextSelection?: (page: number, rects: { x0: number; y0: number; x1: number; y1: number }[]) => void
    renderOverlay?: (pageIndex: number, width: number, height: number) => React.ReactNode
  }) => (
    <div>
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
      {renderOverlay?.(0, 600, 800)}
    </div>
  ),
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
})
