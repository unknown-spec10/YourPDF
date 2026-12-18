import { Profiler } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pdf = vi.hoisted(() => {
  const tasks: Array<{ destroy: ReturnType<typeof vi.fn> }> = []
  const doc = {
    numPages: 2,
    getPage: vi.fn(async () => ({
      getViewport: ({ scale }: { scale: number }) => ({
        width: 300 * scale,
        height: 400 * scale,
        scale,
      }),
      render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
    })),
  }
  const getDocument = vi.fn(() => {
    const task = { destroy: vi.fn() }
    tasks.push(task)
    return { promise: Promise.resolve(doc), destroy: task.destroy }
  })
  return { tasks, doc, getDocument }
})

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  TextLayer: class {
    async render() {}
    cancel() {}
  },
  getDocument: pdf.getDocument,
}))

import BeforeAfterSlider from './BeforeAfterSlider'
import ImageBeforeAfter from './ImageBeforeAfter'
import PdfBeforeAfter from './PdfBeforeAfter'

const originalCreate = URL.createObjectURL
const originalRevoke = URL.revokeObjectURL

beforeEach(() => {
  pdf.tasks.length = 0
  vi.clearAllMocks()
  URL.createObjectURL = vi.fn(() => 'blob:preview')
  URL.revokeObjectURL = vi.fn()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as never)
})

afterEach(() => {
  URL.createObjectURL = originalCreate
  URL.revokeObjectURL = originalRevoke
  vi.restoreAllMocks()
})

