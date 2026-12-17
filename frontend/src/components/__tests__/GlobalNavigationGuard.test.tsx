import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const navigationState = vi.hoisted(() => ({
  pathname: '/sign',
  push: vi.fn(),
  replace: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  usePathname: () => navigationState.pathname,
  useRouter: () => ({
    push: navigationState.push,
    replace: navigationState.replace,
  }),
}))

import GlobalNavigationGuard from '../GlobalNavigationGuard'
import { useAppStore } from '@/lib/store'

describe('GlobalNavigationGuard', () => {
  beforeEach(() => {
    navigationState.pathname = '/sign'
    navigationState.push.mockReset()
    navigationState.replace.mockReset()
    useAppStore.getState().clearDirtyWorkspace()
  })

  afterEach(() => {
    cleanup()
    useAppStore.getState().clearDirtyWorkspace()
  })

  it('stays closed when workspace is clean or no navigation is pending', () => {
    render(<GlobalNavigationGuard />)
    expect(screen.queryByRole('button', { name: 'Leave and discard' })).toBeNull()

    act(() => {
      useAppStore.getState().setDirtyWorkspace({
        route: '/sign',
        toolTitle: 'Sign PDF',
        reason: 'edits',
        undownloadedBatchCount: 0,
        fileName: 'NDA-Agreement-2026.pdf',
      })
    })
    expect(screen.queryByRole('button', { name: 'Leave and discard' })).toBeNull()
  })

  it('opens with safe Keep editing focus for unsaved edits and cancels cleanly', () => {
    useAppStore.getState().setDirtyWorkspace({
      route: '/sign',
      toolTitle: 'Sign PDF',
      reason: 'edits',
      undownloadedBatchCount: 0,
      fileName: 'NDA-Agreement-2026.pdf',
    })
    useAppStore.getState().setPendingNavigation({ href: '/workflows' })

    render(<GlobalNavigationGuard />)

    expect(
      screen.getByText('Leave Sign PDF and discard unsaved edits?'),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        /You have unsaved changes on NDA-Agreement-2026\.pdf\. Leaving now will discard your edits and cannot be undone\./,
      ),
    ).toBeInTheDocument()

    const keepButton = screen.getByRole('button', { name: 'Keep editing' })
    const leaveButton = screen.getByRole('button', { name: 'Leave and discard' })
    expect(document.activeElement).toBe(keepButton)
    expect(document.activeElement).not.toBe(leaveButton)

    fireEvent.click(keepButton)

    expect(navigationState.push).not.toHaveBeenCalled()
    expect(useAppStore.getState().pendingNavigation).toBeNull()
    expect(useAppStore.getState().dirtyWorkspace).not.toBeNull()
    expect(screen.queryByText('Leave Sign PDF and discard unsaved edits?')).toBeNull()
  })

  it('cancels on Escape without discarding dirty state', () => {
    useAppStore.getState().setDirtyWorkspace({
      route: '/sign',
      toolTitle: 'Sign PDF',
      reason: 'edits',
      undownloadedBatchCount: 0,
    })
    useAppStore.getState().setPendingNavigation({ href: '/tools' })

    render(<GlobalNavigationGuard />)

    const dialog = screen.getByTestId('confirm-dialog')
    fireEvent.keyDown(dialog, { key: 'Escape' })

    expect(navigationState.push).not.toHaveBeenCalled()
    expect(useAppStore.getState().pendingNavigation).toBeNull()
    expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/sign')
  })

  it('clears dirty registry and completes navigation on Leave and discard', () => {
    useAppStore.getState().setDirtyWorkspace({
      route: '/sign',
      toolTitle: 'Sign PDF',
      reason: 'edits',
      undownloadedBatchCount: 0,
      fileName: 'NDA-Agreement-2026.pdf',
    })
    useAppStore.getState().setPendingNavigation({ href: '/workflows' })

    render(<GlobalNavigationGuard />)

    fireEvent.click(screen.getByRole('button', { name: 'Leave and discard' }))

    expect(useAppStore.getState().dirtyWorkspace).toBeNull()
    expect(useAppStore.getState().pendingNavigation).toBeNull()
    expect(navigationState.push).toHaveBeenCalledTimes(1)
    expect(navigationState.push).toHaveBeenCalledWith('/workflows', undefined)
  })

  it('supports replace and scroll options when confirming navigation', () => {
    useAppStore.getState().setDirtyWorkspace({
      route: '/sign',
      toolTitle: 'Sign PDF',
      reason: 'edits',
      undownloadedBatchCount: 0,
    })
    useAppStore.getState().setPendingNavigation({
      href: '/how-it-works#privacy',
      replace: true,
      scroll: false,
    })

    render(<GlobalNavigationGuard />)

    fireEvent.click(screen.getByRole('button', { name: 'Leave and discard' }))

    expect(navigationState.replace).toHaveBeenCalledWith('/how-it-works#privacy', { scroll: false })
    expect(navigationState.push).not.toHaveBeenCalled()
  })

  it('shows undownloaded batch count and Keep results cancel button for batch results', () => {
    useAppStore.getState().setDirtyWorkspace({
      route: '/compress',
      toolTitle: 'Compress PDF',
      reason: 'batch-results',
      undownloadedBatchCount: 3,
    })
    useAppStore.getState().setPendingNavigation({ href: '/merge' })

    render(<GlobalNavigationGuard />)

    expect(
      screen.getByText('Leave Compress PDF and discard undownloaded results?'),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        /3 finished files have not been downloaded yet in Compress PDF\. Leaving now will discard them and cannot be undone\./,
      ),
    ).toBeInTheDocument()

    const keepResultsButton = screen.getByRole('button', { name: 'Keep results' })
    expect(document.activeElement).toBe(keepResultsButton)
  })

  it('shows batch-running prompt when a batch is still processing', () => {
    useAppStore.getState().setDirtyWorkspace({
      route: '/compress',
      toolTitle: 'Compress PDF',
      reason: 'batch-running',
      undownloadedBatchCount: 0,
    })
    useAppStore.getState().setPendingNavigation({ href: '/merge' })

    render(<GlobalNavigationGuard />)

    expect(screen.getByText('Leave Compress PDF and stop processing?')).toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep processing' }))
  })

  it('clears pending navigation when pathname changes externally', () => {
    useAppStore.getState().setDirtyWorkspace({
      route: '/sign',
      toolTitle: 'Sign PDF',
      reason: 'edits',
      undownloadedBatchCount: 0,
    })
    useAppStore.getState().setPendingNavigation({ href: '/workflows' })

    const { rerender } = render(<GlobalNavigationGuard />)
    expect(screen.getByText('Leave Sign PDF and discard unsaved edits?')).toBeInTheDocument()

    navigationState.pathname = '/tools'
    rerender(<GlobalNavigationGuard />)

    expect(useAppStore.getState().pendingNavigation).toBeNull()
  })
})
