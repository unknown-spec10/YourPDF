import { act, fireEvent, render, screen, waitFor , within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  takeFiles: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  usePdfDocument: vi.fn(),
  pdfPageCanvasRenders: 0,
  pdfPageCanvasRenderLog: [] as Array<{ pageIndex: number; kind?: string }>,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/compare',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: mocks.takeFiles,
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: (source: unknown, onLoaded?: unknown, reloadKey?: number) =>
    mocks.usePdfDocument(source, onLoaded, reloadKey),
}))

vi.mock('@/components/pdf/PdfCanvasViewer', async () => {
  const { memo } = await import('react')
  return {
    PdfPageCanvas: memo(function MockPdfPageCanvas({
      pageIndex,
      overlayData,
      renderPageOverlay,
      renderOverlay,
    }: {
      doc?: unknown
      pageIndex: number
      scale?: number
      mode?: string
      overlayData?: unknown
      renderPageOverlay?: (
        pageIndex: number,
        width: number,
        height: number,
        data: unknown,
      ) => React.ReactNode
      renderOverlay?: (pageIndex: number, width: number, height: number) => React.ReactNode
    }) {
      mocks.pdfPageCanvasRenders += 1
      const kind =
        overlayData && typeof overlayData === 'object' && 'kind' in overlayData
          ? String((overlayData as { kind?: unknown }).kind)
          : undefined
      mocks.pdfPageCanvasRenderLog.push({ pageIndex, kind })
      return (
        <div data-testid={`page-${pageIndex}`}>
          page {pageIndex + 1}
          {renderPageOverlay
            ? renderPageOverlay(pageIndex, 595, 842, overlayData)
            : renderOverlay?.(pageIndex, 595, 842)}
        </div>
      )
    }),
  }
})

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

/** jsdom has no matchMedia; the shared tri-state hook resolves missing matchMedia to
 * mobile, so desktop-sidebar tests stub a desktop viewport explicitly. */
