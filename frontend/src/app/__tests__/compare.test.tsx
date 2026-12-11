import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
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

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: () => ({ doc: {}, pageCount: 3, error: null, loading: false }),
}))

vi.mock('@/components/pdf/PdfCanvasViewer', () => ({
  PdfPageCanvas: ({
    pageIndex,
    renderOverlay,
  }: {
    pageIndex: number
    renderOverlay?: (pageIndex: number, width: number, height: number) => React.ReactNode
  }) => (
    <div data-testid={`page-${pageIndex}`}>
      page {pageIndex + 1}
      {renderOverlay?.(pageIndex, 595, 842)}
    </div>
  ),
}))

vi.mock('@/components/compare/PdfBeforeAfter', () => ({
  default: ({ pageA, pageB }: { pageA?: number | null; pageB?: number | null }) => (
    <div data-testid="pdf-slider">
      slider {pageA ?? 'none'} {pageB ?? 'none'}
    </div>
  ),
}))

import ComparePage from '../compare/page'

function jsonResponse(data: unknown, headers: Record<string, string> = {}) {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower in headers) return headers[lower]
        return lower === 'content-type' ? 'application/json' : null
      },
    },
    json: async () => data,
    blob: async () => new Blob(),
  }
}

function imageResponse(percent = '4.12') {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return 'image/png'
        if (lower === 'x-changed-percent') return percent
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['png'], { type: 'image/png' }),
  }
}

const textBody = {
  recommended_mode: 'text',
  page_count_a: 3,
  page_count_b: 3,
  total_pairs: 3,
  page_offset: 0,
  page_limit: 50,
  has_more: false,
  timed_out: false,
  truncated: false,
  summary: { added: 2, removed: 1, inserted_pages: 1, deleted_pages: 0 },
  pairs: [
    { page_a: 0, page_b: 0, status: 'same', diffs_a: [], diffs_b: [] },
    {
      page_a: 1,
      page_b: 1,
      status: 'changed',
      diffs_a: [[0.1, 0.1, 0.2, 0.2]],
      diffs_b: [[0.1, 0.1, 0.25, 0.2]],
    },
    { page_a: null, page_b: 2, status: 'inserted', diffs_a: [], diffs_b: [] },
  ],
}

function selectFileAt(index: number, file: File) {
  const inputs = Array.from(
    document.querySelectorAll<HTMLInputElement>('input[type="file"]'),
  )
  fireEvent.change(inputs[index], { target: { files: [file] } })
}

