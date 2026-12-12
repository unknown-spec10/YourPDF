import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  pdfPageCount: vi.fn(),
  usePdfDocument: vi.fn(),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    submitJob: mocks.submitJob,
    pdfPageCount: mocks.pdfPageCount,
  }
})

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: mocks.usePdfDocument,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/organize',
}))

vi.mock('@/components/PdfPreviewModal', () => ({ default: () => <div /> }))

import OrganizePage from '../organize/page'

describe('OrganizePage visual page board', () => {
  beforeEach(() => {
    mocks.submitJob.mockReset()
    mocks.pdfPageCount.mockReset()
    mocks.usePdfDocument.mockReset()

    mocks.pdfPageCount.mockResolvedValue(4)
    mocks.usePdfDocument.mockReturnValue({
      doc: null,
      pageCount: 4,
      error: null,
      loading: false,
    })

    mocks.submitJob.mockResolvedValue({
      ok: true,
      status: 200,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-type'
            ? 'application/pdf'
            : name.toLowerCase() === 'content-disposition'
              ? 'attachment; filename="organized_report.pdf"'
              : null,
      },
      blob: async () => new Blob(['%PDF'], { type: 'application/pdf' }),
      json: async () => ({}),
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function uploadFile(name = 'report.pdf') {
    const file = new File(['%PDF-1.4'], name, { type: 'application/pdf' })
    const dropzone = document.querySelector('[role="presentation"]') as HTMLElement
    fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
    return file
  }

  function tileOrder(): number[] {
    return Array.from(document.querySelectorAll('[data-source-page]')).map((node) =>
      Number(node.getAttribute('data-source-page')),
    )
  }

  it('auto-seeds 1..N tiles immediately after upload without typing', async () => {
    render(<OrganizePage />)
    uploadFile()

    expect(await screen.findByText('Pos 1 · Src 1')).toBeInTheDocument()
    expect(screen.getByText('Pos 4 · Src 4')).toBeInTheDocument()
    expect(tileOrder()).toEqual([1, 2, 3, 4])
    expect(screen.getByText('4 pages in output')).toBeInTheDocument()
    // Single shared usePdfDocument hook is called on OrganizePage (not per tile).
    expect(mocks.usePdfDocument).toHaveBeenCalled()
  })

  it('supports drag-and-drop reordering and submits exact page_order', async () => {
    render(<OrganizePage />)
    uploadFile()

    await screen.findByText('Pos 4 · Src 4')

    const tile3 = screen.getByTestId('page-tile-3') // Src 4
    const tile0 = screen.getByTestId('page-tile-0') // Src 1

    const dataTransfer = {
      effectAllowed: 'move',
      dropEffect: 'move',
      setData: vi.fn(),
      getData: vi.fn().mockReturnValue('3'),
    }

    fireEvent.dragStart(tile3, { dataTransfer })
    fireEvent.dragOver(tile0, { dataTransfer })
    fireEvent.drop(tile0, { dataTransfer })
    fireEvent.dragEnd(tile3)

    expect(tileOrder()).toEqual([4, 1, 2, 3])
    expect(screen.getByText('Pos 1 · Src 4')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Organize PDF' }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/organize')
    expect(form.get('page_order')).toBe('4, 1, 2, 3')
  })

  it('supports Move next, Move previous, Duplicate, Delete, Omitted restore, Reverse, Reset, and Undo', async () => {
    render(<OrganizePage />)
    uploadFile()

    await screen.findByText('Pos 4 · Src 4')

    // Move Pos 1 (page 1) next -> [2, 1, 3, 4]
    fireEvent.click(screen.getByRole('button', { name: 'Move position 1 (page 1) next' }))
    expect(tileOrder()).toEqual([2, 1, 3, 4])

    // Duplicate Pos 1 (page 2) -> [2, 2, 1, 3, 4]
    fireEvent.click(screen.getByRole('button', { name: 'Duplicate page 2 at position 1' }))
    expect(tileOrder()).toEqual([2, 2, 1, 3, 4])
    expect(screen.getByText('Copy')).toBeInTheDocument()

    // Delete Pos 4 (page 3) -> [2, 2, 1, 4], Page 3 appears in Omitted pages tray
    fireEvent.click(screen.getByRole('button', { name: 'Delete position 4 (page 3)' }))
    expect(tileOrder()).toEqual([2, 2, 1, 4])
    const restoreBtn = screen.getByRole('button', { name: '+ Restore Page 3' })
    expect(restoreBtn).toBeInTheDocument()

    // Click Restore chip -> appends Page 3 -> [2, 2, 1, 4, 3]
    fireEvent.click(restoreBtn)
    expect(tileOrder()).toEqual([2, 2, 1, 4, 3])
    expect(screen.queryByTestId('omitted-pages-tray')).not.toBeInTheDocument()

    // Undo restores state before clicking Restore -> [2, 2, 1, 4]
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(tileOrder()).toEqual([2, 2, 1, 4])

    // Reverse -> [4, 1, 2, 2]
    fireEvent.click(screen.getByRole('button', { name: 'Reverse' }))
    expect(tileOrder()).toEqual([4, 1, 2, 2])

    // Reset -> [1, 2, 3, 4]
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
    expect(tileOrder()).toEqual([1, 2, 3, 4])
  })

  it('syncs collapsible Advanced page order input live and validates invalid/out-of-range tokens', async () => {
    render(<OrganizePage />)
    uploadFile()

    await screen.findByText('Pos 4 · Src 4')

    // Open collapsible Advanced page order
    fireEvent.click(screen.getByRole('button', { name: /Advanced page order/i }))
    const input = screen.getByRole('textbox', { name: /Page order/i }) as HTMLInputElement
    expect(input.value).toBe('1, 2, 3, 4')

    // Valid paste updates visual board live
    fireEvent.change(input, { target: { value: '4, 2, 4' } })
    expect(tileOrder()).toEqual([4, 2, 4])
    expect(screen.getByRole('button', { name: '+ Restore Page 1' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '+ Restore Page 3' })).toBeInTheDocument()

    // Invalid token blocks submit and displays error
    fireEvent.change(input, { target: { value: '4, foo' } })
    expect(screen.getByText(/Invalid page number "foo"/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Organize PDF' })).toBeDisabled()

    // Out-of-range page blocks submit and displays error
    fireEvent.change(input, { target: { value: '1, 9' } })
    expect(screen.getByText(/Page 9 is outside the document \(1-4\)/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Organize PDF' })).toBeDisabled()

    // Empty sequence blocks submit
    fireEvent.change(input, { target: { value: '' } })
    expect(screen.getByRole('button', { name: 'Organize PDF' })).toBeDisabled()
  })

  it('paginates large documents and loads more pages on demand', async () => {
    mocks.pdfPageCount.mockResolvedValue(30)
    mocks.usePdfDocument.mockReturnValue({
      doc: null,
      pageCount: 30,
      error: null,
      loading: false,
    })

    render(<OrganizePage />)
    uploadFile('large.pdf')

    await screen.findByText('Showing 24 of 30 pages')
    expect(tileOrder().length).toBe(24)

    fireEvent.click(screen.getByRole('button', { name: 'Load 6 more' }))
    expect(tileOrder().length).toBe(30)
  })
})
