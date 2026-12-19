import { fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  pathname: '/xlsx-to-pdf',
  push: vi.fn(),
  submitJob: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  getDocument: vi.fn(),
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: (...args: unknown[]) => mocks.getDocument(...args),
}))

vi.mock('next/navigation', () => ({
  usePathname: () => mocks.pathname,
  useRouter: () => ({ push: mocks.push, replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}))

vi.mock('@/lib/handoff', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/handoff')>()
  return {
    ...actual,
    takeFiles: vi.fn().mockResolvedValue([]),
    stashFile: (...args: unknown[]) => mocks.stashFile(...args),
    stashFiles: vi.fn().mockResolvedValue(undefined),
    clearHandoff: (...args: unknown[]) => mocks.clearHandoff(...args),
  }
})

vi.mock('@/components/pdf/PdfFirstPage', () => ({
  default: () => <div data-testid="pdf-first-page" />,
}))

vi.mock('@/components/mammoth/DocxPreview', () => ({
  default: () => <div data-testid="docx-preview" />,
}))

vi.mock('@/components/tool/ImageSourcePreview', () => ({
  default: () => <div data-testid="image-source-preview" />,
}))

vi.mock('@/components/PdfPreviewModal', () => ({
  default: () => null,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    submitJob: (...args: unknown[]) => mocks.submitJob(...args),
  }
})

import CompressPage from '../compress/page'
import CompressImagePage from '../compress-image/page'
import ConvertImagePage from '../convert-image/page'
import DocxToImagesPage from '../docx-to-images/page'
import DocxToPdfPage from '../docx-to-pdf/page'
import OcrPage from '../ocr/page'
import PdfToDocxPage from '../pdf-to-docx/page'
import PdfToImagesPage from '../pdf-to-images/page'
import PdfToMarkdownPage from '../pdf-to-markdown/page'
import PdfToPptxPage from '../pdf-to-pptx/page'
import PdfToXlsxPage from '../pdf-to-xlsx/page'
import PptxToImagesPage from '../pptx-to-images/page'
import PptxToPdfPage from '../pptx-to-pdf/page'
import XlsxToPdfPage from '../xlsx-to-pdf/page'

const PDF_MIME = 'application/pdf'
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const PNG_MIME = 'image/png'

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

function dispatchBeforeUnload() {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

interface RouteGuardCase {
  route: string
  renderPage: () => ReturnType<typeof render>
  makeFile: () => File
  waitForReady: () => Promise<unknown>
  modifySetting: () => void
  assertModified: () => void
  assertResetToDefault: () => void
}

const GUARDED_ROUTES: RouteGuardCase[] = [
  {
    route: '/xlsx-to-pdf',
    renderPage: () => render(<XlsxToPdfPage />),
    makeFile: () => new File(['xlsx'], 'budget.xlsx', { type: XLSX_MIME }),
    waitForReady: () => screen.findByLabelText('Page orientation'),
    modifySetting: () => {
      fireEvent.change(screen.getByLabelText('Page orientation'), { target: { value: 'landscape' } })
    },
    assertModified: () => {
      expect(screen.getByLabelText('Page orientation')).toHaveValue('landscape')
    },
    assertResetToDefault: () => {
      expect(screen.getByLabelText('Page orientation')).toHaveValue('auto')
      expect(screen.getByLabelText('Page scaling')).toHaveValue('none')
    },
  },
  {
    route: '/pdf-to-pptx',
    renderPage: () => render(<PdfToPptxPage />),
    makeFile: () => new File(['%PDF-1.4'], 'slides.pdf', { type: PDF_MIME }),
    waitForReady: () => screen.findByRole('button', { name: /Slide images/i }),
    modifySetting: () => {
      fireEvent.click(screen.getByRole('button', { name: /Slide images/i }))
    },
    assertModified: () => {
      expect(screen.getByRole('button', { name: /Slide images/i })).toHaveAttribute('aria-pressed', 'true')
    },
    assertResetToDefault: () => {
      expect(screen.getByRole('button', { name: /Editable text boxes/i })).toHaveAttribute('aria-pressed', 'true')
    },
  },
  {
    route: '/pdf-to-xlsx',
    renderPage: () => render(<PdfToXlsxPage />),
    makeFile: () => new File(['%PDF-1.4'], 'tables.pdf', { type: PDF_MIME }),
    waitForReady: () => screen.findByRole('button', { name: /Single combined sheet/i }),
    modifySetting: () => {
      fireEvent.click(screen.getByRole('button', { name: /Single combined sheet/i }))
    },
    assertModified: () => {
      expect(screen.getByRole('button', { name: /Single combined sheet/i })).toHaveAttribute('aria-pressed', 'true')
    },
    assertResetToDefault: () => {
      expect(screen.getByRole('button', { name: /One sheet per page/i })).toHaveAttribute('aria-pressed', 'true')
    },
  },
  {
    route: '/docx-to-images',
    renderPage: () => render(<DocxToImagesPage />),
    makeFile: () => new File(['docx'], 'memo.docx', { type: DOCX_MIME }),
    waitForReady: () => screen.findByRole('button', { name: 'WebP' }),
    modifySetting: () => {
      fireEvent.click(screen.getByRole('button', { name: 'WebP' }))
    },
    assertModified: () => {
      expect(screen.getByRole('button', { name: 'WebP' })).toHaveAttribute('aria-pressed', 'true')
    },
    assertResetToDefault: () => {
      expect(screen.getByRole('button', { name: 'PNG' })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByLabelText('Pages to render')).toHaveValue('all')
    },
  },
  {
    route: '/pptx-to-images',
    renderPage: () => render(<PptxToImagesPage />),
    makeFile: () => new File(['pptx'], 'deck.pptx', { type: PPTX_MIME }),
    waitForReady: () => screen.findByRole('button', { name: 'JPG' }),
    modifySetting: () => {
      fireEvent.click(screen.getByRole('button', { name: 'JPG' }))
    },
    assertModified: () => {
      expect(screen.getByRole('button', { name: 'JPG' })).toHaveAttribute('aria-pressed', 'true')
    },
    assertResetToDefault: () => {
      expect(screen.getByRole('button', { name: 'PNG' })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByLabelText('Slides to render')).toHaveValue('all')
    },
  },
  {
    route: '/pdf-to-docx',
    renderPage: () => render(<PdfToDocxPage />),
    makeFile: () => new File(['%PDF-1.4'], 'report.pdf', { type: PDF_MIME }),
    waitForReady: () => screen.findByRole('button', { name: 'No OCR' }),
    modifySetting: () => {
      fireEvent.click(screen.getByRole('button', { name: 'No OCR' }))
    },
    assertModified: () => {
      expect(screen.getByRole('button', { name: 'No OCR' })).toHaveAttribute('aria-pressed', 'true')
    },
    assertResetToDefault: () => {
      expect(screen.getByRole('button', { name: 'Auto' })).toHaveAttribute('aria-pressed', 'true')
    },
  },
  {
    route: '/ocr',
    renderPage: () => render(<OcrPage />),
    makeFile: () => new File(['%PDF-1.4'], 'scan.pdf', { type: PDF_MIME }),
    waitForReady: () => screen.findByLabelText('Auto-rotate pages'),
    modifySetting: () => {
      fireEvent.click(screen.getByLabelText('Auto-rotate pages'))
    },
    assertModified: () => {
      expect(screen.getByLabelText('Auto-rotate pages')).toBeChecked()
    },
    assertResetToDefault: () => {
      expect(screen.getByLabelText('Auto-rotate pages')).not.toBeChecked()
    },
  },
  {
    route: '/compress',
    renderPage: () => render(<CompressPage />),
    makeFile: () => new File(['%PDF-1.4'], 'large.pdf', { type: PDF_MIME }),
    waitForReady: () => screen.findByRole('button', { name: 'Target size' }),
    modifySetting: () => {
      fireEvent.click(screen.getByRole('button', { name: 'Target size' }))
    },
    assertModified: () => {
      expect(screen.getByRole('button', { name: 'Target size' })).toHaveAttribute('aria-pressed', 'true')
    },
    assertResetToDefault: () => {
      expect(screen.getByRole('button', { name: 'Preset' })).toHaveAttribute('aria-pressed', 'true')
    },
  },
  {
    route: '/compress-image',
    renderPage: () => render(<CompressImagePage />),
    makeFile: () => new File(['png'], 'photo.png', { type: PNG_MIME }),
    waitForReady: () => screen.findByRole('button', { name: 'Custom quality' }),
    modifySetting: () => {
      fireEvent.click(screen.getByRole('button', { name: 'Custom quality' }))
    },
    assertModified: () => {
      expect(screen.getByRole('button', { name: 'Custom quality' })).toHaveAttribute('aria-pressed', 'true')
    },
    assertResetToDefault: () => {
      expect(screen.getByRole('button', { name: 'Preset' })).toHaveAttribute('aria-pressed', 'true')
    },
  },
  {
    route: '/convert-image',
    renderPage: () => render(<ConvertImagePage />),
    makeFile: () => new File(['png'], 'photo.png', { type: PNG_MIME }),
    waitForReady: () => screen.findByRole('button', { name: /^WEBP/i }),
    modifySetting: () => {
      fireEvent.click(screen.getByRole('button', { name: /^WEBP/i }))
    },
    assertModified: () => {
      expect(screen.getByRole('button', { name: /^WEBP/i })).toHaveAttribute('aria-pressed', 'true')
    },
    assertResetToDefault: () => {
      expect(screen.getByRole('button', { name: /^PNG/i })).toHaveAttribute('aria-pressed', 'true')
    },
  },
  {
    route: '/pdf-to-images',
    renderPage: () => render(<PdfToImagesPage />),
    makeFile: () => new File(['%PDF-1.4'], 'pages.pdf', { type: PDF_MIME }),
    waitForReady: () => screen.findByRole('button', { name: 'WebP' }),
    modifySetting: () => {
      fireEvent.click(screen.getByRole('button', { name: 'WebP' }))
    },
    assertModified: () => {
      expect(screen.getByRole('button', { name: 'WebP' })).toHaveAttribute('aria-pressed', 'true')
    },
    assertResetToDefault: () => {
      expect(screen.getByRole('button', { name: 'PNG' })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('button', { name: 'Pages to Images' })).toHaveAttribute('aria-pressed', 'true')
    },
  },
  {
    route: '/pdf-to-markdown',
    renderPage: () => render(<PdfToMarkdownPage />),
    makeFile: () => new File(['%PDF-1.4'], 'doc.pdf', { type: PDF_MIME }),
    waitForReady: () => screen.findByLabelText(/Include images/i),
    modifySetting: () => {
      fireEvent.click(screen.getByLabelText(/Include images/i))
    },
    assertModified: () => {
      expect(screen.getByLabelText(/Include images/i)).toBeChecked()
    },
    assertResetToDefault: () => {
      expect(screen.getByLabelText(/Include images/i)).not.toBeChecked()
      expect(screen.getByLabelText(/Page separators/i)).toBeChecked()
    },
  },
]

describe('hasUnsavedChanges guards across multi-setting routes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 5, getPage: vi.fn() }),
      destroy: vi.fn(),
    }))
    URL.createObjectURL = vi.fn(() => 'blob:guard-test')
    URL.revokeObjectURL = vi.fn()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          languages: [
            { code: 'eng', label: 'English' },
            { code: 'fra', label: 'French' },
          ],
          max_languages: 3,
        }),
      }),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  for (const testCase of GUARDED_ROUTES) {
    it(`guards modified settings, skips defaults, and resets cleanly on ${testCase.route}`, async () => {
      mocks.pathname = testCase.route
      testCase.renderPage()

      // Idle landing screen has no active file and never guards unload
      expect(dispatchBeforeUnload()).toBe(false)

      // Uploading a file without modifying settings does not trigger confirmation
      dropFiles([testCase.makeFile()])
      await testCase.waitForReady()
      expect(dispatchBeforeUnload()).toBe(false)

      fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
      expect(screen.queryByText('Discard unsaved edits?')).not.toBeInTheDocument()

      // Re-upload and modify a setting -> activates beforeunload and confirmation dialog
      dropFiles([testCase.makeFile()])
      await testCase.waitForReady()
      testCase.modifySetting()
      testCase.assertModified()
      expect(dispatchBeforeUnload()).toBe(true)

      fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
      expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()

      // Cancel preserves edits
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
      testCase.assertModified()
      expect(dispatchBeforeUnload()).toBe(true)

      // Confirm reset clears dirty guard and restores default settings
      fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
      fireEvent.click(screen.getByRole('button', { name: 'Discard and remove' }))
      expect(dispatchBeforeUnload()).toBe(false)

      // Re-upload verifies settings were restored to defaults
      dropFiles([testCase.makeFile()])
      await testCase.waitForReady()
      testCase.assertResetToDefault()
      expect(dispatchBeforeUnload()).toBe(false)
    })
  }

  it('keeps /docx-to-pdf and /pptx-to-pdf unguarded when rendered without custom settings', async () => {
    mocks.pathname = '/docx-to-pdf'
    const { unmount } = render(<DocxToPdfPage />)
    dropFiles([new File(['docx'], 'memo.docx', { type: DOCX_MIME })])
    expect(await screen.findByText('Selected document')).toBeInTheDocument()
    expect(dispatchBeforeUnload()).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.queryByText('Discard unsaved edits?')).not.toBeInTheDocument()
    unmount()

    mocks.pathname = '/pptx-to-pdf'
    render(<PptxToPdfPage />)
    dropFiles([new File(['pptx'], 'deck.pptx', { type: PPTX_MIME })])
    expect(await screen.findByText('Selected presentation')).toBeInTheDocument()
    expect(dispatchBeforeUnload()).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.queryByText('Discard unsaved edits?')).not.toBeInTheDocument()
  })
})
