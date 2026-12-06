import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const router = vi.hoisted(() => ({ refresh: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => router,
  usePathname: () => '/tools',
}))

import RefreshOnHistoryNavigation from '../RefreshOnHistoryNavigation'

/**
 * Back/forward must refresh the stale segment exactly once per traversal.
 *
 * A bfcache restore fires popstate *and* pageshow(persisted=true); scheduling both would
 * double every RSC fetch in exactly the scenario this component exists for. A fragment-only
 * traversal changes nothing rendered, so it must not refresh at all.
 */
describe('RefreshOnHistoryNavigation', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    router.refresh.mockClear()
    window.history.replaceState(null, '', '/tools')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function popstate() {
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'))
      vi.runAllTimers()
    })
  }

  function pageShow(persisted: boolean) {
    const event = new Event('pageshow')
    Object.defineProperty(event, 'persisted', { value: persisted })
    act(() => {
      window.dispatchEvent(event)
      vi.runAllTimers()
    })
  }

  it('refreshes once after a back/forward traversal', () => {
    render(<RefreshOnHistoryNavigation />)
    window.history.pushState(null, '', '/compress')
    popstate()
    expect(router.refresh).toHaveBeenCalledTimes(1)
  })

  it('refreshes once when a bfcache restore fires popstate and pageshow together', () => {
    render(<RefreshOnHistoryNavigation />)
    window.history.pushState(null, '', '/compress')
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'))
      const event = new Event('pageshow')
      Object.defineProperty(event, 'persisted', { value: true })
      window.dispatchEvent(event)
      vi.runAllTimers()
    })
    expect(router.refresh).toHaveBeenCalledTimes(1)
  })

  it('does not refresh for a traversal back from a fragment', () => {
    render(<RefreshOnHistoryNavigation />)
    // Anchor click: the fragment changes and hashchange records it.
    window.history.pushState(null, '', '/tools#privacy')
    act(() => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    // Back to the fragment-less entry: popstate sees the same path, different hash.
    window.history.replaceState(null, '', '/tools')
    popstate()
    expect(router.refresh).not.toHaveBeenCalled()
  })

  it('refreshes after a pageshow restore from another document', () => {
    render(<RefreshOnHistoryNavigation />)
    pageShow(true)
    expect(router.refresh).toHaveBeenCalledTimes(1)
  })

  it('ignores a normal pageshow (not a restore)', () => {
    render(<RefreshOnHistoryNavigation />)
    pageShow(false)
    expect(router.refresh).not.toHaveBeenCalled()
  })
})
