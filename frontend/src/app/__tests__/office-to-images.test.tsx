import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { zipSync } from 'fflate'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  pathname: '/docx-to-images',
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => mocks.pathname,
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/components/mammoth/DocxPreview', () => ({
  default: ({ caption }: { caption?: string }) => (
    <div data-testid="docx-preview">{caption}</div>
  ),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

import DocxToImagesPage from '../docx-to-images/page'
import PptxToImagesPage from '../pptx-to-images/page'
import { MAX_RENDER_PAGES } from '@/lib/limits'

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'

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

function binaryResponse(filename: string, contentType: string, payload: BlobPart = 'bytes') {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return contentType
        if (lower === 'content-disposition') return `attachment; filename="${filename}"`
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob([payload], { type: contentType }),
  }
}

function zipResponse(filename: string, entries: Record<string, Uint8Array>) {
  const zipBytes = zipSync(entries)
  const copy = new Uint8Array(zipBytes.byteLength)
  copy.set(zipBytes)
  return binaryResponse(filename, 'application/zip', copy)
}

function dropFile(file: File) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
}

describe('OfficeToImagesPage routes', () => {
  let urlSeq = 0

  beforeEach(() => {
    vi.clearAllMocks()
    urlSeq = 0
    mocks.pathname = '/docx-to-images'
    URL.createObjectURL = vi.fn(() => `blob:office-images-${++urlSeq}`)
    URL.revokeObjectURL = vi.fn()
  })

  it('renders PNG/JPG/WebP without JPEG or Extract Images, submits WebP + quality FormData, renders ImageResultGallery, and resets cleanly', async () => {
    mocks.submitJob.mockResolvedValue(
      zipResponse('images_report.zip', {
        'page_1.webp': new Uint8Array([82, 73, 70, 70, 1, 2, 3]),
        'page_2.webp': new Uint8Array([82, 73, 70, 70, 4, 5, 6]),
      }),
    )
    const file = new File(['docx-bytes'], 'report.docx', { type: DOCX_MIME })

    render(<DocxToImagesPage />)
    dropFile(file)

    const pagesInput = await screen.findByLabelText('Pages to render')
    expect(screen.getAllByText('report.docx').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('Pages')).toBeInTheDocument()
    expect(pagesInput).toHaveValue('all')
    expect(
      screen.getByText(new RegExp(`Renders up to ${MAX_RENDER_PAGES} pages per job\\.`)),
    ).toBeInTheDocument()
    expect(
      screen.getByText('Medium: Balanced size and quality. Recommended for documents.'),
    ).toBeInTheDocument()
    expect(screen.getByTestId('docx-preview')).toHaveTextContent(
      'Converted pages open in an in-browser gallery and ZIP archive (PNG at 150 DPI).',
    )

    // PNG/JPG/WebP present, no duplicate JPEG, no Extract Images mode on Office routes
    expect(screen.getByRole('button', { name: 'PNG' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'JPG' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'WebP' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'JPEG' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Extract Images' })).not.toBeInTheDocument()

    // Quality slider hidden for PNG, shown for WebP with presets
    expect(screen.queryByLabelText('Image quality')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'WebP' }))
    expect(screen.getByLabelText('Image quality')).toHaveValue('85')
    fireEvent.click(screen.getByRole('button', { name: 'Normal (75)' }))
    expect(screen.getByLabelText('Image quality')).toHaveValue('75')
    fireEvent.click(screen.getByRole('button', { name: 'High (90)' }))
    expect(screen.getByLabelText('Image quality')).toHaveValue('90')

    fireEvent.click(screen.getByRole('button', { name: '200' }))
    fireEvent.change(pagesInput, { target: { value: ' 1-2, 4 ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Convert to Images' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/office/docx-to-images')
    expect((form as FormData).get('file')).toBe(file)
    expect((form as FormData).get('format')).toBe('webp')
    expect((form as FormData).get('quality')).toBe('90')
    expect((form as FormData).get('dpi')).toBe('200')
    expect((form as FormData).get('pages')).toBe('1-2, 4')

    expect(await screen.findByTestId('image-result-gallery')).toBeInTheDocument()
    expect(screen.getByText('Converted pages (2 pages)')).toBeInTheDocument()
    expect(screen.getByText('page_1.webp')).toBeInTheDocument()
    expect(screen.getByText('page_2.webp')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Preview and download individual page images above, or download the full ZIP archive.',
      ),
    ).toBeInTheDocument()
    expect(screen.getByText('Download ZIP')).toBeInTheDocument()

    // Resetting clears the selected file and resets pages back to "all"
    fireEvent.click(screen.getByRole('button', { name: /start over|process another|another file/i }))
    await screen.findByRole('button', { name: /drop/i })

    dropFile(file)
    expect(await screen.findByLabelText('Pages to render')).toHaveValue('all')
  })

  it('renders PowerPoint slide copy, supports JPG quality, falls back blank pages to all, and handles single-image downloads', async () => {
    mocks.pathname = '/pptx-to-images'
    mocks.submitJob.mockResolvedValue(binaryResponse('slide_1.png', 'image/png'))
    const file = new File(['pptx-bytes'], 'deck.pptx', { type: PPTX_MIME })

    render(<PptxToImagesPage />)
    dropFile(file)

    const slidesInput = await screen.findByLabelText('Slides to render')
    expect(screen.getAllByText('deck.pptx').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('Slides')).toBeInTheDocument()
    expect(screen.queryByText('Pages')).not.toBeInTheDocument()
    expect(slidesInput).toHaveValue('all')
    expect(
      screen.getByText(new RegExp(`Renders up to ${MAX_RENDER_PAGES} slides per job\\.`)),
    ).toBeInTheDocument()
    expect(
      screen.getByText('Medium: Balanced size and quality. Recommended for slides.'),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'Slide decks cannot be previewed before conversion. Output is PNG · 150 DPI in an in-browser gallery and ZIP archive.',
      ),
    ).toBeInTheDocument()

    // Blank range falls back to "all" under the expected `pages` FormData key
    fireEvent.change(slidesInput, { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Convert to Images' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/office/pptx-to-images')
    expect((form as FormData).get('file')).toBe(file)
    expect((form as FormData).get('format')).toBe('png')
    expect((form as FormData).get('quality')).toBe('85')
    expect((form as FormData).get('dpi')).toBe('150')
    expect((form as FormData).get('pages')).toBe('all')

    expect(
      await screen.findByText('Your image file is ready for download.'),
    ).toBeInTheDocument()
    expect(screen.getByText('Download PNG')).toBeInTheDocument()
  })

  it('validates malformed page ranges inline and disables submit on Office converters', async () => {
    const file = new File(['docx-bytes'], 'report.docx', { type: DOCX_MIME })

    render(<DocxToImagesPage />)
    dropFile(file)

    const pagesInput = await screen.findByLabelText('Pages to render')
    const submitBtn = screen.getByRole('button', { name: 'Convert to Images' })

    fireEvent.change(pagesInput, { target: { value: '1--3' } })
    expect(pagesInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText(/Could not parse range/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    fireEvent.change(pagesInput, { target: { value: 'abc' } })
    expect(screen.getByText(/Could not parse/i)).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    // Open-start syntax is allowed
    fireEvent.change(pagesInput, { target: { value: '-3' } })
    expect(pagesInput).not.toHaveAttribute('aria-invalid')
    expect(screen.queryByText(/Could not parse/i)).toBeNull()
    expect(submitBtn).not.toBeDisabled()
  })

  it('rejects explicit selections over MAX_RENDER_PAGES on /docx-to-images while allowing all and open-ended ranges', async () => {
    const file = new File(['docx-bytes'], 'long-report.docx', { type: DOCX_MIME })

    render(<DocxToImagesPage />)
    dropFile(file)

    const pagesInput = await screen.findByLabelText('Pages to render')
    const submitBtn = screen.getByRole('button', { name: 'Convert to Images' })

    // Over-limit single range
    fireEvent.change(pagesInput, { target: { value: '1-101' } })
    expect(pagesInput).toHaveAttribute('aria-invalid', 'true')
    expect(
      screen.getByText(`Selected 101 pages. Pick a range of ${MAX_RENDER_PAGES} or fewer.`),
    ).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    // Over-limit multi-range sum (60 + 51 = 111)
    fireEvent.change(pagesInput, { target: { value: '1-60, 70-120' } })
    expect(
      screen.getByText(`Selected 111 pages. Pick a range of ${MAX_RENDER_PAGES} or fewer.`),
    ).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    // Exact 100-page boundary is allowed
    fireEvent.change(pagesInput, { target: { value: '1-100' } })
    expect(pagesInput).not.toHaveAttribute('aria-invalid')
    expect(submitBtn).not.toBeDisabled()

    // Open-ended range remains permissive because DOCX page count is unknown client-side
    fireEvent.change(pagesInput, { target: { value: '10-' } })
    expect(pagesInput).not.toHaveAttribute('aria-invalid')
    expect(submitBtn).not.toBeDisabled()

    // "all" remains permissive
    fireEvent.change(pagesInput, { target: { value: 'all' } })
    expect(pagesInput).not.toHaveAttribute('aria-invalid')
    expect(submitBtn).not.toBeDisabled()
  })

  it('rejects explicit selections over MAX_RENDER_PAGES on /pptx-to-images with slide copy', async () => {
    mocks.pathname = '/pptx-to-images'
    const file = new File(['pptx-bytes'], 'huge-deck.pptx', { type: PPTX_MIME })

    render(<PptxToImagesPage />)
    dropFile(file)

    const slidesInput = await screen.findByLabelText('Slides to render')
    const submitBtn = screen.getByRole('button', { name: 'Convert to Images' })

    fireEvent.change(slidesInput, { target: { value: '1-101' } })
    expect(slidesInput).toHaveAttribute('aria-invalid', 'true')
    expect(
      screen.getByText(`Selected 101 slides. Pick a range of ${MAX_RENDER_PAGES} or fewer.`),
    ).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    fireEvent.change(slidesInput, { target: { value: '1-60, 70-120' } })
    expect(
      screen.getByText(`Selected 111 slides. Pick a range of ${MAX_RENDER_PAGES} or fewer.`),
    ).toHaveAttribute('role', 'alert')
    expect(submitBtn).toBeDisabled()

    fireEvent.change(slidesInput, { target: { value: '10-' } })
    expect(slidesInput).not.toHaveAttribute('aria-invalid')
    expect(submitBtn).not.toBeDisabled()
  })
})
