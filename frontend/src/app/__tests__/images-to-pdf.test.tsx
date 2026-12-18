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

  it('rotates individual images with live preview transforms, degree badge, and aligned rotations submission', async () => {
    mocks.submitJob.mockResolvedValue(
      new Response('%PDF-1.4', {
        status: 200,
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': 'attachment; filename="compiled_first.pdf"',
        },
      }),
    )

    render(<ImagesToPdfPage />)

    dropFiles([
      new File(['a'], 'first.jpg', { type: 'image/jpeg' }),
      new File(['b'], 'second.png', { type: 'image/png' }),
    ])

    await screen.findByText('first.jpg')

    const secondImg = await screen.findByAltText('Page 2 — second.png')
    expect(secondImg.style.transform).toBe('')
    expect(screen.queryByTestId('image-rotation-badge-1')).not.toBeInTheDocument()

    // Rotate second image clockwise -> 90°, then 180°, then counter-clockwise -> 90°
    const rotateSecondCw = screen.getByRole('button', { name: 'Rotate second.png clockwise' })
    const rotateSecondCcw = screen.getByRole('button', {
      name: 'Rotate second.png counter-clockwise',
    })

    fireEvent.click(rotateSecondCw)
    expect(secondImg).toHaveStyle({ transform: 'rotate(90deg)' })
    expect(screen.getByTestId('image-rotation-badge-1')).toHaveTextContent('90°')

    fireEvent.click(rotateSecondCw)
    expect(secondImg).toHaveStyle({ transform: 'rotate(180deg)' })
    expect(screen.getByTestId('image-rotation-badge-1')).toHaveTextContent('180°')

    fireEvent.click(rotateSecondCcw)
    expect(secondImg).toHaveStyle({ transform: 'rotate(90deg)' })
    expect(screen.getByTestId('image-rotation-badge-1')).toHaveTextContent('90°')

    // Rotate first image counter-clockwise -> 270°, then clockwise -> back to 0° (badge disappears)
    const rotateFirstCcw = screen.getByRole('button', {
      name: 'Rotate first.jpg counter-clockwise',
    })
    const rotateFirstCw = screen.getByRole('button', { name: 'Rotate first.jpg clockwise' })
    fireEvent.click(rotateFirstCcw)
    expect(screen.getByAltText('Page 1 — first.jpg')).toHaveStyle({ transform: 'rotate(270deg)' })
    expect(screen.getByTestId('image-rotation-badge-0')).toHaveTextContent('270°')

    fireEvent.click(rotateFirstCw)
    expect(screen.getByAltText('Page 1 — first.jpg').style.transform).toBe('')
    expect(screen.queryByTestId('image-rotation-badge-0')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Create PDF from 2 Images' }))

    await waitFor(() => {
      expect(mocks.submitJob).toHaveBeenCalledTimes(1)
    })

    const [, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(formData.get('rotations')).toBe('[0,90]')
  })

  it('preserves per-image rotations across reordering, sorting, and removal', async () => {
    mocks.submitJob.mockResolvedValue(
      new Response('%PDF-1.4', {
        status: 200,
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': 'attachment; filename="compiled_zeta.pdf"',
        },
      }),
    )

    render(<ImagesToPdfPage />)

    dropFiles([
      new File(['z'], 'zeta.jpg', { type: 'image/jpeg' }),
      new File(['a'], 'alpha.png', { type: 'image/png' }),
      new File(['m'], 'mid.webp', { type: 'image/webp' }),
    ])

    await screen.findByText('zeta.jpg')

    // Rotate zeta -> 90°, mid -> 270°, alpha -> 180°
    fireEvent.click(screen.getByRole('button', { name: 'Rotate zeta.jpg clockwise' }))
    fireEvent.click(screen.getByRole('button', { name: 'Rotate mid.webp counter-clockwise' }))
    fireEvent.click(screen.getByRole('button', { name: 'Rotate alpha.png clockwise' }))
    fireEvent.click(screen.getByRole('button', { name: 'Rotate alpha.png clockwise' }))

    // Sort A-Z -> order becomes alpha (180), mid (270), zeta (90)
    fireEvent.click(screen.getByRole('button', { name: 'Sort A-Z' }))
    expect(screen.getByTestId('image-rotation-badge-0')).toHaveTextContent('180°')
    expect(screen.getByTestId('image-rotation-badge-1')).toHaveTextContent('270°')
    expect(screen.getByTestId('image-rotation-badge-2')).toHaveTextContent('90°')

    // Move zeta up -> order becomes alpha (180), zeta (90), mid (270)
    fireEvent.click(screen.getByRole('button', { name: 'Move zeta.jpg up' }))
    expect(screen.getByTestId('image-rotation-badge-0')).toHaveTextContent('180°')
    expect(screen.getByTestId('image-rotation-badge-1')).toHaveTextContent('90°')
    expect(screen.getByTestId('image-rotation-badge-2')).toHaveTextContent('270°')

    // Remove alpha -> order becomes zeta (90), mid (270)
    fireEvent.click(screen.getByRole('button', { name: 'Remove alpha.png' }))
    expect(screen.getByTestId('image-rotation-badge-0')).toHaveTextContent('90°')
    expect(screen.getByTestId('image-rotation-badge-1')).toHaveTextContent('270°')

    fireEvent.click(screen.getByRole('button', { name: 'Create PDF from 2 Images' }))

    await waitFor(() => {
      expect(mocks.submitJob).toHaveBeenCalledTimes(1)
    })

    const [, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    const submittedFiles = formData.getAll('files') as File[]
    expect(submittedFiles.map((f) => f.name)).toEqual(['zeta.jpg', 'mid.webp'])
    expect(formData.get('rotations')).toBe('[90,270]')
  })

  it('clears per-image rotation state on reset', async () => {
    render(<ImagesToPdfPage />)

    dropFiles([new File(['a'], 'scan.jpg', { type: 'image/jpeg' })])
    await screen.findByText('scan.jpg')

    fireEvent.click(screen.getByRole('button', { name: 'Rotate scan.jpg clockwise' }))
    expect(screen.getByTestId('image-rotation-badge-0')).toHaveTextContent('90°')

    fireEvent.click(screen.getByRole('button', { name: 'Remove all files' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard and remove all' }))

    dropFiles([new File(['b'], 'fresh.jpg', { type: 'image/jpeg' })])
    const freshImg = await screen.findByAltText('Page 1 — fresh.jpg')
    expect(screen.queryByTestId('image-rotation-badge-0')).not.toBeInTheDocument()
    expect(freshImg.style.transform).toBe('')
  })
})
