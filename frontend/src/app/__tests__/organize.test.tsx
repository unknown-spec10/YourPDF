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
})
