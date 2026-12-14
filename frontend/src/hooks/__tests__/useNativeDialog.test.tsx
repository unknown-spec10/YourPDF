import { useRef, useState } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useNativeDialog, type UseNativeDialogOptions } from '../useNativeDialog'

const originalShowModal = Object.getOwnPropertyDescriptor(
  HTMLDialogElement.prototype,
  'showModal',
)
const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close')

function installDialogPolyfill() {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value: function showModal(this: HTMLDialogElement) {
      this.setAttribute('open', '')
    },
  })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value: function close(this: HTMLDialogElement) {
      if (!this.open && !this.hasAttribute('open')) return
      this.removeAttribute('open')
      this.dispatchEvent(new Event('close'))
    },
  })
}

function removeDialogMethods() {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value: undefined,
  })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value: undefined,
  })
}

afterEach(() => {
  if (originalShowModal) {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', originalShowModal)
  } else {
    delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).showModal
  }
  if (originalClose) {
    Object.defineProperty(HTMLDialogElement.prototype, 'close', originalClose)
  } else {
    delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).close
  }
  vi.restoreAllMocks()
})

interface HarnessProps extends Omit<UseNativeDialogOptions, 'open' | 'onClose' | 'initialFocusRef'> {
  initialOpen?: boolean
  onCloseSpy?: () => void
  onParentKeyDown?: (event: React.KeyboardEvent<HTMLDivElement>) => void
  withReturnTarget?: boolean
  withFallbackRegion?: boolean
  removeTriggerOnClick?: boolean
  focusInitialButton?: boolean
}

function DialogHarness({
  initialOpen = false,
  onCloseSpy,
  onParentKeyDown,
  withReturnTarget = false,
  withFallbackRegion = false,
  removeTriggerOnClick = false,
  focusInitialButton = true,
  ...hookOptions
}: HarnessProps) {
  const [open, setOpen] = useState(initialOpen)
  const [showTrigger, setShowTrigger] = useState(true)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const returnTargetRef = useRef<HTMLButtonElement>(null)

  const {
    dialogRef,
    requestClose,
    closeSilently,
    handleCancel,
    handleKeyDown,
    handleBackdropClick,
  } = useNativeDialog({
    open,
    onClose: () => {
      onCloseSpy?.()
      setOpen(false)
    },
    initialFocusRef: focusInitialButton ? closeButtonRef : undefined,
    returnFocusRef: withReturnTarget ? returnTargetRef : hookOptions.returnFocusRef,
    ...hookOptions,
  })

  const controls = (
    <>
      {showTrigger && (
        <button type="button" onClick={() => setOpen(true)}>
          Open dialog
        </button>
      )}
      {withReturnTarget && (
        <button ref={returnTargetRef} type="button">
          Return target
        </button>
      )}
      {removeTriggerOnClick && (
        <button type="button" onClick={() => setShowTrigger(false)}>
          Remove trigger
        </button>
      )}
      <button type="button" onClick={() => setOpen(false)}>
        Force close prop
      </button>
    </>
  )

  return (
    <div onKeyDown={onParentKeyDown}>
      {withFallbackRegion ? (
        <div role="region" tabIndex={0} aria-label="Fallback region">
          {controls}
        </div>
      ) : (
        controls
      )}
      <dialog
        ref={dialogRef}
        data-testid="test-dialog"
        onKeyDown={handleKeyDown}
        onCancel={handleCancel}
      >
        {open && (
          <div data-testid="test-backdrop" onClick={handleBackdropClick}>
            <div data-testid="test-panel">
              <button ref={closeButtonRef} type="button" onClick={requestClose}>
                Close
              </button>
              <button
                type="button"
                onClick={() => {
                  closeSilently()
                  setOpen(false)
                }}
              >
                Silent confirm
              </button>
            </div>
          </div>
        )}
      </dialog>
    </div>
  )
}