function stubDesktopViewport() {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  )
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
    mocks.pdfPageCanvasRenders = 0
    mocks.pdfPageCanvasRenderLog = []
    mocks.usePdfDocument.mockReturnValue({ doc: {}, pageCount: 3, error: null, loading: false })
    mocks.takeFiles.mockResolvedValue([])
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

    expect(screen.getByText('Page 1 / 3')).toBeInTheDocument()
    expect(screen.getByText(/Page exists only in the Modified PDF/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Next change' }))
    expect(screen.getByText('Page 2 / 3')).toBeInTheDocument()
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

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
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

    // Per-pair cards are semantic <article> containers whose header PreviewTriggerButton
    // exposes status, page labels, and diff counts without wrapping the canvas grid.
    const changedPair = container.querySelector('[data-pair-index="1"]')
    expect(changedPair).toBeTruthy()
    expect(changedPair!.tagName).toBe('ARTICLE')
    expect(changedPair).toHaveTextContent('Changed')
    expect(changedPair).toHaveTextContent('Page 2 vs Page 2')
    expect(changedPair).toHaveTextContent('1 removed')
    expect(changedPair).toHaveTextContent('1 added')

    const headerTrigger = changedPair!.querySelector('button[aria-pressed]')
    expect(headerTrigger).toBeTruthy()
    expect(headerTrigger!.querySelector('[data-testid="page-1"]')).toBeNull()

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
    expect(screen.getByText('Page 2 / 3')).toBeInTheDocument()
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
    fireEvent.click(await screen.findByRole('button', { name: 'Replace file' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Replace file' }))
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
    stubDesktopViewport()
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
    expect(screen.getByText('Page 2 / 3')).toBeInTheDocument()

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

  it('renders 5 unvisited Visual Diff pages locally with zero /compare/visual requests and caches revisits', async () => {
    const fivePageBody = {
      ...textBody,
      page_count_a: 5,
      page_count_b: 5,
      total_pairs: 5,
      pairs: Array.from({ length: 5 }, (_, idx) => ({
        page_a: idx,
        page_b: idx,
        status: 'changed',
        diffs_a: [[0.1, 0.1, 0.2, 0.2]],
        diffs_b: [[0.1, 0.1, 0.2, 0.2]],
      })),
    }
    mocks.submitJob.mockImplementation((endpoint: string) => {
      if (endpoint.includes('/compare/visual')) {
        return Promise.resolve(imageResponse('99.99'))
      }
      return Promise.resolve(jsonResponse(fivePageBody))
    })

    const getPageA = vi.fn(async (pageNumber: number) => ({
      pageNumber,
      getViewport: () => ({ width: 4, height: 4 }),
      render: vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() })),
    }))
    const getPageB = vi.fn(async (pageNumber: number) => ({
      pageNumber,
      getViewport: () => ({ width: 4, height: 4 }),
      render: vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() })),
    }))

    const docA = { numPages: 5, getPage: getPageA }
    const docB = { numPages: 5, getPage: getPageB }
    const fileA = new File(['%PDF-1.4'], 'scan_a.pdf', { type: 'application/pdf' })
    const fileB = new File(['%PDF-1.4'], 'scan_b.pdf', { type: 'application/pdf' })
    mocks.usePdfDocument.mockImplementation((source: unknown) => {
      if (source === fileA) return { doc: docA, pageCount: 5, error: null, loading: false }
      if (source === fileB) return { doc: docB, pageCount: 5, error: null, loading: false }
      return { doc: null, pageCount: 0, error: null, loading: false }
    })

    let canvasCallCount = 0
    const origCreateElement = document.createElement.bind(document)
    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((
      tag: string,
    ) => {
      if (tag !== 'canvas') return origCreateElement(tag)
      const callIdx = canvasCallCount++
      const side = callIdx % 3 // 0 = pageA, 1 = pageB, 2 = output
      const ctx = {
        fillStyle: '',
        fillRect: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        beginPath: vi.fn(),
        rect: vi.fn(),
        clip: vi.fn(),
        getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => {
          const data = new Uint8ClampedArray(w * h * 4).fill(255)
          if (side === 0) {
            // Make 1 pixel dark on side A so diff is 1/16 = 6.25%
            data[0] = 0
            data[1] = 0
            data[2] = 0
          }
          return { data, width: w, height: h }
        }),
        createImageData: vi.fn((w: number, h: number) => ({
          data: new Uint8ClampedArray(w * h * 4),
          width: w,
          height: h,
        })),
        putImageData: vi.fn(),
      }
      return {
        width: 0,
        height: 0,
        getContext: () => ctx,
        toBlob: (cb: (b: Blob | null) => void) => cb(new Blob(['local-png'], { type: 'image/png' })),
      } as unknown as HTMLCanvasElement
    }) as typeof document.createElement)

    let blobCounter = 0
    URL.createObjectURL = vi.fn(() => `blob:local-${++blobCounter}`)

    try {
      render(<ComparePage />)
      selectFileAt(0, fileA)
      selectFileAt(1, fileB)
      fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
      await screen.findByText('+2 added')

      fireEvent.click(screen.getByRole('button', { name: /Visual Diff/ }))

      for (let page = 1; page <= 5; page++) {
        expect(
          await screen.findByRole('img', {
            name: new RegExp(`Visual diff of page ${page} and page ${page}: 6\\.25% changed`, 'i'),
          }),
        ).toBeInTheDocument()
        expect(screen.getByText('6.25% changed')).toBeInTheDocument()
        if (page < 5) {
          fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
        }
      }

      // Zero network requests to /api/v1/compare/visual across all 5 pages.
      const visualNetworkCalls = mocks.submitJob.mock.calls.filter((call) =>
        String(call[0]).includes('/compare/visual'),
      )
      expect(visualNetworkCalls).toHaveLength(0)
      expect(getPageA).toHaveBeenCalledTimes(5)
      expect(getPageB).toHaveBeenCalledTimes(5)

      // Stepping back to page 4 serves the cached PNG without re-rendering or revoking.
      fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
      expect(
        await screen.findByRole('img', { name: /Visual diff of page 4 and page 4/i }),
      ).toHaveAttribute('src', 'blob:local-4')
      expect(getPageA).toHaveBeenCalledTimes(5)
      expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(
        expect.stringMatching(/^blob:local-/),
      )
    } finally {
      createElementSpy.mockRestore()
    }
  })

  it('preserves cached Visual Diff PNG across mode toggles without revoking or re-uploading', async () => {
    let blobCounter = 0
    URL.createObjectURL = vi.fn(() => `blob:visual-${++blobCounter}`)

    render(<ComparePage />)
    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')

    fireEvent.click(screen.getByRole('button', { name: /Visual Diff/ }))
    const firstImg = await screen.findByRole('img', { name: /Visual diff of page 1 and page 1/i })
    expect(firstImg).toHaveAttribute('src', 'blob:visual-1')

    const visualCallsBefore = mocks.submitJob.mock.calls.filter((call) =>
      String(call[0]).includes('/compare/visual'),
    ).length
    expect(visualCallsBefore).toBe(1)

    // Toggle to Text Diff, then Slider, then back to Visual Diff.
    fireEvent.click(screen.getByRole('button', { name: /Text Diff/ }))
    await screen.findAllByTestId('page-0')
    fireEvent.click(screen.getByRole('button', { name: /Slider/ }))
    expect(screen.getByTestId('pdf-slider')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Visual Diff/ }))

    const restoredImg = await screen.findByRole('img', {
      name: /Visual diff of page 1 and page 1/i,
    })
    expect(restoredImg).toHaveAttribute('src', 'blob:visual-1')
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:visual-1')

    const visualCallsAfter = mocks.submitJob.mock.calls.filter((call) =>
      String(call[0]).includes('/compare/visual'),
    ).length
    expect(visualCallsAfter).toBe(1)
  })

  it('caches 50-pair Text Diff windows and notices when stepping forward and back', async () => {
    const window0 = {
      ...textBody,
      page_count_a: 60,
      page_count_b: 60,
      total_pairs: 60,
      page_offset: 0,
      page_limit: 50,
      has_more: true,
      pairs: Array.from({ length: 50 }, (_, idx) => ({
        page_a: idx,
        page_b: idx,
        status: idx === 49 ? 'changed' : 'same',
        diffs_a: idx === 49 ? [[0.1, 0.1, 0.2, 0.2]] : [],
        diffs_b: [],
      })),
    }
    const window50 = {
      ...textBody,
      page_count_a: 60,
      page_count_b: 60,
      total_pairs: 60,
      page_offset: 50,
      page_limit: 50,
      has_more: false,
      pairs: Array.from({ length: 10 }, (_, idx) => ({
        page_a: 50 + idx,
        page_b: 50 + idx,
        status: idx === 0 ? 'changed' : 'same',
        diffs_a: idx === 0 ? [[0.1, 0.1, 0.2, 0.2]] : [],
        diffs_b: [],
      })),
    }

    mocks.submitJob.mockImplementation((endpoint: string, form: FormData) => {
      if (endpoint.includes('/compare/text')) {
        const offset = Number(form.get('page_offset'))
        if (offset === 0) {
          return Promise.resolve(jsonResponse(window0, { 'x-job-notice': 'Window 0 notice' }))
        }
        return Promise.resolve(jsonResponse(window50, { 'x-job-notice': 'Window 50 notice' }))
      }
      return Promise.resolve(imageResponse())
    })

    render(<ComparePage />)
    selectFileAt(0, new File(['%PDF-1.4'], 'long_a.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'long_b.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))

    expect(await screen.findByText('Pairs 1–50 of 60')).toBeInTheDocument()
    expect(screen.getByText('Window 0 notice')).toBeInTheDocument()

    // First Next change jumps to pair 50 (index 49); second crosses the 50-pair boundary to offset 50.
    fireEvent.click(screen.getByRole('button', { name: 'Next change' }))
    expect(screen.getByText('Page 50 / 60')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Next change' }))
    expect(await screen.findByText('Pairs 51–60 of 60')).toBeInTheDocument()
    expect(screen.getByText('Page 51 / 60')).toBeInTheDocument()
    expect(screen.getByText('Window 50 notice')).toBeInTheDocument()

    const textCallsAfterForward = mocks.submitJob.mock.calls.filter((call) =>
      String(call[0]).includes('/compare/text'),
    )
    expect(textCallsAfterForward).toHaveLength(2)

    // Stepping back across the boundary restores offset 0 from cache with zero new requests.
    fireEvent.click(screen.getByRole('button', { name: 'Previous change' }))
    expect(await screen.findByText('Pairs 1–50 of 60')).toBeInTheDocument()
    expect(screen.getByText('Window 0 notice')).toBeInTheDocument()

    const textCallsAfterBack = mocks.submitJob.mock.calls.filter((call) =>
      String(call[0]).includes('/compare/text'),
    )
    expect(textCallsAfterBack).toHaveLength(2)
  })

  it('falls back to /api/v1/compare/visual on usePdfDocument error and caches the server PNG', async () => {
    mocks.usePdfDocument.mockReturnValue({
      doc: null,
      pageCount: 0,
      error: 'Unsupported font stream',
      loading: false,
    })

    let blobCounter = 0
    URL.createObjectURL = vi.fn(() => `blob:server-${++blobCounter}`)

    render(<ComparePage />)
    selectFileAt(0, new File(['%PDF-1.4'], 'broken.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'good.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')

    fireEvent.click(screen.getByRole('button', { name: /Visual Diff/ }))
    expect(await screen.findByText('4.12% changed')).toBeInTheDocument()
    expect(
      screen.getByRole('img', { name: /Visual diff of page 1 and page 1/i }),
    ).toHaveAttribute('src', 'blob:server-1')

    // Toggle away and back: cached server PNG is reused with zero extra /compare/visual calls.
    fireEvent.click(screen.getByRole('button', { name: /Text Diff/ }))
    fireEvent.click(screen.getByRole('button', { name: /Visual Diff/ }))
    expect(
      await screen.findByRole('img', { name: /Visual diff of page 1 and page 1/i }),
    ).toHaveAttribute('src', 'blob:server-1')

    const visualCalls = mocks.submitJob.mock.calls.filter((call) =>
      String(call[0]).includes('/compare/visual'),
    )
    expect(visualCalls).toHaveLength(1)
  })

  it('clears caches and revokes every Visual Diff URL on Swap files, Start over, file replace, and unmount', async () => {
    let blobCounter = 0
    URL.createObjectURL = vi.fn(() => `blob:entry-${++blobCounter}`)

    const { unmount } = render(<ComparePage />)
    selectFileAt(0, new File(['%PDF-1.4'], 'a.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'b.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')

    // Populate 2 cached Visual Diff entries (pair 0 and pair 1).
    fireEvent.click(screen.getByRole('button', { name: /Visual Diff/ }))
    await screen.findByRole('img', { name: /Visual diff of page 1 and page 1/i })
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    await screen.findByRole('img', { name: /Visual diff of page 2 and page 2/i })
    // Scoped to this test's entries: other files sharing the worker can leak unrelated
    // revoke calls, so a blanket not-called assertion is timing-dependent in CI.
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:entry-1')
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:entry-2')

    // 1. Swap files revokes all cached entries and clears Text Diff cache.
    fireEvent.click(screen.getByRole('button', { name: 'Swap files' }))
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:entry-1')
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:entry-2')
    ;(URL.revokeObjectURL as ReturnType<typeof vi.fn>).mockClear()

    // Re-compare must call /compare/text again (text cache was cleared).
    const textCallsBefore = mocks.submitJob.mock.calls.filter((call) =>
      String(call[0]).includes('/compare/text'),
    ).length
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')
    const textCallsAfter = mocks.submitJob.mock.calls.filter((call) =>
      String(call[0]).includes('/compare/text'),
    ).length
    expect(textCallsAfter).toBe(textCallsBefore + 1)

    // Populate entry-3, then click Start over and confirm.
    fireEvent.click(screen.getByRole('button', { name: /Visual Diff/ }))
    await screen.findByRole('img', { name: /Visual diff of page 1 and page 1/i })
    fireEvent.click(screen.getByRole('button', { name: 'Start over' }))
    const confirmStartOver = screen.getAllByRole('button', { name: 'Start over' })
    fireEvent.click(confirmStartOver[confirmStartOver.length - 1])
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:entry-3')
    ;(URL.revokeObjectURL as ReturnType<typeof vi.fn>).mockClear()

    // Select files again, compare, populate entry-4, then unmount ComparePage.
    selectFileAt(0, new File(['%PDF-1.4'], 'c.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'd.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')
    fireEvent.click(screen.getByRole('button', { name: /Visual Diff/ }))
    await screen.findByRole('img', { name: /Visual diff of page 1 and page 1/i })

    unmount()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:entry-4')
  })

  it('triggers zero PdfPageCanvas re-renders when typing in Search changes... or filtering', async () => {
    stubDesktopViewport()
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

  it('steps through every unchanged page pair and crosses 50-page windows in Visual Diff and Slider modes', async () => {
    const window0 = {
      ...textBody,
      recommended_mode: 'visual',
      page_count_a: 52,
      page_count_b: 52,
      total_pairs: 52,
      page_offset: 0,
      page_limit: 50,
      has_more: true,
      summary: { added: 0, removed: 0, inserted_pages: 0, deleted_pages: 0 },
      pairs: Array.from({ length: 50 }, (_, idx) => ({
        page_a: idx,
        page_b: idx,
        status: 'same',
        diffs_a: [],
        diffs_b: [],
      })),
    }
    const window50 = {
      ...window0,
      page_offset: 50,
      has_more: false,
      pairs: [
        { page_a: 50, page_b: 50, status: 'same', diffs_a: [], diffs_b: [] },
        { page_a: 51, page_b: 51, status: 'same', diffs_a: [], diffs_b: [] },
      ],
    }

    mocks.submitJob.mockImplementation((endpoint: string, form: FormData) => {
      if (endpoint.includes('/compare/visual')) return Promise.resolve(imageResponse('4.82'))
      const offset = Number(form.get('page_offset'))
      return Promise.resolve(jsonResponse(offset === 0 ? window0 : window50))
    })

    render(<ComparePage />)
    selectFileAt(0, new File(['%PDF-1.4'], 'scan_v1.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'scan_v2.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))

    // Auto-switched to Visual Diff on scanned PDF with all unchanged pairs.
    expect(await screen.findByText('Page 1 / 52')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(await screen.findByText('Page 2 / 52')).toBeInTheDocument()
    expect(
      await screen.findByRole('img', { name: /Visual diff of page 2 and page 2/i }),
    ).toBeInTheDocument()

    // Switch to Slider mode and verify page stepper stays active and steps across unchanged pairs.
    fireEvent.click(screen.getByRole('button', { name: /Slider/ }))
    expect(screen.getByTestId('pdf-slider')).toHaveTextContent('slider 1 1')
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
    expect(screen.getByText('Page 1 / 52')).toBeInTheDocument()
    expect(screen.getByTestId('pdf-slider')).toHaveTextContent('slider 0 0')

    // Jump to end of window 0 via 49 Next page clicks, then cross the 50-page boundary.
    const nextBtn = screen.getByRole('button', { name: 'Next page' })
    for (let i = 0; i < 49; i++) {
      fireEvent.click(nextBtn)
    }
    expect(screen.getByText('Page 50 / 52')).toBeInTheDocument()
    fireEvent.click(nextBtn)
    expect(await screen.findByText('Page 51 / 52')).toBeInTheDocument()
    expect(screen.getByTestId('pdf-slider')).toHaveTextContent('slider 50 50')

    // Step backward across boundary to land on Page 50 / 52.
    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
    expect(await screen.findByText('Page 50 / 52')).toBeInTheDocument()
    expect(screen.getByTestId('pdf-slider')).toHaveTextContent('slider 49 49')
  })

  it('shows an inline Retry button on Visual Diff failure and recovers when retried', async () => {
    let visualAttempts = 0
    mocks.submitJob.mockImplementation((endpoint: string) => {
      if (endpoint.includes('/compare/visual')) {
        visualAttempts += 1
        if (visualAttempts === 1) {
          return Promise.reject(new Error('Transient render error'))
        }
        return Promise.resolve(imageResponse('3.21'))
      }
      return Promise.resolve(jsonResponse(textBody))
    })

    render(<ComparePage />)
    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')

    fireEvent.click(screen.getByRole('button', { name: /Visual Diff/ }))
    expect(await screen.findByText('Visual diff failed')).toBeInTheDocument()
    expect(screen.getByText('Transient render error')).toBeInTheDocument()

    const retryButton = screen.getByRole('button', { name: 'Retry' })
    fireEvent.click(retryButton)

    expect(await screen.findByText('3.21% changed')).toBeInTheDocument()
    expect(screen.queryByText('Visual diff failed')).not.toBeInTheDocument()
    expect(visualAttempts).toBe(2)
  })

  it('shows ProgressBar with elapsed timer and aborts silently on Stop waiting', async () => {
    vi.useFakeTimers()
    let capturedSignal: AbortSignal | undefined
    mocks.submitJob.mockImplementation(
      (_endpoint: string, _form: FormData, signal?: AbortSignal) => {
        capturedSignal = signal
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'))
          })
        })
      },
    )

    try {
      render(<ComparePage />)
      selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
      selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))

      await act(async () => {
        await Promise.resolve()
      })

      fireEvent.click(screen.getByRole('button', { name: /Compare PDFs/ }))
      expect(screen.getByRole('progressbar', { name: 'Comparing PDFs…' })).toBeInTheDocument()
      expect(capturedSignal).toBeDefined()
      expect(capturedSignal?.aborted).toBe(false)

      act(() => {
        vi.advanceTimersByTime(6000)
      })
      expect(screen.getByText('6s')).toBeInTheDocument()

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Stop waiting' }))
        await Promise.resolve()
      })

      expect(capturedSignal?.aborted).toBe(true)
      expect(screen.getByRole('button', { name: /Compare PDFs/ })).toBeEnabled()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('aborts in-flight compare request and resets loading when swapping or clearing files', async () => {
    const signals: AbortSignal[] = []
    mocks.submitJob.mockImplementation(
      (_endpoint: string, _form: FormData, signal?: AbortSignal) => {
        if (signal) signals.push(signal)
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'))
          })
        })
      },
    )

    render(<ComparePage />)
    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    await screen.findByText('old.pdf')
    await screen.findByText('new.pdf')

    // 1. Swap files mid-request
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    expect(screen.getByRole('progressbar', { name: 'Comparing PDFs…' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Swap files' }))

    expect(signals[0].aborted).toBe(true)
    expect(screen.getByRole('button', { name: /Compare PDFs/ })).toBeEnabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    // 2. Clear Original file mid-request
    fireEvent.click(screen.getByRole('button', { name: /Compare PDFs/ }))
    expect(screen.getByRole('progressbar', { name: 'Comparing PDFs…' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Remove Original PDF' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove file' }))

    expect(signals[1].aborted).toBe(true)
    expect(screen.getByRole('button', { name: /Compare PDFs/ })).toBeDisabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('loads both Original and Modified slots when takeFiles returns two PDFs on mount', async () => {
    const fileA = new File(['%PDF-1.4'], 'v1-contract.pdf', { type: 'application/pdf' })
    const fileB = new File(['%PDF-1.4'], 'v2-contract.pdf', { type: 'application/pdf' })
    mocks.takeFiles.mockResolvedValueOnce([fileA, fileB])

    render(<ComparePage />)

    expect(await screen.findByText('v1-contract.pdf')).toBeInTheDocument()
    expect(await screen.findByText('v2-contract.pdf')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Compare PDFs/ })).toBeEnabled()
  })

  it('uses stacked responsive canvas grids with inline mobile side labels and hides the top header bar below sm', async () => {
    const { container } = render(<ComparePage />)

    selectFileAt(0, new File(['%PDF-1.4'], 'contract-v1.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'contract-v2.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))

    await screen.findAllByTestId('page-0')

    // Top two-column filename header is hidden below sm and grid at sm+.
    const topBar = container.querySelector('.hidden.shrink-0.grid-cols-2.sm\\:grid')
    expect(topBar).not.toBeNull()
    expect(topBar).toHaveTextContent('Original · contract-v1.pdf')
    expect(topBar).toHaveTextContent('Modified · contract-v2.pdf')

    // Each pair card is an <article> whose canvas grid stacks below sm (grid-cols-1 sm:grid-cols-2)
    // and is a sibling of the header PreviewTriggerButton, with sm:hidden inline side labels.
    const firstCard = container.querySelector('article[data-pair-index="0"]')
    expect(firstCard).not.toBeNull()
    const triggerButton = firstCard!.querySelector('button[aria-pressed="true"]')
    expect(triggerButton).not.toBeNull()

    const canvasGrid = firstCard!.querySelector('.grid.grid-cols-1.sm\\:grid-cols-2')
    expect(canvasGrid).not.toBeNull()
    expect(triggerButton!.contains(canvasGrid)).toBe(false)

    const inlineLabels = Array.from(canvasGrid!.querySelectorAll('p.sm\\:hidden')).map(
      (el) => el.textContent,
    )
    expect(inlineLabels).toEqual(['Original · contract-v1.pdf', 'Modified · contract-v2.pdf'])
  })

  it('closes changes by default below lg, opens them in MobileSettingsSheet, and closes after selecting a change', async () => {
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

    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: false,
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

    try {
      render(<ComparePage />)
      selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
      selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
      fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
      await screen.findByText('+2 added')

      // Closed by default below lg: no docked complementary sidebar and sheet is closed.
      expect(screen.queryByRole('complementary', { name: 'Changes panel' })).not.toBeInTheDocument()
      const changesButton = screen.getByRole('button', { name: /Changes \(2\)/ })
      expect(changesButton).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByText('Net 45 days')).not.toBeInTheDocument()

      // Tapping Changes (2) opens MobileSettingsSheet.
      fireEvent.click(changesButton)
      expect(changesButton).toHaveAttribute('aria-expanded', 'true')
      const sheet = screen.getByTestId('mobile-settings-sheet')
      expect(sheet).toHaveAttribute('open')
      expect(screen.getByText('Net 45 days')).toBeInTheDocument()

      // Selecting a change activates that pair and closes the sheet.
      fireEvent.click(screen.getByRole('button', { name: /Net 45 days/ }))
      expect(screen.getByText('Page 2 / 3')).toBeInTheDocument()
      expect(changesButton).toHaveAttribute('aria-expanded', 'false')
      expect(sheet).not.toHaveAttribute('open')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('disables Previous change and Next change at document boundaries and on timed_out windows', async () => {
    render(<ComparePage />)
    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')

    const prevBtn = screen.getByRole('button', { name: 'Previous change' })
    const nextBtn = screen.getByRole('button', { name: 'Next change' })

    // Pair 0 is unchanged and offset is 0 -> Previous change disabled, Next change enabled.
    expect(screen.getByText('Page 1 / 3')).toBeInTheDocument()
    expect(prevBtn).toBeDisabled()
    expect(nextBtn).toBeEnabled()

    // Pair 1 is first change (pair 0 is 'same') -> Previous change still disabled, Next change enabled.
    fireEvent.click(nextBtn)
    expect(screen.getByText('Page 2 / 3')).toBeInTheDocument()
    expect(prevBtn).toBeDisabled()
    expect(nextBtn).toBeEnabled()

    // Pair 2 is last change (has_more is false) -> Previous change enabled, Next change disabled.
    fireEvent.click(nextBtn)
    expect(screen.getByText('Page 3 / 3')).toBeInTheDocument()
    expect(prevBtn).toBeEnabled()
    expect(nextBtn).toBeDisabled()

    // Timed-out window with has_more=true still disables Next change when no later change is in current pairs.
    mocks.submitJob.mockImplementation((endpoint: string) => {
      if (endpoint.includes('/compare/visual')) return Promise.resolve(imageResponse())
      return Promise.resolve(
        jsonResponse({
          ...textBody,
          total_pairs: 100,
          has_more: true,
          timed_out: true,
          pairs: [{ page_a: 0, page_b: 0, status: 'same', diffs_a: [], diffs_b: [] }],
        }),
      )
    })

    fireEvent.click(screen.getByRole('button', { name: 'Start over' }))
    const confirmButtons = screen.getAllByRole('button', { name: 'Start over' })
    fireEvent.click(confirmButtons[confirmButtons.length - 1])
    selectFileAt(0, new File(['%PDF-1.4'], 'old2.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new2.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('Page 1 / 100')

    expect(screen.getByRole('button', { name: 'Previous change' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Next change' })).toBeDisabled()
  })

  it('unlocks one encrypted PDF inline in Compare while keeping the other loaded PDF intact', async () => {
    const lockedOriginal = new File(['%PDF-locked'], 'original-locked.pdf', {
      type: 'application/pdf',
    })
    const openModified = new File(['%PDF-open'], 'modified-open.pdf', {
      type: 'application/pdf',
    })

    mocks.usePdfDocument.mockImplementation((source: unknown) => {
      if (!source) {
        return { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false }
      }
      if (source === lockedOriginal) {
        return {
          doc: null,
          pageCount: 0,
          error: 'This PDF is password-protected. Unlock it first before continuing.',
          isEncrypted: true,
          loading: false,
        }
      }
      return {
        doc: { numPages: 2 },
        pageCount: 2,
        error: null,
        isEncrypted: false,
        loading: false,
      }
    })

    mocks.submitJob.mockImplementation((endpoint: string) => {
      if (endpoint === '/api/v1/unlock') {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => 'application/pdf' },
          blob: async () => new Blob(['%PDF-1.4 unlocked'], { type: 'application/pdf' }),
          json: async () => ({}),
        })
      }
      return Promise.resolve(jsonResponse(textBody))
    })

    render(<ComparePage />)
    selectFileAt(0, lockedOriginal)
    selectFileAt(1, openModified)

    expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    expect(screen.getByText('Original PDF · original-locked.pdf')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Compare PDFs/ })).toBeDisabled()

    fireEvent.change(screen.getByLabelText('PDF password'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: /unlock & continue/i }))

    await waitFor(() => {
      expect(screen.queryByTestId('inline-pdf-unlock-card')).not.toBeInTheDocument()
    })
    // Modified PDF remained loaded and Compare PDFs is now enabled.
    expect(screen.getByText('modified-open.pdf')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Compare PDFs/ })).toBeEnabled()
  })

  it('guards Remove file on the encrypted-file unlock card with confirmation', async () => {
    const lockedOriginal = new File(['%PDF-locked'], 'locked-original.pdf', {
      type: 'application/pdf',
    })
    const openModified = new File(['%PDF-open'], 'open-modified.pdf', {
      type: 'application/pdf',
    })

    mocks.usePdfDocument.mockImplementation((source: unknown) => {
      if (!source) {
        return { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false }
      }
      if (source === lockedOriginal) {
        return {
          doc: null,
          pageCount: 0,
          error: 'This PDF is password-protected. Unlock it first before continuing.',
          isEncrypted: true,
          loading: false,
        }
      }
      return {
        doc: { numPages: 2 },
        pageCount: 2,
        error: null,
        isEncrypted: false,
        loading: false,
      }
    })

    render(<ComparePage />)
    selectFileAt(0, lockedOriginal)
    selectFileAt(1, openModified)

    const unlockCard = await screen.findByTestId('inline-pdf-unlock-card')
    fireEvent.click(within(unlockCard).getByRole('button', { name: 'Remove file' }))

    expect(await screen.findByText('Remove Original PDF?')).toBeInTheDocument()
    expect(screen.getByText(/Removing locked-original\.pdf/)).toBeInTheDocument()
    const cancelButtons = screen.getAllByRole('button', { name: 'Keep file' })
    fireEvent.click(cancelButtons[cancelButtons.length - 1])
    expect(screen.getByTestId('inline-pdf-unlock-card')).toBeInTheDocument()

    fireEvent.click(within(screen.getByTestId('inline-pdf-unlock-card')).getByRole('button', { name: 'Remove file' }))
    const confirmButtons = screen.getAllByRole('button', { name: 'Remove file' })
    fireEvent.click(confirmButtons[confirmButtons.length - 1])
    await waitFor(() => {
      expect(screen.queryByTestId('inline-pdf-unlock-card')).not.toBeInTheDocument()
    })
    expect(screen.queryByText('locked-original.pdf')).not.toBeInTheDocument()
    expect(screen.getByText('open-modified.pdf')).toBeInTheDocument()
  })

  it('re-renders only affected PdfPageCanvas instances when selecting diff entries across pages', async () => {
    stubDesktopViewport()
    const multiPageBody = {
      ...textBody,
      page_count_a: 4,
      page_count_b: 4,
      total_pairs: 4,
      summary: { added: 3, removed: 2, inserted_pages: 0, deleted_pages: 0 },
      pairs: [
        { page_a: 0, page_b: 0, status: 'same', diffs_a: [], diffs_b: [], changes: [] },
        {
          page_a: 1,
          page_b: 1,
          status: 'changed',
          diffs_a: [[0.1, 0.1, 0.2, 0.2]],
          diffs_b: [[0.1, 0.1, 0.25, 0.2]],
          changes: [
            { kind: 'removed', text: 'Original clause A', page_a: 1, page_b: 1, rect_index: 0 },
            { kind: 'added', text: 'Updated clause A', page_a: 1, page_b: 1, rect_index: 0 },
          ],
        },
        {
          page_a: 2,
          page_b: 2,
          status: 'changed',
          diffs_a: [],
          diffs_b: [
            [0.1, 0.2, 0.3, 0.25],
            [0.1, 0.4, 0.35, 0.45],
          ],
          changes: [
            { kind: 'added', text: 'Added section B1', page_a: 2, page_b: 2, rect_index: 0 },
            { kind: 'added', text: 'Added section B2', page_a: 2, page_b: 2, rect_index: 1 },
          ],
        },
        {
          page_a: 3,
          page_b: 3,
          status: 'changed',
          diffs_a: [[0.2, 0.5, 0.4, 0.55]],
          diffs_b: [],
          changes: [
            { kind: 'removed', text: 'Removed footnote C', page_a: 3, page_b: 3, rect_index: 0 },
          ],
        },
      ],
    }
    mocks.usePdfDocument.mockReturnValue({ doc: {}, pageCount: 4, error: null, loading: false })
    mocks.submitJob.mockImplementation((endpoint: string) => {
      if (endpoint.includes('/compare/visual')) return Promise.resolve(imageResponse())
      return Promise.resolve(jsonResponse(multiPageBody))
    })

    const { container } = render(<ComparePage />)
    selectFileAt(0, new File(['%PDF-1.4'], 'v1.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'v2.pdf', { type: 'application/pdf' }))
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))

    // All 4 pairs (8 canvases) mount.
    expect(await screen.findAllByTestId('page-3')).toHaveLength(2)

    // Clicking the first diff (removed on Original page 2) should re-render only that 1 canvas.
    mocks.pdfPageCanvasRenders = 0
    mocks.pdfPageCanvasRenderLog = []
    fireEvent.click(screen.getByRole('button', { name: /Original clause A/ }))
    expect(mocks.pdfPageCanvasRenders).toBe(1)
    expect(mocks.pdfPageCanvasRenderLog).toEqual([{ pageIndex: 1, kind: 'removed' }])
    expect(container.querySelectorAll('[data-active-diff="true"]')).toHaveLength(1)
    expect(container.querySelector('[data-active-diff="true"]')).toHaveClass(
      'diff-overlay-removed',
      'diff-overlay-active',
    )

    // Clicking a diff on Modified page 3 should re-render only Original page 2 (deactivated) and Modified page 3 (activated).
    mocks.pdfPageCanvasRenders = 0
    mocks.pdfPageCanvasRenderLog = []
    fireEvent.click(screen.getByRole('button', { name: /Added section B1/ }))
    expect(mocks.pdfPageCanvasRenders).toBe(2)
    expect(mocks.pdfPageCanvasRenderLog).toEqual([
      { pageIndex: 1, kind: 'removed' },
      { pageIndex: 2, kind: 'added' },
    ])
    expect(container.querySelectorAll('[data-active-diff="true"]')).toHaveLength(1)
    expect(container.querySelector('[data-active-diff="true"]')).toHaveClass(
      'diff-overlay-added',
      'diff-overlay-active',
    )

    // Clicking another diff on the same Modified page 3 should re-render only that 1 canvas.
    mocks.pdfPageCanvasRenders = 0
    mocks.pdfPageCanvasRenderLog = []
    fireEvent.click(screen.getByRole('button', { name: /Added section B2/ }))
    expect(mocks.pdfPageCanvasRenders).toBe(1)
    expect(mocks.pdfPageCanvasRenderLog).toEqual([{ pageIndex: 2, kind: 'added' }])
    expect(container.querySelectorAll('[data-active-diff="true"]')).toHaveLength(1)
  })

  it('activates beforeunload and global navigation guards when files or results are loaded and guards Start over', async () => {
    const { useAppStore } = await import('@/lib/store')
    render(<ComparePage />)

    const dispatchBeforeUnload = () => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }

    expect(dispatchBeforeUnload()).toBe(false)
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()

    selectFileAt(0, new File(['%PDF-1.4'], 'old.pdf', { type: 'application/pdf' }))
    selectFileAt(1, new File(['%PDF-1.4'], 'new.pdf', { type: 'application/pdf' }))
    await screen.findByText('old.pdf')
    await screen.findByText('new.pdf')

    expect(dispatchBeforeUnload()).toBe(true)
    expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/compare')

    // Replacing Original PDF opens ConfirmDialog and cancelling preserves old.pdf
    selectFileAt(0, new File(['%PDF-1.4'], 'replacement.pdf', { type: 'application/pdf' }))
    expect(await screen.findByText('Replace Original PDF?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep current file' }))
    expect(screen.getByText('old.pdf')).toBeInTheDocument()

    // Run comparison and test guarded Start over
    fireEvent.click(screen.getByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')
    expect(useAppStore.getState().dirtyWorkspace?.description).toContain('active comparison results')

    fireEvent.click(screen.getByRole('button', { name: 'Start over' }))
    expect(await screen.findByText('Start a new comparison?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep comparing' }))
    expect(screen.getByText('+2 added')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Start over' }))
    const startOverButtons = screen.getAllByRole('button', { name: 'Start over' })
    fireEvent.click(startOverButtons[startOverButtons.length - 1])
    expect(await screen.findByRole('button', { name: /Drop original pdf here/i })).toBeInTheDocument()
    expect(dispatchBeforeUnload()).toBe(false)
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()
  })

  it('shows slot-specific InlinePdfRepairCard on client parse error, keeps Compare enabled, and preserves paired file after repair', async () => {
    const validOriginal = new File(['%PDF-1.4 valid'], 'original-good.pdf', {
      type: 'application/pdf',
    })
    const corruptModified = new File(['%PDF-1.4 corrupt'], 'modified-corrupt.pdf', {
      type: 'application/pdf',
    })

    mocks.usePdfDocument.mockImplementation((source: unknown) => {
      if (!source) {
        return { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false }
      }
      if (source === corruptModified) {
        return {
          doc: null,
          pageCount: 0,
          error: 'Invalid PDF structure.',
          isEncrypted: false,
          loading: false,
        }
      }
      return {
        doc: { numPages: 2 },
        pageCount: 2,
        error: null,
        isEncrypted: false,
        loading: false,
      }
    })

    mocks.submitJob.mockImplementation((endpoint: string) => {
      if (endpoint === '/api/v1/repair') {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => 'application/pdf' },
          blob: async () => new Blob(['%PDF-1.4 repaired'], { type: 'application/pdf' }),
          json: async () => ({}),
        })
      }
      return Promise.resolve(jsonResponse(textBody))
    })

    render(<ComparePage />)
    selectFileAt(0, validOriginal)
    selectFileAt(1, corruptModified)

    const repairCards = await screen.findAllByTestId('inline-pdf-repair-card')
    expect(repairCards).toHaveLength(1)
    expect(screen.getByText('Modified PDF · modified-corrupt.pdf')).toBeInTheDocument()
    // Non-encrypted client parse errors must not block attempting server comparison.
    expect(screen.getByRole('button', { name: /Compare PDFs/ })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: /repair & continue/i }))

    await waitFor(() => {
      expect(screen.queryByTestId('inline-pdf-repair-card')).not.toBeInTheDocument()
    })
    // Original PDF stayed loaded and Modified PDF was swapped in place.
    expect(screen.getByText('original-good.pdf')).toBeInTheDocument()
    expect(screen.getByText('modified-corrupt.pdf')).toBeInTheDocument()
    const repairCall = mocks.submitJob.mock.calls.find((call) => call[0] === '/api/v1/repair')
    expect(repairCall).toBeTruthy()
    expect((repairCall?.[1] as FormData).get('mode')).toBe('auto')
  })

  it('renders slot-targeted InlinePdfRepairCard and InlinePdfUnlockCard from server runCompare errors', async () => {
    const fileA = new File(['%PDF-1.4 a'], 'doc-a.pdf', { type: 'application/pdf' })
    const fileB = new File(['%PDF-1.4 b'], 'doc-b.pdf', { type: 'application/pdf' })

    mocks.submitJob.mockResolvedValueOnce({
      ok: false,
      status: 422,
      headers: { get: () => 'application/json' },
      json: async () => ({
        detail: 'Modified PDF could not be read as a PDF. It may be corrupt or truncated.',
        code: 'CORRUPT_PDF',
        field: 'file_b',
      }),
      blob: async () => new Blob(),
    })

    render(<ComparePage />)
    selectFileAt(0, fileA)
    selectFileAt(1, fileB)
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))

    const repairCards = await screen.findAllByTestId('inline-pdf-repair-card')
    expect(repairCards).toHaveLength(1)
    expect(screen.getByText('Modified PDF · doc-b.pdf')).toBeInTheDocument()
    expect(screen.queryByText('Original PDF · doc-a.pdf')).not.toBeInTheDocument()

    // Now test server ENCRYPTED_PDF attributed to file_a.
    mocks.submitJob.mockResolvedValueOnce({
      ok: false,
      status: 422,
      headers: { get: () => 'application/json' },
      json: async () => ({
        detail: 'Unlock Original PDF before comparing it.',
        code: 'ENCRYPTED_PDF',
        field: 'file_a',
      }),
      blob: async () => new Blob(),
    })

    fireEvent.click(screen.getByRole('button', { name: /Compare PDFs/ }))

    const unlockCards = await screen.findAllByTestId('inline-pdf-unlock-card')
    expect(unlockCards).toHaveLength(1)
    expect(screen.getByText('Original PDF · doc-a.pdf')).toBeInTheDocument()
    expect(screen.queryByTestId('inline-pdf-repair-card')).not.toBeInTheDocument()
  })

  it('does not attribute a field-less server error to both compare slots', async () => {
    const fileA = new File(['%PDF-1.4 a'], 'doc-a.pdf', { type: 'application/pdf' })
    const fileB = new File(['%PDF-1.4 b'], 'doc-b.pdf', { type: 'application/pdf' })

    mocks.submitJob.mockResolvedValueOnce({
      ok: false,
      status: 422,
      headers: { get: () => 'application/json' },
      json: async () => ({
        detail: 'This file could not be read as a PDF. It may be corrupt or truncated.',
        code: 'CORRUPT_PDF',
      }),
      blob: async () => new Blob(),
    })

    render(<ComparePage />)
    selectFileAt(0, fileA)
    selectFileAt(1, fileB)
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))

    expect(
      await screen.findByText('This file could not be read as a PDF. It may be corrupt or truncated.'),
    ).toBeInTheDocument()
    expect(screen.queryAllByTestId('inline-pdf-repair-card')).toHaveLength(0)
    expect(screen.queryAllByTestId('inline-pdf-unlock-card')).toHaveLength(0)
  })

  it('renders slot-targeted InlinePdfRepairCard and InlinePdfUnlockCard on server visual diff errors', async () => {
    const fileA = new File(['%PDF-1.4 a'], 'visual-a.pdf', { type: 'application/pdf' })
    const fileB = new File(['%PDF-1.4 b'], 'visual-b.pdf', { type: 'application/pdf' })

    // Force server fallback in Visual Diff by returning null docs with no client error.
    mocks.usePdfDocument.mockReturnValue({
      doc: null,
      pageCount: 0,
      error: null,
      isEncrypted: false,
      loading: false,
    })

    mocks.submitJob.mockImplementation((endpoint: string) => {
      if (endpoint.includes('/compare/visual')) {
        return Promise.resolve({
          ok: false,
          status: 422,
          headers: { get: () => 'application/json' },
          json: async () => ({
            detail: 'Modified PDF could not be read as a PDF. It may be corrupt or truncated.',
            code: 'CORRUPT_PDF',
            field: 'file_b',
          }),
          blob: async () => new Blob(),
        })
      }
      return Promise.resolve(jsonResponse(textBody))
    })

    render(<ComparePage />)
    selectFileAt(0, fileA)
    selectFileAt(1, fileB)
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')

    fireEvent.click(screen.getByRole('button', { name: /Visual Diff/ }))

    expect(await screen.findByText('Visual diff failed')).toBeInTheDocument()
    const repairCards = await screen.findAllByTestId('inline-pdf-repair-card')
    expect(repairCards).toHaveLength(1)
    expect(screen.getByText('Modified PDF · visual-b.pdf')).toBeInTheDocument()

    // Switch mock to ENCRYPTED_PDF on file_a and retry visual diff.
    mocks.submitJob.mockImplementation((endpoint: string) => {
      if (endpoint.includes('/compare/visual')) {
        return Promise.resolve({
          ok: false,
          status: 422,
          headers: { get: () => 'application/json' },
          json: async () => ({
            detail: 'Unlock Original PDF before comparing it.',
            code: 'ENCRYPTED_PDF',
            field: 'file_a',
          }),
          blob: async () => new Blob(),
        })
      }
      return Promise.resolve(jsonResponse(textBody))
    })

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    const unlockCards = await screen.findAllByTestId('inline-pdf-unlock-card')
    expect(unlockCards).toHaveLength(1)
    expect(screen.getByText('Original PDF · visual-a.pdf')).toBeInTheDocument()
  })

  it('shows actionable preview-error state instead of permanent loading text when PDF.js fails in text-diff cards', async () => {
    const fileA = new File(['%PDF-1.4 a'], 'good-a.pdf', { type: 'application/pdf' })
    const fileB = new File(['%PDF-1.4 b'], 'bad-b.pdf', { type: 'application/pdf' })
    let lastReloadKeyB = 0

    mocks.usePdfDocument.mockImplementation(
      (source: unknown, _onLoaded?: unknown, reloadKey = 0) => {
        if (!source) {
          return { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false }
        }
        if (source === fileB) {
          lastReloadKeyB = reloadKey
          return {
            doc: null,
            pageCount: 0,
            error: 'Invalid PDF structure.',
            isEncrypted: false,
            loading: false,
          }
        }
        return {
          doc: { numPages: 3 },
          pageCount: 3,
          error: null,
          isEncrypted: false,
          loading: false,
        }
      },
    )

    render(<ComparePage />)
    selectFileAt(0, fileA)
    selectFileAt(1, fileB)
    fireEvent.click(await screen.findByRole('button', { name: /Compare PDFs/ }))
    await screen.findByText('+2 added')

    // Never stuck on "Loading modified PDF…" when documentB.error is set.
    expect(screen.queryByText('Loading modified PDF…')).not.toBeInTheDocument()
    const errorCards = await screen.findAllByTestId('text-diff-preview-error-b')
    expect(errorCards.length).toBeGreaterThan(0)
    expect(errorCards[0]).toHaveTextContent('Modified PDF preview unavailable')
    expect(errorCards[0]).toHaveTextContent('Invalid PDF structure.')

    // Clicking Retry preview increments reloadKey for documentB.
    const retryButtons = screen.getAllByRole('button', { name: /Retry preview/i })
    fireEvent.click(retryButtons[0])
    await waitFor(() => {
      expect(lastReloadKeyB).toBe(1)
    })

    // Clicking Repair Modified PDF expands the inline repair card in place.
    const repairButtons = screen.getAllByRole('button', { name: /Repair Modified PDF/i })
    fireEvent.click(repairButtons[0])
    expect(await screen.findByTestId('inline-pdf-repair-card')).toBeInTheDocument()
  })
})
