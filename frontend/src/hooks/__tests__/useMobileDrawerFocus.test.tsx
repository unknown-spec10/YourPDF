import { fireEvent, render, screen } from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useMobileDrawerFocus } from '../useMobileDrawerFocus'

const originalScrollIntoView = Element.prototype.scrollIntoView

afterEach(() => {
  Element.prototype.scrollIntoView = originalScrollIntoView
})

interface HarnessProps {
  initialOpen?: boolean
  mountTarget?: boolean
  onBeforeOpen?: () => void
  onSetOpenSpy?: (open: boolean) => void
}

function DrawerFocusHarness({
  initialOpen = false,
  mountTarget = true,
  onBeforeOpen,
  onSetOpenSpy,
}: HarnessProps) {
  const [open, setOpenState] = useState(initialOpen)
  const targetRef = useRef<HTMLDivElement>(null)

  const setOpen = (next: boolean) => {
    onSetOpenSpy?.(next)
    setOpenState(next)
  }

  const { openAndFocus, cancelPendingFocus } = useMobileDrawerFocus({
    open,
    setOpen,
    targetRef,
    onBeforeOpen,
  })

  return (
    <div>
      <button type="button" onClick={openAndFocus}>
        Edit item
      </button>
      <button type="button" onClick={cancelPendingFocus}>
        Cancel focus
      </button>
      <button type="button" onClick={() => setOpenState(true)}>
        Open plain
      </button>
      <button type="button" onClick={() => setOpenState(false)}>
        Close drawer
      </button>
      {open && mountTarget && (
        <div ref={targetRef} tabIndex={-1} data-testid="drawer-target">
          Selected item section
        </div>
      )}
    </div>
  )
}

describe('useMobileDrawerFocus', () => {
  it('opens the drawer, invokes onBeforeOpen, and defers scrollIntoView and focus until open', () => {
    const onBeforeOpen = vi.fn()
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView

    render(<DrawerFocusHarness onBeforeOpen={onBeforeOpen} />)
    expect(screen.queryByTestId('drawer-target')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Edit item' }))

    expect(onBeforeOpen).toHaveBeenCalledTimes(1)
    const target = screen.getByTestId('drawer-target')
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' })
    expect(document.activeElement).toBe(target)
  })

  it('focuses directly without calling setOpen when the drawer is already open', () => {
    const onBeforeOpen = vi.fn()
    const onSetOpenSpy = vi.fn()
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView

    render(
      <DrawerFocusHarness
        initialOpen
        onBeforeOpen={onBeforeOpen}
        onSetOpenSpy={onSetOpenSpy}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Edit item' }))

    expect(onBeforeOpen).toHaveBeenCalledTimes(1)
    expect(onSetOpenSpy).not.toHaveBeenCalled()
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' })
    expect(document.activeElement).toBe(screen.getByTestId('drawer-target'))
  })

  it('does not focus when cancelPendingFocus clears a queued open request', () => {
    function ControlledHarness({ open }: { open: boolean }) {
      const targetRef = useRef<HTMLDivElement>(null)
      const { openAndFocus, cancelPendingFocus } = useMobileDrawerFocus({
        open,
        setOpen: vi.fn(),
        targetRef,
      })
      return (
        <div>
          <button type="button" onClick={openAndFocus}>
            Queue focus
          </button>
          <button type="button" onClick={cancelPendingFocus}>
            Cancel focus
          </button>
          {open && (
            <div ref={targetRef} tabIndex={-1} data-testid="drawer-target">
              Target
            </div>
          )}
        </div>
      )
    }

    const { rerender } = render(<ControlledHarness open={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Queue focus' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel focus' }))

    rerender(<ControlledHarness open />)
    expect(document.activeElement).not.toBe(screen.getByTestId('drawer-target'))
  })

  it('is a safe no-op when targetRef.current is null', () => {
    render(<DrawerFocusHarness mountTarget={false} />)
    expect(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Edit item' }))
    }).not.toThrow()
  })
})