function trackRect(width = 200): DOMRect {
  return {
    left: 0,
    top: 0,
    width,
    height: 300,
    right: width,
    bottom: 300,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect
}

describe('BeforeAfterSlider', () => {
  it('renders both layers at the initial position', () => {
    render(
      <BeforeAfterSlider
        before={<span>before content</span>}
        after={<span>after content</span>}
        initialPosition={30}
      />,
    )

    expect(screen.getByText('before content')).toBeInTheDocument()
    expect(screen.getByText('after content')).toBeInTheDocument()
    expect(screen.getByTestId('before-layer').style.clipPath).toBe('inset(0 70% 0 0)')
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '30')
  })

  it('follows a pointer drag and clamps to the track', () => {
    render(<BeforeAfterSlider before={<span />} after={<span />} />)
    const track = screen.getByTestId('slider-track')
    track.getBoundingClientRect = () => trackRect()
    const handle = screen.getByRole('slider')

    fireEvent.pointerDown(track, { clientX: 50, pointerId: 1, button: 0, pointerType: 'mouse' })
    expect(handle).toHaveAttribute('aria-valuenow', '25')

    fireEvent.pointerMove(track, { clientX: 250, pointerId: 1 })
    expect(handle).toHaveAttribute('aria-valuenow', '100')

    fireEvent.pointerMove(track, { clientX: 100, pointerId: 1 })
    expect(handle).toHaveAttribute('aria-valuenow', '50')
    expect(screen.getByTestId('before-layer').style.clipPath).toBe('inset(0 50% 0 0)')

    fireEvent.pointerUp(track, { clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(track, { clientX: 10, pointerId: 1 })
    expect(handle).toHaveAttribute('aria-valuenow', '50')
  })

  it('supports arrow, Home and End keys', () => {
    render(<BeforeAfterSlider before={<span />} after={<span />} />)
    const handle = screen.getByRole('slider')

    fireEvent.keyDown(handle, { key: 'ArrowLeft' })
    expect(handle).toHaveAttribute('aria-valuenow', '48')

    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    expect(handle).toHaveAttribute('aria-valuenow', '50')

    fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true })
    expect(handle).toHaveAttribute('aria-valuenow', '60')

    fireEvent.keyDown(handle, { key: 'Home' })
    expect(handle).toHaveAttribute('aria-valuenow', '0')

    fireEvent.keyDown(handle, { key: 'End' })
    expect(handle).toHaveAttribute('aria-valuenow', '100')

    fireEvent.keyDown(handle, { key: 'ArrowRight', shiftKey: true })
    expect(handle).toHaveAttribute('aria-valuenow', '100')
  })

  it('fades a corner label when the handle reaches it', () => {
    render(
      <BeforeAfterSlider
        before={<span />}
        after={<span />}
        beforeLabel="Before • 4.2 MB"
        afterLabel="After • 890 KB"
        initialPosition={50}
      />,
    )

    expect(screen.getByText('Before • 4.2 MB')).toHaveClass('opacity-100')
    expect(screen.getByText('After • 890 KB')).toHaveClass('opacity-100')

    fireEvent.keyDown(screen.getByRole('slider'), { key: 'Home' })
    expect(screen.getByText('Before • 4.2 MB')).toHaveClass('opacity-0')
  })

  it('restricts dragging to the handle and removes track touch-none when handleOnly is true', () => {
    render(<BeforeAfterSlider before={<span />} after={<span>after surface</span>} handleOnly />)
    const track = screen.getByTestId('slider-track')
    track.getBoundingClientRect = () => trackRect()
    const handle = screen.getByRole('slider')

    expect(track).not.toHaveClass('touch-none')
    expect(track).not.toHaveClass('cursor-ew-resize')
    expect(handle).toHaveClass('touch-none')

    // Pressing on the track or after layer must not start a drag.
    fireEvent.pointerDown(track, { clientX: 50, pointerId: 1, button: 0, pointerType: 'mouse' })
    fireEvent.pointerMove(track, { clientX: 20, pointerId: 1 })
    expect(handle).toHaveAttribute('aria-valuenow', '50')

    fireEvent.pointerDown(screen.getByText('after surface'), {
      clientX: 40,
      pointerId: 2,
      button: 0,
      pointerType: 'touch',
    })
    fireEvent.pointerMove(track, { clientX: 20, pointerId: 2 })
    expect(handle).toHaveAttribute('aria-valuenow', '50')

    // Pressing on the handle starts a drag.
    fireEvent.pointerDown(handle, { clientX: 60, pointerId: 3, button: 0, pointerType: 'mouse' })
    expect(handle).toHaveAttribute('aria-valuenow', '30')

    fireEvent.pointerMove(track, { clientX: 160, pointerId: 3 })
    expect(handle).toHaveAttribute('aria-valuenow', '80')
    fireEvent.pointerUp(track, { clientX: 160, pointerId: 3 })

    // Pressing on a child icon inside the handle also starts a drag.
    const icon = handle.querySelector('svg')
    expect(icon).not.toBeNull()
    fireEvent.pointerDown(icon!, { clientX: 120, pointerId: 4, button: 0, pointerType: 'touch' })
    expect(handle).toHaveAttribute('aria-valuenow', '60')
    fireEvent.pointerMove(track, { clientX: 140, pointerId: 4 })
    expect(handle).toHaveAttribute('aria-valuenow', '70')
    fireEvent.pointerUp(track, { clientX: 140, pointerId: 4 })
  })

  it('caches track bounds and updates DOM imperatively without re-rendering during pointermove', () => {
    const onRender = vi.fn()
    render(
      <Profiler id="before-after-slider" onRender={onRender}>
        <BeforeAfterSlider
          before={<span />}
          after={<span />}
          beforeLabel="Before"
          afterLabel="After"
          initialPosition={50}
        />
      </Profiler>,
    )

    const track = screen.getByTestId('slider-track')
    const beforeLayer = screen.getByTestId('before-layer')
    const handle = screen.getByRole('slider')
    const divider = handle.parentElement as HTMLDivElement
    const beforeLabel = screen.getByText('Before')
    const afterLabel = screen.getByText('After')

    const rectSpy = vi.fn(() => trackRect(200))
    track.getBoundingClientRect = rectSpy

    fireEvent.pointerDown(track, { clientX: 50, pointerId: 1, button: 0, pointerType: 'mouse' })
    expect(rectSpy).toHaveBeenCalledTimes(1)
    expect(handle).toHaveAttribute('aria-valuenow', '25')
    expect(beforeLayer.style.clipPath).toBe('inset(0 75% 0 0)')
    expect(divider.style.left).toBe('25%')
    expect(beforeLayer.style.transition).toBe('none')
    expect(divider.style.transition).toBe('none')

    const rendersAfterDown = onRender.mock.calls.length

    // Drag near left edge (10%): beforeLabel fades out, afterLabel stays visible.
    fireEvent.pointerMove(track, { clientX: 20, pointerId: 1 })
    expect(handle).toHaveAttribute('aria-valuenow', '10')
    expect(beforeLayer.style.clipPath).toBe('inset(0 90% 0 0)')
    expect(divider.style.left).toBe('10%')
    expect(beforeLabel).toHaveClass('opacity-0')
    expect(beforeLabel).not.toHaveClass('opacity-100')
    expect(afterLabel).toHaveClass('opacity-100')
    expect(afterLabel).not.toHaveClass('opacity-0')

    // Drag to middle (50%): both labels visible.
    fireEvent.pointerMove(track, { clientX: 100, pointerId: 1 })
    expect(handle).toHaveAttribute('aria-valuenow', '50')
    expect(beforeLayer.style.clipPath).toBe('inset(0 50% 0 0)')
    expect(divider.style.left).toBe('50%')
    expect(beforeLabel).toHaveClass('opacity-100')
    expect(afterLabel).toHaveClass('opacity-100')

    // Drag near right edge (90%): afterLabel fades out, beforeLabel stays visible.
    fireEvent.pointerMove(track, { clientX: 180, pointerId: 1 })
    expect(handle).toHaveAttribute('aria-valuenow', '90')
    expect(beforeLayer.style.clipPath).toBe('inset(0 10% 0 0)')
    expect(divider.style.left).toBe('90%')
    expect(beforeLabel).toHaveClass('opacity-100')
    expect(afterLabel).toHaveClass('opacity-0')
    expect(afterLabel).not.toHaveClass('opacity-100')

    // Zero additional layout reads and zero React renders occurred during pointermove.
    expect(rectSpy).toHaveBeenCalledTimes(1)
    expect(onRender).toHaveBeenCalledTimes(rendersAfterDown)

    // Releasing commits the dragged position to React state and restores idle transitions.
    fireEvent.pointerUp(track, { clientX: 180, pointerId: 1 })
    expect(rectSpy).toHaveBeenCalledTimes(1)
    expect(handle).toHaveAttribute('aria-valuenow', '90')
    expect(beforeLayer.style.clipPath).toBe('inset(0 10% 0 0)')
    expect(divider.style.left).toBe('90%')
    expect(beforeLayer.style.transition).toBe('clip-path 160ms ease-out')
    expect(divider.style.transition).toBe('left 160ms ease-out')
    expect(afterLabel).toHaveClass('opacity-0')

    // Subsequent pointermove events after drag end are ignored.
    fireEvent.pointerMove(track, { clientX: 40, pointerId: 1 })
    expect(handle).toHaveAttribute('aria-valuenow', '90')
  })

  it('commits dragged position and ends drag on pointercancel and lostpointercapture', () => {
    render(<BeforeAfterSlider before={<span />} after={<span />} />)
    const track = screen.getByTestId('slider-track')
    const beforeLayer = screen.getByTestId('before-layer')
    const handle = screen.getByRole('slider')
    track.getBoundingClientRect = () => trackRect(200)

    // End drag via pointercancel.
    fireEvent.pointerDown(track, { clientX: 40, pointerId: 1, button: 0, pointerType: 'mouse' })
    fireEvent.pointerMove(track, { clientX: 150, pointerId: 1 })
    fireEvent.pointerCancel(track, { pointerId: 1 })
    expect(handle).toHaveAttribute('aria-valuenow', '75')
    expect(beforeLayer.style.clipPath).toBe('inset(0 25% 0 0)')
    expect(beforeLayer.style.transition).toBe('clip-path 160ms ease-out')

    fireEvent.pointerMove(track, { clientX: 20, pointerId: 1 })
    expect(handle).toHaveAttribute('aria-valuenow', '75')

    // End drag via lostpointercapture.
    fireEvent.pointerDown(track, { clientX: 100, pointerId: 2, button: 0, pointerType: 'mouse' })
    fireEvent.pointerMove(track, { clientX: 60, pointerId: 2 })
    fireEvent.lostPointerCapture(track, { pointerId: 2 })
    expect(handle).toHaveAttribute('aria-valuenow', '30')
    expect(beforeLayer.style.clipPath).toBe('inset(0 70% 0 0)')
    expect(beforeLayer.style.transition).toBe('clip-path 160ms ease-out')

    fireEvent.pointerMove(track, { clientX: 180, pointerId: 2 })
    expect(handle).toHaveAttribute('aria-valuenow', '30')
  })

  it('refreshes cached track bounds on window resize during an active drag', () => {
    render(<BeforeAfterSlider before={<span />} after={<span />} />)
    const track = screen.getByTestId('slider-track')
    const beforeLayer = screen.getByTestId('before-layer')
    const handle = screen.getByRole('slider')

    let currentRect: DOMRect = trackRect(200)
    const rectSpy = vi.fn(() => currentRect)
    track.getBoundingClientRect = rectSpy

    fireEvent.pointerDown(track, { clientX: 50, pointerId: 1, button: 0, pointerType: 'mouse' })
    expect(rectSpy).toHaveBeenCalledTimes(1)
    expect(handle).toHaveAttribute('aria-valuenow', '25')

    // Viewport resizes mid-drag: track shifts to left=100, width=400.
    currentRect = {
      ...trackRect(400),
      left: 100,
      x: 100,
      right: 500,
    } as DOMRect
    fireEvent(window, new Event('resize'))
    expect(rectSpy).toHaveBeenCalledTimes(2)

    // clientX=300 on [100, 500] maps to 50%.
    fireEvent.pointerMove(track, { clientX: 300, pointerId: 1 })
    expect(rectSpy).toHaveBeenCalledTimes(2)
    expect(handle).toHaveAttribute('aria-valuenow', '50')
    expect(beforeLayer.style.clipPath).toBe('inset(0 50% 0 0)')

    fireEvent.pointerUp(track, { clientX: 300, pointerId: 1 })

    // Resizing after drag ends should not read layout.
    fireEvent(window, new Event('resize'))
    expect(rectSpy).toHaveBeenCalledTimes(2)
  })
})

