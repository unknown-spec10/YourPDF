import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  pdfPageCount: vi.fn(),
  getDocument: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  push: vi.fn(),
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: mocks.getDocument,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/add-page-numbers',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  mocks.pdfPageCount.mockImplementation((file: File | Blob, signal?: AbortSignal) =>
    actual.pdfPageCount(file, signal),
  )
  return {
    ...actual,
    submitJob: mocks.submitJob,
    pdfPageCount: (file: File | Blob, signal?: AbortSignal) => mocks.pdfPageCount(file, signal),
  }
})

vi.mock('@/components/pdf/PdfFirstPage', () => ({
  default: ({
    page,
    onClick,
    buttonAriaLabel,
  }: {
    page?: number
    onClick?: () => void
    buttonAriaLabel?: string
  }) => (
    <button type="button" aria-label={buttonAriaLabel} onClick={onClick} data-testid="mock-pdf-first-page" data-page={page}>
      Page {page}
    </button>
  ),
}))

vi.mock('@/components/pdf/PdfPagePreview', () => ({
  default: ({ page }: { page?: number }) => (
    <div data-testid="mock-pdf-page-preview" data-page={page}>
      Zoom Page {page}
    </div>
  ),
}))

vi.mock('@/components/PdfPreviewModal', () => ({
  default: () => <div data-testid="mock-pdf-preview-modal" />,
}))

vi.mock('@/components/tool/ZoomDialog', () => ({
  default: ({
    open,
    title,
    children,
  }: {
    open: boolean
    title: string
    children: React.ReactNode
  }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        {children}
      </div>
    ) : null,
}))

import AddPageNumbersPage from '../add-page-numbers/page'

function dropPdf(name = 'report.pdf') {
  const file = new File(['%PDF-1.4'], name, { type: 'application/pdf' })
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
}

function dropPdfs(names: string[]) {
  const files = names.map((name) => new File(['%PDF-1.4'], name, { type: 'application/pdf' }))
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

function makeBatchFetchMock(options?: { omitContentDisposition?: boolean }) {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    const form = init?.body as FormData
    const file = form.get('file') as File
    const headers = new Headers({
      'content-type': 'application/pdf',
    })
    if (!options?.omitContentDisposition) {
      headers.set('content-disposition', `attachment; filename="numbered_${file.name}"`)
    }
    return {
      ok: true,
      status: 200,
      headers,
      blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
    }
  })
}

