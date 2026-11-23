import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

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
})
