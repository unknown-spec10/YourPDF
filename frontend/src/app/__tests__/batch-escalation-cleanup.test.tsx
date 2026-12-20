import fs from 'node:fs'
import path from 'node:path'
import { useEffect } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  pathname: '/pdf-to-docx',
  pdfState: {
    pageCount: null as number | null,
    loading: false,
    error: null as string | null,
    isEncrypted: false,
  },
  imageDims: { width: 4000, height: 4000 } as { width: number; height: number } | null,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => mocks.pathname,
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/ocr', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ocr')>()
  return {
    ...actual,
    useOcrLanguages: () => ({
      languages: [{ code: 'eng', label: 'English' }],
      maxLanguages: 3,
      loadedFromServer: true,
      resolved: true,
    }),
  }
})

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: (source: unknown) => ({
    doc: source && mocks.pdfState.pageCount
      ? {
          numPages: mocks.pdfState.pageCount,
          getPage: vi.fn().mockResolvedValue({
            getViewport: () => ({ width: 612, height: 792 }),
          }),
        }
      : null,
    pageCount: source ? (mocks.pdfState.pageCount ?? 0) : 0,
    error: source ? mocks.pdfState.error : null,
    isEncrypted: source ? mocks.pdfState.isEncrypted : false,
    loading: source ? mocks.pdfState.loading : false,
  }),
  usePdfPageCount: (source: unknown) => ({
    pageCount: source ? mocks.pdfState.pageCount : null,
    loading: source ? mocks.pdfState.loading : false,
    error: source ? mocks.pdfState.error : null,
    isEncrypted: source ? mocks.pdfState.isEncrypted : false,
  }),
  usePdfEncryptedFiles: () => new Set<File>(),
}))

vi.mock('@/components/pdf/PdfFirstPage', () => ({
  default: () => <div data-testid="pdf-first-page" />,
}))

vi.mock('@/components/pdf/PdfPagePreview', () => ({
  default: () => <div data-testid="pdf-page-preview" />,
}))

vi.mock('@/components/mammoth/DocxPreview', () => ({
  default: () => <div data-testid="docx-preview" />,
}))

vi.mock('@/components/tool/ImageSourcePreview', () => ({
  default: function MockImageSourcePreview({
    file,
    onDimensionsLoad,
  }: {
    file: File | null
    onDimensionsLoad?: (dims: { width: number; height: number }) => void
  }) {
    useEffect(() => {
      if (file && mocks.imageDims && onDimensionsLoad) {
        onDimensionsLoad(mocks.imageDims)
      }
    }, [file, onDimensionsLoad])
    return <div data-testid="image-source-preview" />
  },
}))

import PdfToDocxPage from '../pdf-to-docx/page'
import PdfToPptxPage from '../pdf-to-pptx/page'
import PdfToXlsxPage from '../pdf-to-xlsx/page'
import AddPageNumbersPage from '../add-page-numbers/page'
import ProtectPage from '../protect/page'
import WatermarkPage from '../watermark/page'
import ResizeImagePage from '../resize-image/page'
import ConvertImagePage from '../convert-image/page'
import PdfToImagesPage from '../pdf-to-images/page'
import PdfToMarkdownPage from '../pdf-to-markdown/page'
import ResizePdfPage from '../resize-pdf/page'
import RotateImagePage from '../rotate-image/page'
import CompressPage from '../compress/page'

function makePdf(name: string, size = 1024, lastModified = 100): File {
  const file = new File(['%PDF-1.4 sample'], name, { type: 'application/pdf', lastModified })
  if (size !== file.size) {
    Object.defineProperty(file, 'size', { value: size })
  }
  return file
}

function makeImage(name: string, type = 'image/png', lastModified = 100): File {
  return new File(['img-bytes'], name, { type, lastModified })
}

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

function getAddMoreInput(): HTMLInputElement {
  const button = screen.getByRole('button', { name: 'Add more files' })
  const input = button.nextElementSibling as HTMLInputElement | null
  if (!input || input.tagName !== 'INPUT') {
    throw new Error('Expected sibling file input after Add more files button')
  }
  return input
}

function escalateViaButton(files: File[]) {
  fireEvent.change(getAddMoreInput(), { target: { files } })
}

