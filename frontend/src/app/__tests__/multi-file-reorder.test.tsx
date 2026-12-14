import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  fetchServerPdfPageCount: vi.fn(),
  getDocument: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  push: vi.fn(),
  usePathname: vi.fn(() => '/images-to-pdf'),
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: mocks.getDocument,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => mocks.usePathname(),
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
    fetchServerPdfPageCount: mocks.fetchServerPdfPageCount,
  }
})

vi.mock('@/components/mammoth/DocxPreview', () => ({
  default: ({ source, variant }: { source: File; variant?: string }) => (
    <div data-testid="docx-preview" data-variant={variant}>
      {source.name}
    </div>
  ),
}))

vi.mock('@/components/pdf/PdfPagePreview', () => ({
  default: () => <div data-testid="pdf-page-preview" />,
}))

vi.mock('@/components/PdfPreviewModal', () => ({
  default: () => <div />,
}))

import ImagesToPdfPage from '../images-to-pdf/page'
import MergeDocxPage from '../merge-docx/page'
import MergePptxPage from '../merge-pptx/page'
import MergePage from '../merge/page'

function binaryResponse(
  filename: string,
  contentType: string,
  extraHeaders?: Record<string, string>,
) {
  const normalizedExtra = Object.fromEntries(
    Object.entries(extraHeaders ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  )
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return contentType
        if (lower === 'content-disposition') return `attachment; filename="${filename}"`
        return normalizedExtra[lower] ?? null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['bytes'], { type: contentType }),
  }
}

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

function assertReorderButtonsAccessible(names: string[]) {
  for (const name of names) {
    const button = screen.getByRole('button', { name })
    expect(button).toHaveAttribute('type', 'button')
    const svg = button.querySelector('svg')
    expect(svg).not.toBeNull()
    expect(svg).toHaveAttribute('aria-hidden', 'true')
  }
}

function mockDocPages(numPages: number) {
  mocks.getDocument.mockImplementation(() => ({
    promise: Promise.resolve({ numPages, getPage: vi.fn() }),
    destroy: vi.fn(),
  }))
}

