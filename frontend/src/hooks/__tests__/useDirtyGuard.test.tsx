import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ConfirmDialog from '@/components/tool/ConfirmDialog'
import { useDirtyGuard } from '@/hooks/useDirtyGuard'
import { useAppStore } from '@/lib/store'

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

  describe('global dirty-workspace registry', () => {
    afterEach(() => {
      useAppStore.getState().clearDirtyWorkspace()
    })

    function ContextHarness({
      isDirty,
      route = '/sign',
      toolTitle = 'Sign PDF',
      undownloadedBatchCount = 0,
      fileName = 'NDA-Agreement-2026.pdf',
    }: {
      isDirty: boolean
      route?: string
      toolTitle?: string
      undownloadedBatchCount?: number
      fileName?: string | null
    }) {
      useDirtyGuard({
        isDirty,
        route,
        toolTitle,
        undownloadedBatchCount,
        fileName,
      })
      return <div>Workspace</div>
    }

    it('registers dirty workspace status while dirty and clears on clean transition or unmount', () => {
      const { rerender, unmount } = render(<ContextHarness isDirty={false} />)
      expect(useAppStore.getState().dirtyWorkspace).toBeNull()

      rerender(<ContextHarness isDirty={true} />)
      expect(useAppStore.getState().dirtyWorkspace).toEqual({
        route: '/sign',
        toolTitle: 'Sign PDF',
        reason: 'edits',
        undownloadedBatchCount: 0,
        fileName: 'NDA-Agreement-2026.pdf',
        description: undefined,
      })

      rerender(<ContextHarness isDirty={true} undownloadedBatchCount={2} />)
      expect(useAppStore.getState().dirtyWorkspace?.reason).toBe('batch-results')
      expect(useAppStore.getState().dirtyWorkspace?.undownloadedBatchCount).toBe(2)

      rerender(<ContextHarness isDirty={false} />)
      expect(useAppStore.getState().dirtyWorkspace).toBeNull()

      rerender(<ContextHarness isDirty={true} />)
      expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/sign')

      unmount()
      expect(useAppStore.getState().dirtyWorkspace).toBeNull()
    })

    it('does not clear a newly mounted workspace on stale unmount', () => {
      const { unmount } = render(<ContextHarness isDirty={true} route="/sign" toolTitle="Sign PDF" />)
      useAppStore.getState().setDirtyWorkspace({
        route: '/compress',
        toolTitle: 'Compress PDF',
        reason: 'batch-results',
        undownloadedBatchCount: 1,
      })

      unmount()
      expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/compress')
    })

    it('forwards explicit reason and custom description to the global dirty workspace store', () => {
      function CustomReasonHarness() {
        useDirtyGuard({
          isDirty: true,
          route: '/compare',
          toolTitle: 'Compare PDF',
          reason: 'edits',
          fileName: 'a.pdf and b.pdf',
          description: 'Leaving Compare PDF will discard the active comparison results.',
        })
        return <div>Compare</div>
      }

      const { unmount } = render(<CustomReasonHarness />)
      expect(useAppStore.getState().dirtyWorkspace).toEqual({
        route: '/compare',
        toolTitle: 'Compare PDF',
        reason: 'edits',
        undownloadedBatchCount: 0,
        fileName: 'a.pdf and b.pdf',
        description: 'Leaving Compare PDF will discard the active comparison results.',
      })

      unmount()
      expect(useAppStore.getState().dirtyWorkspace).toBeNull()
    })
  })
})
