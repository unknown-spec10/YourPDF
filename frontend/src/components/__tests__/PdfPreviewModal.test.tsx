import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const pdf = vi.hoisted(() => {
  const doc = {
    numPages: 3,
    getPage: vi.fn(async () => ({
      getViewport: ({ scale }: { scale: number }) => ({
        width: 400 * scale,
        height: 600 * scale,
        scale,
      }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
    })),
    destroy: vi.fn(),
  }
  const loadingTask = { promise: Promise.resolve(doc), destroy: vi.fn() }
  const getDocument = vi.fn(() => loadingTask)
  return { doc, loadingTask, getDocument }
})

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: pdf.getDocument,
}))

import PdfPreviewModal from '../PdfPreviewModal'

beforeAll(() => {
  // jsdom ships the <dialog> element but not the top-layer methods. The component uses the
  // real native dialog in browsers; this stand-in gives the test the same open/close events.
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value: function showModal(this: HTMLDialogElement) {
      this.open = true
    },
  })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value: function close(this: HTMLDialogElement) {
      if (!this.open) return
      this.open = false
      this.dispatchEvent(new Event('close'))
    },
  })
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1024)
  vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(768)
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as never)
})

afterEach(() => {
  vi.restoreAllMocks()
})

function renderModal(overrides: Partial<Parameters<typeof PdfPreviewModal>[0]> = {}) {
  const onClose = vi.fn()
  const view = render(
    <PdfPreviewModal
      isOpen
      onClose={onClose}
      pdfUrl="blob:result"
      fileName="compressed_doc.pdf"
      {...overrides}
    />,
  )
  return { ...view, onClose }
}