describe('Static route guard: batch escalation contract', () => {
  it('verifies every supportsBatch page and PdfToOfficePage consumer wires onBatchEscalate', () => {
    const appDir = path.resolve(__dirname, '..')
    const pageFiles: string[] = []

    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__') walk(fullPath)
        } else if (entry.name === 'page.tsx') {
          pageFiles.push(fullPath)
        }
      }
    }
    walk(appDir)

    const violations: string[] = []
    for (const filePath of pageFiles) {
      const rel = path.relative(appDir, filePath)
      const source = fs.readFileSync(filePath, 'utf8')
      const usesToolShellBatch =
        /<ToolShell[\s\S]*?\bsupportsBatch\b/.test(source) && !source.includes('OfficeToPdfPage')
      const usesPdfToOffice = /<PdfToOfficePage\b/.test(source)

      if ((usesToolShellBatch || usesPdfToOffice) && !/\bonBatchEscalate\s*=/.test(source)) {
        violations.push(rel)
      }
    }

    expect(violations).toEqual([])
  })

  it('verifies shared wrapper components forward or implement onBatchEscalate', () => {
    const toolDir = path.resolve(__dirname, '../../components/tool')
    for (const fileName of ['PdfToOfficePage.tsx', 'OfficeToImagesPage.tsx', 'OfficeToPdfPage.tsx']) {
      const source = fs.readFileSync(path.join(toolDir, fileName), 'utf8')
      expect(source).toMatch(/\bonBatchEscalate\s*:|\bonBatchEscalate\s*=/)
    }
  })
})

