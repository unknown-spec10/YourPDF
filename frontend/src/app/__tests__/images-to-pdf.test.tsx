import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  push: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/images-to-pdf',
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
  }
})

vi.mock('@/components/PdfPreviewModal', () => ({
  default: () => <div />,
}))

import ImagesToPdfPage from '../images-to-pdf/page'

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

describe('Images to PDF page layout settings and multi-format submission', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    mocks.takeFile.mockResolvedValue(null)
    URL.createObjectURL = vi.fn(() => 'blob:preview')
    URL.revokeObjectURL = vi.fn()
  })

  it('renders Page size, Orientation, and Margin controls and submits selected layout values with multi-format files', async () => {
    mocks.submitJob.mockResolvedValue(
      new Response('%PDF-1.4', {
        status: 200,
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': 'attachment; filename="compiled_receipt.pdf"',
        },
      }),
    )

    render(<ImagesToPdfPage />)

    dropFiles([
      new File(['jpg-bytes'], 'receipt.jpg', { type: 'image/jpeg' }),
      new File(['webp-bytes'], 'dashboard.webp', { type: 'image/webp' }),
      new File(['tiff-bytes'], 'invoice.tiff', { type: 'image/tiff' }),
      new File(['gif-bytes'], 'anim.gif', { type: 'image/gif' }),
    ])

    const pageSizeSelect = (await screen.findByLabelText('Page size')) as HTMLSelectElement
    const orientationSelect = screen.getByLabelText('Orientation') as HTMLSelectElement
    const marginSelect = screen.getByLabelText('Margin') as HTMLSelectElement

    // Backward-compatible defaults
    expect(pageSizeSelect.value).toBe('fit')
    expect(orientationSelect.value).toBe('auto')
    expect(marginSelect.value).toBe('none')

    // Change layout selections
    fireEvent.change(pageSizeSelect, { target: { value: 'a4' } })
    fireEvent.change(orientationSelect, { target: { value: 'portrait' } })
    fireEvent.change(marginSelect, { target: { value: 'small' } })

    fireEvent.click(screen.getByRole('button', { name: 'Create PDF from 4 Images' }))

    await waitFor(() => {
      expect(mocks.submitJob).toHaveBeenCalledTimes(1)
    })

    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/images-to-pdf')
    expect(formData.get('page_size')).toBe('a4')
    expect(formData.get('orientation')).toBe('portrait')
    expect(formData.get('margin')).toBe('small')
    const submittedFiles = formData.getAll('files') as File[]
    expect(submittedFiles.map((f) => f.name)).toEqual([
      'receipt.jpg',
      'dashboard.webp',
      'invoice.tiff',
      'anim.gif',
    ])
  })

  it('guards Remove all files and beforeunload while images are queued and clears guard after export', async () => {
    mocks.submitJob.mockResolvedValue(
      new Response('%PDF-1.4', {
        status: 200,
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': 'attachment; filename="compiled_photo.pdf"',
        },
      }),
    )

    render(<ImagesToPdfPage />)

    const cleanEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanEvent)
    expect(cleanEvent.defaultPrevented).toBe(false)

    dropFiles([new File(['jpg-bytes'], 'photo.jpg', { type: 'image/jpeg' })])
    await screen.findByText('photo.jpg')

    const dirtyEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirtyEvent)
    expect(dirtyEvent.defaultPrevented).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Remove all files' }))
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(screen.getByText('photo.jpg')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Create PDF from 1 Image' }))
    expect(await screen.findByText('PDF Created!')).toBeInTheDocument()

    const doneEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(doneEvent)
    expect(doneEvent.defaultPrevented).toBe(false)
  })
})
