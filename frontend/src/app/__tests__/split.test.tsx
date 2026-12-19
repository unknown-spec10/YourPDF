import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  getDocument: vi.fn(),
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: mocks.getDocument,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    submitJob: mocks.submitJob,
  }
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/split',
}))

vi.mock('@/components/PdfPreviewModal', () => ({ default: () => <div data-testid="pdf-modal" /> }))
vi.mock('@/components/pdf/PdfPagePreview', () => ({
  default: ({ page, title }: { page: number; title: string }) => (
    <div data-testid={`pdf-page-${page}`}>{title}</div>
  ),
}))
vi.mock('@/components/tool/ZoomDialog', () => ({
  default: ({ open, title }: { open: boolean; title: string }) =>
    open ? <div role="dialog">{title}</div> : null,
}))

import SplitPage from '../split/page'

function mockDocPages(numPages: number) {
  mocks.getDocument.mockImplementation(() => ({
    promise: Promise.resolve({ numPages, getPage: vi.fn() }),
    destroy: vi.fn(),
  }))
}

describe('Split PDF workspace', () => {
  let urlSeq = 0

  beforeEach(() => {
    urlSeq = 0
    URL.createObjectURL = vi.fn(() => `blob:split-test-${++urlSeq}`)
    URL.revokeObjectURL = vi.fn()
    mocks.submitJob.mockReset()
    mocks.getDocument.mockReset()
    mockDocPages(6)
    mocks.submitJob.mockResolvedValue({
      ok: true,
      status: 200,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-type'
            ? 'application/zip'
            : name.toLowerCase() === 'content-disposition'
              ? 'attachment; filename="split_report.zip"'
              : null,
      },
      blob: async () => new Blob(['PK'], { type: 'application/zip' }),
      json: async () => ({}),
    })
  })

  function upload(name = 'report.pdf') {
    const file = new File(['%PDF-1.4'], name, { type: 'application/pdf' })
    const dropzone = screen.getByRole('button', { name: /drop/i })
    fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
  }

  it('paginates 16-page previews across 12-tile windows and allows scissor splits past page 12', async () => {
    mockDocPages(16)
    render(<SplitPage />)
    upload()

    expect(await screen.findByTestId('pdf-page-1')).toBeInTheDocument()
    expect(screen.getByTestId('pdf-page-12')).toBeInTheDocument()
    expect(screen.queryByTestId('pdf-page-13')).not.toBeInTheDocument()
    expect(screen.queryByText('+4')).not.toBeInTheDocument()
    expect(screen.getByText('Pages 1–12 of 16')).toBeInTheDocument()

    const prevBtn = screen.getByRole('button', { name: 'Previous pages' })
    const nextBtn = screen.getByRole('button', { name: 'Next pages' })
    expect(prevBtn).toBeDisabled()
    expect(nextBtn).not.toBeDisabled()

    // Advance to window 2 (pages 13-16)
    fireEvent.click(nextBtn)
    expect(screen.getByText('Pages 13–16 of 16')).toBeInTheDocument()
    expect(screen.queryByTestId('pdf-page-12')).not.toBeInTheDocument()
    expect(screen.getByTestId('pdf-page-13')).toBeInTheDocument()
    expect(screen.getByTestId('pdf-page-16')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Previous pages' })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: 'Next pages' })).toBeDisabled()

    // Scissor split after page 14 in Custom ranges
    fireEvent.click(
      screen.getByRole('button', { name: /Split between page 14 and page 15/i }),
    )
    expect(screen.getByLabelText('To', { selector: '#range-1-to' })).toHaveValue(14)
    expect(screen.getByLabelText('From', { selector: '#range-2-from' })).toHaveValue(15)
    expect(
      screen.getByRole('button', { name: /Remove split cut between page 14 and page 15/i }),
    ).toBeInTheDocument()

    // Deleting Range 2 reduces totalItems to 14 (still 2 windows); shrinking Range 1 to 1-10 clamps back to window 0
    fireEvent.click(screen.getByRole('button', { name: 'Remove Range 2' }))
    fireEvent.change(screen.getByLabelText('To', { selector: '#range-1-to' }), {
      target: { value: '10' },
    })
    expect(screen.getByTestId('pdf-page-1')).toBeInTheDocument()
    expect(screen.getByTestId('pdf-page-10')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Next pages' })).not.toBeInTheDocument()
  })

  it('labels grouped windows by actual pages when the range does not start at page 1', async () => {
    mockDocPages(40)
    render(<SplitPage />)
    upload()

    await screen.findByTestId('pdf-page-1')
    fireEvent.change(screen.getByLabelText('From', { selector: '#range-1-from' }), {
      target: { value: '20' },
    })
    fireEvent.change(screen.getByLabelText('To', { selector: '#range-1-to' }), {
      target: { value: '40' },
    })

    expect(await screen.findByText('Pages 20–31 of 21 selected')).toBeInTheDocument()
    expect(screen.getByTestId('pdf-page-20')).toBeInTheDocument()
    expect(screen.getByTestId('pdf-page-31')).toBeInTheDocument()
    expect(screen.queryByTestId('pdf-page-19')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Next pages' }))
    expect(screen.getByText('Pages 32–40 of 21 selected')).toBeInTheDocument()
    expect(screen.getByTestId('pdf-page-40')).toBeInTheDocument()
  })

  it('paginates Pages mode for clicking pages 13-16 and supports Odd, Even, and Invert quick select', async () => {
    mockDocPages(16)
    render(<SplitPage />)
    upload()

    await screen.findByTestId('pdf-page-1')
    fireEvent.click(screen.getByRole('button', { name: 'Pages' }))

    expect(screen.getByText('Pages 1–12 of 16')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next pages' }))
    expect(screen.getByText('Pages 13–16 of 16')).toBeInTheDocument()

    // Click pages 14 and 16 in window 2
    fireEvent.click(screen.getByTestId('pdf-page-14'))
    fireEvent.click(screen.getByTestId('pdf-page-16'))
    const input = screen.getByLabelText(/Pages to extract/i)
    expect(input).toHaveValue('14, 16')

    // Returning to window 1 preserves selection
    fireEvent.click(screen.getByRole('button', { name: 'Previous pages' }))
    expect(screen.getByText('Pages 1–12 of 16')).toBeInTheDocument()
    expect(input).toHaveValue('14, 16')

    // Quick select: Odd, Even, Invert
    fireEvent.click(screen.getByRole('button', { name: 'Odd' }))
    expect(input).toHaveValue('1, 3, 5, 7, 9, 11, 13, 15')

    fireEvent.click(screen.getByRole('button', { name: 'Even' }))
    expect(input).toHaveValue('2, 4, 6, 8, 10, 12, 14, 16')

    fireEvent.click(screen.getByRole('button', { name: 'Invert' }))
    expect(input).toHaveValue('1, 3, 5, 7, 9, 11, 13, 15')
  })

  it('disables Even quick select on a 1-page PDF while keeping Odd and Invert enabled', async () => {
    mockDocPages(1)
    render(<SplitPage />)
    upload()

    await screen.findByTestId('pdf-page-1')
    fireEvent.click(screen.getByRole('button', { name: 'Pages' }))

    expect(screen.getByRole('button', { name: 'Odd' })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: 'Even' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Invert' })).not.toBeDisabled()
  })

  it('paginates Fixed ranges and Size tabs and resets window index on mode switches', async () => {
    mockDocPages(16)
    render(<SplitPage />)
    upload()

    await screen.findByTestId('pdf-page-1')
    fireEvent.click(screen.getByRole('button', { name: 'Fixed ranges' }))
    expect(screen.getByText('Pages 1–12 of 16')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Next pages' }))
    expect(screen.getByText('Pages 13–16 of 16')).toBeInTheDocument()
    expect(screen.getByTestId('pdf-page-16')).toBeInTheDocument()

    // Switching to Size tab resets window to page 1
    fireEvent.click(screen.getByRole('button', { name: 'Size' }))
    expect(screen.getByText('Pages 1–12 of 16')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next pages' }))
    expect(screen.getByText('Pages 13–16 of 16')).toBeInTheDocument()
    expect(screen.getByTestId('pdf-page-16')).toBeInTheDocument()
  })

  it('synchronizes scissor split and cut dividers with custom range cards and submits ranges', async () => {
    render(<SplitPage />)
    upload()

    const splitAfter2 = await screen.findByRole('button', {
      name: /Split between page 2 and page 3/i,
    })
    fireEvent.click(splitAfter2)

    expect(screen.getByText('Range 1')).toBeInTheDocument()
    expect(screen.getByText('Range 2')).toBeInTheDocument()
    expect(screen.getByLabelText('To', { selector: '#range-1-to' })).toHaveValue(2)
    expect(screen.getByLabelText('From', { selector: '#range-2-from' })).toHaveValue(3)

    // Click Submit -> sends mode=ranges, merge_ranges=false
    const submitBtn = screen.getByRole('button', { name: /Split PDF \(2 files\)/i })
    fireEvent.click(submitBtn)

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/split')
    expect(form.get('mode')).toBe('ranges')
    expect(form.get('merge_ranges')).toBe('false')
    expect(JSON.parse(String(form.get('ranges_json')))).toEqual([
      { from: 1, to: 2 },
      { from: 3, to: 6 },
    ])
  })

  it('re-seeds the untouched initial range to the full document when the count lands late', async () => {
    // Deferred document: the count hook stays unresolved while the user touches the range.
    // One shared promise for every getDocument call (count hook + previews load separately).
    let resolveDoc: (doc: { numPages: number; getPage: ReturnType<typeof vi.fn> }) => void = () => {}
    const docPromise = new Promise((resolve) => {
      resolveDoc = resolve
    })
    mocks.getDocument.mockImplementation(() => ({
      promise: docPromise,
      destroy: vi.fn(),
    }))

    render(<SplitPage />)
    upload()

    // Touching the To field captures an override seeded with the placeholder to=1.
    const toInput = await screen.findByLabelText('To', { selector: '#range-1-to' })
    fireEvent.change(toInput, { target: { value: '1' } })
    expect(toInput).toHaveValue(1)

    resolveDoc({ numPages: 6, getPage: vi.fn() })

    // The untouched placeholder re-seeds to the full range instead of submitting 1..1 only.
    await waitFor(() =>
      expect(screen.getByLabelText('To', { selector: '#range-1-to' })).toHaveValue(6),
    )
  }, 20000)

  it('merges adjacent ranges when the scissor Cut divider is clicked', async () => {
    render(<SplitPage />)
    upload()

    fireEvent.click(
      await screen.findByRole('button', { name: /Split between page 3 and page 4/i }),
    )
    expect(screen.getByText('Range 2')).toBeInTheDocument()

    const cutBtn = screen.getByRole('button', {
      name: /Remove split cut between page 3 and page 4/i,
    })
    fireEvent.click(cutBtn)

    expect(screen.queryByText('Range 2')).not.toBeInTheDocument()
    expect(screen.getByLabelText('To', { selector: '#range-1-to' })).toHaveValue(6)
  })

  it('validates open-ended ranges like 3- in Pages tab and separates zoom from selection', async () => {
    render(<SplitPage />)
    upload()

    await screen.findByTestId('pdf-page-1')
    fireEvent.click(screen.getByRole('button', { name: 'Pages' }))

    const input = screen.getByLabelText(/Pages to extract/i)
    fireEvent.change(input, { target: { value: '3-' } })

    // Zoom button on page 1 should open ZoomDialog WITHOUT toggling page 1 into the selection
    const zoomBtn = screen.getByRole('button', { name: 'Zoom Page 1' })
    fireEvent.click(zoomBtn)
    expect(screen.getByRole('dialog')).toHaveTextContent('Page 1 preview')
    expect(input).toHaveValue('3-')

    // Submit should succeed with mode=custom and pages_spec=3-
    const submitBtn = screen.getByRole('button', { name: /Extract 4 pages/i })
    expect(submitBtn).not.toBeDisabled()
    fireEvent.click(submitBtn)

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [, form] = mocks.submitJob.mock.calls[0]
    expect(form.get('mode')).toBe('custom')
    expect(form.get('pages_spec')).toBe('3-')
  })

  it('submits fixed interval and size-bounded splits', async () => {
    render(<SplitPage />)
    upload()

    await screen.findByTestId('pdf-page-1')
    fireEvent.click(screen.getByRole('button', { name: 'Fixed ranges' }))
    fireEvent.click(screen.getByRole('button', { name: '5 pgs' }))
    fireEvent.click(screen.getByRole('button', { name: /Split PDF \(2 files\)/i }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [, fixedForm] = mocks.submitJob.mock.calls[0]
    expect(fixedForm.get('mode')).toBe('fixed')
    expect(fixedForm.get('fixed_interval')).toBe('5')
  })

  it('submits size-bounded split in MB converted to KB', async () => {
    render(<SplitPage />)
    upload()

    await screen.findByTestId('pdf-page-1')
    fireEvent.click(screen.getByRole('button', { name: 'Size' }))
    fireEvent.click(screen.getByRole('button', { name: '2 MB' }))
    fireEvent.click(screen.getByRole('button', { name: /Split by size/i }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [, sizeForm] = mocks.submitJob.mock.calls[0]
    expect(sizeForm.get('mode')).toBe('size')
    expect(sizeForm.get('max_size_kb')).toBe('2048')
  })

  it('uses canvas-first layout with mobileQuickBar tabs and MobileSettingsSheet on mobile viewports', async () => {
    const originalMatchMedia = window.matchMedia
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('1023px'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    })

    try {
      render(<SplitPage />)
      upload()

      const quickBar = await screen.findByTestId('split-mobile-quick-bar')
      expect(await screen.findByTestId('pdf-page-1')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Custom ranges' })).not.toBeInTheDocument()

      const bottomBar = screen.getByTestId('mobile-bottom-bar')
      const settingsBtn = within(bottomBar).getByRole('button', { name: 'Split settings' })
      expect(settingsBtn).toBeInTheDocument()

      const modeGroup = within(quickBar).getByRole('group', { name: 'Split mode' })
      expect(within(modeGroup).getByRole('button', { name: 'Ranges' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )

      // Switch to Pages mode directly from mobileQuickBar
      fireEvent.click(within(modeGroup).getByRole('button', { name: 'Pages' }))
      expect(within(modeGroup).getByRole('button', { name: 'Pages' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(quickBar).getByTestId('split-mobile-summary')).toHaveTextContent(
        '0 pages selected',
      )

      // Switch to Size mode directly from mobileQuickBar
      fireEvent.click(within(modeGroup).getByRole('button', { name: 'Size' }))
      expect(within(modeGroup).getByRole('button', { name: 'Size' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(quickBar).getByTestId('split-mobile-summary')).toHaveTextContent('Max 2 MB')

      // Open MobileSettingsSheet and verify synced Size mode + Escape dismissal
      fireEvent.click(settingsBtn)
      const dialog = screen.getByRole('dialog', { name: 'Split settings' })
      expect(within(dialog).getByRole('button', { name: 'Size' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )

      fireEvent.keyDown(dialog, { key: 'Escape' })
      expect(screen.queryByRole('dialog', { name: 'Split settings' })).not.toBeInTheDocument()
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      })
    }
  })
})
