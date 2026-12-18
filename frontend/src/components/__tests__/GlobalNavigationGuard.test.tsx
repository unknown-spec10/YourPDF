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
    window.history.replaceState(null, '', '/sign')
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

  it('intercepts browser Back/Forward while dirty, restores the URL, and keeps editing on cancel', () => {
    window.history.replaceState({ from: 'sign' }, '', '/sign?draft=1')
    useAppStore.getState().setDirtyWorkspace({
      route: '/sign',
      toolTitle: 'Sign PDF',
      reason: 'edits',
      undownloadedBatchCount: 0,
      fileName: 'NDA-Agreement-2026.pdf',
    })
    render(<GlobalNavigationGuard />)

    const nextListener = vi.fn()
    window.addEventListener('popstate', nextListener)
    try {
      // Browser Back/Forward moves the URL before firing popstate.
      act(() => {
        window.history.replaceState({ from: 'workflows' }, '', '/workflows?tab=run')
        window.dispatchEvent(new PopStateEvent('popstate', { state: { from: 'workflows' } }))
      })

      expect(nextListener).not.toHaveBeenCalled()
      expect(useAppStore.getState().pendingNavigation).toEqual({
        href: '/workflows?tab=run',
        fromPopState: true,
      })
      expect(window.location.pathname).toBe('/sign')
      expect(window.location.search).toBe('?draft=1')
      expect(screen.getByText('Leave Sign PDF and discard unsaved edits?')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))

      expect(useAppStore.getState().pendingNavigation).toBeNull()
      expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/sign')
      expect(navigationState.push).not.toHaveBeenCalled()
      expect(window.location.pathname).toBe('/sign')
    } finally {
      window.removeEventListener('popstate', nextListener)
    }
  })

  it('completes a guarded Back/Forward navigation via window.history.go(-1) after Leave and discard', () => {
    window.history.replaceState({ from: 'sign' }, '', '/sign')
    useAppStore.getState().setDirtyWorkspace({
      route: '/sign',
      toolTitle: 'Sign PDF',
      reason: 'edits',
      undownloadedBatchCount: 0,
    })
    render(<GlobalNavigationGuard />)

    let dirtyStateDuringHistoryGo: unknown = 'not-called'
    const historyGoSpy = vi.spyOn(window.history, 'go').mockImplementation(() => {
      dirtyStateDuringHistoryGo = useAppStore.getState().dirtyWorkspace
    })
    try {
      act(() => {
        window.history.replaceState({ from: 'workflows' }, '', '/workflows')
        window.dispatchEvent(new PopStateEvent('popstate', { state: { from: 'workflows' } }))
      })
      expect(screen.getByText('Leave Sign PDF and discard unsaved edits?')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Leave and discard' }))

      expect(dirtyStateDuringHistoryGo).toBeNull()
      expect(useAppStore.getState().dirtyWorkspace).toBeNull()
      expect(useAppStore.getState().pendingNavigation).toBeNull()
      expect(historyGoSpy).toHaveBeenCalledTimes(1)
      expect(historyGoSpy).toHaveBeenCalledWith(-1)
      expect(navigationState.push).not.toHaveBeenCalled()
      expect(navigationState.replace).not.toHaveBeenCalled()
    } finally {
      historyGoSpy.mockRestore()
    }
  })

  it('lets clean and same-route popstate events through without prompting', () => {
    const bubble = vi.fn()
    window.addEventListener('popstate', bubble)
    try {
      render(<GlobalNavigationGuard />)
      act(() => {
        window.history.replaceState(null, '', '/workflows')
        window.dispatchEvent(new PopStateEvent('popstate', { state: {} }))
      })
      expect(bubble).toHaveBeenCalledTimes(1)
      expect(useAppStore.getState().pendingNavigation).toBeNull()

      useAppStore.getState().setDirtyWorkspace({
        route: '/workflows',
        toolTitle: 'Custom Workflows',
        reason: 'edits',
        undownloadedBatchCount: 0,
      })
      act(() => {
        window.history.replaceState(null, '', '/workflows#r=recipe')
        window.dispatchEvent(new PopStateEvent('popstate', { state: {} }))
      })
      expect(bubble).toHaveBeenCalledTimes(2)
      expect(useAppStore.getState().pendingNavigation).toBeNull()
      expect(window.location.hash).toBe('#r=recipe')
    } finally {
      window.removeEventListener('popstate', bubble)
    }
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