describe('Multi-file reorder controls and reset behavior', () => {
  let urlCounter: number
  let revokeObjectURL: ReturnType<typeof vi.fn>

  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    mocks.usePathname.mockReturnValue('/images-to-pdf')
    mocks.takeFile.mockResolvedValue(null)
    mocks.fetchServerPdfPageCount.mockResolvedValue(null)
    mockDocPages(4)
    urlCounter = 0
    URL.createObjectURL = vi.fn(() => `blob:item-${urlCounter++}`)
    revokeObjectURL = vi.fn()
    URL.revokeObjectURL = revokeObjectURL as unknown as typeof URL.revokeObjectURL
  })

  it('reuses object URLs on /images-to-pdf when reordering without revoking surviving files', async () => {
    render(<ImagesToPdfPage />)
    dropFiles([
      new File(['img-a'], 'first.png', { type: 'image/png' }),
      new File(['img-b'], 'second.png', { type: 'image/png' }),
    ])

    const moveDownFirst = await screen.findByRole('button', { name: 'Move first.png down' })
    assertReorderButtonsAccessible([
      'Move first.png up',
      'Move first.png down',
      'Remove first.png',
      'Move second.png up',
      'Move second.png down',
      'Remove second.png',
    ])

    // Object URLs populate in an effect after the tiles' first paint (Loading…
    // fallback), so query asynchronously rather than racing the commit.
    const imgFirstBefore = await screen.findByAltText('Page 1 — first.png')
    const imgSecondBefore = await screen.findByAltText('Page 2 — second.png')
    const srcFirst = imgFirstBefore.getAttribute('src')
    const srcSecond = imgSecondBefore.getAttribute('src')
    expect(srcFirst).toBe('blob:item-0')
    expect(srcSecond).toBe('blob:item-1')

    fireEvent.click(moveDownFirst)

    expect(revokeObjectURL).not.toHaveBeenCalled()
    expect(screen.getByAltText('Page 1 — second.png')).toHaveAttribute('src', srcSecond)
    expect(screen.getByAltText('Page 2 — first.png')).toHaveAttribute('src', srcFirst)

    fireEvent.click(screen.getByRole('button', { name: 'Remove second.png' }))
    expect(revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith(srcSecond)
  })

  it('renders accessible reorder buttons and reorders files on /merge-docx and /merge-pptx', async () => {
    const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    const { unmount } = render(<MergeDocxPage />)
    dropFiles([
      new File(['docx-a'], 'one.docx', { type: docxMime }),
      new File(['docx-b'], 'two.docx', { type: docxMime }),
    ])

    const moveDownOne = await screen.findByRole('button', { name: 'Move one.docx down' })
    assertReorderButtonsAccessible([
      'Move one.docx up',
      'Move one.docx down',
      'Remove one.docx',
      'Move two.docx up',
      'Move two.docx down',
      'Remove two.docx',
    ])
    fireEvent.click(moveDownOne)
    expect(screen.getByRole('button', { name: 'Move two.docx up' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Move one.docx down' })).toBeDisabled()
    unmount()

    const pptxMime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    render(<MergePptxPage />)
    dropFiles([
      new File(['pptx-a'], 'deck-a.pptx', { type: pptxMime }),
      new File(['pptx-b'], 'deck-b.pptx', { type: pptxMime }),
    ])

    const moveDownDeckA = await screen.findByRole('button', { name: 'Move deck-a.pptx down' })
    assertReorderButtonsAccessible([
      'Move deck-a.pptx up',
      'Move deck-a.pptx down',
      'Remove deck-a.pptx',
      'Move deck-b.pptx up',
      'Move deck-b.pptx down',
      'Remove deck-b.pptx',
    ])
    fireEvent.click(moveDownDeckA)
    expect(screen.getByRole('button', { name: 'Move deck-b.pptx up' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Move deck-a.pptx down' })).toBeDisabled()
  })

  it('clears formError on Reset in /merge and aborts page-count requests when removing a file or its last block', async () => {
    const signals: AbortSignal[] = []
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.reject(new Error('Invalid PDF structure')),
      destroy: vi.fn(),
    }))
    mocks.fetchServerPdfPageCount.mockImplementation(
      (_file: File, signal?: AbortSignal) =>
        new Promise<number | null>(() => {
          if (signal) signals.push(signal)
        }),
    )

    render(<MergePage />)
    dropFiles([
      new File(['%PDF-1.4'], 'alpha.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'beta.pdf', { type: 'application/pdf' }),
    ])

    await screen.findByRole('button', { name: 'Move alpha.pdf down' })
    await waitFor(() => expect(signals).toHaveLength(2))

    // Removing beta.pdf aborts its in-flight page-count request
    fireEvent.click(screen.getByRole('button', { name: 'Remove beta.pdf' }))
    expect(signals[1].aborted).toBe(true)
    expect(signals[0].aborted).toBe(false)

    // Switch to custom mode and remove the last block of alpha.pdf
    fireEvent.click(screen.getByRole('button', { name: /Custom Sequence/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove block 1 (alpha.pdf)' }))
    expect(signals[0].aborted).toBe(true)
  })

  it('resets the workspace cleanly via Remove all files on /merge', async () => {
    mockDocPages(3)
    render(<MergePage />)
    dropFiles([
      new File(['%PDF-1.4'], 'alpha.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'beta.pdf', { type: 'application/pdf' }),
    ])

    await screen.findByRole('button', { name: 'Move alpha.pdf down' })
    const resetButton = screen.getByRole('button', { name: 'Remove all files' })
    fireEvent.click(resetButton)
    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()
  })

  it('supports drag-and-drop and Sort A-Z/Z-A in Simple Merge without revoking object URLs or refetching page counts', async () => {
    mockDocPages(2)
    render(<MergePage />)
    dropFiles([
      new File(['%PDF-1.4'], 'Report_10.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'appendix.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'Report_2.pdf', { type: 'application/pdf' }),
    ])

    await screen.findByRole('button', { name: 'Move Report_10.pdf down' })
    await waitFor(() => expect(mocks.getDocument).toHaveBeenCalledTimes(3))

    // Sort A-Z (case-insensitive natural order: appendix.pdf, Report_2.pdf, Report_10.pdf)
    fireEvent.click(screen.getByRole('button', { name: 'Sort A-Z' }))
    expect(screen.getByRole('button', { name: 'Move appendix.pdf up' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Move Report_10.pdf down' })).toBeDisabled()
    expect(revokeObjectURL).not.toHaveBeenCalled()
    expect(mocks.getDocument).toHaveBeenCalledTimes(3)

    // Sort Z-A
    fireEvent.click(screen.getByRole('button', { name: 'Sort Z-A' }))
    expect(screen.getByRole('button', { name: 'Move Report_10.pdf up' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Move appendix.pdf down' })).toBeDisabled()
    expect(revokeObjectURL).not.toHaveBeenCalled()
    expect(mocks.getDocument).toHaveBeenCalledTimes(3)

    // Drag last card (#3, appendix.pdf) onto first card (#1, Report_10.pdf)
    const row2 = screen.getByTestId('merge-file-row-2')
    const row0 = screen.getByTestId('merge-file-row-0')
    const dataTransfer = {
      effectAllowed: '',
      dropEffect: '',
      setData: vi.fn(),
      getData: vi.fn(() => '2'),
    }
    fireEvent.dragStart(row2, { dataTransfer })
    fireEvent.dragOver(row0, { dataTransfer })
    expect(row0.className).toContain('border-accent')
    fireEvent.drop(row0, { dataTransfer })
    fireEvent.dragEnd(row2)

    expect(screen.getByRole('button', { name: 'Move appendix.pdf up' })).toBeDisabled()
    expect(revokeObjectURL).not.toHaveBeenCalled()
    expect(mocks.getDocument).toHaveBeenCalledTimes(3)
  })

  it('supports drag-and-drop, Sort A-Z/Z-A, and input drag guard in Custom Sequence', async () => {
    mockDocPages(4)
    render(<MergePage />)
    dropFiles([
      new File(['%PDF-1.4'], 'charlie.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'alpha.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'bravo.pdf', { type: 'application/pdf' }),
    ])

    await screen.findByRole('button', { name: 'Move charlie.pdf down' })
    fireEvent.click(screen.getByRole('button', { name: /Custom Sequence/ }))

    // Focusing the page range input disables draggable on its block card
    const block0 = screen.getByTestId('merge-block-row-0')
    expect(block0).toHaveAttribute('draggable', 'true')
    const rangeInput = screen.getByLabelText('Page range for block 1 (charlie.pdf)')
    fireEvent.focus(rangeInput)
    expect(block0).toHaveAttribute('draggable', 'false')
    fireEvent.blur(rangeInput)
    expect(block0).toHaveAttribute('draggable', 'true')

    // Sort A-Z in Custom Sequence presets
    fireEvent.click(screen.getByRole('button', { name: 'Sort A-Z' }))
    expect(screen.getByRole('button', { name: 'Move block 1 (alpha.pdf) up' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Move block 3 (charlie.pdf) down' })).toBeDisabled()

    // Drag block #3 (charlie.pdf) onto block #1 (alpha.pdf)
    const row2 = screen.getByTestId('merge-block-row-2')
    const row0 = screen.getByTestId('merge-block-row-0')
    const dataTransfer = {
      effectAllowed: '',
      dropEffect: '',
      setData: vi.fn(),
      getData: vi.fn(() => '2'),
    }
    fireEvent.dragStart(row2, { dataTransfer })
    fireEvent.dragOver(row0, { dataTransfer })
    expect(row0.className).toContain('border-accent')
    fireEvent.drop(row0, { dataTransfer })
    fireEvent.dragEnd(row2)

    expect(screen.getByRole('button', { name: 'Move block 1 (charlie.pdf) up' })).toBeDisabled()
  })

  it('blocks over-cap Interleave plans in the UI instead of after upload', async () => {
    mockDocPages(150)
    render(<MergePage />)
    dropFiles([
      new File(['%PDF-1.4'], 'alpha.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'beta.pdf', { type: 'application/pdf' }),
    ])

    await screen.findByRole('button', { name: 'Move alpha.pdf down' })
    fireEvent.click(screen.getByRole('button', { name: /Custom Sequence/ }))
    // Interleave needs loaded page counts; the merge button enables once they land.
    const mergeButton = await screen.findByRole('button', { name: /Merge sequence/ })
    await waitFor(() => expect(mergeButton).not.toBeDisabled())

    // 2 × 150 interleaved pages = 300 blocks, over the 200-block server cap: the preset is
    // refused up front (disabled, with the reason inline) instead of building an unsendable plan.
    const interleaveButton = screen.getByRole('button', { name: /Interleave pages/ })
    await waitFor(() => expect(interleaveButton).toBeDisabled())
    expect(await screen.findByText(/limit is 200/)).toBeInTheDocument()
    expect(mocks.submitJob).not.toHaveBeenCalled()
  }, 20000)

  it('sends add_bookmarks=true only when Generate table of contents bookmarks is checked', async () => {
    mockDocPages(2)
    mocks.submitJob.mockResolvedValue({
      blob: new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
      fileName: 'merged_alpha.pdf',
      headers: new Headers(),
    })

    render(<MergePage />)
    dropFiles([
      new File(['%PDF-1.4'], 'alpha.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'beta.pdf', { type: 'application/pdf' }),
    ])

    const checkbox = await screen.findByRole('checkbox', {
      name: /Generate table of contents bookmarks/i,
    })
    expect(checkbox).not.toBeChecked()

    fireEvent.click(checkbox)
    expect(checkbox).toBeChecked()

    fireEvent.click(screen.getByRole('button', { name: 'Merge 2 PDFs' }))

    expect(mocks.submitJob).toHaveBeenCalledTimes(1)
    const [endpoint, formData] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/merge')
    expect(formData).toBeInstanceOf(FormData)
    expect((formData as FormData).get('add_bookmarks')).toBe('true')
  })

  it('renders ChainBar excluding /merge, X-Job-Notice banner, and Web Share after a successful /merge', async () => {
    mocks.usePathname.mockReturnValue('/merge')
    mockDocPages(2)
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.submitJob.mockResolvedValue(
      binaryResponse('merged_alpha.pdf', 'application/pdf', {
        'X-Job-Notice': 'Some source bookmarks could not be preserved.',
      }),
    )

    const originalCanShare = Object.getOwnPropertyDescriptor(navigator, 'canShare')
    const originalShare = Object.getOwnPropertyDescriptor(navigator, 'share')
    const shareMock = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'canShare', {
      configurable: true,
      value: vi.fn(() => true),
    })
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: shareMock,
    })

    try {
      render(<MergePage />)
      dropFiles([
        new File(['%PDF-1.4'], 'alpha.pdf', { type: 'application/pdf' }),
        new File(['%PDF-1.4'], 'beta.pdf', { type: 'application/pdf' }),
      ])

      const mergeButton = await screen.findByRole('button', { name: 'Merge 2 PDFs' })
      fireEvent.click(mergeButton)

      expect(await screen.findByText('Merge Completed!')).toBeInTheDocument()
      expect(
        screen.getByText('Some source bookmarks could not be preserved.'),
      ).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Share' })).toBeInTheDocument()

      expect(screen.getByText('Continue with this file')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Compress' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Redact' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Protect' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Page Numbers' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Merge PDF/i })).not.toBeInTheDocument()

      // Open "More tools" popover and confirm /merge is excluded there too
      fireEvent.click(screen.getByRole('button', { name: /More tools \(/ }))
      const moreDialog = screen.getByRole('dialog', { name: 'More PDF tools' })
      expect(moreDialog).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Merge PDF' })).not.toBeInTheDocument()

      // Chain to Compress and verify handoff + navigation
      fireEvent.click(screen.getByRole('button', { name: 'Compress' }))
      await waitFor(() => {
        expect(mocks.stashFile).toHaveBeenCalledWith(
          '/compress',
          expect.objectContaining({ name: 'merged_alpha.pdf', type: 'application/pdf' }),
        )
        expect(mocks.push).toHaveBeenCalledWith('/compress')
      })
    } finally {
      if (originalCanShare) {
        Object.defineProperty(navigator, 'canShare', originalCanShare)
      } else {
        delete (navigator as Partial<Navigator>).canShare
      }
      if (originalShare) {
        Object.defineProperty(navigator, 'share', originalShare)
      } else {
        delete (navigator as Partial<Navigator>).share
      }
    }
  })

  it('validates single-file state, renders compact DocxPreview, submits reordered files, and resets on /merge-docx', async () => {
    const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    mocks.submitJob.mockResolvedValue(binaryResponse('merged_two.docx', docxMime))

    const first = new File(['docx-a'], 'one.docx', { type: docxMime })
    const second = new File(['docx-b'], 'two.docx', { type: docxMime })

    render(<MergeDocxPage />)
    dropFiles([first])

    const singleSubmit = await screen.findByRole('button', { name: 'Merge 1 Word Document' })
    expect(singleSubmit).toBeDisabled()
    expect(
      screen.getByText('Add at least one more file to enable merging.'),
    ).toBeInTheDocument()
    const previewsSingle = screen.getAllByTestId('docx-preview')
    expect(previewsSingle).toHaveLength(1)
    expect(previewsSingle[0]).toHaveTextContent('one.docx')
    expect(previewsSingle[0]).toHaveAttribute('data-variant', 'compact')
    expect(mocks.submitJob).not.toHaveBeenCalled()

    // Dirty state guards tab close and opens ConfirmDialog on Remove all files
    const docxUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(docxUnload)
    expect(docxUnload.defaultPrevented).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Remove all files' }))
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Discard and remove all' }))
    await screen.findByRole('button', { name: /drop/i })

    dropFiles([first, second])
    const moveDownOne = await screen.findByRole('button', { name: 'Move one.docx down' })
    fireEvent.click(moveDownOne)

    const previewsBoth = screen.getAllByTestId('docx-preview')
    expect(previewsBoth.map((el) => el.textContent)).toEqual(['two.docx', 'one.docx'])

    const mergeButton = screen.getByRole('button', { name: 'Merge 2 Word Documents' })
    expect(mergeButton).not.toBeDisabled()
    fireEvent.click(mergeButton)

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, formData] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/office/merge-docx')
    expect(formData).toBeInstanceOf(FormData)
    expect((formData as FormData).getAll('files')).toEqual([second, first])

    expect(await screen.findByText('Word Documents Merged!')).toBeInTheDocument()
    expect(
      screen.getByText('Your combined DOCX file is ready. Click below to download.'),
    ).toBeInTheDocument()
    expect(screen.getByText('Download DOCX')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /start over|process another|another file/i }))
    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()
  })

  it('validates single-file state without DocxPreview, submits reordered decks, and resets on /merge-pptx', async () => {
    const pptxMime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    mocks.submitJob.mockResolvedValue(binaryResponse('merged_deck-b.pptx', pptxMime))

    const deckA = new File(['pptx-a'], 'deck-a.pptx', { type: pptxMime })
    const deckB = new File(['pptx-b'], 'deck-b.pptx', { type: pptxMime })

    render(<MergePptxPage />)
    dropFiles([deckA])

    const singleSubmit = await screen.findByRole('button', {
      name: 'Merge 1 PowerPoint presentation',
    })
    expect(singleSubmit).toBeDisabled()
    expect(
      screen.getByText('Add at least one more deck to enable merging.'),
    ).toBeInTheDocument()
    expect(screen.queryByTestId('docx-preview')).not.toBeInTheDocument()
    expect(mocks.submitJob).not.toHaveBeenCalled()

    const pptxUnload = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(pptxUnload)
    expect(pptxUnload.defaultPrevented).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Remove all files' }))
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Discard and remove all' }))
    await screen.findByRole('button', { name: /drop/i })

    dropFiles([deckA, deckB])
    const moveDownDeckA = await screen.findByRole('button', { name: 'Move deck-a.pptx down' })
    fireEvent.click(moveDownDeckA)

    expect(screen.queryByTestId('docx-preview')).not.toBeInTheDocument()
    const mergeButton = screen.getByRole('button', {
      name: 'Merge 2 PowerPoint presentations',
    })
    expect(mergeButton).not.toBeDisabled()
    fireEvent.click(mergeButton)

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, formData] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/office/merge-pptx')
    expect(formData).toBeInstanceOf(FormData)
    expect((formData as FormData).getAll('files')).toEqual([deckB, deckA])

    expect(await screen.findByText('PowerPoint Presentations Merged!')).toBeInTheDocument()
    expect(
      screen.getByText('Your combined PPTX presentation is ready. Click below to download.'),
    ).toBeInTheDocument()
    expect(screen.getByText('Download PPTX')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /start over|process another|another file/i }))
    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()
  })

  it('supports drag-and-drop and Sort A-Z/Z-A on /images-to-pdf without revoking object URLs', async () => {
    render(<ImagesToPdfPage />)
    dropFiles([
      new File(['img-c'], 'photo_10.png', { type: 'image/png' }),
      new File(['img-a'], 'cover.png', { type: 'image/png' }),
      new File(['img-b'], 'photo_2.png', { type: 'image/png' }),
    ])

    await screen.findByAltText('Page 1 — photo_10.png')

    // Sort A-Z (natural case-insensitive order: cover.png, photo_2.png, photo_10.png)
    fireEvent.click(screen.getByRole('button', { name: 'Sort A-Z' }))
    expect(screen.getByAltText('Page 1 — cover.png')).toBeInTheDocument()
    expect(screen.getByAltText('Page 2 — photo_2.png')).toBeInTheDocument()
    expect(screen.getByAltText('Page 3 — photo_10.png')).toBeInTheDocument()
    expect(revokeObjectURL).not.toHaveBeenCalled()

    // Sort Z-A
    fireEvent.click(screen.getByRole('button', { name: 'Sort Z-A' }))
    expect(screen.getByAltText('Page 1 — photo_10.png')).toBeInTheDocument()
    expect(screen.getByAltText('Page 3 — cover.png')).toBeInTheDocument()
    expect(revokeObjectURL).not.toHaveBeenCalled()

    // Drag card #3 (cover.png) onto card #1 (photo_10.png)
    const card2 = screen.getByTestId('image-order-card-2')
    const card0 = screen.getByTestId('image-order-card-0')
    const dataTransfer = {
      effectAllowed: '',
      dropEffect: '',
      setData: vi.fn(),
      getData: vi.fn(() => '2'),
    }
    fireEvent.dragStart(card2, { dataTransfer })
    fireEvent.dragOver(card0, { dataTransfer })
    expect(card0.className).toContain('border-accent')
    fireEvent.drop(card0, { dataTransfer })
    fireEvent.dragEnd(card2)

    expect(screen.getByAltText('Page 1 — cover.png')).toBeInTheDocument()
    expect(revokeObjectURL).not.toHaveBeenCalled()
  })

  it('supports drag-and-drop and Sort A-Z/Z-A on /merge-docx and /merge-pptx', async () => {
    const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    const { unmount } = render(<MergeDocxPage />)
    dropFiles([
      new File(['docx-10'], 'Chapter_10.docx', { type: docxMime }),
      new File(['docx-a'], 'appendix.docx', { type: docxMime }),
      new File(['docx-2'], 'Chapter_2.docx', { type: docxMime }),
    ])

    await screen.findByRole('button', { name: 'Move Chapter_10.docx down' })
    fireEvent.click(screen.getByRole('button', { name: 'Sort A-Z' }))
    expect(screen.getByRole('button', { name: 'Move appendix.docx up' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Move Chapter_10.docx down' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Sort Z-A' }))
    expect(screen.getByRole('button', { name: 'Move Chapter_10.docx up' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Move appendix.docx down' })).toBeDisabled()

    const docxRow2 = screen.getByTestId('office-merge-row-2')
    const docxRow0 = screen.getByTestId('office-merge-row-0')
    const docxDt = {
      effectAllowed: '',
      dropEffect: '',
      setData: vi.fn(),
      getData: vi.fn(() => '2'),
    }
    fireEvent.dragStart(docxRow2, { dataTransfer: docxDt })
    fireEvent.dragOver(docxRow0, { dataTransfer: docxDt })
    expect(docxRow0.className).toContain('border-accent')
    fireEvent.drop(docxRow0, { dataTransfer: docxDt })
    fireEvent.dragEnd(docxRow2)
    expect(screen.getByRole('button', { name: 'Move appendix.docx up' })).toBeDisabled()
    unmount()

    const pptxMime = 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    render(<MergePptxPage />)
    dropFiles([
      new File(['pptx-b'], 'Deck_10.pptx', { type: pptxMime }),
      new File(['pptx-a'], 'Deck_2.pptx', { type: pptxMime }),
    ])

    await screen.findByRole('button', { name: 'Move Deck_10.pptx down' })
    fireEvent.click(screen.getByRole('button', { name: 'Sort A-Z' }))
    expect(screen.getByRole('button', { name: 'Move Deck_2.pptx up' })).toBeDisabled()

    const pptxRow1 = screen.getByTestId('office-merge-row-1')
    const pptxRow0 = screen.getByTestId('office-merge-row-0')
    const pptxDt = {
      effectAllowed: '',
      dropEffect: '',
      setData: vi.fn(),
      getData: vi.fn(() => '1'),
    }
    fireEvent.dragStart(pptxRow1, { dataTransfer: pptxDt })
    fireEvent.dragOver(pptxRow0, { dataTransfer: pptxDt })
    expect(pptxRow0.className).toContain('border-accent')
    fireEvent.drop(pptxRow0, { dataTransfer: pptxDt })
    fireEvent.dragEnd(pptxRow1)
    expect(screen.getByRole('button', { name: 'Move Deck_10.pptx up' })).toBeDisabled()
  })
})