describe('PdfPreviewModal', () => {
  it('loads the document and shows the filename, page context and canvas', async () => {
    renderModal()

    expect(screen.getByTestId('pdf-lightbox-dialog')).toBeInTheDocument()
    expect(screen.getByText('compressed_doc.pdf')).toBeInTheDocument()
    expect(await screen.findByTestId('pdf-preview-canvas')).toBeInTheDocument()
    expect(await screen.findByText(/Page 1 \/ 3/)).toBeInTheDocument()
    expect(screen.getByText(/^1 \/ 3$/)).toBeInTheDocument()
    expect(pdf.getDocument).toHaveBeenCalledWith({ url: 'blob:result' })
  })

  it('navigates pages with the HUD and the arrow keys', async () => {
    renderModal()
    await screen.findByTestId('pdf-preview-canvas')

    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(await screen.findByText('2 / 3')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Previous page' }))
    expect(await screen.findByText('1 / 3')).toBeInTheDocument()

    const dialog = screen.getByTestId('pdf-lightbox-dialog')
    fireEvent.keyDown(dialog, { key: 'ArrowRight' })
    expect(await screen.findByText('2 / 3')).toBeInTheDocument()

    fireEvent.keyDown(dialog, { key: 'ArrowLeft' })
    expect(await screen.findByText('1 / 3')).toBeInTheDocument()
  })

  it('lets ArrowLeft and ArrowRight scroll a focused horizontally overflowing viewport instead of switching pages', async () => {
    renderModal()
    await screen.findByTestId('pdf-preview-canvas')

    const scrollRegion = screen.getByRole('region', {
      name: 'Zoomable preview of compressed_doc.pdf',
    })
    expect(scrollRegion).toHaveAttribute('tabindex', '0')

    Object.defineProperty(scrollRegion, 'scrollWidth', { configurable: true, value: 1200 })
    Object.defineProperty(scrollRegion, 'clientWidth', { configurable: true, value: 600 })

    scrollRegion.focus()
    expect(document.activeElement).toBe(scrollRegion)

    const rightEvent = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      bubbles: true,
      cancelable: true,
    })
    scrollRegion.dispatchEvent(rightEvent)
    expect(rightEvent.defaultPrevented).toBe(false)
    expect(screen.getByText('1 / 3')).toBeInTheDocument()

    const leftEvent = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      bubbles: true,
      cancelable: true,
    })
    scrollRegion.dispatchEvent(leftEvent)
    expect(leftEvent.defaultPrevented).toBe(false)
    expect(screen.getByText('1 / 3')).toBeInTheDocument()
  })

  it('still navigates pages with ArrowLeft and ArrowRight when focus is on a control rather than the scroll viewport', async () => {
    renderModal()
    await screen.findByTestId('pdf-preview-canvas')

    const scrollRegion = screen.getByRole('region', {
      name: 'Zoomable preview of compressed_doc.pdf',
    })
    Object.defineProperty(scrollRegion, 'scrollWidth', { configurable: true, value: 1200 })
    Object.defineProperty(scrollRegion, 'clientWidth', { configurable: true, value: 600 })

    const zoomInButton = screen.getByRole('button', { name: 'Zoom in' })
    zoomInButton.focus()
    expect(document.activeElement).toBe(zoomInButton)

    fireEvent.keyDown(zoomInButton, { key: 'ArrowRight' })
    expect(await screen.findByText('2 / 3')).toBeInTheDocument()

    fireEvent.keyDown(zoomInButton, { key: 'ArrowLeft' })
    expect(await screen.findByText('1 / 3')).toBeInTheDocument()
  })

  it('steps zoom and toggles between Fit and 100%', async () => {
    renderModal()
    await screen.findByTestId('pdf-preview-canvas')

    const fitButton = screen.getByRole('button', { name: 'Fit, switch to 100% zoom' })
    expect(fitButton).toHaveTextContent('Fit')
    expect(fitButton.getAttribute('aria-label')?.startsWith(fitButton.textContent ?? '')).toBe(true)

    fireEvent.click(fitButton)
    const hundredButton = screen.getByRole('button', { name: '100%, fit page to screen' })
    expect(hundredButton).toHaveTextContent('100%')
    expect(
      hundredButton.getAttribute('aria-label')?.startsWith(hundredButton.textContent ?? ''),
    ).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    const zoomedInButton = screen.getByRole('button', { name: '125%, fit page to screen' })
    expect(zoomedInButton).toHaveTextContent('125%')
    expect(
      zoomedInButton.getAttribute('aria-label')?.startsWith(zoomedInButton.textContent ?? ''),
    ).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Zoom out' }))
    const zoomedOutButton = screen.getByRole('button', { name: '100%, fit page to screen' })
    expect(zoomedOutButton).toHaveTextContent('100%')
    expect(
      zoomedOutButton.getAttribute('aria-label')?.startsWith(zoomedOutButton.textContent ?? ''),
    ).toBe(true)

    fireEvent.click(zoomedOutButton)
    const resetFitButton = screen.getByRole('button', { name: 'Fit, switch to 100% zoom' })
    expect(resetFitButton).toHaveTextContent('Fit')
    expect(
      resetFitButton.getAttribute('aria-label')?.startsWith(resetFitButton.textContent ?? ''),
    ).toBe(true)
  })

  it('closes on Escape', async () => {
    const { onClose } = renderModal()
    await screen.findByTestId('pdf-preview-canvas')

    fireEvent.keyDown(screen.getByTestId('pdf-lightbox-dialog'), { key: 'Escape' })

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes when the backdrop is clicked', async () => {
    const { onClose } = renderModal()
    await screen.findByTestId('pdf-preview-canvas')

    fireEvent.click(screen.getByTestId('pdf-lightbox-backdrop'))

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('destroys the loading task on unmount', async () => {
    const { unmount } = renderModal()
    await screen.findByTestId('pdf-preview-canvas')

    unmount()

    expect(pdf.loadingTask.destroy).toHaveBeenCalledTimes(1)
  })

  it('shows the fallback when there is no preview URL', () => {
    renderModal({ pdfUrl: '' })

    expect(screen.getByText('No preview URL found.')).toBeInTheDocument()
    expect(pdf.getDocument).not.toHaveBeenCalled()
  })
})
