import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const doc = {
    numPages: 4,
    getPage: vi.fn().mockResolvedValue({
      getViewport: () => ({ width: 612, height: 792 }),
    }),
  }
  return {
    pathname: '/protect',
    push: vi.fn(),
    submitJob: vi.fn(),
    stashFile: vi.fn(),
    clearHandoff: vi.fn(),
    doc,
    setPageCount(count: number) {
      doc.numPages = count
    },
  }
})

vi.mock('next/navigation', () => ({
  usePathname: () => mocks.pathname,
  useRouter: () => ({ push: mocks.push, replace: vi.fn(), prefetch: vi.fn() }),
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

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: (source: unknown) => ({
    doc: source ? mocks.doc : null,
    pageCount: source ? mocks.doc.numPages : 0,
    error: null,
    isEncrypted: false,
    loading: false,
  }),
  usePdfPageCount: (source: unknown) => ({
    pageCount: source ? mocks.doc.numPages : null,
    loading: false,
    error: null,
    isEncrypted: false,
  }),
  usePdfEncryptedFiles: () => new Set<File>(),
}))

vi.mock('@/components/pdf/PdfFirstPage', () => ({
  default: () => <div data-testid="pdf-first-page" />,
}))

vi.mock('@/components/pdf/PdfPagePreview', () => ({
  default: () => <div data-testid="pdf-page-preview" />,
}))

