import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { zipSync } from 'fflate'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getDocument: vi.fn(),
  routerPush: vi.fn(),
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: mocks.getDocument,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.routerPush }),
  usePathname: () => '/pdf-to-images',
}))

vi.mock('@/components/pdf/PdfFirstPage', () => ({
  default: () => <div data-testid="pdf-first-page" />,
}))

import PdfToImagesPage from '../pdf-to-images/page'

beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value: function showModal(this: HTMLDialogElement) {
      this.open = true
    },
  })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value: function close(this: HTMLDialogElement) {
      if (!this.open) return
      this.open = false
      this.dispatchEvent(new Event('close'))
    },
  })
})

function uploadPdf(name = 'report.pdf') {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement
  const file = new File(['%PDF-1.4\n'], name, { type: 'application/pdf' })
  fireEvent.change(input, { target: { files: [file] } })
  return file
}

function mockDocPages(numPages: number) {
  mocks.getDocument.mockImplementation(() => ({
    promise: Promise.resolve({ numPages, getPage: vi.fn() }),
    destroy: vi.fn(),
  }))
}

describe('PdfToImagesPage', () => {
  let urlSeq = 0

  beforeEach(() => {
    urlSeq = 0
    mocks.getDocument.mockReset()
    mockDocPages(4)
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++urlSeq}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('shows mode toggle, PNG/JPG/WebP without JPEG, quality slider & presets, and hides DPI in extract mode', async () => {
    render(<PdfToImagesPage />)
    uploadPdf()

    expect(await screen.findByRole('button', { name: 'Pages to Images' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Extract Images' })).toBeInTheDocument()

    // Format buttons: PNG, JPG, WebP (no duplicate JPEG)
    expect(screen.getByRole('button', { name: 'PNG' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'JPG' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'WebP' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'JPEG' })).not.toBeInTheDocument()

    // Quality slider hidden for PNG, shown for JPG and WebP
    expect(screen.queryByLabelText('Image quality')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'WebP' }))
    expect(screen.getByLabelText('Image quality')).toHaveValue('85')

    fireEvent.click(screen.getByRole('button', { name: 'Normal (75)' }))
    expect(screen.getByLabelText('Image quality')).toHaveValue('75')
    fireEvent.click(screen.getByRole('button', { name: 'High (90)' }))
    expect(screen.getByLabelText('Image quality')).toHaveValue('90')

    // DPI visible in Pages to Images mode, hidden in Extract Images mode
    expect(screen.getByText('Resolution (DPI)')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Extract Images' }))
    expect(screen.queryByText('Resolution (DPI)')).not.toBeInTheDocument()
  })

  it('disables submit when overBudget in pages mode and re-enables when switching to extract or narrowing pages', async () => {
    mockDocPages(150)
    render(<PdfToImagesPage />)
    uploadPdf('long.pdf')

    const submitBtn = await screen.findByRole('button', { name: 'Convert to Images' })
    await waitFor(() => expect(submitBtn).toBeDisabled())
    // Submit is also disabled while pages are counting; wait for the over-budget
    // error itself so the count has resolved before switching modes.
    expect(await screen.findByText(/This PDF has 150 pages/)).toBeInTheDocument()

    // Switching to Extract Images mode does not apply the 100-page render cap
    fireEvent.click(screen.getByRole('button', { name: 'Extract Images' }))
    const extractBtns = screen.getAllByRole('button', { name: 'Extract Images' })
    expect(extractBtns[extractBtns.length - 1]).not.toBeDisabled()

    // Back to pages mode + narrow page range enables submit
    fireEvent.click(screen.getByRole('button', { name: 'Pages to Images' }))
    expect(screen.getByRole('button', { name: 'Convert to Images' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Pages to render'), { target: { value: '1-10' } })
    expect(screen.getByRole('button', { name: 'Convert to Images' })).not.toBeDisabled()
  })

  it('submits extract mode with WebP & quality and renders the unpacked ZIP gallery on completion', async () => {
    const zipBytes = zipSync({
      'image_p1_1.webp': new Uint8Array([82, 73, 70, 70, 1, 2, 3]),
      'image_p2_1.webp': new Uint8Array([82, 73, 70, 70, 4, 5, 6]),
    })
    const copy = new Uint8Array(zipBytes.byteLength)
    copy.set(zipBytes)

    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      void _url
      void _init
      return new Response(copy, {
        status: 200,
        headers: {
          'content-type': 'application/zip',
          'content-disposition': 'attachment; filename="images_report.zip"',
        },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<PdfToImagesPage />)
    uploadPdf('report.pdf')

    fireEvent.click(await screen.findByRole('button', { name: 'Extract Images' }))
    fireEvent.click(screen.getByRole('button', { name: 'WebP' }))
    fireEvent.click(screen.getByRole('button', { name: 'High (90)' }))

    const submitButtons = screen.getAllByRole('button', { name: 'Extract Images' })
    // Submit stays disabled until the page count resolves.
    await waitFor(() =>
      expect(submitButtons[submitButtons.length - 1]).not.toBeDisabled(),
    )
    fireEvent.click(submitButtons[submitButtons.length - 1])

    expect(await screen.findByTestId('image-result-gallery')).toBeInTheDocument()
    expect(screen.getByText('Extracted images (2 found)')).toBeInTheDocument()
    expect(screen.getByText('image_p1_1.webp')).toBeInTheDocument()
    expect(screen.getByText('image_p2_1.webp')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Download ZIP' })).toBeInTheDocument()

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const sent = init.body as FormData
    expect(sent.get('mode')).toBe('extract')
    expect(sent.get('format')).toBe('webp')
    expect(sent.get('quality')).toBe('90')
    expect(sent.get('dpi')).toBeNull()
  })

  it('validates malformed ranges, out-of-range pages, open-start ranges, and custom range limits inline', async () => {
    mockDocPages(150)
    render(<PdfToImagesPage />)
    uploadPdf('long.pdf')

    const pagesInput = await screen.findByLabelText('Pages to render')
    const submitBtn = screen.getByRole('button', { name: 'Convert to Images' })
    await waitFor(() => expect(submitBtn).toBeDisabled())

    // Malformed syntax
    fireEvent.change(pagesInput, { target: { value: '1--3' } })
    expect(pagesInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText(/Could not parse range/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    fireEvent.change(pagesInput, { target: { value: 'abc' } })
    expect(screen.getByText(/Could not parse/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    // Out-of-range page (range checks need the resolved page count, so await it)
    fireEvent.change(pagesInput, { target: { value: '1-200' } })
    expect(await screen.findByText(/out of range/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    // Custom range exceeding MAX_RENDER_PAGES (100)
    fireEvent.change(pagesInput, { target: { value: '1-120' } })
    expect(await screen.findByText(/100 or fewer/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    // Open-start range is allowed and within limit
    fireEvent.change(pagesInput, { target: { value: '-5' } })
    expect(pagesInput).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByText(/Could not parse|out of range|100 or fewer/i)).toBeNull()
    expect(submitBtn).not.toBeDisabled()
  })

  it('enforces MAX_SOURCE_PAGES in extract mode for both all and custom ranges with exact error text', async () => {
    mockDocPages(350)
    render(<PdfToImagesPage />)
    uploadPdf('huge.pdf')

    // Wait for page count to resolve in pages mode first
    expect(
      await screen.findByText('This PDF has 350 pages. Pick a range of 100 or fewer.'),
    ).toHaveAttribute('role', 'alert')

    // Switch to Extract Images mode — still over MAX_SOURCE_PAGES (300) for "all"
    fireEvent.click(screen.getByRole('button', { name: 'Extract Images' }))
    const pagesInput = screen.getByLabelText('Pages to render')
    const getExtractSubmitBtn = () => {
      const btns = screen.getAllByRole('button', { name: 'Extract Images' })
      return btns[btns.length - 1]
    }

    expect(
      screen.getByText('This PDF has 350 pages. Pick a range of 300 or fewer.'),
    ).toHaveAttribute('role', 'alert')
    expect(pagesInput).toHaveAttribute('aria-invalid', 'true')
    expect(getExtractSubmitBtn()).toBeDisabled()

    // Custom range exceeding MAX_SOURCE_PAGES (300)
    fireEvent.change(pagesInput, { target: { value: '1-305' } })
    expect(
      screen.getByText('Selected 305 pages. Pick a range of 300 or fewer.'),
    ).toHaveAttribute('role', 'alert')
    expect(pagesInput).toHaveAttribute('aria-invalid', 'true')
    expect(getExtractSubmitBtn()).toBeDisabled()

    // Narrowing within MAX_SOURCE_PAGES (300) re-enables submit in extract mode
    fireEvent.change(pagesInput, { target: { value: '1-250' } })
    expect(pagesInput).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByText(/300 or fewer/i)).toBeNull()
    expect(getExtractSubmitBtn()).not.toBeDisabled()

    // Switching back to pages mode immediately applies MAX_RENDER_PAGES (100)
    fireEvent.click(screen.getByRole('button', { name: 'Pages to Images' }))
    expect(
      screen.getByText('Selected 250 pages. Pick a range of 100 or fewer.'),
    ).toHaveAttribute('role', 'alert')
    expect(screen.getByRole('button', { name: 'Convert to Images' })).toBeDisabled()
  })
})
