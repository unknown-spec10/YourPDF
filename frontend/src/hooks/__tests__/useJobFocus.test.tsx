import { act, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useJobFocus } from '../useJobFocus'

interface HarnessProps {
  isSubmitting: boolean
  isDone: boolean
  isError: boolean
  hasFiles?: boolean
  mountDoneHeading?: boolean
}

function FocusHarness({
  isSubmitting,
  isDone,
  isError,
  hasFiles = true,
  mountDoneHeading = true,
}: HarnessProps) {
  const submittingRef = useRef<HTMLDivElement>(null)
  const doneHeadingRef = useRef<HTMLHeadingElement>(null)
  const doneFallbackRef = useRef<HTMLDivElement>(null)
  const errorHeadingRef = useRef<HTMLHeadingElement>(null)
  const workspaceRef = useRef<HTMLDivElement>(null)
  const dropzoneRef = useRef<HTMLDivElement>(null)

  useJobFocus({
    isSubmitting,
    isDone,
    isError,
    targets: {
      submitting: submittingRef,
      done: [doneHeadingRef, doneFallbackRef],
      error: errorHeadingRef,
      idle: hasFiles ? [workspaceRef, dropzoneRef] : [dropzoneRef, workspaceRef],
    },
  })

  return (
    <div>
      {!hasFiles && !isSubmitting && !isDone && !isError && (
        <div ref={dropzoneRef} tabIndex={-1} data-testid="dropzone">
          Drop zone
        </div>
      )}
      {hasFiles && !isSubmitting && !isDone && !isError && (
        <div ref={workspaceRef} tabIndex={-1} data-testid="workspace">
          Workspace
        </div>
      )}
      {isSubmitting && (
        <div ref={submittingRef} tabIndex={-1} data-testid="submitting">
          Submitting
        </div>
      )}
      {isDone && mountDoneHeading && (
        <h3 ref={doneHeadingRef} tabIndex={-1} data-testid="done-heading">
          Done
        </h3>
      )}
      {isDone && !mountDoneHeading && (
        <div ref={doneFallbackRef} tabIndex={-1} data-testid="done-fallback">
          Custom done content
        </div>
      )}
      {isError && (
        <h3 ref={errorHeadingRef} tabIndex={-1} data-testid="error-heading">
          Error
        </h3>
      )}
    </div>
  )
}

describe('useJobFocus', () => {
  let rafQueue: FrameRequestCallback[] = []
  let nextId = 1

  beforeEach(() => {
    rafQueue = []
    nextId = 1
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb)
      return nextId++
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function flushFrame() {
    const callbacks = rafQueue.splice(0)
    for (const cb of callbacks) cb(16)
  }

  it('does not move focus on initial render', () => {
    render(<FocusHarness isSubmitting={false} isDone={false} isError={false} />)
    act(() => flushFrame())

    expect(document.activeElement).toBe(document.body)
  })

  it('moves focus through submitting -> done -> reset to workspace without dropping to BODY', () => {
    const { rerender, getByTestId } = render(
      <FocusHarness isSubmitting={false} isDone={false} isError={false} hasFiles />,
    )

    rerender(<FocusHarness isSubmitting={true} isDone={false} isError={false} hasFiles />)
    act(() => flushFrame())
    expect(document.activeElement).toBe(getByTestId('submitting'))
    expect(document.activeElement).not.toBe(document.body)

    rerender(<FocusHarness isSubmitting={false} isDone={true} isError={false} hasFiles />)
    act(() => flushFrame())
    expect(document.activeElement).toBe(getByTestId('done-heading'))
    expect(document.activeElement).not.toBe(document.body)

    rerender(<FocusHarness isSubmitting={false} isDone={false} isError={false} hasFiles />)
    act(() => flushFrame())
    expect(document.activeElement).toBe(getByTestId('workspace'))
    expect(document.activeElement).not.toBe(document.body)
  })

  it('falls back to custom doneContent ref and moves focus to dropzone when reset clears files', () => {
    const { rerender, getByTestId } = render(
      <FocusHarness isSubmitting={true} isDone={false} isError={false} hasFiles mountDoneHeading={false} />,
    )

    rerender(
      <FocusHarness isSubmitting={false} isDone={true} isError={false} hasFiles mountDoneHeading={false} />,
    )
    act(() => flushFrame())
    expect(document.activeElement).toBe(getByTestId('done-fallback'))

    rerender(
      <FocusHarness isSubmitting={false} isDone={false} isError={false} hasFiles={false} mountDoneHeading={false} />,
    )
    act(() => flushFrame())
    expect(document.activeElement).toBe(getByTestId('dropzone'))
  })

  it('moves focus to error heading on failure and restores workspace on retry', () => {
    const { rerender, getByTestId } = render(
      <FocusHarness isSubmitting={true} isDone={false} isError={false} hasFiles />,
    )

    rerender(<FocusHarness isSubmitting={false} isDone={false} isError={true} hasFiles />)
    act(() => flushFrame())
    expect(document.activeElement).toBe(getByTestId('error-heading'))

    rerender(<FocusHarness isSubmitting={false} isDone={false} isError={false} hasFiles />)
    act(() => flushFrame())
    expect(document.activeElement).toBe(getByTestId('workspace'))
  })

  it('cancels pending animation frames on unmount', () => {
    const { rerender, unmount } = render(
      <FocusHarness isSubmitting={false} isDone={false} isError={false} hasFiles />,
    )

    rerender(<FocusHarness isSubmitting={true} isDone={false} isError={false} hasFiles />)
    unmount()

    expect(window.cancelAnimationFrame).toHaveBeenCalled()
  })
})