vi.mock('@/components/pdf/PdfThumbnailCanvas', () => ({
  default: () => <div data-testid="pdf-thumbnail-canvas" />,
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

import { ReturnOriginBanner } from '@/components/tool/ReturnHandoff'
import ToolShell from '@/components/tool/ToolShell'
import { useAppStore } from '@/lib/store'
import ExtractTextPage from '../extract-text/page'
import FlattenPage from '../flatten/page'
import ImageMetadataPage from '../image-metadata/page'
import NupPage from '../nup/page'
import OcrPage from '../ocr/page'
import ProtectPage from '../protect/page'
import RepairPage from '../repair/page'
import ResizeImagePage from '../resize-image/page'
import ResizePdfPage from '../resize-pdf/page'
import RotateImagePage from '../rotate-image/page'
import RotatePage from '../rotate/page'
import UnlockPage from '../unlock/page'
import WatermarkImagePage from '../watermark-image/page'
import WatermarkPage from '../watermark/page'

const PDF_MIME = 'application/pdf'
const PNG_MIME = 'image/png'

function makePdf(name: string, lastModified = 100): File {
  return new File(['%PDF-1.4 sample'], name, { type: PDF_MIME, lastModified })
}

function makePng(name: string, lastModified = 100): File {
  return new File(['png-bytes'], name, { type: PNG_MIME, lastModified })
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

function getReplaceInput(): HTMLInputElement {
  const button = screen.getByRole('button', { name: 'Replace' })
  const input = button.nextElementSibling as HTMLInputElement | null
  if (!input || input.tagName !== 'INPUT') {
    throw new Error('Expected sibling file input after Replace button')
  }
  return input
}

function dispatchBeforeUnload(): boolean {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

describe('Centralized ToolShell dirty guards, batch guards, and reset boundaries', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.setPageCount(4)
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    useAppStore.getState().clearDirtyWorkspace()
    window.history.replaceState({}, '', '/')
    URL.createObjectURL = vi.fn(() => 'blob:central-guard')
    URL.revokeObjectURL = vi.fn()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) => {
        if (String(url).includes('/api/v1/image/metadata/inspect')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => ({
              format: 'PNG',
              width: 800,
              height: 600,
              file_size: 1024,
              has_gps: false,
              gps: null,
              camera: null,
              has_exif: false,
              has_xmp: false,
              has_iptc: false,
              has_icc_profile: true,
              icc_profile_name: 'sRGB',
              text_chunk_count: 0,
              tags: [],
            }),
          })
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => ({
            languages: [
              { code: 'eng', label: 'English' },
              { code: 'fra', label: 'French' },
            ],
            max_languages: 3,
          }),
        })
      }),
    )
  })

  afterEach(() => {
    cleanup()
    useAppStore.getState().clearDirtyWorkspace()
    vi.unstubAllGlobals()
  })

  describe('Batch mode dirty guards across all 8 supportsBatch routes', () => {
    const batchCases: Array<{
      route: string
      renderPage: () => ReturnType<typeof render>
      makeFiles: () => File[]
      modifySetting: () => Promise<void> | void
    }> = [
      {
        route: '/protect',
        renderPage: () => render(<ProtectPage />),
        makeFiles: () => [makePdf('a.pdf', 1), makePdf('b.pdf', 2)],
        modifySetting: async () => {
          const input = await screen.findByLabelText('Choose open password')
          fireEvent.change(input, { target: { value: 'secret-1' } })
        },
      },
      {
        route: '/watermark',
        renderPage: () => render(<WatermarkPage />),
        makeFiles: () => [makePdf('a.pdf', 1), makePdf('b.pdf', 2)],
        modifySetting: async () => {
          const input = await screen.findByLabelText(/Watermark text/i)
          fireEvent.change(input, { target: { value: 'DRAFT' } })
        },
      },
      {
        route: '/rotate',
        renderPage: () => render(<RotatePage />),
        makeFiles: () => [makePdf('a.pdf', 1), makePdf('b.pdf', 2)],
        modifySetting: async () => {
          const btn = await screen.findByRole('button', { name: /180/i })
          fireEvent.click(btn)
        },
      },
      {
        route: '/resize-image',
        renderPage: () => render(<ResizeImagePage />),
        makeFiles: () => [makePng('a.png', 1), makePng('b.png', 2)],
        modifySetting: async () => {
          const width = await screen.findByLabelText(/Width/i)
          fireEvent.change(width, { target: { value: '640' } })
        },
      },
      {
        route: '/rotate-image',
        renderPage: () => render(<RotateImagePage />),
        makeFiles: () => [makePng('a.png', 1), makePng('b.png', 2)],
        modifySetting: async () => {
          const btn = await screen.findByRole('button', { name: /Rotate right/i })
          fireEvent.click(btn)
        },
      },
      {
        route: '/watermark-image',
        renderPage: () => render(<WatermarkImagePage />),
        makeFiles: () => [makePng('a.png', 1), makePng('b.png', 2)],
        modifySetting: async () => {
          const input = await screen.findByLabelText(/Watermark text/i)
          fireEvent.change(input, { target: { value: 'SAMPLE' } })
        },
      },
      {
        route: '/nup',
        renderPage: () => render(<NupPage />),
        makeFiles: () => [makePdf('a.pdf', 1), makePdf('b.pdf', 2)],
        modifySetting: async () => {
          const btn = await screen.findByRole('button', { name: /^2$/ })
          fireEvent.click(btn)
        },
      },
      {
        route: '/resize-pdf',
        renderPage: () => render(<ResizePdfPage />),
        makeFiles: () => [makePdf('a.pdf', 1), makePdf('b.pdf', 2)],
        modifySetting: async () => {
          const btn = await screen.findByRole('button', { name: /Letter/i })
          fireEvent.click(btn)
        },
      },
    ]

    for (const testCase of batchCases) {
      it(`guards Clear all, beforeunload, and navigation in batch mode on ${testCase.route}`, async () => {
        mocks.pathname = testCase.route
        testCase.renderPage()

        dropFiles(testCase.makeFiles())
        await screen.findByTestId('batch-queue')

        // Default batch settings are clean
        expect(dispatchBeforeUnload()).toBe(false)
        expect(useAppStore.getState().dirtyWorkspace).toBeNull()

        // Modifying settings in batch mode activates dirty guards
        await testCase.modifySetting()
        expect(dispatchBeforeUnload()).toBe(true)
        expect(useAppStore.getState().dirtyWorkspace?.route).toBe(testCase.route)

        // Clear all opens ConfirmDialog; cancel keeps batch queue
        fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
        expect(await screen.findByText('Discard unsaved edits?')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
        expect(screen.getByTestId('batch-queue')).toBeInTheDocument()

        // Confirm clears queue and dirty state
        fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
        fireEvent.click(screen.getByRole('button', { name: 'Discard and remove' }))
        expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()
        expect(dispatchBeforeUnload()).toBe(false)
        expect(useAppStore.getState().dirtyWorkspace).toBeNull()
      })
    }
  })

  it('clears ToolShell batch-setting dirtiness once all batch items finish and are downloaded, and gates idle hasUnsavedChanges', async () => {
    mocks.pathname = '/protect'
    mocks.submitJob.mockImplementation(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/pdf' }),
      blob: async () => new Blob(['%PDF-1.4 done'], { type: PDF_MIME }),
    }))

    const onReset = vi.fn()
    render(
      <ToolShell
        icon={<span />}
        title="Protect PDF"
        subtitle="Encrypt"
        file={null}
        onFileAccepted={vi.fn()}
        onReset={onReset}
        supportsBatch
        batch={{
          endpoint: '/api/v1/protect',
          buildFormData: (f) => {
            const fd = new FormData()
            fd.append('file', f)
            return fd
          },
          operation: 'protected',
        }}
        onBatchEscalate={vi.fn()}
        escapeClears
        hasUnsavedChanges={true}
        job={{
          isSubmitting: false,
          isDone: false,
          isError: false,
          submitError: null,
          downloadUrl: null,
          fileName: null,
        }}
        busyMessage="Working"
        doneTitle="Done"
        doneBody="Done"
        downloadLabel="Download"
        errorTitle="Failed"
      />,
    )

    // Idle workspace with hasUnsavedChanges=true must NOT be dirty
    expect(dispatchBeforeUnload()).toBe(false)
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()

    // Drop 2 files -> queued batch with hasUnsavedChanges=true IS dirty and guards Escape
    dropFiles([makePdf('one.pdf', 1), makePdf('two.pdf', 2)])
    await screen.findByTestId('batch-queue')
    expect(dispatchBeforeUnload()).toBe(true)

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(await screen.findByText('Discard unsaved edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))

    // Run batch -> finished with undownloaded results remains dirty
    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
    const downloadLinks = await screen.findAllByRole('link', { name: /Download/i })
    expect(downloadLinks).toHaveLength(2)
    expect(dispatchBeforeUnload()).toBe(true)
    expect(useAppStore.getState().dirtyWorkspace?.reason).toBe('batch-results')

    // Downloading all finished results clears batch dirtiness even while hasUnsavedChanges=true
    for (const link of downloadLinks) {
      fireEvent.click(link)
    }
    await waitFor(() => {
      expect(dispatchBeforeUnload()).toBe(false)
      expect(useAppStore.getState().dirtyWorkspace).toBeNull()
    })
  })

  it('marks a completed and downloaded batch dirty again when settings change afterwards', async () => {
    mocks.pathname = '/protect'
    mocks.submitJob.mockImplementation(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/pdf' }),
      blob: async () => new Blob(['%PDF-1.4 done'], { type: PDF_MIME }),
    }))

    const dispatchBeforeUnload = () => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }

    const renderShell = (settingValue: string) => (
      <ToolShell
        icon={<span />}
        title="Protect PDF"
        subtitle="Encrypt"
        file={null}
        onFileAccepted={vi.fn()}
        onReset={vi.fn()}
        supportsBatch
        batch={{
          endpoint: '/api/v1/protect',
          buildFormData: (f) => {
            const fd = new FormData()
            fd.append('file', f)
            return fd
          },
          operation: 'protected',
        }}
        onBatchEscalate={vi.fn()}
        settings={
          <div>
            <label htmlFor="post-done-setting">Protect option</label>
            <input id="post-done-setting" defaultValue={settingValue} />
          </div>
        }
        hasUnsavedChanges
        job={{
          isSubmitting: false,
          isDone: false,
          isError: false,
          submitError: null,
          downloadUrl: null,
          fileName: null,
        }}
        busyMessage="Working"
        doneTitle="Done"
        doneBody="Done"
        downloadLabel="Download"
        errorTitle="Failed"
      />
    )

    const view = render(renderShell('one'))
    dropFiles([makePdf('one.pdf', 1), makePdf('two.pdf', 2)])
    await screen.findByTestId('batch-queue')
    fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
    const downloadLinks = await screen.findAllByRole('link', { name: /Download/i })
    for (const link of downloadLinks) fireEvent.click(link)
    await waitFor(() => expect(dispatchBeforeUnload()).toBe(false))

    // A later setting edit must re-activate the dirty guard even though the previous batch was downloaded.
    view.rerender(renderShell('two'))
    await waitFor(() => expect(dispatchBeforeUnload()).toBe(true))
    expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/protect')
  })

  describe('Lossy vs clean batch escalation', () => {
    it('prompts before collapsing distinct per-page rotations on /rotate, and escalates cleanly when uniform', async () => {
      mocks.pathname = '/rotate'
      mocks.setPageCount(3)
      render(<RotatePage />)

      dropFiles([makePdf('doc.pdf', 1)])
      expect(await screen.findByRole('button', { name: 'Add more files' })).toBeInTheDocument()

      // Rotate only page 1 (leaving pages 2 and 3 at 0°)
      const rotatePage1 = await screen.findByRole('button', { name: 'Rotate Page 1 Right' })
      fireEvent.click(rotatePage1)

      fireEvent.change(getAddMoreInput(), { target: { files: [makePdf('second.pdf', 2)] } })
      expect(await screen.findByText('Switch to batch rotation?')).toBeInTheDocument()

      // Cancel keeps single-file workspace
      fireEvent.click(screen.getByRole('button', { name: 'Keep per-page rotations' }))
      expect(screen.queryByTestId('batch-queue')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Add more files' })).toBeInTheDocument()

      // Confirm escalates into batch mode
      fireEvent.change(getAddMoreInput(), { target: { files: [makePdf('second.pdf', 2)] } })
      expect(await screen.findByText('Switch to batch rotation?')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Switch to batch' }))
      expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    })

    it('escalates /protect and /watermark with modified settings without a confirmation prompt', async () => {
      mocks.pathname = '/protect'
      const { unmount } = render(<ProtectPage />)
      dropFiles([makePdf('doc.pdf', 1)])
      const pwInput = await screen.findByLabelText('Choose open password')
      fireEvent.change(pwInput, { target: { value: 'secret-1' } })

      fireEvent.change(getAddMoreInput(), { target: { files: [makePdf('second.pdf', 2)] } })
      expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(screen.getByLabelText('Choose open password')).toHaveValue('secret-1')
      unmount()

      mocks.pathname = '/watermark'
      render(<WatermarkPage />)
      dropFiles([makePdf('doc.pdf', 1)])
      const wmInput = await screen.findByLabelText(/Watermark text/i)
      fireEvent.change(wmInput, { target: { value: 'INTERNAL' } })

      fireEvent.change(getAddMoreInput(), { target: { files: [makePdf('second.pdf', 2)] } })
      expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(screen.getByLabelText(/Watermark text/i)).toHaveValue('INTERNAL')
    })
  })

  describe('Clean resets and file-replacement page resets on /nup and /resize-pdf', () => {
    it('restores all settings on /nup reset and resets pagesInput on file replacement', async () => {
      mocks.pathname = '/nup'
      mocks.setPageCount(6)
      render(<NupPage />)

      dropFiles([makePdf('six-pages.pdf', 1)])
      await screen.findByRole('button', { name: /^2$/ })

      fireEvent.click(screen.getByRole('button', { name: /^2$/ }))
      fireEvent.click(screen.getByRole('button', { name: 'Right to left' }))
      fireEvent.click(screen.getByRole('switch', { name: 'Draw page borders' }))
      fireEvent.change(screen.getByDisplayValue('all'), { target: { value: '1-5' } })
      expect(dispatchBeforeUnload()).toBe(true)

      // Replace with a shorter 2-page PDF -> confirm discard -> pagesInput resets to 'all'
      mocks.setPageCount(2)
      fireEvent.change(getReplaceInput(), { target: { files: [makePdf('short.pdf', 2)] } })
      expect(await screen.findByText('Discard unsaved edits?')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Discard and replace' }))
      expect(await screen.findByDisplayValue('all')).toBeInTheDocument()

      // Full reset restores all controls to defaults and new upload is clean
      fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
      expect(await screen.findByText('Discard unsaved edits?')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Discard and remove' }))

      dropFiles([makePdf('fresh.pdf', 3)])
      await screen.findByRole('button', { name: /^4$/ })
      expect(screen.getByRole('button', { name: /^4$/ })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('button', { name: 'Left to right' })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('switch', { name: 'Draw page borders' })).toHaveAttribute('aria-checked', 'false')
      expect(screen.getByDisplayValue('all')).toBeInTheDocument()
      expect(dispatchBeforeUnload()).toBe(false)
    })

    it('restores all settings on /resize-pdf reset and resets pagesInput on file replacement', async () => {
      mocks.pathname = '/resize-pdf'
      mocks.setPageCount(6)
      render(<ResizePdfPage />)

      dropFiles([makePdf('six-pages.pdf', 1)])
      await screen.findByRole('button', { name: /Letter/i })

      fireEvent.click(screen.getByRole('button', { name: /Letter/i }))
      fireEvent.click(screen.getByRole('button', { name: /Landscape/i }))
      fireEvent.change(screen.getByDisplayValue('all'), { target: { value: '1-5' } })
      expect(dispatchBeforeUnload()).toBe(true)

      // Replace with a shorter 2-page PDF -> confirm discard -> pagesInput resets to 'all'
      mocks.setPageCount(2)
      fireEvent.change(getReplaceInput(), { target: { files: [makePdf('short.pdf', 2)] } })
      expect(await screen.findByText('Discard unsaved edits?')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Discard and replace' }))
      expect(await screen.findByDisplayValue('all')).toBeInTheDocument()

      // Full reset restores all controls to defaults and new upload is clean
      fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
      expect(await screen.findByText('Discard unsaved edits?')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Discard and remove' }))

      dropFiles([makePdf('fresh.pdf', 3)])
      await screen.findByRole('button', { name: /A4/i })
      expect(screen.getByRole('button', { name: /A4/i })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByRole('button', { name: /Portrait/i })).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByDisplayValue('all')).toBeInTheDocument()
      expect(dispatchBeforeUnload()).toBe(false)
    })
  })

  describe('ReturnOriginBanner guarded reset inside ToolShell and fallback outside ToolShell', () => {
    it('falls back to onChangeFile when rendered outside ToolShell', () => {
      const onChangeFile = vi.fn()
      render(<ReturnOriginBanner message="Sent from Merge PDF" onChangeFile={onChangeFile} />)
      fireEvent.click(screen.getByRole('button', { name: 'Change file' }))
      expect(onChangeFile).toHaveBeenCalledTimes(1)
    })

    it('guards Change file on /ocr, /repair, and /unlock when settings or passwords are modified', async () => {
      // /ocr
      mocks.pathname = '/ocr'
      window.history.replaceState({}, '', '/ocr?returnTo=%2Fcompress')
      const ocrView = render(<OcrPage />)
      dropFiles([makePdf('scan.pdf', 1)])
      const autoRotate = await screen.findByLabelText('Auto-rotate pages')
      fireEvent.click(autoRotate)
      fireEvent.click(screen.getByRole('button', { name: 'Change file' }))
      expect(await screen.findByText('Discard unsaved edits?')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
      expect(autoRotate).toBeChecked()
      ocrView.unmount()

      // /repair
      mocks.pathname = '/repair'
      window.history.replaceState({}, '', '/repair?returnTo=%2Fcompress')
      const repairView = render(<RepairPage />)
      dropFiles([makePdf('damaged.pdf', 1)])
      const deepRadio = await screen.findByRole('radio', { name: /Deep rebuild/i })
      fireEvent.click(deepRadio)
      fireEvent.click(screen.getByRole('button', { name: 'Change file' }))
      expect(await screen.findByText('Discard unsaved edits?')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Discard and remove' }))
      expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()
      repairView.unmount()

      // /unlock
      mocks.pathname = '/unlock'
      window.history.replaceState({}, '', '/unlock?returnTo=%2Fcompress')
      render(<UnlockPage />)
      dropFiles([makePdf('locked.pdf', 1)])
      const pwInput = await screen.findByLabelText('Enter current password')
      fireEvent.change(pwInput, { target: { value: 'secret-1' } })
      fireEvent.click(screen.getByRole('button', { name: 'Change file' }))
      expect(await screen.findByText('Discard unsaved edits?')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
      expect(pwInput).toHaveValue('secret-1')
    })
  })

  describe('Previously unguarded editable ToolShell routes', () => {
    it('activates beforeunload and navigation guards on /extract-text', async () => {
      mocks.pathname = '/extract-text'
      render(<ExtractTextPage />)
      dropFiles([makePdf('doc.pdf', 1)])
      const noOcrBtn = await screen.findByRole('button', { name: 'No OCR' })
      expect(dispatchBeforeUnload()).toBe(false)
      fireEvent.click(noOcrBtn)
      expect(dispatchBeforeUnload()).toBe(true)
      expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/extract-text')
    })

    it('activates beforeunload and navigation guards on /flatten', async () => {
      mocks.pathname = '/flatten'
      render(<FlattenPage />)
      dropFiles([makePdf('form.pdf', 1)])
      const formsCheckbox = await screen.findByLabelText(/Form fields/i)
      expect(dispatchBeforeUnload()).toBe(false)
      fireEvent.click(formsCheckbox)
      expect(dispatchBeforeUnload()).toBe(true)
      expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/flatten')
    })

    it('activates beforeunload and navigation guards on /image-metadata', async () => {
      mocks.pathname = '/image-metadata'
      mocks.submitJob.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            format: 'PNG',
            width: 800,
            height: 600,
            file_size: 1024,
            has_metadata: true,
            has_exif: false,
            has_gps: false,
            gps: null,
            camera: {
              make: '',
              model: '',
              lens: '',
              focal_length: '',
              aperture: '',
              exposure_time: '',
              iso: '',
            },
            timestamps: {
              date_time_original: '',
              date_time_digitized: '',
              date_time: '',
            },
            software: '',
            artist: '',
            copyright: '',
            orientation: null,
            has_xmp: false,
            has_iptc: false,
            png_text_keys: [],
            has_comment: false,
            has_icc_profile: true,
            icc_profile_name: 'sRGB',
            tags: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      render(<ImageMetadataPage />)
      dropFiles([makePng('photo.png', 1)])
      const iccCheckbox = await screen.findByLabelText(/Keep color profile/i)
      expect(dispatchBeforeUnload()).toBe(false)
      fireEvent.click(iccCheckbox)
      expect(dispatchBeforeUnload()).toBe(true)
      expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/image-metadata')
    })

    it('activates beforeunload and navigation guards on /repair', async () => {
      mocks.pathname = '/repair'
      render(<RepairPage />)
      dropFiles([makePdf('bad.pdf', 1)])
      const deepRadio = await screen.findByRole('radio', { name: /Deep rebuild/i })
      expect(dispatchBeforeUnload()).toBe(false)
      fireEvent.click(deepRadio)
      expect(dispatchBeforeUnload()).toBe(true)
      expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/repair')
    })

    it('activates beforeunload and navigation guards on /unlock', async () => {
      mocks.pathname = '/unlock'
      render(<UnlockPage />)
      dropFiles([makePdf('locked.pdf', 1)])
      const pwInput = await screen.findByLabelText('Enter current password')
      expect(dispatchBeforeUnload()).toBe(false)
      fireEvent.change(pwInput, { target: { value: 'secret-1' } })
      expect(dispatchBeforeUnload()).toBe(true)
      expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/unlock')
    })
  })
})