describe('useNativeDialog', () => {
  it('syncs open state with showModal and close when native methods exist', () => {
    installDialogPolyfill()
    const onCloseSpy = vi.fn()
    render(<DialogHarness onCloseSpy={onCloseSpy} />)

    const dialog = screen.getByTestId('test-dialog') as HTMLDialogElement
    expect(dialog).not.toHaveAttribute('open')

    fireEvent.click(screen.getByRole('button', { name: 'Open dialog' }))
    expect(dialog).toHaveAttribute('open')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }))

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(dialog).not.toHaveAttribute('open')
    expect(onCloseSpy).toHaveBeenCalledTimes(1)
  })

  it('falls back to open attribute when showModal and close are unavailable', () => {
    removeDialogMethods()
    const onCloseSpy = vi.fn()
    render(<DialogHarness onCloseSpy={onCloseSpy} />)

    const trigger = screen.getByRole('button', { name: 'Open dialog' })
    trigger.focus()
    fireEvent.click(trigger)

    const dialog = screen.getByTestId('test-dialog') as HTMLDialogElement
    expect(dialog).toHaveAttribute('open')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }))

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(dialog).not.toHaveAttribute('open')
    expect(onCloseSpy).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(trigger)
  })

  it('restores focus in previous-first order and falls back to returnFocusRef if previous is detached', () => {
    installDialogPolyfill()
    render(<DialogHarness focusOrder="previous-first" withReturnTarget removeTriggerOnClick />)

    const trigger = screen.getByRole('button', { name: 'Open dialog' })
    const returnTarget = screen.getByRole('button', { name: 'Return target' })

    // When previous trigger is still connected, it wins over returnFocusRef
    trigger.focus()
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(document.activeElement).toBe(trigger)

    // When previous trigger is removed while open, returnFocusRef wins
    trigger.focus()
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: 'Remove trigger' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(document.activeElement).toBe(returnTarget)
  })

  it('restores focus in return-first order when focusOrder is return-first', () => {
    installDialogPolyfill()
    render(<DialogHarness focusOrder="return-first" withReturnTarget />)

    const trigger = screen.getByRole('button', { name: 'Open dialog' })
    const returnTarget = screen.getByRole('button', { name: 'Return target' })

    trigger.focus()
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))

    expect(document.activeElement).toBe(returnTarget)
  })

  it('uses resolveFallbackFocus when previous element is detached or absent (Safari)', () => {
    installDialogPolyfill()
    const resolveFallbackFocus = (active: HTMLElement | null) =>
      active?.closest<HTMLElement>('[role="region"][tabindex="0"]') ??
      document.querySelector<HTMLElement>('[role="region"][tabindex="0"]') ??
      null

    render(
      <DialogHarness
        focusOrder="previous-first"
        withFallbackRegion
        removeTriggerOnClick
        resolveFallbackFocus={resolveFallbackFocus}
      />,
    )

    const region = screen.getByRole('region', { name: 'Fallback region' })
    const trigger = screen.getByRole('button', { name: 'Open dialog' })

    // Safari mouse click: document.activeElement stays on document.body
    expect(document.activeElement).toBe(document.body)
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(document.activeElement).toBe(region)

    // Focused trigger removed while open -> falls back to resolved region
    trigger.focus()
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: 'Remove trigger' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(document.activeElement).toBe(region)
  })

  it('skips focus capture and restoration when restoreFocus is false', () => {
    installDialogPolyfill()
    render(<DialogHarness restoreFocus={false} focusInitialButton={false} />)

    const trigger = screen.getByRole('button', { name: 'Open dialog' })
    trigger.focus()
    fireEvent.click(trigger)

    const closeBtn = screen.getByRole('button', { name: 'Close' })
    closeBtn.focus()
    expect(document.activeElement).toBe(closeBtn)

    fireEvent.click(closeBtn)
    expect(document.activeElement).not.toBe(trigger)
  })

  it('suppresses onClose and focus restoration when closed via closeSilently', () => {
    installDialogPolyfill()
    const onCloseSpy = vi.fn()
    render(<DialogHarness onCloseSpy={onCloseSpy} />)

    const trigger = screen.getByRole('button', { name: 'Open dialog' })
    trigger.focus()
    fireEvent.click(trigger)

    fireEvent.click(screen.getByRole('button', { name: 'Silent confirm' }))

    expect(screen.getByTestId('test-dialog')).not.toHaveAttribute('open')
    expect(onCloseSpy).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(trigger)
  })

  it('suppresses onClose on closeSilently even without native dialog.close', () => {
    removeDialogMethods()
    const onCloseSpy = vi.fn()
    render(<DialogHarness onCloseSpy={onCloseSpy} />)

    const trigger = screen.getByRole('button', { name: 'Open dialog' })
    trigger.focus()
    fireEvent.click(trigger)

    fireEvent.click(screen.getByRole('button', { name: 'Silent confirm' }))

    expect(screen.getByTestId('test-dialog')).not.toHaveAttribute('open')
    expect(onCloseSpy).not.toHaveBeenCalled()
    expect(document.activeElement).not.toBe(trigger)
  })

  it('only invokes onClose when open is still true if onlyNotifyWhenOpen is enabled', () => {
    installDialogPolyfill()
    const onCloseSpy = vi.fn()
    render(<DialogHarness onlyNotifyWhenOpen onCloseSpy={onCloseSpy} />)

    fireEvent.click(screen.getByRole('button', { name: 'Open dialog' }))
    // Programmatically flipping open -> false closes the dialog without calling onClose
    fireEvent.click(screen.getByRole('button', { name: 'Force close prop' }))

    expect(screen.getByTestId('test-dialog')).not.toHaveAttribute('open')
    expect(onCloseSpy).not.toHaveBeenCalled()
  })

  it('controls Escape event propagation via stopEscapePropagation', () => {
    installDialogPolyfill()
    const parentKeyDownDefault = vi.fn()
    const onCloseDefault = vi.fn()
    const { unmount } = render(
      <DialogHarness
        initialOpen
        onCloseSpy={onCloseDefault}
        onParentKeyDown={parentKeyDownDefault}
      />,
    )

    fireEvent.keyDown(screen.getByTestId('test-dialog'), { key: 'Escape' })
    expect(onCloseDefault).toHaveBeenCalledTimes(1)
    expect(parentKeyDownDefault).toHaveBeenCalledTimes(1)
    unmount()

    const parentKeyDownStopped = vi.fn()
    const onCloseStopped = vi.fn()
    render(
      <DialogHarness
        initialOpen
        stopEscapePropagation
        onCloseSpy={onCloseStopped}
        onParentKeyDown={parentKeyDownStopped}
      />,
    )

    fireEvent.keyDown(screen.getByTestId('test-dialog'), { key: 'Escape' })
    expect(onCloseStopped).toHaveBeenCalledTimes(1)
    expect(parentKeyDownStopped).not.toHaveBeenCalled()
  })

  it('closes on backdrop click only when clicking the backdrop itself, not inner content', () => {
    installDialogPolyfill()
    const onCloseSpy = vi.fn()
    render(<DialogHarness initialOpen onCloseSpy={onCloseSpy} />)

    fireEvent.click(screen.getByTestId('test-panel'))
    expect(onCloseSpy).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('test-backdrop'))
    expect(onCloseSpy).toHaveBeenCalledTimes(1)
  })

  it('handles native cancel events by preventing default and closing', () => {
    installDialogPolyfill()
    const onCloseSpy = vi.fn()
    render(<DialogHarness initialOpen onCloseSpy={onCloseSpy} />)

    const dialog = screen.getByTestId('test-dialog')
    const cancelEvent = new Event('cancel', { cancelable: true })
    fireEvent(dialog, cancelEvent)

    expect(cancelEvent.defaultPrevented).toBe(true)
    expect(onCloseSpy).toHaveBeenCalledTimes(1)
  })
})
