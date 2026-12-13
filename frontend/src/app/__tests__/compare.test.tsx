import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  pdfPageCanvasRenders: 0,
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
  }) => {
    mocks.pdfPageCanvasRenders += 1
    return (
      <div data-testid={`page-${pageIndex}`}>
        page {pageIndex + 1}
        {renderOverlay?.(pageIndex, 595, 842)}
      </div>
    )
  },
}))

vi.mock('@/components/compare/PdfBeforeAfter', () => ({
  default: ({
    pageA,
    pageB,
    beforeDescription,
    afterDescription,
  }: {
    pageA?: number | null
    pageB?: number | null
    beforeDescription?: string
    afterDescription?: string
  }) => (
    <div
      data-testid="pdf-slider"
      data-before-description={beforeDescription ?? ''}
      data-after-description={afterDescription ?? ''}
    >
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
    expect(endpoint).toBe('/api/v1/compare/text')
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

  it('renders non-color diff overlay classes, summary legend swatches, and per-pair ARIA summaries', async () => {
    const { container } = render(<ComparePage />)

    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))

    expect(await screen.findAllByTestId('page-1')).toHaveLength(2)

    // Summary bar includes decorative solid added and dashed removed pattern swatches.
    const addedSummary = screen.getByText('+2 added')
    const removedSummary = screen.getByText('-1 removed')
    expect(addedSummary.querySelector('.diff-overlay-added[aria-hidden="true"]')).toBeTruthy()
    expect(removedSummary.querySelector('.diff-overlay-removed[aria-hidden="true"]')).toBeTruthy()

    // Per-pair status headers expose status, page labels, and diff counts as
    // readable text. Pair rows are plain divs (no per-pair landmark): a named
    // <section> per pair would flood landmark navigation on long documents.
    const changedPair = container.querySelector('[data-pair-index="1"]')
    expect(changedPair).toBeTruthy()
    expect(changedPair!.tagName).toBe('BUTTON')
    expect(changedPair).toHaveTextContent('Changed')
    expect(changedPair).toHaveTextContent('Page 2 vs Page 2')
    expect(changedPair).toHaveTextContent('1 removed')
    expect(changedPair).toHaveTextContent('1 added')

    const insertedPair = container.querySelector('[data-pair-index="2"]')
    expect(insertedPair).toHaveTextContent('Page added in Modified PDF')

    // Page canvas overlays carry non-color pattern classes and are hidden from assistive tech.
    const removedOverlays = container.querySelectorAll(
      '[data-testid="page-1"] .diff-overlay-removed[aria-hidden="true"]',
    )
    const addedOverlays = container.querySelectorAll(
      '[data-testid="page-1"] .diff-overlay-added[aria-hidden="true"]',
    )
    expect(removedOverlays).toHaveLength(1)
    expect(addedOverlays).toHaveLength(1)
  })

  it('includes changed percentage, status, and text diff counts in Visual Diff alt text and caption', async () => {
    render(<ComparePage />)

    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')

    // Move to the changed pair (index 1: page 2 vs page 2) then switch to Visual Diff.
    fireEvent.click(screen.getByRole('button', { name: 'Next change' }))
    fireEvent.click(screen.getByRole('button', { name: /Visual Diff/ }))

    const img = await screen.findByRole('img', {
      name: /Visual diff of page 2 and page 2: 4\.12% changed, changed, 1 removed, 1 added\./i,
    })
    expect(img).toBeInTheDocument()
    expect(
      screen.getByText(
        /Changed — 4\.12% of pixels changed \(1 removed, 1 added\)\. Changed regions are outlined in dark charcoal\./i,
      ),
    ).toBeInTheDocument()
  })

  it('notes unavailable text counts in Visual Diff when highlights are truncated', async () => {
    mocks.submitJob.mockImplementation((endpoint: string) => {
      if (endpoint.includes('/compare/visual')) {
        return Promise.resolve(imageResponse('7.50'))
      }
      return Promise.resolve(
        jsonResponse({
          ...textBody,
          truncated: true,
          pairs: [
            {
              page_a: 0,
              page_b: 0,
              status: 'changed',
              diffs_a: [],
              diffs_b: [],
            },
          ],
        }),
      )
    })

    render(<ComparePage />)
    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')

    expect(screen.getByText('Text diff counts unavailable (truncated)')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Visual Diff/ }))
    expect(
      await screen.findByRole('img', {
        name: /7\.50% changed.*text diff counts unavailable because highlights were truncated/i,
      }),
    ).toBeInTheDocument()
  })

  it('passes per-side change summaries to the Slider component', async () => {
    render(<ComparePage />)

    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')

    fireEvent.click(screen.getByRole('button', { name: 'Next change' }))
    fireEvent.click(screen.getByRole('button', { name: /Slider/ }))

    const slider = screen.getByTestId('pdf-slider')
    expect(slider).toHaveAttribute('data-before-description', 'Changed, 1 removed')
    expect(slider).toHaveAttribute('data-after-description', 'Changed, 1 added')
  })

  it('renders text diff rows as accessible toggle buttons inside a focusable scroll region', async () => {
    render(<ComparePage />)

    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')

    const scroller = screen.getByRole('region', { name: 'Side-by-side text diff pages' })
    expect(scroller).toHaveAttribute('tabindex', '0')

    const firstRow = screen.getByRole('button', {
      name: 'Page pair 1: Original page 1 and Modified page 1',
    })
    const secondRow = screen.getByRole('button', {
      name: 'Page pair 2: Original page 2 and Modified page 2',
    })
    const thirdRow = screen.getByRole('button', {
      name: 'Page pair 3: Modified page 3 only',
    })

    expect(firstRow).toHaveAttribute('aria-pressed', 'true')
    expect(secondRow).toHaveAttribute('aria-pressed', 'false')
    expect(thirdRow).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(secondRow)
    expect(firstRow).toHaveAttribute('aria-pressed', 'false')
    expect(secondRow).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('2 / 3')).toBeInTheDocument()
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

  it('uses flex min-h-0 scrollports instead of fixed viewport max-h caps across modes', async () => {
    const { container } = render(<ComparePage />)

    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))

    await screen.findByText('+2 added')
    await screen.findAllByTestId('page-0')

    // Text Diff mode: scroller fills remaining flex height without fixed max-h-[68vh]
    expect(container.querySelector('.max-h-\\[68vh\\]')).toBeNull()
    const textScroller = container.querySelector('.min-h-0.flex-1.overflow-y-auto')
    expect(textScroller).not.toBeNull()

    // Visual Diff mode: image pane fills remaining flex height without fixed max-h-[66vh]
    fireEvent.click(screen.getByRole('button', { name: /Visual Diff/ }))
    await screen.findByText('4.12% changed')
    expect(container.querySelector('.max-h-\\[66vh\\]')).toBeNull()
    const visualScroller = container.querySelector('.min-h-0.flex-1.overflow-auto')
    expect(visualScroller).not.toBeNull()

    // Slider mode: wrapper owns min-h-0 flex-1 overflow-y-auto
    fireEvent.click(screen.getByRole('button', { name: /Slider/ }))
    const slider = await screen.findByTestId('pdf-slider')
    expect(slider.parentElement).toHaveClass('min-h-0', 'flex-1', 'overflow-y-auto')
  })

  it('swaps Original and Modified files and preserves upload size validation', async () => {
    render(<ComparePage />)

    const swapButton = screen.getByRole('button', { name: 'Swap files' })
    expect(swapButton).toBeDisabled()

    const fileOne = new File(['%PDF-1.4'], 'v1.pdf', { type: 'application/pdf' })
    Object.defineProperty(fileOne, 'size', { value: 1024 })
    const fileTwo = new File(['%PDF-1.4'], 'v2.pdf', { type: 'application/pdf' })
    Object.defineProperty(fileTwo, 'size', { value: 2048 })

    selectFileAt(0, fileOne)
    await waitFor(() => expect(swapButton).toBeEnabled())
    selectFileAt(1, fileTwo)
    await screen.findByText('v2.pdf')

    fireEvent.click(swapButton)

    // After swapping, submitting sends v2.pdf as file_a and v1.pdf as file_b.
    fireEvent.click(screen.getByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')

    const [, form] = mocks.submitJob.mock.calls[0]
    expect(((form as FormData).get('file_a') as File).name).toBe('v2.pdf')
    expect(((form as FormData).get('file_b') as File).name).toBe('v1.pdf')
  })

  it('filters searchable changes and jumps to the exact highlight box on click', async () => {
    const richBody = {
      ...textBody,
      pairs: [
        { page_a: 0, page_b: 0, status: 'same', diffs_a: [], diffs_b: [], changes: [] },
        {
          page_a: 1,
          page_b: 1,
          status: 'changed',
          diffs_a: [[0.1, 0.1, 0.2, 0.2]],
          diffs_b: [
            [0.1, 0.1, 0.25, 0.2],
            [0.1, 0.3, 0.3, 0.35],
          ],
          changes: [
            { kind: 'removed', text: 'Net 30 days', page_a: 1, page_b: 1, rect_index: 0 },
            { kind: 'added', text: 'Net 45 days payment term', page_a: 1, page_b: 1, rect_index: 0 },
            { kind: 'added', text: 'five (5) years', page_a: 1, page_b: 1, rect_index: 1 },
          ],
        },
        { page_a: null, page_b: 2, status: 'inserted', diffs_a: [], diffs_b: [], changes: [] },
      ],
    }
    mocks.submitJob.mockImplementation((endpoint: string) => {
      if (endpoint.includes('/compare/visual')) return Promise.resolve(imageResponse())
      return Promise.resolve(jsonResponse(richBody))
    })

    const { container } = render(<ComparePage />)
    selectFileAt(0, new File(['%PDF-1.4'], 'contract_v1.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'contract_v2.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))

    await screen.findByText('+2 added')
    expect(screen.getByText('3 total')).toBeInTheDocument()
    expect(screen.getByText('Net 30 days')).toBeInTheDocument()
    expect(screen.getByText('Net 45 days payment term')).toBeInTheDocument()

    // Filter by Deletions
    fireEvent.click(screen.getByRole('button', { name: 'Deletions 1' }))
    expect(screen.getByText('Net 30 days')).toBeInTheDocument()
    expect(screen.queryByText('Net 45 days payment term')).not.toBeInTheDocument()

    // Filter by Additions + search query
    fireEvent.click(screen.getByRole('button', { name: 'Additions 2' }))
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search changes' }), {
      target: { value: 'five' },
    })
    expect(screen.getByText('five (5) years')).toBeInTheDocument()
    expect(screen.queryByText('Net 45 days payment term')).not.toBeInTheDocument()

    // Switch to Slider, then click the change item to jump back to Text Diff & highlight exact rect
    fireEvent.click(screen.getByRole('button', { name: /Slider/ }))
    expect(screen.getByTestId('pdf-slider')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /five \(5\) years/ }))

    expect(screen.getByRole('button', { name: /Text Diff/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('2 / 3')).toBeInTheDocument()

    const activeDiff = container.querySelector('[data-active-diff="true"]')
    expect(activeDiff).toBeTruthy()
    expect(activeDiff).toHaveClass('diff-overlay-added', 'diff-overlay-active')

    // Collapse and re-open panel
    fireEvent.click(screen.getByRole('button', { name: 'Hide changes panel' }))
    expect(screen.queryByRole('complementary', { name: 'Changes panel' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Changes \(3\)/ }))
    expect(screen.getByRole('complementary', { name: 'Changes panel' })).toBeInTheDocument()
  })

  it('downloads Visual Diff PNG and exports Markdown and JSON summaries', async () => {
    const richBody = {
      ...textBody,
      pairs: [
        { page_a: 0, page_b: 0, status: 'same', diffs_a: [], diffs_b: [], changes: [] },
        {
          page_a: 1,
          page_b: 1,
          status: 'changed',
          diffs_a: [[0.1, 0.1, 0.2, 0.2]],
          diffs_b: [[0.1, 0.1, 0.25, 0.2]],
          changes: [
            { kind: 'removed', text: 'Net 30 days', page_a: 1, page_b: 1, rect_index: 0 },
            { kind: 'added', text: 'Net 45 days', page_a: 1, page_b: 1, rect_index: 0 },
          ],
        },
        { page_a: null, page_b: 2, status: 'inserted', diffs_a: [], diffs_b: [], changes: [] },
      ],
    }
    mocks.submitJob.mockImplementation((endpoint: string) => {
      if (endpoint.includes('/compare/visual')) return Promise.resolve(imageResponse())
      return Promise.resolve(jsonResponse(richBody))
    })

    const downloads: { href: string; download: string }[] = []
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloads.push({ href: this.href, download: this.download })
      })

    const capturedBlobs: Blob[] = []
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      if (blob instanceof Blob) capturedBlobs.push(blob)
      return `blob:mock-${capturedBlobs.length}`
    })

    try {
      render(<ComparePage />)
      selectFileAt(0, new File(['%PDF-1.4'], 'contract_v1.pdf', { type: 'application/pdf' }))
      selectFileAt(1, new File(['%PDF-1.4'], 'contract_v2.pdf', { type: 'application/pdf' }))
      fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
      await screen.findByText('+2 added')

      // Export Markdown
      fireEvent.click(screen.getByRole('button', { name: /Export summary/ }))
      fireEvent.click(screen.getByRole('menuitem', { name: /Markdown/ }))
      expect(downloads[0].download).toBe('compare_summary_contract_v1.md')
      const mdText = await capturedBlobs[0].text()
      expect(mdText).toContain('contract_v1.pdf')
      expect(mdText).toContain('Net 45 days')

      // Export JSON
      fireEvent.click(screen.getByRole('button', { name: /Export summary/ }))
      fireEvent.click(screen.getByRole('menuitem', { name: /JSON/ }))
      expect(downloads[1].download).toBe('compare_summary_contract_v1.json')
      const jsonParsed = JSON.parse(await capturedBlobs[1].text())
      expect(jsonParsed.original_file).toBe('contract_v1.pdf')
      expect(jsonParsed.pairs[1].changes).toHaveLength(2)

      // Download PNG in Visual Diff
      fireEvent.click(screen.getByRole('button', { name: /Visual Diff/ }))
      const downloadPng = await screen.findByRole('button', { name: /Download PNG/ })
      fireEvent.click(downloadPng)
      expect(downloads[2].download).toBe('compared_p1p1_contract_v1.png')
    } finally {
      clickSpy.mockRestore()
    }
  })

  it('triggers zero PdfPageCanvas re-renders when typing in Search changes... or filtering', async () => {
    const richBody = {
      ...textBody,
      pairs: [
        { page_a: 0, page_b: 0, status: 'same', diffs_a: [], diffs_b: [], changes: [] },
        {
          page_a: 1,
          page_b: 1,
          status: 'changed',
          diffs_a: [[0.1, 0.1, 0.2, 0.2]],
          diffs_b: [
            [0.1, 0.1, 0.25, 0.2],
            [0.1, 0.3, 0.3, 0.35],
          ],
          changes: [
            { kind: 'removed', text: 'Net 30 days', page_a: 1, page_b: 1, rect_index: 0 },
            { kind: 'added', text: 'Net 45 days payment term', page_a: 1, page_b: 1, rect_index: 0 },
            { kind: 'added', text: 'five (5) years', page_a: 1, page_b: 1, rect_index: 1 },
          ],
        },
        { page_a: null, page_b: 2, status: 'inserted', diffs_a: [], diffs_b: [], changes: [] },
      ],
    }
    mocks.submitJob.mockImplementation((endpoint: string) => {
      if (endpoint.includes('/compare/visual')) return Promise.resolve(imageResponse())
      return Promise.resolve(jsonResponse(richBody))
    })

    render(<ComparePage />)
    selectFileAt(0, new File(['%PDF-1.4'], 'contract_v1.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'contract_v2.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))

    await screen.findAllByTestId('page-1')
    const searchInput = screen.getByRole('searchbox', { name: 'Search changes' })

    mocks.pdfPageCanvasRenders = 0
    for (const query of ['f', 'fi', 'fiv', 'five']) {
      fireEvent.change(searchInput, { target: { value: query } })
    }
    fireEvent.click(screen.getByRole('button', { name: 'Additions 2' }))
    fireEvent.click(screen.getByRole('button', { name: 'All 3' }))

    expect(mocks.pdfPageCanvasRenders).toBe(0)
    expect(screen.getByText('five (5) years')).toBeInTheDocument()
    expect(screen.queryByText('Net 30 days')).not.toBeInTheDocument()
  })
})
