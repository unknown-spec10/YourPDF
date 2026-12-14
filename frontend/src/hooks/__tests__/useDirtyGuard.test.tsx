import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import ConfirmDialog from '@/components/tool/ConfirmDialog'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'

function Harness({
  isDirty,
  onAction,
  force = false,
}: {
  isDirty: boolean
  onAction: () => void
  force?: boolean
}) {
  const { guardAction, dismiss, dialogProps } = useDirtyGuard({ isDirty })
  return (
    <div>
      <button
        type="button"
        onClick={() =>
          guardAction(
            {
              title: 'Discard unsaved edits?',
              description: 'Replacing file will discard unsaved edits.',
              confirmLabel: 'Discard and replace',
              cancelLabel: 'Keep editing',
            },
            onAction,
            force ? { force: true } : undefined,
          )
        }
      >
        Trigger action
      </button>
      <button type="button" onClick={dismiss}>
        Dismiss guard
      </button>
      <ConfirmDialog {...dialogProps} />
    </div>
  )
}

describe('useDirtyGuard', () => {
  it('registers beforeunload only while isDirty is true', () => {
    const onAction = vi.fn()
    const { rerender } = render(<Harness isDirty={true} onAction={onAction} />)

    const dirtyEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirtyEvent)
    expect(dirtyEvent.defaultPrevented).toBe(true)

    rerender(<Harness isDirty={false} onAction={onAction} />)

    const cleanEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanEvent)
    expect(cleanEvent.defaultPrevented).toBe(false)
  })

  it('executes immediately when clean and opens ConfirmDialog when dirty', () => {
    const onAction = vi.fn()
    const { rerender } = render(<Harness isDirty={false} onAction={onAction} />)

    fireEvent.click(screen.getByRole('button', { name: 'Trigger action' }))
    expect(onAction).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()

    rerender(<Harness isDirty={true} onAction={onAction} />)
    fireEvent.click(screen.getByRole('button', { name: 'Trigger action' }))
    expect(onAction).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()

    const keepBtn = screen.getByRole('button', { name: 'Keep editing' })
    expect(document.activeElement).toBe(keepBtn)

    fireEvent.click(keepBtn)
    expect(onAction).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Trigger action' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard and replace' }))
    expect(onAction).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
  })

  it('opens ConfirmDialog even when clean if force is true and supports dismiss', () => {
    const onAction = vi.fn()
    render(<Harness isDirty={false} onAction={onAction} force />)

    fireEvent.click(screen.getByRole('button', { name: 'Trigger action' }))
    expect(onAction).not.toHaveBeenCalled()
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss guard' }))
    expect(onAction).not.toHaveBeenCalled()
    expect(screen.queryByText('Discard unsaved edits?')).toBeNull()
  })
})