describe('/add-page-numbers workspace', () => {
  let urlSeq = 0

  beforeEach(() => {
    vi.clearAllMocks()
    urlSeq = 0
    window.localStorage.clear()
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 4, getPage: vi.fn() }),
      destroy: vi.fn(),
    }))
    mocks.pdfPageCount.mockReset()
    mocks.pdfPageCount.mockImplementation(async (file: File | Blob, signal?: AbortSignal) => {
      const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
      return actual.pdfPageCount(file, signal)
    })
    mocks.submitJob.mockResolvedValue({
      ok: true,
      blob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
      headers: new Headers({ 'content-type': 'application/pdf' }),
    })
    URL.createObjectURL = vi.fn(() => `blob:mock-pdf-${++urlSeq}`)
    URL.revokeObjectURL = vi.fn()
  })

  it('exposes page mode, 2x3 visual placement grid, all 6 fonts, 5 colors, 6-72pt size, and 6-144pt margins', async () => {
    render(<AddPageNumbersPage />)
    dropPdf()

    // Page mode control
    const modeGroup = await screen.findByRole('group', { name: 'Page mode' })
    expect(within(modeGroup).getByRole('button', { name: 'Single page' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(modeGroup).getByRole('button', { name: 'Facing pages' })).toHaveAttribute('aria-pressed', 'false')

    // 2x3 visual placement grid
    const grid = screen.getByRole('group', { name: 'Page number position grid' })
    const cells = within(grid).getAllByRole('button')
    expect(cells).toHaveLength(6)
    expect(within(grid).getByRole('button', { name: 'Footer Center' })).toHaveAttribute('aria-pressed', 'true')

    // All 6 backend fonts visible by default
    const fontSelect = screen.getByLabelText('Font') as HTMLSelectElement
    const fontValues = Array.from(fontSelect.options).map((o) => o.value)
    expect(fontValues).toEqual([
      'Helvetica',
      'Helvetica-Bold',
      'Times-Roman',
      'Times-Bold',
      'Courier',
      'Courier-Bold',
    ])

    // All 5 backend colors
    const colorGroup = screen.getByRole('group', { name: 'Text Color' })
    expect(within(colorGroup).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
      'Gray',
      'Black',
      'Dark Blue',
      'Blue',
      'Red',
    ])

    // Font size slider 6..72
    const sizeSlider = screen.getByLabelText(/Font Size/) as HTMLInputElement
    expect(sizeSlider.min).toBe('6')
    expect(sizeSlider.max).toBe('72')

    // 4 margin presets + custom numeric margin input 6..144
    const marginPresets = screen.getByRole('group', { name: 'Margin presets' })
    expect(within(marginPresets).getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Small',
      'Recommended',
      'Large',
      'Wide',
    ])
    const marginInput = screen.getByLabelText('Margin (pt)') as HTMLInputElement
    expect(marginInput.min).toBe('6')
    expect(marginInput.max).toBe('144')
  })

  it('mirrors even pages in Facing pages mode across inline preview and ZoomDialog and hides overlay on skipped cover', async () => {
    render(<AddPageNumbersPage />)
    dropPdf()

    // Wait for page count (4 pages) to resolve inside the stepper
    const stepper = await screen.findByRole('group', { name: 'Preview page navigation' })
    await within(stepper).findByText('Page 1 of 4')

    // Enable Facing pages, activate Footer Right with template, and deactivate Footer Center
    fireEvent.click(screen.getByRole('button', { name: 'Facing pages' }))
    fireEvent.click(screen.getByRole('button', { name: 'Footer Right' }))
    fireEvent.change(screen.getByLabelText('Footer Right template'), {
      target: { value: 'Page {n} of {total}' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Footer Center' }))
    expect(screen.getByText(/Odd: Footer Right · Even: Footer Left/)).toBeInTheDocument()

    // Enable Skip cover -> page 1 has no overlay
    fireEvent.click(screen.getByRole('switch', { name: 'Skip cover' }))
    expect(screen.queryByTestId('page-number-preview-overlay')).not.toBeInTheDocument()
    expect(within(stepper).getByText('Odd · Skipped')).toBeInTheDocument()

    // Step to Page 2 (Even -> mirrored to bottom-left, numbered as Page 1 of 3)
    fireEvent.click(within(stepper).getByRole('button', { name: 'Next page' }))
    expect(within(stepper).getByText('Page 2 of 4')).toBeInTheDocument()
    expect(within(stepper).getByText('Even · Mirrored')).toBeInTheDocument()
    const evenOverlay = screen.getByTestId('page-number-preview-overlay')
    expect(evenOverlay).toHaveAttribute('data-position', 'bottom-left')
    expect(evenOverlay).toHaveTextContent('Page 1 of 3')

    // Open ZoomDialog and verify mirrored overlay and stepping to Page 3 (Odd -> bottom-right)
    fireEvent.click(screen.getByRole('button', { name: 'Zoom page number placement preview' }))
    const dialog = screen.getByRole('dialog', { name: 'Placement Live Zoom' })
    const zoomEvenOverlay = within(dialog).getByTestId('page-number-zoom-overlay')
    expect(zoomEvenOverlay).toHaveAttribute('data-position', 'bottom-left')
    expect(zoomEvenOverlay).toHaveTextContent('Page 1 of 3')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Next page' }))
    const zoomOddOverlay = within(dialog).getByTestId('page-number-zoom-overlay')
    expect(zoomOddOverlay).toHaveAttribute('data-position', 'bottom-right')
    expect(zoomOddOverlay).toHaveTextContent('Page 2 of 3')
    expect(within(dialog).getByText('Page 3 of 4')).toBeInTheDocument()
    expect(within(dialog).getByText('Odd · Primary')).toBeInTheDocument()
  })

  it('submits multi-zone slots, Bates options, page_mode, and expanded style options in FormData', async () => {
    render(<AddPageNumbersPage />)
    dropPdf('Q3_Report.pdf')

    const stepper = await screen.findByRole('group', { name: 'Preview page navigation' })
    await within(stepper).findByText('Page 1 of 4')

    fireEvent.click(screen.getByRole('button', { name: 'Facing pages' }))

    // Activate Header Left and set title
    fireEvent.click(screen.getByRole('button', { name: 'Header Left' }))
    fireEvent.change(screen.getByLabelText('Header Left template'), {
      target: { value: 'Q3 Compliance Report' },
    })

    // Activate Footer Right and insert {bates} chip
    fireEvent.click(screen.getByRole('button', { name: 'Footer Right' }))
    fireEvent.click(screen.getByRole('button', { name: '{bates}' }))

    // Deactivate default Footer Center
    fireEvent.click(screen.getByRole('button', { name: 'Footer Center' }))

    // Configure Bates prefix, digits, and start number
    fireEvent.change(screen.getByLabelText('Prefix'), { target: { value: 'EXH-' } })
    fireEvent.change(screen.getByLabelText('Digits'), { target: { value: '6' } })
    fireEvent.change(screen.getByLabelText('Start numbering at'), { target: { value: '1' } })
    expect(screen.getByTestId('bates-live-example')).toHaveTextContent('EXH-000001')

    // Verify both overlays render simultaneously in live preview
    expect(screen.getByTestId('preview-slot-top-left')).toHaveTextContent('Q3 Compliance Report')
    expect(screen.getByTestId('preview-slot-bottom-right')).toHaveTextContent('EXH-000001')

    fireEvent.change(screen.getByLabelText('Font'), { target: { value: 'Times-Bold' } })
    fireEvent.click(screen.getByRole('button', { name: 'Red' }))
    fireEvent.change(screen.getByLabelText(/Font Size/), { target: { value: '24' } })
    fireEvent.change(screen.getByLabelText('Margin (pt)'), { target: { value: '72' } })

    fireEvent.click(screen.getByRole('button', { name: 'Apply Bates Numbers' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/add-page-numbers')
    expect(formData.get('page_mode')).toBe('facing')
    expect(JSON.parse(String(formData.get('slots')))).toEqual({
      'top-left': 'Q3 Compliance Report',
      'bottom-right': '{bates}',
    })
    expect(formData.get('bates_prefix')).toBe('EXH-')
    expect(formData.get('bates_digits')).toBe('6')
    expect(formData.get('font_name')).toBe('Times-Bold')
    expect(formData.get('color')).toBe('red')
    expect(formData.get('font_size')).toBe('24')
    expect(formData.get('margin')).toBe('72')
  })

  it('stamps ordered multi-file packets through per-file requests with continuous numbering', async () => {
    const fetchMock = makeBatchFetchMock({ omitContentDisposition: true })
    vi.stubGlobal('fetch', fetchMock)

    render(<AddPageNumbersPage />)
    dropPdfs(['exhibit_a.pdf', 'exhibit_b.pdf', 'exhibit_c.pdf'])

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Process 3 files' })).toBeInTheDocument()
    const continuousSwitch = screen.getByRole('switch', {
      name: /Continuous numbering across batch/,
    })
    expect(continuousSwitch).toHaveAttribute('aria-checked', 'true')

    fireEvent.change(screen.getByLabelText('Footer Center template'), {
      target: { value: '{bates}' },
    })
    fireEvent.change(screen.getByLabelText('Prefix'), { target: { value: 'EXH-' } })
    fireEvent.change(screen.getByLabelText('Digits'), { target: { value: '6' } })

    fireEvent.click(screen.getByRole('button', { name: 'Process 3 files' }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(3))

    const downloadLinks = screen
      .getAllByRole('link', { name: /Download/i })
      .map((link) => link.getAttribute('download'))
    expect(downloadLinks.sort()).toEqual([
      'numbered_exhibit_a.pdf',
      'numbered_exhibit_b.pdf',
      'numbered_exhibit_c.pdf',
    ])

    const byName = new Map<string, FormData>()
    for (const [url, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) {
      expect(url).toContain('/api/v1/add-page-numbers')
      expect(url).not.toContain('/batch-bates')
      const form = init.body as FormData
      const file = form.get('file') as File
      byName.set(file.name, form)
    }
    expect([...byName.keys()].sort()).toEqual([
      'exhibit_a.pdf',
      'exhibit_b.pdf',
      'exhibit_c.pdf',
    ])
    const expected = [
      ['exhibit_a.pdf', '1', '1'],
      ['exhibit_b.pdf', '5', '2'],
      ['exhibit_c.pdf', '9', '3'],
    ] as const
    for (const [name, start, fileN] of expected) {
      const form = byName.get(name)!
      expect(JSON.parse(String(form.get('slots')))).toEqual({ 'bottom-center': '{bates}' })
      expect(form.get('bates_prefix')).toBe('EXH-')
      expect(form.get('bates_digits')).toBe('6')
      expect(form.get('start_number')).toBe(start)
      expect(form.get('total_number')).toBe('12')
      expect(form.get('file_n')).toBe(fileN)
    }
  })

  it('defaults multi-file batches to continuous numbering and restarts per file when toggled off', async () => {
    const fetchMock = makeBatchFetchMock({ omitContentDisposition: true })
    vi.stubGlobal('fetch', fetchMock)

    render(<AddPageNumbersPage />)
    dropPdfs(['one.pdf', 'two.pdf'])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    const continuousSwitch = await screen.findByRole('switch', {
      name: /Continuous numbering across batch/,
    })
    expect(continuousSwitch).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(continuousSwitch)
    expect(continuousSwitch).toHaveAttribute('aria-checked', 'false')

    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    for (const [, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) {
      const form = init.body as FormData
      expect(form.get('start_number')).toBe('1')
      expect(form.get('total_number')).toBeNull()
    }
    const downloadLinks = screen
      .getAllByRole('link', { name: /Download/i })
      .map((link) => link.getAttribute('download'))
    expect(downloadLinks.sort()).toEqual(['numbered_one.pdf', 'numbered_two.pdf'])
  })

  it('shows Bates and Date controls on demand, hides Single-Pass Engine, and keeps Start numbering at in primary controls', async () => {
    render(<AddPageNumbersPage />)
    dropPdf('report.pdf')
    await screen.findByText('report.pdf')

    // No internal jargon in settings header; Start numbering at is immediately visible
    expect(screen.queryByText(/Single-Pass Engine/i)).not.toBeInTheDocument()
    expect(screen.getByLabelText('Start numbering at')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add Page Numbers' })).toBeInTheDocument()

    // Bates Sequence and Date format start hidden
    expect(screen.queryByLabelText('Prefix')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Date format')).not.toBeInTheDocument()

    // Optional Bates disclosure can be toggled manually
    const batesDisclosure = screen.getByRole('button', { name: 'Bates Sequence' })
    expect(batesDisclosure).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(batesDisclosure)
    expect(screen.getByLabelText('Prefix')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Bates Sequence' }))
    expect(screen.queryByLabelText('Prefix')).not.toBeInTheDocument()

    // Inserting {bates} automatically reveals Bates Sequence and switches submit CTA
    fireEvent.click(screen.getByRole('button', { name: '{bates}' }))
    expect(screen.getByLabelText('Prefix')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Apply Bates Numbers' })).toBeInTheDocument()

    // Inserting {date} reveals Date format; removing {date} hides it while preserving value
    fireEvent.click(screen.getByRole('button', { name: '{date}' }))
    const dateSelect = screen.getByLabelText('Date format') as HTMLSelectElement
    fireEvent.change(dateSelect, { target: { value: 'MM/DD/YYYY' } })
    expect(dateSelect.value).toBe('MM/DD/YYYY')

    const templateInput = screen.getByLabelText('Footer Center template')
    fireEvent.change(templateInput, { target: { value: 'Page {n} of {total}' } })
    expect(screen.queryByLabelText('Date format')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Prefix')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add Page Numbers' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '{date}' }))
    expect((screen.getByLabelText('Date format') as HTMLSelectElement).value).toBe('MM/DD/YYYY')
  })

  it('normalizes cleared Pages to number to all when calculating continuous batch offsets', async () => {
    const fetchMock = makeBatchFetchMock()
    vi.stubGlobal('fetch', fetchMock)

    render(<AddPageNumbersPage />)
    dropPdfs(['first.pdf', 'second.pdf', 'third.pdf'])

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    expect(
      await screen.findByRole('switch', { name: /Continuous numbering across batch/ }),
    ).toHaveAttribute('aria-checked', 'true')
    fireEvent.change(screen.getByLabelText('Pages to number'), { target: { value: '' } })

    fireEvent.click(screen.getByRole('button', { name: 'Process 3 files' }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(3))

    const byName = new Map<string, FormData>()
    for (const [, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) {
      const form = init.body as FormData
      const file = form.get('file') as File
      byName.set(file.name, form)
    }

    expect(byName.get('first.pdf')?.get('pages')).toBe('all')
    expect(byName.get('first.pdf')?.get('start_number')).toBe('1')
    expect(byName.get('first.pdf')?.get('total_number')).toBe('12')

    expect(byName.get('second.pdf')?.get('pages')).toBe('all')
    expect(byName.get('second.pdf')?.get('start_number')).toBe('5')
    expect(byName.get('second.pdf')?.get('total_number')).toBe('12')

    expect(byName.get('third.pdf')?.get('pages')).toBe('all')
    expect(byName.get('third.pdf')?.get('start_number')).toBe('9')
    expect(byName.get('third.pdf')?.get('total_number')).toBe('12')
  })

  it('isolates an unreadable PDF in continuous batch mode while completing readable files with a warning', async () => {
    const baseFetchMock = makeBatchFetchMock()
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/api/v1/pdf-info')) {
        return {
          ok: false,
          status: 422,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({ detail: 'Encrypted PDF' }),
        }
      }
      return baseFetchMock(url, init)
    })
    vi.stubGlobal('fetch', fetchMock)

    mocks.getDocument.mockImplementation((arg?: { data?: Uint8Array }) => {
      const text = arg?.data ? new TextDecoder().decode(arg.data) : ''
      if (text.includes('LOCKED')) {
        return {
          promise: Promise.reject(new Error('Password required')),
          destroy: vi.fn(),
        }
      }
      return {
        promise: Promise.resolve({ numPages: 4, getPage: vi.fn() }),
        destroy: vi.fn(),
      }
    })

    render(<AddPageNumbersPage />)
    const files = [
      new File(['%PDF-1.4'], 'exhibit_1.pdf', { type: 'application/pdf' }),
      new File(['%PDF-LOCKED'], 'locked_exhibit.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'exhibit_3.pdf', { type: 'application/pdf' }),
    ]
    const dropzone = screen.getByRole('button', { name: /drop/i })
    fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    expect(
      await screen.findByRole('switch', { name: /Continuous numbering across batch/ }),
    ).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Process 3 files' }))

    await waitFor(() => expect(baseFetchMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))

    // Locked PDF failed with an unlock message, and a warning banner notes the skipped file
    expect(
      await screen.findByText(
        /Could not read the page count for "locked_exhibit\.pdf" needed for continuous numbering\. Unlock or repair it first\./,
      ),
    ).toBeInTheDocument()
    expect(
      await screen.findByText(
        /Excluded unreadable file "locked_exhibit\.pdf" from continuous sequence offsets\./,
      ),
    ).toBeInTheDocument()

    const byName = new Map<string, FormData>()
    for (const [, init] of baseFetchMock.mock.calls as Array<[string, RequestInit]>) {
      const form = init.body as FormData
      const file = form.get('file') as File
      byName.set(file.name, form)
    }

    expect(byName.has('locked_exhibit.pdf')).toBe(false)
    expect(byName.get('exhibit_1.pdf')?.get('start_number')).toBe('1')
    expect(byName.get('exhibit_1.pdf')?.get('total_number')).toBe('8')
    expect(byName.get('exhibit_3.pdf')?.get('start_number')).toBe('5')
    expect(byName.get('exhibit_3.pdf')?.get('total_number')).toBe('8')
 
    // Removing the unreadable row clears the stale warning immediately.
    fireEvent.click(screen.getByRole('button', { name: 'Remove locked_exhibit.pdf' }))
    expect(
      screen.queryByText(/Excluded unreadable file "locked_exhibit\.pdf"/),
    ).not.toBeInTheDocument()
  })

  it('guards Remove, Replace, and beforeunload when settings are modified, and clears on completion', async () => {
    render(<AddPageNumbersPage />)
    dropPdf('report.pdf')
    await screen.findByText('report.pdf')

    const isUnloadPrevented = () => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }

    // Clean defaults: no beforeunload and Remove file proceeds immediately
    expect(isUnloadPrevented()).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()

    // Re-load and modify color -> dirty guard activates for beforeunload, Remove, and Replace
    dropPdf('report.pdf')
    await screen.findByText('report.pdf')

    fireEvent.click(screen.getByRole('button', { name: 'Red' }))
    expect(isUnloadPrevented()).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))

    const replaceInput = [...document.querySelectorAll('input[type="file"]')].at(
      -1,
    ) as HTMLInputElement
    fireEvent.change(replaceInput, {
      target: { files: [new File(['%PDF-1.4'], 'next.pdf', { type: 'application/pdf' })] },
    })
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    expect(
      screen.getByText(
        /Replacing report\.pdf with next\.pdf will discard your unsaved changes in Add Page Numbers\./,
      ),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))

    // Submitting and completing clears the dirty guard
    mocks.submitJob.mockResolvedValueOnce({
      ok: true,
      status: 200,
      blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
      headers: new Headers({
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="numbered_report.pdf"',
      }),
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add Page Numbers' }))
    expect(await screen.findByText('Page Numbers Added!')).toBeInTheDocument()
    expect(isUnloadPrevented()).toBe(false)
  })

  it('activates and clears dirty guard when toggling each numbering setting away from and back to default', async () => {
    render(<AddPageNumbersPage />)
    dropPdf('report.pdf')
    await screen.findByText('report.pdf')

    const isUnloadPrevented = () => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }

    // pageMode
    fireEvent.click(screen.getByText('Facing pages'))
    expect(isUnloadPrevented()).toBe(true)
    fireEvent.click(screen.getByText('Single page'))
    expect(isUnloadPrevented()).toBe(false)

    // zone toggle on and back off
    fireEvent.click(screen.getByLabelText('Header Left'))
    expect(isUnloadPrevented()).toBe(true)
    fireEvent.click(screen.getByLabelText('Header Left'))
    expect(isUnloadPrevented()).toBe(false)

    // skipFirst
    const skipToggle = document.getElementById('skip-cover-toggle') as HTMLButtonElement
    fireEvent.click(skipToggle)
    expect(isUnloadPrevented()).toBe(true)
    fireEvent.click(skipToggle)
    expect(isUnloadPrevented()).toBe(false)

    // pages
    const pagesInput = screen.getByLabelText('Pages to number')
    fireEvent.change(pagesInput, { target: { value: '2-4' } })
    expect(isUnloadPrevented()).toBe(true)
    fireEvent.change(pagesInput, { target: { value: 'all' } })
    expect(isUnloadPrevented()).toBe(false)

    // startNumber
    const startInput = screen.getByLabelText('Start numbering at')
    fireEvent.change(startInput, { target: { value: '5' } })
    expect(isUnloadPrevented()).toBe(true)
    fireEvent.change(startInput, { target: { value: '1' } })
    expect(isUnloadPrevented()).toBe(false)

    // zone template
    const templateInput = screen.getByLabelText('Footer Center template')
    fireEvent.change(templateInput, { target: { value: 'P{n}' } })
    expect(isUnloadPrevented()).toBe(true)
    fireEvent.change(templateInput, { target: { value: 'Page {n} of {total}' } })
    expect(isUnloadPrevented()).toBe(false)

    // batesPrefix (expand optional Bates disclosure first)
    fireEvent.click(screen.getByRole('button', { name: 'Bates Sequence' }))
    const prefixInput = screen.getByLabelText('Prefix')
    fireEvent.change(prefixInput, { target: { value: 'EXH-' } })
    expect(isUnloadPrevented()).toBe(true)
    fireEvent.change(prefixInput, { target: { value: '' } })
    expect(isUnloadPrevented()).toBe(false)

    // margin & marginInput
    const marginInput = screen.getByLabelText('Margin (pt)')
    fireEvent.change(marginInput, { target: { value: '54' } })
    expect(isUnloadPrevented()).toBe(true)
    fireEvent.change(marginInput, { target: { value: '36' } })
    expect(isUnloadPrevented()).toBe(false)

    // fontName
    const fontSelect = screen.getByLabelText('Font')
    fireEvent.change(fontSelect, { target: { value: 'Courier' } })
    expect(isUnloadPrevented()).toBe(true)
    fireEvent.change(fontSelect, { target: { value: 'Helvetica' } })
    expect(isUnloadPrevented()).toBe(false)

    // fontSize
    const sizeSlider = screen.getByLabelText(/Font Size/)
    fireEvent.change(sizeSlider, { target: { value: '16' } })
    expect(isUnloadPrevented()).toBe(true)
    fireEvent.change(sizeSlider, { target: { value: '10' } })
    expect(isUnloadPrevented()).toBe(false)

    // color
    fireEvent.click(screen.getByLabelText('Red'))
    expect(isUnloadPrevented()).toBe(true)
    fireEvent.click(screen.getByLabelText('Gray'))
    expect(isUnloadPrevented()).toBe(false)
  })

  it('keeps multi-zone numbering intact when mobile quick presets add or focus a zone', async () => {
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
      render(<AddPageNumbersPage />)
      dropPdf('report.pdf')

      const quickBar = await screen.findByTestId('add-page-numbers-mobile-quick-bar')
      await screen.findByRole('button', { name: 'Numbering settings' })

      // Add a second active zone in the mobile settings sheet, then dismiss it.
      fireEvent.click(screen.getByRole('button', { name: 'Numbering settings' }))
      let dialog = screen.getByRole('dialog', { name: 'Numbering settings' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Header Left' }))
      expect(within(dialog).getByRole('button', { name: 'Header Left' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(dialog).getByRole('button', { name: 'Footer Center' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      fireEvent.change(within(dialog).getByLabelText('Header Left template'), {
        target: { value: 'CONFIDENTIAL' },
      })
      fireEvent.keyDown(dialog, { key: 'Escape' })

      expect(within(quickBar).getByTestId('add-page-numbers-mobile-summary')).toHaveTextContent(
        '2 active zones',
      )
      expect(within(quickBar).getByRole('button', { name: 'Footer Center' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )

      // Tapping a non-active quick preset adds it to the multi-zone layout instead of replacing it.
      fireEvent.click(within(quickBar).getByRole('button', { name: 'Header Right' }))
      expect(within(quickBar).getByRole('button', { name: 'Header Right' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(quickBar).getByRole('button', { name: 'Footer Center' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(quickBar).getByTestId('add-page-numbers-mobile-summary')).toHaveTextContent(
        '3 active zones',
      )

      // All three zones remain configured in the settings sheet.
      fireEvent.click(screen.getByRole('button', { name: 'Numbering settings' }))
      dialog = screen.getByRole('dialog', { name: 'Numbering settings' })
      expect(within(dialog).getByRole('button', { name: 'Header Left' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(dialog).getByRole('button', { name: 'Footer Center' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(dialog).getByRole('button', { name: 'Header Right' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(dialog).getByLabelText('Header Right template')).toHaveValue(
        'CONFIDENTIAL',
      )
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      })
    }
  })

  it('uses canvas-first layout with mobileQuickBar presets and MobileSettingsSheet on mobile viewports', async () => {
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
      render(<AddPageNumbersPage />)
      dropPdf('report.pdf')

      const quickBar = await screen.findByTestId('add-page-numbers-mobile-quick-bar')
      expect(screen.getByText('02 — Placement preview')).toBeInTheDocument()
      expect(screen.queryByLabelText('Footer Center template')).not.toBeInTheDocument()

      const bottomBar = screen.getByTestId('mobile-bottom-bar')
      const settingsBtn = within(bottomBar).getByRole('button', { name: 'Numbering settings' })
      expect(settingsBtn).toBeInTheDocument()

      expect(within(quickBar).getByRole('button', { name: 'Footer Center' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(quickBar).getByTestId('add-page-numbers-mobile-summary')).toHaveTextContent(
        'Footer Center',
      )

      // Tap Header Right preset -> updates active slot summary and carries template
      fireEvent.click(within(quickBar).getByRole('button', { name: 'Header Right' }))
      expect(within(quickBar).getByRole('button', { name: 'Header Right' })).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      expect(within(quickBar).getByTestId('add-page-numbers-mobile-summary')).toHaveTextContent(
        'Header Right',
      )

      // Open MobileSettingsSheet and verify synced active slot + Escape dismissal
      fireEvent.click(settingsBtn)
      const dialog = screen.getByRole('dialog', { name: 'Numbering settings' })
      expect(within(dialog).getByLabelText('Header Right template')).toHaveValue(
        'Page {n} of {total}',
      )

      fireEvent.keyDown(dialog, { key: 'Escape' })
      expect(
        screen.queryByRole('dialog', { name: 'Numbering settings' }),
      ).not.toBeInTheDocument()
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: originalMatchMedia,
      })
    }
  })

  it('pre-scans valid PDFs with bounded slices and parses each file once on batch start', async () => {
    const fetchMock = makeBatchFetchMock()
    vi.stubGlobal('fetch', fetchMock)

    render(<AddPageNumbersPage />)
    const validPdf = [
      '%PDF-1.7',
      '1 0 obj << /Type /Catalog >> endobj',
      'trailer << /Size 2 /Root 1 0 R >>',
      'startxref',
      '42',
      '%%EOF',
    ].join('\n')
    const files = ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf'].map(
      (name) => new File([validPdf], name, { type: 'application/pdf' }),
    )
    const arrayBufferSpies = files.map((f) =>
      vi.spyOn(f, 'arrayBuffer').mockResolvedValue(new TextEncoder().encode(validPdf).buffer),
    )
    const sliceSpies = files.map((f) => vi.spyOn(f, 'slice'))

    const dropzone = screen.getByRole('button', { name: /drop/i })
    fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    // Valid unencrypted PDFs are classified from head/tail slices without parsing or full reads.
    await waitFor(() => {
      for (const spy of sliceSpies) {
        expect(spy).toHaveBeenCalledTimes(1)
      }
    })
    expect(mocks.getDocument).not.toHaveBeenCalled()
    for (const spy of arrayBufferSpies) {
      expect(spy).not.toHaveBeenCalled()
    }

    fireEvent.click(screen.getByRole('button', { name: 'Process 4 files' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(4))

    // Batch page counts parse each file once (concurrency-bounded) rather than twice.
    for (const spy of arrayBufferSpies) {
      expect(spy).toHaveBeenCalledTimes(1)
    }
    expect(mocks.getDocument).toHaveBeenCalledTimes(4)

    const byName = new Map<string, FormData>()
    for (const [, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) {
      const form = init.body as FormData
      const file = form.get('file') as File
      byName.set(file.name, form)
    }
    expect(byName.get('a.pdf')?.get('start_number')).toBe('1')
    expect(byName.get('b.pdf')?.get('start_number')).toBe('5')
    expect(byName.get('c.pdf')?.get('start_number')).toBe('9')
    expect(byName.get('d.pdf')?.get('start_number')).toBe('13')
    expect(byName.get('d.pdf')?.get('total_number')).toBe('16')
  })

  it('caps concurrent batch page-count parses at 2 across all active useBatchJob workers', async () => {
    const fetchMock = makeBatchFetchMock()
    vi.stubGlobal('fetch', fetchMock)

    // Hold BatchQueuePanel's pre-scan pending so the batch starts before pre-scan finishes.
    mocks.getDocument.mockImplementation(() => ({
      promise: new Promise(() => {}),
      destroy: vi.fn(),
    }))

    let activeCount = 0
    let maxActiveCount = 0
    const pendingResolvers: Array<() => void> = []
    mocks.pdfPageCount.mockImplementation(
      () =>
        new Promise<number | null>((resolve) => {
          activeCount += 1
          maxActiveCount = Math.max(maxActiveCount, activeCount)
          pendingResolvers.push(() => {
            activeCount -= 1
            resolve(3)
          })
        }),
    )

    render(<AddPageNumbersPage />)
    dropPdfs(['f1.pdf', 'f2.pdf', 'f3.pdf', 'f4.pdf', 'f5.pdf', 'f6.pdf'])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Process 6 files' }))

    // Wait for the pool to saturate at its cap of 2 despite LIGHT_BATCH_CONCURRENCY = 3.
    await waitFor(() => expect(pendingResolvers).toHaveLength(2))
    await Promise.resolve()
    expect(maxActiveCount).toBe(2)
    expect(mocks.pdfPageCount).toHaveBeenCalledTimes(2)

    // Drain the pool one task at a time and assert concurrency never exceeds 2.
    while (fetchMock.mock.calls.length < 6) {
      const next = pendingResolvers.shift()
      if (next) {
        next()
      }
      await new Promise((r) => setTimeout(r, 5))
      expect(maxActiveCount).toBeLessThanOrEqual(2)
    }

    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(6))
    expect(maxActiveCount).toBe(2)
    expect(mocks.pdfPageCount).toHaveBeenCalledTimes(6)

    const byName = new Map<string, FormData>()
    for (const [, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) {
      const form = init.body as FormData
      const file = form.get('file') as File
      byName.set(file.name, form)
    }
    expect(byName.get('f1.pdf')?.get('start_number')).toBe('1')
    expect(byName.get('f6.pdf')?.get('start_number')).toBe('16')
    expect(byName.get('f6.pdf')?.get('total_number')).toBe('18')
  })

  it('skips pdfPageCount in batch mode when active slots contain only non-sequence tokens', async () => {
    const fetchMock = makeBatchFetchMock()
    vi.stubGlobal('fetch', fetchMock)

    render(<AddPageNumbersPage />)
    dropPdfs(['alpha.pdf', 'beta.pdf', 'gamma.pdf'])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    expect(
      await screen.findByRole('switch', { name: /Continuous numbering across batch/ }),
    ).toHaveAttribute('aria-checked', 'true')

    fireEvent.change(screen.getByLabelText('Footer Center template'), {
      target: { value: '{filename} - {date} - File {file_n} - Confidential' },
    })
    mocks.pdfPageCount.mockClear()

    fireEvent.click(screen.getByRole('button', { name: 'Process 3 files' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(3))

    expect(mocks.pdfPageCount).not.toHaveBeenCalled()
    const byName = new Map<string, FormData>()
    for (const [, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) {
      const form = init.body as FormData
      const file = form.get('file') as File
      byName.set(file.name, form)
    }
    expect(byName.get('alpha.pdf')?.get('file_n')).toBe('1')
    expect(byName.get('beta.pdf')?.get('file_n')).toBe('2')
    expect(byName.get('gamma.pdf')?.get('file_n')).toBe('3')
    expect(byName.get('alpha.pdf')?.get('total_number')).toBeNull()
  })

  it('skips /api/v1/pdf-info for PasswordException PDFs in batch mode while preserving unlock error and warning banner', async () => {
    const baseFetchMock = makeBatchFetchMock()
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => baseFetchMock(url, init))
    vi.stubGlobal('fetch', fetchMock)

    const passwordErr = Object.assign(new Error('No password given'), {
      name: 'PasswordException',
    })
    mocks.getDocument.mockImplementation((arg?: { data?: Uint8Array }) => {
      const text = arg?.data ? new TextDecoder().decode(arg.data) : ''
      if (text.includes('ENCRYPTED')) {
        return {
          promise: Promise.reject(passwordErr),
          destroy: vi.fn(),
        }
      }
      return {
        promise: Promise.resolve({ numPages: 4, getPage: vi.fn() }),
        destroy: vi.fn(),
      }
    })

    render(<AddPageNumbersPage />)
    const files = [
      new File(['%PDF-1.4'], 'exhibit_1.pdf', { type: 'application/pdf' }),
      new File(['%PDF-ENCRYPTED'], 'encrypted_exhibit.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'exhibit_3.pdf', { type: 'application/pdf' }),
    ]
    const dropzone = screen.getByRole('button', { name: /drop/i })
    fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Process 3 files' }))

    await waitFor(() => expect(baseFetchMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))

    // Zero /api/v1/pdf-info uploads for PasswordException PDFs.
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('/api/v1/pdf-info')),
    ).toBe(false)

    expect(
      await screen.findByText(
        /Could not read the page count for "encrypted_exhibit\.pdf" needed for continuous numbering\. Unlock or repair it first\./,
      ),
    ).toBeInTheDocument()
    expect(
      await screen.findByText(
        /Excluded unreadable file "encrypted_exhibit\.pdf" from continuous sequence offsets\./,
      ),
    ).toBeInTheDocument()
  })

  it('aborts in-flight page-count lookups on batch cancel and does not poison pageCountCacheRef on retry', async () => {
    const fetchMock = makeBatchFetchMock()
    vi.stubGlobal('fetch', fetchMock)

    mocks.getDocument.mockImplementation(() => ({
      promise: new Promise(() => {}),
      destroy: vi.fn(),
    }))

    const seenSignals: AbortSignal[] = []
    mocks.pdfPageCount.mockImplementation(
      (_file: File | Blob, signal?: AbortSignal) =>
        new Promise<number | null>((resolve) => {
          if (signal) {
            seenSignals.push(signal)
            if (signal.aborted) {
              resolve(null)
              return
            }
            signal.addEventListener('abort', () => resolve(null), { once: true })
          }
        }),
    )

    render(<AddPageNumbersPage />)
    dropPdfs(['one.pdf', 'two.pdf', 'three.pdf'])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Process 3 files' }))
    await waitFor(() => expect(seenSignals).toHaveLength(2))
    expect(seenSignals.every((s) => !s.aborted)).toBe(true)

    // Cancel mid-scan: all active pool AbortControllers abort immediately.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(seenSignals.every((s) => s.aborted)).toBe(true))
    expect(fetchMock).not.toHaveBeenCalled()

    // Retry: aborted lookups were not cached, so fresh page counts resolve cleanly.
    mocks.pdfPageCount.mockResolvedValue(4)
    const restartButton = await screen.findByRole('button', { name: /Resume 3 files/i })
    fireEvent.click(restartButton)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(3))

    const byName = new Map<string, FormData>()
    for (const [, init] of fetchMock.mock.calls as Array<[string, RequestInit]>) {
      const form = init.body as FormData
      const file = form.get('file') as File
      byName.set(file.name, form)
    }
    expect(byName.get('one.pdf')?.get('start_number')).toBe('1')
    expect(byName.get('two.pdf')?.get('start_number')).toBe('5')
    expect(byName.get('three.pdf')?.get('start_number')).toBe('9')
    expect(byName.get('three.pdf')?.get('total_number')).toBe('12')
  })
})