describe('Batch escalation cleanup on encrypted/unreadable PDF routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    mocks.pdfState = {
      pageCount: null,
      loading: false,
      error: 'Could not read PDF page count.',
      isEncrypted: true,
    }
    URL.createObjectURL = vi.fn(() => 'blob:mock-url')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    cleanup()
  })

  it('/pdf-to-docx clears single-file pageCount === null lock on escalation while preserving settings', async () => {
    mocks.pathname = '/pdf-to-docx'
    render(<PdfToDocxPage />)

    dropFiles([makePdf('locked.pdf', 1024, 1)])
    expect(await screen.findByRole('button', { name: 'Add more files' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Convert to Word' })).toBeDisabled()

    escalateViaButton([makePdf('clean.pdf', 1024, 2)])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    const startBtn = screen.getByRole('button', { name: 'Process 2 files' })
    expect(startBtn).toBeEnabled()
  })

  it('/pdf-to-pptx clears single-file pageCount === null lock on escalation while preserving mode', async () => {
    mocks.pathname = '/pdf-to-pptx'
    mocks.pdfState = {
      pageCount: null,
      loading: false,
      error: 'Could not read PDF page count.',
      isEncrypted: false,
    }
    render(<PdfToPptxPage />)

    dropFiles([makePdf('unreadable.pdf', 1024, 1)])
    expect(await screen.findByRole('button', { name: 'Add more files' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Slide images/i }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Convert to PowerPoint' })).toBeDisabled()
    })

    escalateViaButton([makePdf('clean.pdf', 1024, 2)])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    expect(screen.getByRole('button', { name: 'Process 2 files' })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Slide images/i })).toHaveAttribute('aria-pressed', 'true')
  })

  it('/pdf-to-xlsx clears single-file pageCount === null lock on escalation', async () => {
    mocks.pathname = '/pdf-to-xlsx'
    mocks.pdfState = {
      pageCount: null,
      loading: false,
      error: 'Could not read PDF page count.',
      isEncrypted: false,
    }
    render(<PdfToXlsxPage />)

    dropFiles([makePdf('unreadable.pdf', 1024, 1)])
    expect(await screen.findByRole('button', { name: 'Add more files' })).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Convert to Excel' })).toBeDisabled()
    })

    escalateViaButton([makePdf('clean.pdf', 1024, 2)])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    expect(screen.getByRole('button', { name: 'Process 2 files' })).toBeEnabled()
  })

  it('/add-page-numbers clears isEncrypted lock and submitHint on escalation', async () => {
    mocks.pathname = '/add-page-numbers'
    render(<AddPageNumbersPage />)

    dropFiles([makePdf('locked.pdf', 1024, 1)])
    expect(await screen.findByRole('button', { name: 'Add more files' })).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByText(/Password-protected/i)).toBeInTheDocument()
    })

    escalateViaButton([makePdf('clean.pdf', 1024, 2)])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    expect(screen.getByRole('button', { name: 'Process 2 files' })).toBeEnabled()
    expect(screen.queryByText(/Unlock this PDF first before adding page numbers/i)).toBeNull()
  })

  it('/protect clears isInputEncrypted lock on escalation so entering a password enables batch start', async () => {
    mocks.pathname = '/protect'
    render(<ProtectPage />)

    dropFiles([makePdf('locked.pdf', 1024, 1)])
    expect(await screen.findByRole('button', { name: 'Add more files' })).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getAllByText(/password-protected/i).length).toBeGreaterThan(0)
    })

    escalateViaButton([makePdf('clean.pdf', 1024, 2)])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    const openPw = await screen.findByPlaceholderText(
      'Enter a secure password to encrypt this file',
    )
    const confirmPw = screen.getByPlaceholderText('Re-enter your open password')
    fireEvent.change(openPw, { target: { value: 'secret123' } })
    fireEvent.change(confirmPw, { target: { value: 'secret123' } })

    expect(screen.getByRole('button', { name: 'Process 2 files' })).toBeEnabled()
  })

  it('/watermark clears isEncrypted on escalation so entering watermark text enables batch start', async () => {
    mocks.pathname = '/watermark'
    render(<WatermarkPage />)

    dropFiles([makePdf('locked.pdf', 1024, 1)])
    expect(await screen.findByRole('button', { name: 'Add more files' })).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getAllByText(/password-protected/i).length).toBeGreaterThan(0)
    })

    escalateViaButton([makePdf('clean.pdf', 1024, 2)])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    const wmText = await screen.findByPlaceholderText(/CONFIDENTIAL|watermark/i)
    fireEvent.change(wmText, { target: { value: 'DRAFT' } })

    expect(screen.getByRole('button', { name: 'Process 2 files' })).toBeEnabled()
    expect(screen.queryByText(/Unlock this PDF first before adding a watermark/i)).toBeNull()
  })

  it('/watermark clears formError on handleReset and onFileAccepted', async () => {
    mocks.pathname = '/watermark'
    // numPages === null keeps pagesValid=true so submitting blank pages triggers formError
    mocks.pdfState = { pageCount: null, loading: false, error: null, isEncrypted: false }
    render(<WatermarkPage />)

    dropFiles([makePdf('doc.pdf', 1024, 1)])
    expect(await screen.findByRole('button', { name: 'Add more files' })).toBeInTheDocument()

    fireEvent.change(screen.getByPlaceholderText(/CONFIDENTIAL|watermark/i), {
      target: { value: 'DRAFT' },
    })
    const pagesInput = screen.getByDisplayValue('all')
    fireEvent.change(pagesInput, { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add Watermark' }))

    expect(await screen.findByText(/Please enter pages to stamp/i)).toBeInTheDocument()

    // Replace file -> clears formError
    const replaceBtn = screen.getByRole('button', { name: 'Replace' })
    const replaceInput = replaceBtn.nextElementSibling as HTMLInputElement
    fireEvent.change(replaceInput, { target: { files: [makePdf('second.pdf', 1024, 2)] } })
    const confirmReplace = screen.queryByRole('button', { name: /Discard and replace/i })
    if (confirmReplace) fireEvent.click(confirmReplace)

    await waitFor(() => {
      expect(screen.queryByText(/Please enter pages to stamp/i)).toBeNull()
    })

    // Trigger error again and reset -> clears formError
    fireEvent.click(screen.getByRole('button', { name: 'Add Watermark' }))
    expect(await screen.findByText(/Please enter pages to stamp/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    const confirmRemove = screen.queryByRole('button', { name: /Discard/i })
    if (confirmRemove) fireEvent.click(confirmRemove)

    await waitFor(() => {
      expect(screen.queryByText(/Please enter pages to stamp/i)).toBeNull()
    })
  })
})

describe('Batch escalation cleanup on metadata, dimension, warning, and estimate routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    mocks.pdfState = {
      pageCount: 2,
      loading: false,
      error: null,
      isEncrypted: false,
    }
    mocks.imageDims = { width: 4000, height: 4000 }
    URL.createObjectURL = vi.fn(() => 'blob:mock-url')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    cleanup()
  })

  it('/resize-image clears stale sourceDims so targetOutOfBounds does not block batch submit', async () => {
    mocks.pathname = '/resize-image'
    render(<ResizeImagePage />)

    dropFiles([makeImage('huge.png', 'image/png', 1)])
    expect(await screen.findByRole('button', { name: 'Add more files' })).toBeInTheDocument()

    // Switch to percentage mode and set 300% -> 4000 * 3 = 12000 > MAX_IMAGE_DIMENSION (8000)
    fireEvent.click(screen.getByRole('button', { name: /By percentage/i }))
    const pctInput = screen.getByLabelText(/Scale percentage/i)
    fireEvent.change(pctInput, { target: { value: '300' } })

    expect(screen.getByText(/Scaled dimensions must stay between 1 and 8000 px/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Resize image' })).toBeDisabled()

    escalateViaButton([makeImage('small.png', 'image/png', 2)])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    expect(screen.queryByText(/Scaled dimensions must stay between 1 and 8000 px/i)).toBeNull()
    expect(screen.getByRole('button', { name: 'Process 2 files' })).toBeEnabled()
  })

  it('/convert-image clears stale isSvg flag so SVG render width appears after raster escalation', async () => {
    mocks.pathname = '/convert-image'
    render(<ConvertImagePage />)

    // Start with raster PNG -> SVG render width is hidden
    dropFiles([makeImage('photo.png', 'image/png', 1)])
    expect(await screen.findByRole('button', { name: 'Add more files' })).toBeInTheDocument()
    expect(screen.queryByLabelText(/Render width \(px\)/i)).toBeNull()

    // Escalate with an SVG -> clearing single-file state exposes SVG render width for mixed batches
    escalateViaButton([makeImage('vector.svg', 'image/svg+xml', 2)])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    expect(screen.getByLabelText(/Render width \(px\)/i)).toBeInTheDocument()
  })

  it('/pdf-to-images clears single-file pageCount upper bound on escalation', async () => {
    mocks.pathname = '/pdf-to-images'
    render(<PdfToImagesPage />)

    dropFiles([makePdf('short.pdf', 1024, 1)])
    expect(await screen.findByRole('button', { name: 'Add more files' })).toBeInTheDocument()

    const pagesInput = screen.getByDisplayValue('all')
    fireEvent.change(pagesInput, { target: { value: '1-5' } })
    expect(screen.getByRole('button', { name: 'Convert to Images' })).toBeDisabled()

    escalateViaButton([makePdf('long.pdf', 1024, 2)])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    expect(screen.getByRole('button', { name: 'Process 2 files' })).toBeEnabled()
  })

  it('/pdf-to-markdown clears single-file pageCount upper bound on escalation', async () => {
    mocks.pathname = '/pdf-to-markdown'
    render(<PdfToMarkdownPage />)

    dropFiles([makePdf('short.pdf', 1024, 1)])
    expect(await screen.findByRole('button', { name: 'Add more files' })).toBeInTheDocument()

    const pagesInput = screen.getByDisplayValue('all')
    fireEvent.change(pagesInput, { target: { value: '1-5' } })
    expect(screen.getByRole('button', { name: 'Convert to Markdown' })).toBeDisabled()

    escalateViaButton([makePdf('long.pdf', 1024, 2)])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    expect(screen.getByRole('button', { name: 'Process 2 files' })).toBeEnabled()
  })

  it('/resize-pdf clears single-file pageCount on escalation and resets pagesInput to all on reset', async () => {
    mocks.pathname = '/resize-pdf'
    render(<ResizePdfPage />)

    dropFiles([makePdf('short.pdf', 1024, 1)])
    expect(await screen.findByRole('button', { name: 'Add more files' })).toBeInTheDocument()

    const pagesInput = screen.getByDisplayValue('all')
    fireEvent.change(pagesInput, { target: { value: '1-5' } })
    expect(screen.getByRole('button', { name: 'Resize PDF' })).toBeDisabled()

    escalateViaButton([makePdf('long.pdf', 1024, 2)])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Process 2 files' })).toBeEnabled()

    // Clear batch (triggers guarded requestReset because pagesInput was modified) and load a fresh single file -> pagesInput must be 'all'
    fireEvent.click(screen.getByRole('button', { name: 'Remove short.pdf' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove long.pdf' }))
    expect(await screen.findByText('Discard unsaved edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Discard and remove' }))

    dropFiles([makePdf('fresh.pdf', 1024, 3)])
    expect(await screen.findByRole('button', { name: 'Add more files' })).toBeInTheDocument()
    expect(screen.getByDisplayValue('all')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Resize PDF' })).toBeEnabled()
    })
  })

  it('/rotate-image clears single-file JPEG background warning on escalation', async () => {
    mocks.pathname = '/rotate-image'
    render(<RotateImagePage />)

    dropFiles([makeImage('photo.jpg', 'image/jpeg', 1)])
    expect(await screen.findByRole('button', { name: 'Add more files' })).toBeInTheDocument()

    // Set a non-90 angle and pick Transparent corner fill to trigger the single-file JPEG warning
    const angleInput = screen.getByLabelText('Custom angle in degrees')
    fireEvent.change(angleInput, { target: { value: '15' } })
    fireEvent.click(screen.getByRole('button', { name: 'Transparent' }))
    expect(
      screen.getByText(/JPEG does not support transparency; corners will save as white\./i),
    ).toBeInTheDocument()

    escalateViaButton([makeImage('icon.png', 'image/png', 2)])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    expect(
      screen.queryByText(/JPEG does not support transparency; corners will save as white\./i),
    ).toBeNull()
    expect(screen.getByRole('button', { name: 'Process 2 files' })).toBeEnabled()
  })

  it('/compress clears single-file estimated output size on escalation', async () => {
    mocks.pathname = '/compress'
    render(<CompressPage />)

    dropFiles([makePdf('report.pdf', 2 * 1024 * 1024, 1)])
    expect(await screen.findByRole('button', { name: 'Add more files' })).toBeInTheDocument()
    expect(screen.getByText(/Estimated size:/i)).toBeInTheDocument()

    escalateViaButton([makePdf('other.pdf', 512 * 1024, 2)])
    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

    expect(screen.queryByText(/Estimated size:/i)).toBeNull()
    expect(screen.getByRole('button', { name: 'Process 2 files' })).toBeEnabled()
  })
})
