'use client'

import { useEffect, useRef } from 'react'
import { usePathname, useRouter } from 'next/navigation'

/**
 * Re-fetch the current route after a back/forward navigation.
 *
 * Next keeps the page segment it rendered in its client cache, and back/forward restores that
 * cached tree even after a new static export has replaced the files on disk — `staleTimes` does
 * not change back/forward behaviour. A refresh asks the server for the current RSC payload:
 * on an unchanged build nothing moves, and after a rebuild an open tab stops showing the old
 * layout until the user happens to reload.
 */
export default function RefreshOnHistoryNavigation() {
  const router = useRouter()
  const pathname = usePathname()
  // Where the tab was before this traversal (path + fragment). Kept current on route
  // changes, fragment changes and popstate, so a popstate can be compared against
  // where the history entry actually came from.
  const lastLocationRef = useRef<{ path: string; hash: string } | null>(null)
  // A bfcache restore fires BOTH popstate and pageshow(persisted=true) for the same
  // restore; without this flag both would schedule a refresh.
  const scheduledRef = useRef(false)

  const readLocation = () => ({
    path: `${window.location.pathname}${window.location.search}`,
    hash: window.location.hash,
  })

  // Client-side navigation never fires popstate, so the recorded location must follow
  // the router or a later Back would look like a no-op.
  useEffect(() => {
    lastLocationRef.current = readLocation()
  }, [pathname])

  useEffect(() => {
    const scheduleRefresh = () => {
      if (scheduledRef.current) return
      scheduledRef.current = true
      // Next's own popstate handler restores the cached tree first; run after it so this
      // refresh replaces the stale segment instead of racing it.
      window.setTimeout(() => {
        scheduledRef.current = false
        router.refresh()
      }, 0)
    }

    const onPopState = () => {
      const current = readLocation()
      const previous = lastLocationRef.current
      lastLocationRef.current = current
      // A traversal that only moves the fragment leaves the rendered route untouched;
      // refreshing would rebuild a page the user is still looking at.
      if (previous && previous.path === current.path && previous.hash !== current.hash) return
      scheduleRefresh()
    }

    const onHashChange = () => {
      // Anchor clicks and hash navigation are not traversals; keeping the recorded
      // location current is what lets a later Back from one be recognized as
      // fragment-only.
      lastLocationRef.current = readLocation()
    }

    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) scheduleRefresh() // bfcache restore, e.g. back from another document
    }

    window.addEventListener('popstate', onPopState)
    window.addEventListener('hashchange', onHashChange)
    window.addEventListener('pageshow', onPageShow)
    return () => {
      window.removeEventListener('popstate', onPopState)
      window.removeEventListener('hashchange', onHashChange)
      window.removeEventListener('pageshow', onPageShow)
    }
  }, [router])

  return null
}