describe('ImageBeforeAfter', () => {
  it('revokes both object URLs on unmount', () => {
    const urls = ['blob:before', 'blob:after']
    const create = vi.fn(() => urls.shift() ?? 'blob:extra')
    const revoke = vi.fn()
    URL.createObjectURL = create
    URL.revokeObjectURL = revoke

    const { unmount } = render(
      <ImageBeforeAfter
        beforeFile={new File(['before'], 'before.png', { type: 'image/png' })}
        afterBlob={new Blob(['after'], { type: 'image/png' })}
        alt="Compressed image"
      />,
    )

    expect(create).toHaveBeenCalledTimes(2)
    expect(screen.getByAltText('Compressed image before')).toBeInTheDocument()
    expect(screen.getByAltText('Compressed image after')).toBeInTheDocument()

    unmount()
    expect(revoke).toHaveBeenCalledWith('blob:before')
    expect(revoke).toHaveBeenCalledWith('blob:after')
    expect(revoke).toHaveBeenCalledTimes(2)
  })
})

describe('PdfBeforeAfter', () => {
  it('navigates pages and destroys both documents on unmount', async () => {
    const { unmount } = render(
      <PdfBeforeAfter
        beforeFile={new File(['%PDF-1.4'], 'before.pdf', { type: 'application/pdf' })}
        afterBlob={new Blob(['%PDF-1.4'], { type: 'application/pdf' })}
      />,
    )

    expect(await screen.findByText('1 / 2')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }))
    expect(await screen.findByText('2 / 2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled()

    unmount()
    expect(pdf.tasks).toHaveLength(2)
    for (const task of pdf.tasks) {
      expect(task.destroy).toHaveBeenCalled()
    }
  })

  it('shows a placeholder for a controlled page that only exists on one side', async () => {
    render(
      <PdfBeforeAfter
        beforeFile={new File(['%PDF-1.4'], 'before.pdf', { type: 'application/pdf' })}
        afterBlob={new Blob(['%PDF-1.4'], { type: 'application/pdf' })}
        pageA={0}
        pageB={null}
      />,
    )

    expect(await screen.findByText('No corresponding page')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Next page' })).toBeNull()
  })

  it('toggles between fit and 200% zoom', async () => {
    render(
      <PdfBeforeAfter
        beforeFile={new File(['%PDF-1.4'], 'before.pdf', { type: 'application/pdf' })}
        afterBlob={new Blob(['%PDF-1.4'], { type: 'application/pdf' })}
      />,
    )

    const zoomIn = screen.getByRole('button', { name: '200%' })
    expect(zoomIn).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(zoomIn)
    expect(zoomIn).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Fit' })).toHaveAttribute('aria-pressed', 'false')
  })
})
