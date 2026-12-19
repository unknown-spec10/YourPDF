import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  pathname: '/compress-image',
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
  default: () => <div data-testid="docx-preview" />,
}))

vi.mock('@/components/pdf/PdfFirstPage', () => ({
  default: () => <div data-testid="pdf-first-page" />,
}))

vi.mock('@/components/tool/ImageSourcePreview', () => ({
  default: () => <div data-testid="image-source-preview" />,
}))

import CompressImagePage from '../compress-image/page'
import ResizeImagePage from '../resize-image/page'
import ConvertImagePage from '../convert-image/page'
import RotateImagePage from '../rotate-image/page'
import WatermarkImagePage from '../watermark-image/page'
import PptxToPdfPage from '../pptx-to-pdf/page'
import PdfToImagesPage from '../pdf-to-images/page'
import DocxToImagesPage from '../docx-to-images/page'
import PptxToImagesPage from '../pptx-to-images/page'
import ExtractTextPage from '../extract-text/page'

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

function makeBinaryResponse(contentType: string, filename?: string) {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return contentType
        if (lower === 'content-disposition' && filename) {
          return `attachment; filename="${filename}"`
        }
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['result-bytes'], { type: contentType }),
  }
}

describe('ToolShell batch mode across all 10 image and conversion routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    URL.createObjectURL = vi.fn(() => 'blob:batch-result')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('compress-image runs batch jobs with X-Batch-Job header and compressed_ ZIP prefix, while single file stays single-file', async () => {
    mocks.pathname = '/compress-image'
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const file = (init?.body as FormData).get('file') as File
      return makeBinaryResponse('image/jpeg', `compressed_${file.name}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const { unmount } = render(<CompressImagePage />)
    dropFiles([new File(['img'], 'solo.jpg', { type: 'image/jpeg' })])
    expect(await screen.findByTestId('image-source-preview')).toBeInTheDocument()
    expect(screen.queryByTestId('batch-queue')).toBeNull()
    unmount()

    render(<CompressImagePage />)
    dropFiles([
      new File(['a'], 'hero-banner.jpg', { type: 'image/jpeg' }),
      new File(['b'], 'product.png', { type: 'image/png' }),
    ])

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toContain('/api/v1/image/compress')
      expect((init?.headers as Record<string, string>)['X-Batch-Job']).toBe('true')
      expect((init?.body as FormData).get('quality')).toBe('70')
    }
    expect(screen.getByLabelText('ZIP filename')).toHaveValue('compressed_hero-banner')
  })

  it('resize-image enforces pixel bounds and missing dimensions in BatchWorkspace', async () => {
    mocks.pathname = '/resize-image'
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const file = (init?.body as FormData).get('file') as File
      return makeBinaryResponse('image/png', `resized_${file.name}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<ResizeImagePage />)
    dropFiles([
      new File(['a'], 'one.png', { type: 'image/png' }),
      new File(['b'], 'two.png', { type: 'image/png' }),
    ])

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    const processBtn = screen.getByRole('button', { name: 'Process 2 files' })
    expect(processBtn).toBeDisabled()

    const widthInput = screen.getByLabelText('Width (px)')
    fireEvent.change(widthInput, { target: { value: '99999' } })
    expect(screen.getByText(/between 1 and 8000 px/i)).toBeInTheDocument()
    expect(processBtn).toBeDisabled()

    fireEvent.change(widthInput, { target: { value: '800' } })
    expect(processBtn).not.toBeDisabled()

    fireEvent.click(processBtn)
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    expect(screen.getByLabelText('ZIP filename')).toHaveValue('resized_one')
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toContain('/api/v1/image/resize')
      expect((init?.body as FormData).get('width')).toBe('800')
    }
  })

  it('compress-image Strip metadata defaults on and submits strip_metadata=false when unchecked', async () => {
    mocks.pathname = '/compress-image'
    const forms: FormData[] = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      forms.push(init?.body as FormData)
      return makeBinaryResponse('image/jpeg', 'compressed_photo.jpg')
    })
    vi.stubGlobal('fetch', fetchMock)

    const first = render(<CompressImagePage />)
    dropFiles([new File(['img'], 'photo.jpg', { type: 'image/jpeg' })])
    const checkbox = await screen.findByRole('checkbox', { name: /Strip metadata/i })
    expect(checkbox).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Compress image' }))
    await waitFor(() => expect(forms).toHaveLength(1))
    expect(forms[0].get('strip_metadata')).toBe('true')
    first.unmount()

    forms.length = 0
    render(<CompressImagePage />)
    dropFiles([new File(['img'], 'photo.jpg', { type: 'image/jpeg' })])
    const unchecked = await screen.findByRole('checkbox', { name: /Strip metadata/i })
    fireEvent.click(unchecked)
    expect(unchecked).not.toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Compress image' }))
    await waitFor(() => expect(forms).toHaveLength(1))
    expect(forms[0].get('strip_metadata')).toBe('false')
  })

  it('convert-image exposes SVG render_width in batch mode and sends it only for .svg files', async () => {
    mocks.pathname = '/convert-image'
    const seen: Array<{ name: string; targetFormat: string | null; renderWidth: string | null }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const form = init?.body as FormData
        const file = form.get('file') as File
        seen.push({
          name: file.name,
          targetFormat: form.get('target_format') as string | null,
          renderWidth: form.get('render_width') as string | null,
        })
        return makeBinaryResponse('image/bmp')
      }),
    )

    const { unmount } = render(<ConvertImagePage />)
    dropFiles([new File(['png'], 'photo.png', { type: 'image/png' })])
    expect(await screen.findByTestId('image-source-preview')).toBeInTheDocument()
    expect(screen.queryByLabelText('Render width (px)')).toBeNull()
    unmount()

    render(<ConvertImagePage />)
    dropFiles([
      new File(['<svg/>'], 'icon.svg', { type: 'image/svg+xml' }),
      new File(['png'], 'photo.png', { type: 'image/png' }),
    ])

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    const renderWidthInput = screen.getByLabelText('Render width (px)')
    fireEvent.change(renderWidthInput, { target: { value: '1024' } })
    fireEvent.click(screen.getByRole('button', { name: /BMP/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    expect(seen).toContainEqual({ name: 'icon.svg', targetFormat: 'bmp', renderWidth: '1024' })
    expect(seen).toContainEqual({ name: 'photo.png', targetFormat: 'bmp', renderWidth: null })
    expect(screen.getByLabelText('ZIP filename')).toHaveValue('converted_icon')
    expect(screen.getByRole('link', { name: 'Download converted_icon.bmp' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Download converted_photo.bmp' })).toBeInTheDocument()
  })

  it('rotate-image requires a non-zero angle in BatchWorkspace before processing', async () => {
    mocks.pathname = '/rotate-image'
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const file = (init?.body as FormData).get('file') as File
      return makeBinaryResponse('image/png', `rotated_${file.name}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<RotateImagePage />)
    dropFiles([
      new File(['a'], 'a.png', { type: 'image/png' }),
      new File(['b'], 'b.png', { type: 'image/png' }),
    ])

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    const processBtn = screen.getByRole('button', { name: 'Process 2 files' })
    expect(processBtn).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /Rotate right/i }))
    expect(processBtn).not.toBeDisabled()

    fireEvent.click(processBtn)
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    expect(screen.getByLabelText('ZIP filename')).toHaveValue('rotated_a')
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toContain('/api/v1/image/rotate')
      expect((init?.body as FormData).get('angle')).toBe('90')
    }
  })

  it('watermark-image requires non-empty text in BatchWorkspace', async () => {
    mocks.pathname = '/watermark-image'
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const file = (init?.body as FormData).get('file') as File
      return makeBinaryResponse('image/png', `watermarked_${file.name}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<WatermarkImagePage />)
    dropFiles([
      new File(['a'], 'a.png', { type: 'image/png' }),
      new File(['b'], 'b.png', { type: 'image/png' }),
    ])

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    const processBtn = screen.getByRole('button', { name: 'Process 2 files' })
    const textInput = screen.getByLabelText('Watermark text')
    fireEvent.change(textInput, { target: { value: '' } })
    expect(processBtn).toBeDisabled()

    fireEvent.change(textInput, { target: { value: 'CONFIDENTIAL' } })
    expect(processBtn).not.toBeDisabled()

    fireEvent.click(processBtn)
    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    expect(screen.getByLabelText('ZIP filename')).toHaveValue('watermarked_a')
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toContain('/api/v1/image/watermark')
      expect((init?.body as FormData).get('text')).toBe('CONFIDENTIAL')
    }
  })

  it('pptx-to-pdf runs batch conversions with converted_ ZIP prefix', async () => {
    mocks.pathname = '/pptx-to-pdf'
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const file = (init?.body as FormData).get('file') as File
      return makeBinaryResponse('application/pdf', `converted_${file.name.replace(/\.pptx$/, '.pdf')}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<PptxToPdfPage />)
    dropFiles([
      new File(['p1'], 'slides.pptx', { type: PPTX_MIME }),
      new File(['p2'], 'pitch.pptx', { type: PPTX_MIME }),
    ])

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    expect(screen.getByLabelText('ZIP filename')).toHaveValue('converted_slides')
    for (const [url] of fetchMock.mock.calls) {
      expect(url).toContain('/api/v1/office/pptx-to-pdf')
    }
  })

  it('pdf-to-images, docx-to-images, and pptx-to-images run batch conversions with images_ ZIP prefix', async () => {
    const routes = [
      {
        pathname: '/pdf-to-images',
        Component: PdfToImagesPage,
        endpoint: '/api/v1/pdf-to-images',
        files: [
          new File(['%PDF-1.4'], 'report.pdf', { type: 'application/pdf' }),
          new File(['%PDF-1.4'], 'summary.pdf', { type: 'application/pdf' }),
        ],
        expectedZipStem: 'images_report',
      },
      {
        pathname: '/docx-to-images',
        Component: DocxToImagesPage,
        endpoint: '/api/v1/office/docx-to-images',
        files: [
          new File(['doc1'], 'memo.docx', { type: DOCX_MIME }),
          new File(['doc2'], 'notes.docx', { type: DOCX_MIME }),
        ],
        expectedZipStem: 'images_memo',
      },
      {
        pathname: '/pptx-to-images',
        Component: PptxToImagesPage,
        endpoint: '/api/v1/office/pptx-to-images',
        files: [
          new File(['ppt1'], 'deck.pptx', { type: PPTX_MIME }),
          new File(['ppt2'], 'talk.pptx', { type: PPTX_MIME }),
        ],
        expectedZipStem: 'images_deck',
      },
    ]

    for (const route of routes) {
      mocks.pathname = route.pathname
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        const file = (init?.body as FormData).get('file') as File
        const stem = file.name.replace(/\.[^.]+$/, '')
        return makeBinaryResponse('application/zip', `images_${stem}.zip`)
      })
      vi.stubGlobal('fetch', fetchMock)

      const { unmount } = render(<route.Component />)
      dropFiles(route.files)

      expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

      await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
      expect(screen.getByLabelText('ZIP filename')).toHaveValue(route.expectedZipStem)
      for (const [url, init] of fetchMock.mock.calls) {
        expect(url).toContain(route.endpoint)
        expect((init?.body as FormData).get('format')).toBe('png')
        expect((init?.body as FormData).get('dpi')).toBe('150')
        expect((init?.body as FormData).get('pages')).toBe('all')
      }
      unmount()
    }
  })

  it('extract-text requests export_txt=true in batch mode and produces .txt outputs', async () => {
    mocks.pathname = '/extract-text'
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/api/v1/ocr/languages')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            languages: [{ code: 'eng', label: 'English' }],
            max_languages: 3,
          }),
        }
      }
      const file = (init?.body as FormData).get('file') as File
      const stem = file.name.replace(/\.pdf$/, '')
      return makeBinaryResponse('text/plain', `extracted_${stem}.txt`)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<ExtractTextPage />)
    dropFiles([
      new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'invoice.pdf', { type: 'application/pdf' }),
    ])

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    expect(
      screen.queryByRole('radiogroup', { name: 'Extraction output mode' }),
    ).not.toBeInTheDocument()
    expect(screen.queryByText('View in Browser')).not.toBeInTheDocument()
    expect(screen.queryByText('Download as TXT')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))

    await waitFor(() => expect(screen.getAllByText('Done')).toHaveLength(2))
    expect(screen.getByLabelText('ZIP filename')).toHaveValue('extracted_contract')
    expect(screen.getByRole('link', { name: 'Download extracted_contract.txt' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Download extracted_invoice.txt' })).toBeInTheDocument()
    const extractCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('/api/v1/extract-text'),
    )
    expect(extractCalls).toHaveLength(2)
    for (const [url, init] of extractCalls) {
      expect(url).toContain('/api/v1/extract-text')
      const form = init?.body as FormData
      expect(form.get('export_txt')).toBe('true')
      expect(form.get('pages')).toBe('all')
      expect(form.get('ocr_mode')).toBe('auto')
      expect(form.get('language')).toBe('eng')
      expect(form.get('preprocess')).toBe('true')
    }
  })
})