describe('Compare page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.takeFile.mockResolvedValue(null)
    mocks.submitJob.mockImplementation((endpoint: string) => {
      if (endpoint.includes('/compare/visual')) {
        return Promise.resolve(imageResponse())
      }
      return Promise.resolve(jsonResponse(textBody))
    })
    URL.createObjectURL = vi.fn(() => 'blob:diff')
    URL.revokeObjectURL = vi.fn()
  })

  it('uploads two PDFs, sends the page window, and navigates changes', async () => {
    render(<ComparePage />)

    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))

    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))

    expect(await screen.findByText('+2 added')).toBeInTheDocument()
    // The canvas viewer is a `next/dynamic` boundary, so both columns mount a tick later.
    expect(await screen.findAllByTestId('page-0')).toHaveLength(2)
    expect(screen.getByText('-1 removed')).toBeInTheDocument()
    expect(screen.getByText(/1 inserted page/)).toBeInTheDocument()

    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/compare/text')
    expect((form as FormData).get('file_a')).toBeInstanceOf(File)
    expect((form as FormData).get('file_b')).toBeInstanceOf(File)
    expect((form as FormData).get('page_offset')).toBe('0')
    expect((form as FormData).get('page_limit')).toBe('50')

    expect(screen.getByText('1 / 3')).toBeInTheDocument()
    expect(screen.getByText(/Page exists only in the Modified PDF/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Next change' }))
    expect(screen.getByText('2 / 3')).toBeInTheDocument()
  })

  it('switches to a lazy visual diff and shows the changed percentage', async () => {
    render(<ComparePage />)

    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')

    fireEvent.click(screen.getByRole('button', { name: /Visual Diff/ }))

    expect(await screen.findByText('4.12% changed')).toBeInTheDocument()
    const visualCall = mocks.submitJob.mock.calls.find((call) =>
      String(call[0]).includes('/compare/visual'),
    )
    expect(visualCall).toBeTruthy()
    const form = visualCall?.[1] as FormData
    expect(form.get('page_a')).toBe('0')
    expect(form.get('page_b')).toBe('0')
    expect(screen.getByRole('img', { name: /Visual diff of page 1 and page 1/ })).toBeInTheDocument()
  })

  it('auto-switches to Visual Diff for a scanned document', async () => {
    mocks.submitJob.mockImplementation((endpoint: string) => {
      if (endpoint.includes('/compare/visual')) {
        return Promise.resolve(imageResponse('12.34'))
      }
      return Promise.resolve(
        jsonResponse({
          ...textBody,
          recommended_mode: 'visual',
          summary: { ...textBody.summary, inserted_pages: 0 },
          pairs: [textBody.pairs[1]],
        }),
      )
    })

    render(<ComparePage />)
    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))

    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))

    expect(
      await screen.findByText(/Scanned PDF detected — switched to Visual Diff/),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Visual Diff/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await waitFor(() => expect(screen.getByText('12.34% changed')).toBeInTheDocument())
  })

  it('offers a client-side slider aligned to the active page pair', async () => {
    render(<ComparePage />)

    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')

    fireEvent.click(screen.getByRole('button', { name: /Slider/ }))
    expect(screen.getByTestId('pdf-slider')).toHaveTextContent('slider 0 0')

    fireEvent.click(screen.getByRole('button', { name: 'Next change' }))
    expect(screen.getByTestId('pdf-slider')).toHaveTextContent('slider 1 1')

    expect(
      mocks.submitJob.mock.calls.some((call) => String(call[0]).includes('/compare/visual')),
    ).toBe(false)
  })

  it('exposes distinct accessible Replace buttons for each document slot', async () => {
    render(<ComparePage />)

    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))

    const replaceOriginal = await screen.findByRole('button', { name: 'Replace Original PDF' })
    const replaceModified = screen.getByRole('button', { name: 'Replace Modified PDF' })

    expect(replaceOriginal).toHaveAttribute('type', 'button')
    expect(replaceModified).toHaveAttribute('type', 'button')
  })

  it('uses ToolPageLayout with idle max-w-3xl and activates workspace when result loads', async () => {
    const { container } = render(<ComparePage />)

    expect(container.querySelector('[data-active-workspace="true"]')).toBeNull()
    expect(container.firstElementChild).toHaveClass('max-w-3xl')

    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))

    await screen.findByText('+2 added')
    expect(container.querySelector('[data-active-workspace="true"]')).not.toBeNull()
  })

  it('renders over-budget, request error, scanned-PDF, and job notice banners with role="alert"', async () => {
    render(<ComparePage />)

    // 1. overBudget banner
    const huge = new File(['x'], 'huge.pdf', { type: 'application/pdf' })
    Object.defineProperty(huge, 'size', { value: 20 * 1024 * 1024 })
    const huge2 = new File(['x'], 'huge2.pdf', { type: 'application/pdf' })
    Object.defineProperty(huge2, 'size', { value: 20 * 1024 * 1024 })
    selectFileAt(0, huge)
    selectFileAt(1, huge2)

    const budgetAlert = await screen.findByRole('alert')
    expect(budgetAlert).toHaveTextContent(/over the \d+ MB limit/)
    expect(budgetAlert.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')

    // 2. request error banner
    mocks.submitJob.mockRejectedValueOnce(new Error('network'))
    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))

    const errorAlert = await screen.findByRole('alert')
    expect(errorAlert).toHaveTextContent(/Could not reach the server/)
    expect(errorAlert.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')

    // 3 & 4. recommendedVisual + jobNotice banners
    mocks.submitJob.mockImplementation((endpoint: string) => {
      if (endpoint.includes('/compare/visual')) {
        return Promise.resolve(imageResponse('5.00'))
      }
      return Promise.resolve(
        jsonResponse({
          ...textBody,
          recommended_mode: 'visual',
          truncated: true,
          summary: { ...textBody.summary, inserted_pages: 0 },
          pairs: [textBody.pairs[1]],
        }),
      )
    })

    fireEvent.click(screen.getByRole('button', { name: /Compare PDFs/ }))

    await waitFor(() => {
      const alerts = screen.getAllByRole('alert')
      expect(alerts).toHaveLength(2)
      expect(alerts[0]).toHaveTextContent(/Scanned PDF detected — switched to Visual Diff/)
      expect(alerts[1]).toHaveTextContent(/Some change highlights were omitted/)
      for (const alert of alerts) {
        expect(alert.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
      }
    })
  })

  it('renders patterned removed vs solid added overlays and matching summary swatches', async () => {
    const { container } = render(<ComparePage />)

    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))

    await screen.findByText('+2 added')
    await screen.findAllByTestId('page-1')

    const addedSwatch = container.querySelector('.diff-added-swatch')
    const removedSwatch = container.querySelector('.diff-removed-swatch')
    expect(addedSwatch).toHaveAttribute('aria-hidden', 'true')
    expect(addedSwatch).toHaveClass('border-solid', 'border-added-border', 'bg-added')
    expect(removedSwatch).toHaveAttribute('aria-hidden', 'true')
    expect(removedSwatch).toHaveClass('border-dashed', 'border-removed-border', 'bg-removed')

    const removedOverlay = container.querySelector('[data-diff-kind="removed"]')
    const addedOverlay = container.querySelector('[data-diff-kind="added"]')
    expect(removedOverlay).toHaveClass(
      'diff-removed-overlay',
      'pointer-events-none',
      'border-dashed',
      'border-removed-border',
      'bg-removed',
    )
    expect(addedOverlay).toHaveClass(
      'diff-added-overlay',
      'pointer-events-none',
      'border-solid',
      'border-added-border',
      'bg-added',
    )
  })
})
