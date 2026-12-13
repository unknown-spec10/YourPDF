import { useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import ConfirmDialog from '../ConfirmDialog'

beforeAll(() => {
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

describe('ConfirmDialog', () => {
  it('places initial keyboard focus on the safe cancel button, never the destructive action', () => {
    render(
      <ConfirmDialog
        open
        title="Discard unsaved edits?"
        description="Removing sample.pdf will discard your unsaved changes."
        confirmLabel="Discard and remove"
        cancelLabel="Keep editing"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
      />,
    )

    const cancelButton = screen.getByRole('button', { name: 'Keep editing' })
    const confirmButton = screen.getByRole('button', { name: 'Discard and remove' })

    expect(document.activeElement).toBe(cancelButton)
    expect(document.activeElement).not.toBe(confirmButton)
  })

  it('calls onCancel on Cancel button, Escape key, and backdrop click without invoking onConfirm', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    const { rerender } = render(
      <ConfirmDialog
        open
        title="Discard unsaved edits?"
        description="Your edits will be lost."
        confirmLabel="Discard and remove"
        cancelLabel="Keep editing"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()

    rerender(
      <ConfirmDialog
        open={false}
        title="Discard unsaved edits?"
        description="Your edits will be lost."
        confirmLabel="Discard and remove"
        cancelLabel="Keep editing"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    )
    rerender(
      <ConfirmDialog
        open
        title="Discard unsaved edits?"
        description="Your edits will be lost."
        confirmLabel="Discard and remove"
        cancelLabel="Keep editing"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    )

    fireEvent.keyDown(screen.getByTestId('confirm-dialog'), { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledTimes(2)
    expect(onConfirm).not.toHaveBeenCalled()

    rerender(
      <ConfirmDialog
        open={false}
        title="Discard unsaved edits?"
        description="Your edits will be lost."
        confirmLabel="Discard and remove"
        cancelLabel="Keep editing"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    )
    rerender(
      <ConfirmDialog
        open
        title="Discard unsaved edits?"
        description="Your edits will be lost."
        confirmLabel="Discard and remove"
        cancelLabel="Keep editing"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    )

    fireEvent.click(screen.getByTestId('confirm-dialog-backdrop'))
    expect(onCancel).toHaveBeenCalledTimes(3)
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('invokes onConfirm without also calling onCancel when confirmed', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()
    render(
      <ConfirmDialog
        open
        title="Delete saved workflow?"
        description="This cannot be undone."
        confirmLabel="Delete workflow"
        cancelLabel="Keep workflow"
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Delete workflow' }))

    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('restores focus to the triggering button when dismissed', () => {
    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Remove file
          </button>
          <ConfirmDialog
            open={open}
            title="Discard unsaved edits?"
            description="Your edits will be lost."
            confirmLabel="Discard and remove"
            cancelLabel="Keep editing"
            onConfirm={() => setOpen(false)}
            onCancel={() => setOpen(false)}
          />
        </div>
      )
    }

    render(<Harness />)

    const trigger = screen.getByRole('button', { name: 'Remove file' })
    trigger.focus()
    expect(document.activeElement).toBe(trigger)

    fireEvent.click(trigger)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep editing' }))

    fireEvent.keyDown(screen.getByTestId('confirm-dialog'), { key: 'Escape' })
    expect(document.activeElement).toBe(trigger)
  })
})
