import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  getDocument: vi.fn(),
  takeFile: vi.fn(),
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
  takeFile: mocks.takeFile,
  takeFiles: async (path: string) => {
    const file = await mocks.takeFile(path)
    return file ? [file] : []
  },
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    submitJob: mocks.submitJob,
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

describe('/add-page-numbers workspace', () => {
  let urlSeq = 0

  beforeEach(() => {
    vi.clearAllMocks()
    urlSeq = 0
    window.localStorage.clear()
    mocks.takeFile.mockResolvedValue(null)
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 4, getPage: vi.fn() }),
      destroy: vi.fn(),
    }))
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

    fireEvent.click(screen.getByRole('button', { name: 'Apply Headers, Footers & Bates' }))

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

  it('submits ordered multi-file packets to /api/v1/add-page-numbers/batch-bates when continuous Bates is enabled', async () => {
    mocks.submitJob.mockResolvedValueOnce({
      ok: true,
      status: 200,
      blob: async () => new Blob(['PK\x03\x04'], { type: 'application/zip' }),
      headers: new Headers({
        'content-type': 'application/zip',
        'content-disposition': 'attachment; filename="bates_exhibit_a.zip"',
      }),
    })

    render(<AddPageNumbersPage />)
    const files = [
      new File(['%PDF-1.4'], 'exhibit_a.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'exhibit_b.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'exhibit_c.pdf', { type: 'application/pdf' }),
    ]
    const dropzone = screen.getByRole('button', { name: /drop/i })
    fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })

    const batchList = await screen.findByRole('list', { name: 'Ordered batch files' })
    expect(within(batchList).getByText('exhibit_a.pdf')).toBeInTheDocument()
    expect(within(batchList).getByText('exhibit_b.pdf')).toBeInTheDocument()
    expect(within(batchList).getByText('exhibit_c.pdf')).toBeInTheDocument()

    // Continuous Bates switch is enabled by default for multi-file packets
    const continuousSwitch = screen.getByRole('switch', {
      name: /Continuous Bates across batch/,
    })
    expect(continuousSwitch).toHaveAttribute('aria-checked', 'true')

    // Reorder exhibit_b.pdf up to first position
    fireEvent.click(screen.getByRole('button', { name: 'Move exhibit_b.pdf up' }))

    fireEvent.change(screen.getByLabelText('Prefix'), { target: { value: 'EXH-' } })
    fireEvent.change(screen.getByLabelText('Footer Center template'), {
      target: { value: '{bates}' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Apply Continuous Bates (3 PDFs)' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/add-page-numbers/batch-bates')
    const uploadedNames = formData
      .getAll('files')
      .map((entry) => (entry instanceof File ? entry.name : String(entry)))
    expect(uploadedNames).toEqual(['exhibit_b.pdf', 'exhibit_a.pdf', 'exhibit_c.pdf'])
    expect(formData.get('bates_prefix')).toBe('EXH-')
    expect(formData.get('bates_digits')).toBe('6')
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
    fireEvent.click(screen.getByRole('button', { name: 'Apply Headers, Footers & Bates' }))
    expect(await screen.findByText('Headers, Footers & Numbers Added!')).toBeInTheDocument()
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

    // batesPrefix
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
})
