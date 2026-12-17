import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => {
  const getDocument = vi.fn()
  const submitJob = vi.fn()
  return { getDocument, submitJob }
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/organize',
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: mocks.getDocument,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return {
    ...actual,
    submitJob: mocks.submitJob,
  }
})

import OrganizePage from '@/app/organize/page'
import OrganizerTile from '@/components/organize/OrganizerTile'
import PdfThumbnailCanvas from '@/components/pdf/PdfThumbnailCanvas'

function makeFakePdfFile(name: string, numPages: number) {
  const file = new File([`%PDF-1.4 ${name} ${numPages}`], name, { type: 'application/pdf' })
  // jsdom File.arrayBuffer compatibility
  if (typeof file.arrayBuffer !== 'function') {
    Object.defineProperty(file, 'arrayBuffer', {
      value: async () => new TextEncoder().encode(`%PDF-1.4 ${name}`).buffer,
    })
  }
  return file
}

function mockPdfDoc(numPages: number) {
  const destroy = vi.fn()
  const doc = {
    numPages,
    getPage: vi.fn(async () => ({
      rotate: 0,
      getViewport: () => ({ width: 100, height: 140, scale: 1 }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
    })),
  }
  return { promise: Promise.resolve(doc), destroy }
}

describe('OrganizePage visual organizer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    )
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '')
      }
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open')
        this.dispatchEvent(new Event('close'))
      }
    }
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('paginates tiles in batches of 24 with a load-more control', async () => {
    mocks.getDocument.mockReturnValue(mockPdfDoc(30))

    render(<OrganizePage />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [makeFakePdfFile('report.pdf', 30)] } })

    // First batch only: 24 tiles mounted, remaining pages behind Load more.
    expect(await screen.findByTestId('organizer-tile-23')).toBeInTheDocument()
    expect(screen.getAllByTestId(/^organizer-tile-/)).toHaveLength(24)
    expect(screen.queryByTestId('organizer-tile-29')).not.toBeInTheDocument()
    expect(screen.getByText('Showing 24 of 30 pages')).toBeInTheDocument()
    expect(screen.getByText('30 pages in output')).toBeInTheDocument()
    // Parsed once for the entire 30-page PDF
    expect(mocks.getDocument).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Load 6 more' }))
    expect(await screen.findByTestId('organizer-tile-29')).toBeInTheDocument()
    expect(screen.getAllByTestId(/^organizer-tile-/)).toHaveLength(30)
  })

  it('supports reorder, rotate, duplicate, blank page, delete, restore, undo, range spec, and submits structured plan', async () => {
    mocks.getDocument.mockReturnValue(mockPdfDoc(4))
    mocks.submitJob.mockResolvedValue(
      new Response('%PDF-1.4 result', {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="organized_report.pdf"',
        },
      }),
    )

    render(<OrganizePage />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [makeFakePdfFile('report.pdf', 4)] } })

    await screen.findByTestId('organizer-tile-3')

    // Rotate Pos 1 clockwise (+90°)
    fireEvent.click(screen.getByLabelText('Rotate position 1 clockwise'))
    expect(screen.getByText('90°')).toBeInTheDocument()

    // Move Pos 1 later (swaps p.1 and p.2)
    fireEvent.click(screen.getByLabelText('Move position 1 later'))

    // Delete Pos 4 (p.4 -> moves to Omitted pages)
    fireEvent.click(screen.getByLabelText('Delete position 4'))
    expect(screen.getByText('Omitted pages (1)')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Restore p\.4/i })).toBeInTheDocument()

    // Restore p.4 from Omitted pages
    fireEvent.click(screen.getByRole('button', { name: /Restore p\.4/i }))
    expect(screen.queryByText('Omitted pages (1)')).not.toBeInTheDocument()

    // Duplicate Pos 1 (p.2)
    fireEvent.click(screen.getByLabelText('Duplicate position 1'))
    expect(screen.getByText('5 pages in output')).toBeInTheDocument()

    // Insert blank page
    fireEvent.click(screen.getByRole('button', { name: /\+ Blank page/i }))
    expect(screen.getByText('6 pages in output')).toBeInTheDocument()

    // Submit and verify structured plan payload
    fireEvent.click(screen.getByRole('button', { name: /Organize PDF/i }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/organize')
    const submittedPlan = JSON.parse(String(formData.get('plan')))
    expect(submittedPlan).toEqual([
      { file: 0, page: 2, rotation: 0 },
      { file: 0, page: 2, rotation: 0 },
      { file: 0, page: 1, rotation: 90 },
      { file: 0, page: 3, rotation: 0 },
      { file: 0, page: 4, rotation: 0 },
      { type: 'blank' },
    ])
  })

  it('applies synced range spec and supports Undo', async () => {
    mocks.getDocument.mockReturnValue(mockPdfDoc(6))

    render(<OrganizePage />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [makeFakePdfFile('long.pdf', 6)] } })

    await screen.findByTestId('organizer-tile-5')

    fireEvent.click(screen.getByRole('button', { name: /Range spec/i }))
    const rangeInput = screen.getByRole('textbox', { name: 'Page range specification' })
    fireEvent.change(rangeInput, { target: { value: '1-2, 5-6' } })
    fireEvent.click(screen.getByRole('button', { name: /Apply range/i }))

    expect(screen.getAllByTestId(/^organizer-tile-/)).toHaveLength(4)
    expect(screen.getByText('Omitted pages (2)')).toBeInTheDocument()

    // Undo restores all 6 pages
    fireEvent.click(screen.getByRole('button', { name: /^Undo$/i }))
    expect(screen.getAllByTestId(/^organizer-tile-/)).toHaveLength(6)
  })

  it('shows an unlock prompt when a password-protected PDF is uploaded', async () => {
    const err = new Error('Password required')
    err.name = 'PasswordException'
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.reject(err),
      destroy: vi.fn(),
    }))

    render(<OrganizePage />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [makeFakePdfFile('secret.pdf', 2)] } })

    expect(await screen.findByText(/is password-protected/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Organize PDF/i })).toBeDisabled()
  })

  it('supports checkbox toggle, Shift-click range selection, presets across paginated items, and Clear', async () => {
    mocks.getDocument.mockReturnValue(mockPdfDoc(30))

    render(<OrganizePage />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [makeFakePdfFile('big.pdf', 30)] } })

    await screen.findByTestId('organizer-tile-23')

    // Bulk bar hidden when nothing selected
    expect(screen.queryByRole('region', { name: 'Bulk page actions' })).not.toBeInTheDocument()

    // Single toggle Pos 2
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select position 2' }))
    expect(screen.getByTestId('selection-count-badge')).toHaveTextContent('1 selected')
    expect(screen.getByTestId('organizer-tile-1')).toHaveAttribute('data-selected', 'true')

    // Shift-click Pos 5 selects visual span Pos 2..5 (4 tiles)
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select position 5' }), { shiftKey: true })
    expect(screen.getByTestId('selection-count-badge')).toHaveTextContent('4 selected')
    expect(screen.getByTestId('organizer-tile-2')).toHaveAttribute('data-selected', 'true')
    expect(screen.getByTestId('organizer-tile-3')).toHaveAttribute('data-selected', 'true')
    expect(screen.getByTestId('organizer-tile-4')).toHaveAttribute('data-selected', 'true')

    // Presets operate across ALL 30 items, even beyond TILE_BATCH_STEP (24)
    fireEvent.click(screen.getByRole('button', { name: /^All$/i }))
    expect(screen.getByTestId('selection-count-badge')).toHaveTextContent('30 selected')

    fireEvent.click(screen.getByRole('button', { name: /^Odd$/i }))
    expect(screen.getByTestId('selection-count-badge')).toHaveTextContent('15 selected')
    expect(screen.getByTestId('organizer-tile-0')).toHaveAttribute('data-selected', 'true')
    expect(screen.getByTestId('organizer-tile-1')).toHaveAttribute('data-selected', 'false')

    fireEvent.click(screen.getByRole('button', { name: /^Even$/i }))
    expect(screen.getByTestId('selection-count-badge')).toHaveTextContent('15 selected')
    expect(screen.getByTestId('organizer-tile-0')).toHaveAttribute('data-selected', 'false')
    expect(screen.getByTestId('organizer-tile-1')).toHaveAttribute('data-selected', 'true')

    // Invert flips odd/even
    fireEvent.click(screen.getByRole('button', { name: /^Invert$/i }))
    expect(screen.getByTestId('selection-count-badge')).toHaveTextContent('15 selected')
    expect(screen.getByTestId('organizer-tile-0')).toHaveAttribute('data-selected', 'true')
    expect(screen.getByTestId('organizer-tile-1')).toHaveAttribute('data-selected', 'false')

    // Clear hides bulk bar
    fireEvent.click(screen.getByRole('button', { name: /Clear selection/i }))
    expect(screen.queryByRole('region', { name: 'Bulk page actions' })).not.toBeInTheDocument()
  })

  it('applies bulk rotate, duplicate, insert blank after, reverse, and delete as single undoable steps with Redo', async () => {
    mocks.getDocument.mockReturnValue(mockPdfDoc(4))
    mocks.submitJob.mockResolvedValue(
      new Response('%PDF-1.4 result', {
        status: 200,
        headers: { 'Content-Type': 'application/pdf' },
      }),
    )

    render(<OrganizePage />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [makeFakePdfFile('doc.pdf', 4)] } })

    await screen.findByTestId('organizer-tile-3')

    // Select Pos 2 and Pos 3
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select position 2' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select position 3' }), { shiftKey: true })
    expect(screen.getByTestId('selection-count-badge')).toHaveTextContent('2 selected')

    // Bulk Rotate right -> 2 tiles get 90°
    fireEvent.click(screen.getByRole('button', { name: /^Rotate right$/i }))
    expect(screen.getAllByText('90°')).toHaveLength(2)

    // Single Undo reverts BOTH rotations, Redo restores BOTH
    fireEvent.click(screen.getByRole('button', { name: /^Undo$/i }))
    expect(screen.queryByText('90°')).not.toBeInTheDocument()
    const redoBtn = screen.getByRole('button', { name: /^Redo$/i })
    expect(redoBtn).toBeEnabled()
    fireEvent.click(redoBtn)
    expect(screen.getAllByText('90°')).toHaveLength(2)

    // Bulk Rotate left brings them back to 0° and clears Redo
    fireEvent.click(screen.getByRole('button', { name: /^Rotate left$/i }))
    expect(screen.queryByText('90°')).not.toBeInTheDocument()
    expect(redoBtn).toBeDisabled()

    // Bulk Reverse selected (swaps p.2 and p.3 in place -> 1, 3, 2, 4)
    fireEvent.click(screen.getByRole('button', { name: /Reverse selected/i }))
    expect(screen.getByTestId('organizer-tile-1')).toHaveTextContent('doc · p.3')
    expect(screen.getByTestId('organizer-tile-2')).toHaveTextContent('doc · p.2')

    // Bulk Duplicate (adds copies of selected p.3 and p.2 -> 6 pages total)
    fireEvent.click(screen.getByRole('button', { name: /^Duplicate$/i }))
    expect(screen.getByText('6 pages in output')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Undo$/i }))
    expect(screen.getByText('4 pages in output')).toBeInTheDocument()

    // Bulk Insert blank after (adds 2 blank pages -> 6 pages total)
    fireEvent.click(screen.getByRole('button', { name: /Insert blank after selected/i }))
    expect(screen.getByText('6 pages in output')).toBeInTheDocument()
    expect(screen.getAllByText('Blank page')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: /^Undo$/i }))
    expect(screen.getByText('4 pages in output')).toBeInTheDocument()

    // Bulk Delete removes both selected pages in one step and prunes selection
    fireEvent.click(screen.getByRole('button', { name: /Delete selected/i }))
    expect(screen.getByText('2 pages in output')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Bulk page actions' })).not.toBeInTheDocument()

    // Undo restores the 2 deleted pages without re-selecting stale UIDs
    fireEvent.click(screen.getByRole('button', { name: /^Undo$/i }))
    expect(screen.getByText('4 pages in output')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Bulk page actions' })).not.toBeInTheDocument()
  })

  it('clears redo history when a new file hydrates after an undo', async () => {
    mocks.getDocument.mockReturnValue(mockPdfDoc(4))

    render(<OrganizePage />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [makeFakePdfFile('doc.pdf', 4)] } })
    await screen.findByTestId('organizer-tile-3')

    // Delete one page, then undo it: redo is now armed.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select position 2' }))
    fireEvent.click(screen.getByRole('button', { name: /Delete selected/i }))
    expect(screen.getByText('3 pages in output')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Undo$/i }))
    expect(screen.getByText('4 pages in output')).toBeInTheDocument()
    const redoBtn = screen.getByRole('button', { name: /^Redo$/i })
    expect(redoBtn).toBeEnabled()

    // Adding another file hydrates new pages; redo must be cleared, or applying it would
    // restore the pre-addition snapshot and silently drop the new file's pages. The workspace
    // "Add PDF" picker owns its (hidden) file input right after the button.
    const addInput = screen.getByRole('button', { name: 'Add PDF' })
      .nextElementSibling as HTMLInputElement
    fireEvent.change(addInput, { target: { files: [makeFakePdfFile('other.pdf', 4)] } })
    // Fresh queries inside waitFor: hydration re-renders replace tile/button nodes, so a
    // captured element can be detached by the time an assertion runs.
    await waitFor(
      () => {
        expect(screen.getByText('8 pages in output')).toBeInTheDocument()
        expect(screen.getByText(/other · p\.1/)).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /^Redo$/i })).toBeDisabled()
      },
      { timeout: 5000 },
    )
  }, 20000)

  it('reverses all pages from top-bar Reverse button when fewer than 2 pages are selected and supports descending range spec', async () => {
    mocks.getDocument.mockReturnValue(mockPdfDoc(4))

    render(<OrganizePage />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [makeFakePdfFile('scan.pdf', 4)] } })

    await screen.findByTestId('organizer-tile-3')

    // Top-bar Reverse reverses all pages: 4, 3, 2, 1
    fireEvent.click(screen.getByRole('button', { name: 'Reverse order' }))
    expect(screen.getByTestId('organizer-tile-0')).toHaveTextContent('scan · p.4')
    expect(screen.getByTestId('organizer-tile-3')).toHaveTextContent('scan · p.1')

    // Descending range spec in Organize: 3-1
    fireEvent.click(screen.getByRole('button', { name: /Range spec/i }))
    const rangeInput = screen.getByRole('textbox', { name: 'Page range specification' })
    fireEvent.change(rangeInput, { target: { value: '3-1' } })
    expect(screen.getByText('Selects 3 pages')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Apply range/i }))
    expect(screen.getAllByTestId(/^organizer-tile-/)).toHaveLength(3)
    expect(screen.getByTestId('organizer-tile-0')).toHaveTextContent('scan · p.3')
    expect(screen.getByTestId('organizer-tile-2')).toHaveTextContent('scan · p.1')
  })

  it('supports keyboard shortcuts and ignores them inside text inputs and open dialogs', async () => {
    mocks.getDocument.mockReturnValue(mockPdfDoc(4))

    render(<OrganizePage />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [makeFakePdfFile('keys.pdf', 4)] } })

    await screen.findByTestId('organizer-tile-3')

    // Ctrl+A selects all
    fireEvent.keyDown(window, { key: 'a', ctrlKey: true })
    expect(screen.getByTestId('selection-count-badge')).toHaveTextContent('4 selected')

    // Escape clears selection
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('region', { name: 'Bulk page actions' })).not.toBeInTheDocument()

    // Select Pos 1 and press Delete
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select position 1' }))
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(screen.getByText('3 pages in output')).toBeInTheDocument()

    // Ctrl+Z undoes, Ctrl+Shift+Z redoes, Ctrl+Z undoes, Ctrl+Y redoes
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(screen.getByText('4 pages in output')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true, shiftKey: true })
    expect(screen.getByText('3 pages in output')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(screen.getByText('4 pages in output')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'y', ctrlKey: true })
    expect(screen.getByText('3 pages in output')).toBeInTheDocument()

    // Shortcuts ignored when focus is inside the Range spec text input
    fireEvent.click(screen.getByRole('button', { name: /Range spec/i }))
    const rangeInput = screen.getByRole('textbox', { name: 'Page range specification' })
    rangeInput.focus()
    fireEvent.keyDown(rangeInput, { key: 'z', ctrlKey: true })
    expect(screen.getByText('3 pages in output')).toBeInTheDocument()
    fireEvent.keyDown(rangeInput, { key: 'a', ctrlKey: true })
    expect(screen.queryByRole('region', { name: 'Bulk page actions' })).not.toBeInTheDocument()
    rangeInput.blur()

    // Shortcuts ignored when ZoomDialog is open
    fireEvent.click(screen.getByLabelText('Inspect position 1 in zoom view'))
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    expect(screen.getByText('3 pages in output')).toBeInTheDocument()
  })

  it('exposes 36x36px primary buttons and a More actions overflow menu below md', async () => {
    mocks.getDocument.mockReturnValue(mockPdfDoc(2))
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query.includes('767px'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    )

    render(<OrganizePage />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [makeFakePdfFile('mobile.pdf', 2)] } })

    await screen.findByTestId('organizer-tile-1')

    const moreBtn = await screen.findByTestId('tile-more-actions-0')
    const rotateBtn = screen.getByLabelText('Rotate position 1 clockwise')
    const deleteBtn = screen.getByLabelText('Delete position 1')

    expect(rotateBtn).toHaveClass('h-9', 'w-9')
    expect(deleteBtn).toHaveClass('h-9', 'w-9')
    expect(moreBtn).toHaveClass('h-9', 'w-9')
    expect(moreBtn).toHaveAttribute('aria-haspopup', 'menu')
    expect(moreBtn).toHaveAttribute('aria-expanded', 'false')

    // Open More actions overflow menu and insert a blank page after position 1
    fireEvent.click(moreBtn)
    expect(moreBtn).toHaveAttribute('aria-expanded', 'true')

    const mobileInsertBtn = screen.getByTestId('tile-insert-blank-inline-0')
    expect(mobileInsertBtn).toHaveAccessibleName('Insert blank page after position 1')

    fireEvent.click(mobileInsertBtn)
    expect(screen.getByText('3 pages in output')).toBeInTheDocument()
    expect(screen.getByTestId('organizer-tile-1')).toHaveTextContent('Blank page')
  })

  it('moves focus into the tile overflow menu and supports Arrow keys and Escape', async () => {
    mocks.getDocument.mockReturnValue(mockPdfDoc(3))
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query.includes('767px'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    )

    render(<OrganizePage />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [makeFakePdfFile('mobile.pdf', 3)] } })
    await screen.findByTestId('organizer-tile-2')

    const moreBtn = await screen.findByTestId('tile-more-actions-1')
    fireEvent.click(moreBtn)

    const moveEarlier = screen.getByRole('menuitem', { name: 'Move position 2 earlier' })
    const moveLater = screen.getByRole('menuitem', { name: 'Move position 2 later' })
    // Focus lands on the first enabled item when the menu opens.
    expect(document.activeElement).toBe(moveEarlier)

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(moveLater)

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(moveEarlier)

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' })
    expect(moreBtn).toHaveAttribute('aria-expanded', 'false')
    expect(document.activeElement).toBe(moreBtn)
  })

  it('guards Remove all files with ConfirmDialog when undoStack is non-empty and resets immediately when clean', async () => {
    mocks.getDocument.mockReturnValue(mockPdfDoc(3))

    render(<OrganizePage />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [makeFakePdfFile('deck.pdf', 3)] } })
    await screen.findByTestId('organizer-tile-2')

    // Clean state: Remove all files resets immediately without ConfirmDialog
    fireEvent.click(screen.getByRole('button', { name: 'Remove all files' }))
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()

    // Re-load and make an edit so undoStack.length > 0
    const nextInput = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(nextInput, { target: { files: [makeFakePdfFile('deck.pdf', 3)] } })
    await screen.findByTestId('organizer-tile-2')

    fireEvent.click(screen.getByRole('button', { name: '+ Blank page' }))
    expect(await screen.findByTestId('organizer-tile-3')).toBeInTheDocument()

    const removeAllBtn = screen.getByRole('button', { name: 'Remove all files' })
    removeAllBtn.focus()
    fireEvent.click(removeAllBtn)

    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    const keepEditingBtn = screen.getByRole('button', { name: 'Keep editing' })
    expect(document.activeElement).toBe(keepEditingBtn)

    // Cancel preserves all pages and restores focus
    fireEvent.click(keepEditingBtn)
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
    expect(screen.getByTestId('organizer-tile-3')).toBeInTheDocument()
    expect(document.activeElement).toBe(removeAllBtn)

    // Confirm resets workspace
    fireEvent.click(removeAllBtn)
    fireEvent.click(screen.getByRole('button', { name: 'Discard and remove all' }))
    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()
  })

  it('registers window.matchMedia("(max-width: 767px)") only once for a multi-page grid', async () => {
    mocks.getDocument.mockReturnValue(mockPdfDoc(6))
    const listenersByQuery = new Map<
      string,
      { addEventListener: ReturnType<typeof vi.fn>; removeEventListener: ReturnType<typeof vi.fn> }
    >()
    const matchMedia = vi.fn((query: string) => {
      let entry = listenersByQuery.get(query)
      if (!entry) {
        entry = { addEventListener: vi.fn(), removeEventListener: vi.fn() }
        listenersByQuery.set(query, entry)
      }
      return {
        matches: false,
        media: query,
        onchange: null,
        addEventListener: entry.addEventListener,
        removeEventListener: entry.removeEventListener,
        dispatchEvent: vi.fn(),
      }
    })
    vi.stubGlobal('matchMedia', matchMedia)

    const { unmount } = render(<OrganizePage />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [makeFakePdfFile('multi.pdf', 6)] } })

    await screen.findByTestId('organizer-tile-5')

    const mobileQueryCalls = matchMedia.mock.calls.filter(([q]) => q === '(max-width: 767px)')
    const mobileListeners = listenersByQuery.get('(max-width: 767px)')
    expect(mobileQueryCalls).toHaveLength(1)
    expect(mobileListeners?.addEventListener).toHaveBeenCalledTimes(1)
    expect(mobileListeners?.addEventListener).toHaveBeenCalledWith('change', expect.any(Function))

    unmount()
    expect(mobileListeners?.removeEventListener).toHaveBeenCalledTimes(1)
  })

  it('re-renders only affected tiles and skips unchanged tiles and canvases on selection and dragOver', async () => {
    mocks.getDocument.mockReturnValue(mockPdfDoc(5))

    const memoTile = OrganizerTile as unknown as {
      $$typeof?: symbol
      type: (props: { index: number; isSelected: boolean; isDragging: boolean; isDragTarget: boolean }) => unknown
    }
    const memoCanvas = PdfThumbnailCanvas as unknown as {
      $$typeof?: symbol
      type: (props: { page: number }) => unknown
    }
    expect(memoTile.$$typeof).toBe(Symbol.for('react.memo'))
    expect(memoCanvas.$$typeof).toBe(Symbol.for('react.memo'))

    const tileRenderSpy = vi.spyOn(memoTile, 'type')
    const canvasRenderSpy = vi.spyOn(memoCanvas, 'type')
    const renderedTileIndices = () =>
      Array.from(new Set(tileRenderSpy.mock.calls.map(([props]) => props.index))).sort(
        (a, b) => a - b,
      )

    try {
      render(<OrganizePage />)
      const input = document.querySelector('input[type="file"]') as HTMLInputElement
      fireEvent.change(input, { target: { files: [makeFakePdfFile('deck.pdf', 5)] } })

      await screen.findByTestId('organizer-tile-4')

      // Toggling one checkbox should re-render only that tile and 0 thumbnail canvases.
      tileRenderSpy.mockClear()
      canvasRenderSpy.mockClear()
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select position 2' }))
      expect(screen.getByTestId('organizer-tile-1')).toHaveAttribute('data-selected', 'true')
      expect(renderedTileIndices()).toEqual([1])
      expect(canvasRenderSpy).toHaveBeenCalledTimes(0)

      // Dragging tile 0 should re-render only tile 0 and 0 thumbnail canvases.
      const dataTransfer = {
        effectAllowed: 'none',
        dropEffect: 'none',
        setData: vi.fn(),
        getData: vi.fn(() => ''),
      }
      tileRenderSpy.mockClear()
      canvasRenderSpy.mockClear()
      fireEvent.dragStart(screen.getByTestId('organizer-tile-0'), { dataTransfer })
      expect(renderedTileIndices()).toEqual([0])
      expect(canvasRenderSpy).toHaveBeenCalledTimes(0)

      // Dragging over tile 2 should re-render only tile 2 and 0 thumbnail canvases.
      tileRenderSpy.mockClear()
      canvasRenderSpy.mockClear()
      fireEvent.dragOver(screen.getByTestId('organizer-tile-2'), { dataTransfer })
      expect(renderedTileIndices()).toEqual([2])
      expect(canvasRenderSpy).toHaveBeenCalledTimes(0)

      // Moving drag-over to tile 3 should re-render only previous target (2) and new target (3).
      tileRenderSpy.mockClear()
      canvasRenderSpy.mockClear()
      fireEvent.dragOver(screen.getByTestId('organizer-tile-3'), { dataTransfer })
      expect(renderedTileIndices()).toEqual([2, 3])
      expect(canvasRenderSpy).toHaveBeenCalledTimes(0)

      // Dropping on tile 3 reorders p.1 to position 4 using the stabilized handleDrop.
      fireEvent.drop(screen.getByTestId('organizer-tile-3'), { dataTransfer })
      expect(screen.getByTestId('organizer-tile-3')).toHaveTextContent('deck · p.1')
      expect(screen.getByTestId('organizer-tile-0')).toHaveTextContent('deck · p.2')
    } finally {
      tileRenderSpy.mockRestore()
      canvasRenderSpy.mockRestore()
    }
  })

  it('prunes deleted Shift-click anchor and clears dragIndexRef on dragEnd', async () => {
    mocks.getDocument.mockReturnValue(mockPdfDoc(4))

    render(<OrganizePage />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [makeFakePdfFile('edge.pdf', 4)] } })
    await screen.findByTestId('organizer-tile-3')

    // Select Pos 1 (sets anchor), then delete Pos 1 (must prune anchor ref).
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select position 1' }))
    fireEvent.click(screen.getByLabelText('Delete position 1'))
    expect(screen.getAllByTestId(/^organizer-tile-/)).toHaveLength(3)

    // Shift-clicking Pos 3 should only toggle Pos 3 (not select a stale range).
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select position 3' }), { shiftKey: true })
    expect(screen.getByTestId('selection-count-badge')).toHaveTextContent('1 selected')
    expect(screen.getByTestId('organizer-tile-0')).toHaveAttribute('data-selected', 'false')
    expect(screen.getByTestId('organizer-tile-1')).toHaveAttribute('data-selected', 'false')
    expect(screen.getByTestId('organizer-tile-2')).toHaveAttribute('data-selected', 'true')

    // Cancelled drag clears dragIndexRef so a later stray drop does not move the stale source.
    const dataTransfer = {
      effectAllowed: 'none',
      dropEffect: 'none',
      setData: vi.fn(),
      getData: vi.fn(() => 'NaN'),
    }
    fireEvent.dragStart(screen.getByTestId('organizer-tile-0'), { dataTransfer })
    fireEvent.dragEnd(screen.getByTestId('organizer-tile-0'))
    fireEvent.drop(screen.getByTestId('organizer-tile-2'), { dataTransfer })
    expect(screen.getByTestId('organizer-tile-0')).toHaveTextContent('edge · p.2')
    expect(screen.getByTestId('organizer-tile-2')).toHaveTextContent('edge · p.4')
  })

  it('unlocks one encrypted PDF inline in a multi-file session without disturbing other loaded files', async () => {
    const openFile = makeFakePdfFile('open.pdf', 2)
    const lockedFile = makeFakePdfFile('locked.pdf', 2)

    mocks.getDocument.mockImplementation(({ data }: { data: Uint8Array }) => {
      const text = new TextDecoder().decode(data)
      if (text.includes('locked.pdf')) {
        const err = new Error('Password required')
        err.name = 'PasswordException'
        return { promise: Promise.reject(err), destroy: vi.fn() }
      }
      return mockPdfDoc(2)
    })

    mocks.submitJob.mockResolvedValueOnce(
      new Response('%PDF-1.4 unlocked-bytes', {
        status: 200,
        headers: { 'Content-Type': 'application/pdf' },
      }),
    )

    render(<OrganizePage />)
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [openFile, lockedFile] } })

    // Open file's 2 pages hydrate immediately; locked file shows inline unlock card.
    expect(await screen.findByTestId('organizer-tile-1')).toBeInTheDocument()
    expect(screen.getAllByTestId(/^organizer-tile-/)).toHaveLength(2)
    expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    expect(screen.getByText('locked.pdf')).toBeInTheDocument()

    // Unlock locked.pdf inline
    fireEvent.change(screen.getByLabelText('PDF password'), { target: { value: 'pw123' } })
    fireEvent.click(screen.getByRole('button', { name: /unlock & continue/i }))

    await waitFor(() => {
      expect(screen.queryByTestId('inline-pdf-unlock-card')).not.toBeInTheDocument()
    })
    // Both open.pdf (2 pages) and newly unlocked locked.pdf (2 pages) are now in the workspace.
    expect(await screen.findByTestId('organizer-tile-3')).toBeInTheDocument()
    expect(screen.getAllByTestId(/^organizer-tile-/)).toHaveLength(4)
  })
})
