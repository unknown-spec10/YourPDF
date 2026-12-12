import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  takeFile: vi.fn(),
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
  takeFile: mocks.takeFile,
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/components/mammoth/DocxPreview', () => ({
  default: ({ caption }: { caption?: string }) => (
    <div data-testid="docx-preview">{caption}</div>
  ),
}))

vi.mock('framer-motion', () => ({
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useReducedMotion: () => true,
  motion: {
    div: ({
      children,
      initial: _initial,
      animate: _animate,
      exit: _exit,
      whileHover: _whileHover,
      whileTap: _whileTap,
      transition: _transition,
      ...props
    }: React.HTMLAttributes<HTMLDivElement> & Record<string, unknown>) => (
      <div {...props}>{children}</div>
    ),
  },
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

function binaryResponse(filename: string, contentType: string) {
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
    blob: async () => new Blob(['bytes'], { type: contentType }),
  }
}

function dropFile(file: File) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
}

describe('OfficeToImagesPage routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.pathname = '/docx-to-images'
    mocks.takeFile.mockResolvedValue(null)
    URL.createObjectURL = vi.fn(() => 'blob:office-images')
    URL.revokeObjectURL = vi.fn()
  })

  it('renders Word page copy, submits to docx-to-images with pages FormData, and resets cleanly', async () => {
    mocks.submitJob.mockResolvedValue(binaryResponse('images_report.zip', 'application/zip'))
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
      screen.getByText('Medium: balanced size and quality. Recommended for documents.'),
    ).toBeInTheDocument()
    expect(screen.getByTestId('docx-preview')).toHaveTextContent(
      'Output is a ZIP of PNG images at 150 DPI.',
    )

    fireEvent.click(screen.getByRole('button', { name: 'JPG' }))
    fireEvent.click(screen.getByRole('button', { name: '200' }))
    fireEvent.change(pagesInput, { target: { value: ' 1-2, 4 ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Convert to Images' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/office/docx-to-images')
    expect((form as FormData).get('file')).toBe(file)
    expect((form as FormData).get('format')).toBe('jpg')
    expect((form as FormData).get('dpi')).toBe('200')
    expect((form as FormData).get('pages')).toBe('1-2, 4')

    expect(
      await screen.findByText('Your ZIP archive containing page images is ready.'),
    ).toBeInTheDocument()
    expect(screen.getByText('Download ZIP')).toBeInTheDocument()

    // Resetting clears the selected file and resets pages back to "all"
    fireEvent.click(screen.getByRole('button', { name: /start over|process another|another file/i }))
    await screen.findByRole('button', { name: /drop/i })

    dropFile(file)
    expect(await screen.findByLabelText('Pages to render')).toHaveValue('all')
  })

  it('renders PowerPoint slide copy, falls back blank pages to all, and handles single-image downloads', async () => {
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
      screen.getByText('Medium: balanced size and quality. Recommended for slides.'),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'Slide decks cannot be previewed in the browser. Output is a ZIP of PNG images at 150 DPI.',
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
    expect((form as FormData).get('dpi')).toBe('150')
    expect((form as FormData).get('pages')).toBe('all')

    expect(
      await screen.findByText('Your image file is ready for download.'),
    ).toBeInTheDocument()
    expect(screen.getByText('Download PNG')).toBeInTheDocument()
  })
})
