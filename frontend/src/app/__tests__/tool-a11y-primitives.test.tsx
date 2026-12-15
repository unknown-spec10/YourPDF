import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  getDocument: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
  push: vi.fn(),
}))

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: mocks.getDocument,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/watermark',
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

vi.mock('@/components/pdf/PdfFirstPage', () => ({
  default: () => <div data-testid="mock-pdf-first-page" />,
}))

vi.mock('@/components/pdf/PdfPagePreview', () => ({
  default: () => <div data-testid="mock-pdf-page-preview" />,
}))

vi.mock('@/components/PdfPreviewModal', () => ({
  default: () => <div />,
}))

vi.mock('@/components/tool/ImageSourcePreview', () => ({
  default: () => <div data-testid="mock-image-source-preview" />,
}))

import WatermarkPage from '../watermark/page'
import CompressPage from '../compress/page'
import CompressImagePage from '../compress-image/page'
import MergePage from '../merge/page'
import WorkflowsPage from '../workflows/page'

function dropPdfs(names: string[]) {
  const files = names.map((name) => new File(['%PDF-1.4'], name, { type: 'application/pdf' }))
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

function dropImage(name = 'photo.jpg') {
  const files = [new File(['img'], name, { type: 'image/jpeg' })]
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

function okBinaryResponse(contentType: string, filename: string) {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return contentType
        if (lower === 'content-disposition') return `attachment; filename="${filename}"`
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['result'], { type: contentType }),
  }
}

