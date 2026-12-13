import { fireEvent, render, screen } from '@testing-library/react'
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
  takeFile: mocks.takeFile,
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

import WatermarkPage from '../watermark/page'
import CompressPage from '../compress/page'
import MergePage from '../merge/page'
import WorkflowsPage from '../workflows/page'

function dropPdfs(names: string[]) {
  const files = names.map((name) => new File(['%PDF-1.4'], name, { type: 'application/pdf' }))
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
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

  it('wires disclosure and compression level toggle states on /compress', async () => {
    render(<CompressPage />)
    dropPdfs(['doc.pdf'])

    const disclosure = await screen.findByRole('button', { name: 'Advanced options' })
    expect(disclosure).toHaveAttribute('aria-expanded', 'false')
    // Closed: panel unmounted, so no dangling aria-controls reference.
    expect(disclosure).not.toHaveAttribute('aria-controls')

    fireEvent.click(disclosure)
    expect(disclosure).toHaveAttribute('aria-expanded', 'true')
    const panelId = disclosure.getAttribute('aria-controls')
    expect(panelId).toBeTruthy()
    expect(document.getElementById(panelId!)).toBeInTheDocument()

    const group = screen.getByRole('group', { name: 'Compression Level' })
    expect(group).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Medium' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'High' })).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(screen.getByRole('button', { name: 'High' }))
    expect(screen.getByRole('button', { name: 'High' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Medium' })).toHaveAttribute('aria-pressed', 'false')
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

    const preprocessCheckbox = screen.getByLabelText('Deskew and remove shadows first')
    expect(preprocessCheckbox).not.toHaveAttribute('aria-label')
  })
})
