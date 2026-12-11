import { useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { ScrollableRegion } from '../PreviewPane'
import { PreviewTriggerButton } from '../PreviewTriggerButton'
import ZoomDialog from '../ZoomDialog'

beforeAll(() => {
  // jsdom does not implement the top-layer dialog methods; the browser uses the native ones.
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

afterEach(() => {
  vi.restoreAllMocks()
})

function renderDialog(overrides: Partial<Parameters<typeof ZoomDialog>[0]> = {}) {
  const onClose = vi.fn()
  const view = render(
    <ZoomDialog open onClose={onClose} title="Page 2 preview" subtitle="Inspect the layout." {...overrides}>
      <p>page content</p>
    </ZoomDialog>,
  )
  return { ...view, onClose }
}

describe('ZoomDialog', () => {
  it('renders the source preview in the lightbox shell', () => {
    renderDialog()

    expect(screen.getByTestId('zoom-lightbox-dialog')).toBeInTheDocument()
    expect(screen.getByText('Page 2 preview')).toBeInTheDocument()
    expect(screen.getByText('Inspect the layout.')).toBeInTheDocument()
    expect(screen.getByText('page content')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Close preview' })).toBeInTheDocument()
  })

  it('closes from the close button', () => {
    const { onClose } = renderDialog()

    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }))

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes on Escape', () => {
    const { onClose } = renderDialog()

    fireEvent.keyDown(screen.getByTestId('zoom-lightbox-dialog'), { key: 'Escape' })

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes when the backdrop is clicked', () => {
    const { onClose } = renderDialog()

    fireEvent.click(screen.getByTestId('zoom-lightbox-backdrop'))

    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('restores focus to the triggering PreviewTriggerButton when closed', () => {
    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <ScrollableRegion aria-label="Preview grid">
          <PreviewTriggerButton aria-label="Zoom page 1" onClick={() => setOpen(true)}>
            Page 1
          </PreviewTriggerButton>
          <ZoomDialog open={open} onClose={() => setOpen(false)} title="Page 1 preview">
            <p>page content</p>
          </ZoomDialog>
        </ScrollableRegion>
      )
    }

    render(<Harness />)

    const trigger = screen.getByRole('button', { name: 'Zoom page 1' })
    trigger.focus()
    expect(document.activeElement).toBe(trigger)

    fireEvent.click(trigger)
    expect(screen.getByRole('button', { name: 'Close preview' })).toBeInTheDocument()

    fireEvent.keyDown(screen.getByTestId('zoom-lightbox-dialog'), { key: 'Escape' })
    expect(document.activeElement).toBe(trigger)
  })

  it('falls back to the preview ScrollableRegion if the triggering tile was removed before close', () => {
    function Harness() {
      const [open, setOpen] = useState(false)
      const [showTile, setShowTile] = useState(true)
      return (
        <ScrollableRegion aria-label="Preview grid">
          {showTile && (
            <PreviewTriggerButton
              aria-label="Zoom page 1"
              onClick={() => {
                setOpen(true)
              }}
            >
              Page 1
            </PreviewTriggerButton>
          )}
          <button type="button" onClick={() => setShowTile(false)}>
            Remove tile
          </button>
          <ZoomDialog open={open} onClose={() => setOpen(false)} title="Page 1 preview">
            <p>page content</p>
          </ZoomDialog>
        </ScrollableRegion>
      )
    }

    render(<Harness />)

    const region = screen.getByRole('region', { name: 'Preview grid' })
    const trigger = screen.getByRole('button', { name: 'Zoom page 1' })
    trigger.focus()
    fireEvent.click(trigger)

    // Remove the triggering tile while ZoomDialog is open
    fireEvent.click(screen.getByRole('button', { name: 'Remove tile' }))
    expect(screen.queryByRole('button', { name: 'Zoom page 1' })).not.toBeInTheDocument()

    fireEvent.keyDown(screen.getByTestId('zoom-lightbox-dialog'), { key: 'Escape' })
    expect(document.activeElement).toBe(region)
  })

  it('falls back to the first scrollable preview region when opened without focused trigger (Safari mouse click)', () => {
    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <ScrollableRegion aria-label="Preview grid">
          <PreviewTriggerButton aria-label="Zoom page 1" onClick={() => setOpen(true)}>
            Page 1
          </PreviewTriggerButton>
          <ZoomDialog open={open} onClose={() => setOpen(false)} title="Page 1 preview">
            <p>page content</p>
          </ZoomDialog>
        </ScrollableRegion>
      )
    }

    render(<Harness />)

    const region = screen.getByRole('region', { name: 'Preview grid' })
    const trigger = screen.getByRole('button', { name: 'Zoom page 1' })
    // Simulate Safari where mouse clicks do not move focus onto <button>, leaving document.body active.
    expect(document.activeElement).toBe(document.body)

    fireEvent.click(trigger)
    expect(screen.getByRole('button', { name: 'Close preview' })).toBeInTheDocument()

    fireEvent.keyDown(screen.getByTestId('zoom-lightbox-dialog'), { key: 'Escape' })
    expect(document.activeElement).toBe(region)
  })
})