describe('Tool page accessibility primitives', () => {
  let urlSeq = 0

  beforeEach(() => {
    vi.clearAllMocks()
    urlSeq = 0
    window.localStorage.clear()
    mocks.takeFile.mockResolvedValue(null)
    mocks.getDocument.mockImplementation(() => ({
      promise: Promise.resolve({ numPages: 5, getPage: vi.fn() }),
      destroy: vi.fn(),
    }))
    URL.createObjectURL = vi.fn(() => `blob:mock-${++urlSeq}`)
    URL.revokeObjectURL = vi.fn()
  })

  it('wires labels and toggle states on /watermark', async () => {
    render(<WatermarkPage />)
    dropPdfs(['doc.pdf'])

    const textInput = await screen.findByLabelText('Watermark text')
    expect(textInput.id).toBeTruthy()

    const typeGroup = screen.getByRole('group', { name: 'Watermark type' })
    expect(typeGroup).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Text' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Image' })).toHaveAttribute('aria-pressed', 'false')

    const layerGroup = screen.getByRole('group', { name: 'Layer' })
    expect(layerGroup).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Over content' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Below content' })).toHaveAttribute('aria-pressed', 'false')

    expect(screen.getByLabelText(/Pages to stamp/).id).toBeTruthy()
    expect(screen.getByLabelText(/Opacity/).id).toBeTruthy()
    expect(screen.getByLabelText(/Rotation/).id).toBeTruthy()
    expect(screen.getByLabelText(/Font Size/).id).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Image' }))
    expect(screen.getByRole('button', { name: 'Image' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Text' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByLabelText(/Image Size/).id).toBeTruthy()
  })

  it('renders visible outcome-based compression preset cards and submits wire levels on /compress', async () => {
    mocks.submitJob.mockResolvedValue(okBinaryResponse('application/pdf', 'compressed_doc.pdf'))
    const first = render(<CompressPage />)
    dropPdfs(['doc.pdf'])

    // Presets remain directly visible outside the collapsed Advanced options disclosure.
    const modeGroup = await screen.findByRole('group', { name: '01 — Compression' })
    expect(screen.getByRole('button', { name: 'Advanced options' })).toHaveAttribute(
      'aria-expanded',
      'false',
    )
    expect(within(modeGroup).getByRole('button', { name: 'Preset' })).toHaveAttribute('aria-pressed', 'true')
    expect(within(modeGroup).getByRole('button', { name: 'Target size' })).toHaveAttribute('aria-pressed', 'false')

    const group = screen.getByRole('group', { name: 'Compression level' })
    const buttons = within(group).getAllByRole('button')
    expect(buttons.map((button) => button.textContent)).toEqual([
      'Max compressionSmallest file · ~80% smaller',
      'BalancedRecommended · ~60% smaller',
      'Max qualityPrint quality · ~20% smaller',
    ])

    expect(buttons[0]).toHaveAttribute('aria-pressed', 'false')
    expect(buttons[1]).toHaveAttribute('aria-pressed', 'true')
    expect(buttons[2]).toHaveAttribute('aria-pressed', 'false')

    // Max compression -> quality=high and ~80% estimate
    fireEvent.click(buttons[0])
    expect(buttons[0]).toHaveAttribute('aria-pressed', 'true')
    expect(buttons[1]).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText(/Estimated size:.*~80% smaller/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Compress PDF' }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    expect(mocks.submitJob.mock.calls[0][0]).toBe('/api/v1/compress')
    expect((mocks.submitJob.mock.calls[0][1] as FormData).get('quality')).toBe('high')
    first.unmount()

    // Re-render to verify Max quality -> quality=low and ~20% estimate
    mocks.submitJob.mockClear()
    render(<CompressPage />)
    dropPdfs(['doc2.pdf'])
    const secondGroup = await screen.findByRole('group', { name: 'Compression level' })
    const secondButtons = within(secondGroup).getAllByRole('button')
    fireEvent.click(secondButtons[2])
    expect(secondButtons[2]).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText(/Estimated size:.*~20% smaller/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Compress PDF' }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    expect(mocks.submitJob.mock.calls[0][0]).toBe('/api/v1/compress')
    expect((mocks.submitJob.mock.calls[0][1] as FormData).get('quality')).toBe('low')
  })

  it('renders matching outcome-based presets and submits numeric quality values on /compress-image', async () => {
    mocks.submitJob.mockResolvedValue(okBinaryResponse('image/jpeg', 'compressed_photo.jpg'))

    for (const [index, expectedQuality] of [
      [0, '40'],
      [1, '70'],
      [2, '90'],
    ] as const) {
      mocks.submitJob.mockClear()
      const { unmount } = render(<CompressImagePage />)
      dropImage('photo.jpg')

      const group = await screen.findByRole('group', { name: 'Compression level' })
      const buttons = within(group).getAllByRole('button')
      expect(buttons.map((button) => button.textContent)).toEqual([
        'Max compressionSmallest file',
        'BalancedRecommended',
        'Max qualityBest fidelity',
      ])
      expect(buttons[1]).toHaveAttribute('aria-pressed', 'true')

      fireEvent.click(buttons[index])
      expect(buttons[index]).toHaveAttribute('aria-pressed', 'true')

      fireEvent.click(screen.getByRole('button', { name: 'Compress image' }))
      await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
      expect(mocks.submitJob.mock.calls[0][0]).toBe('/api/v1/image/compress')
      expect((mocks.submitJob.mock.calls[0][1] as FormData).get('quality')).toBe(expectedQuality)
      unmount()
    }
  })

  it('supports Custom quality slider and Target size mode on /compress-image', async () => {
    mocks.submitJob.mockResolvedValue(okBinaryResponse('image/gif', 'compressed_anim.gif'))

    const { unmount } = render(<CompressImagePage />)
    dropImage('anim.gif')

    const modeGroup = await screen.findByRole('group', { name: 'Compression mode' })
    fireEvent.click(within(modeGroup).getByRole('button', { name: 'Custom quality' }))

    const slider = screen.getByLabelText('Quality')
    fireEvent.change(slider, { target: { value: '62' } })
    fireEvent.click(screen.getByRole('button', { name: 'Compress image' }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    expect((mocks.submitJob.mock.calls[0][1] as FormData).get('quality')).toBe('62')
    expect((mocks.submitJob.mock.calls[0][1] as FormData).get('target_kb')).toBeNull()
    unmount()

    mocks.submitJob.mockClear()
    mocks.submitJob.mockResolvedValue(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: {
          'Content-Type': 'image/jpeg',
          'Content-Disposition': 'attachment; filename="compressed_photo.jpg"',
          'X-Job-Code': 'TARGET_NOT_REACHED',
          'X-Job-Notice': 'The target size could not be reached; the closest result is returned.',
        },
      }),
    )

    render(<CompressImagePage />)
    dropImage('photo.jpg')

    const targetModeGroup = await screen.findByRole('group', { name: 'Compression mode' })
    fireEvent.click(within(targetModeGroup).getByRole('button', { name: 'Target size' }))

    const targetInput = screen.getByLabelText('Target size (KB)')
    fireEvent.change(targetInput, { target: { value: '5' } })
    expect(screen.getByRole('button', { name: 'Compress to target' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: '200 KB' }))
    expect(targetInput).toHaveValue(200)
    expect(screen.getByRole('button', { name: 'Compress to target' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: 'Compress to target' }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    expect((mocks.submitJob.mock.calls[0][1] as FormData).get('target_kb')).toBe('200')
    expect((mocks.submitJob.mock.calls[0][1] as FormData).get('quality')).toBeNull()
    expect(await screen.findByText('Best Effort Result')).toBeInTheDocument()
  })

  it('wires mode toggles, inputs, selects, and contextual icon buttons on /merge', async () => {
    render(<MergePage />)
    dropPdfs(['alpha.pdf', 'beta.pdf'])

    const modeGroup = await screen.findByRole('group', { name: 'Merge mode' })
    expect(modeGroup).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Simple Merge/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /Custom Sequence/ })).toHaveAttribute('aria-pressed', 'false')

    const moveDownAlpha = screen.getByRole('button', { name: 'Move alpha.pdf down' })
    expect(moveDownAlpha).toHaveAttribute('type', 'button')
    expect(screen.getByRole('button', { name: 'Remove beta.pdf' })).toHaveAttribute('type', 'button')

    fireEvent.click(screen.getByRole('button', { name: /Custom Sequence/ }))
    expect(screen.getByRole('button', { name: /Custom Sequence/ })).toHaveAttribute('aria-pressed', 'true')

    expect(screen.getByLabelText('Page range for block 1 (alpha.pdf)')).toBeInTheDocument()
    expect(screen.getByLabelText('File for new section')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove block 1 (alpha.pdf)' })).toHaveAttribute('type', 'button')
  })

  it('renders persistent visible labels and matching accessible names on /workflows', async () => {
    render(<WorkflowsPage />)

    // Workflow name input has a visible <label> associated via htmlFor/id
    const workflowName = await screen.findByLabelText('Workflow name')
    expect(workflowName.id).toBeTruthy()
    expect(workflowName).not.toHaveAttribute('aria-label')

    // Add Rotate, Watermark, and OCR steps
    const addStep = screen.getByLabelText('Add step')
    fireEvent.change(addStep, { target: { value: 'rotate' } })
    fireEvent.change(addStep, { target: { value: 'watermark' } })
    fireEvent.change(addStep, { target: { value: 'ocr' } })

    const angleSelect = screen.getByLabelText('Angle (all pages)')
    expect(angleSelect).not.toHaveAttribute('aria-label')

    const watermarkText = screen.getByLabelText('Watermark text')
    expect(watermarkText).not.toHaveAttribute('aria-label')
    const watermarkPages = screen.getByLabelText('Pages')
    expect(watermarkPages).not.toHaveAttribute('aria-label')

    const preprocessCheckbox = screen.getByLabelText('Straighten pages and remove shadows first')
    expect(preprocessCheckbox).not.toHaveAttribute('aria-label')
  })
})
