'use client'

import { useEffect, useState } from 'react'

/**
 * Subscribes to a CSS media query on the client.
 *
 * Returns `null` until the first client measurement resolves (SSR, first paint, and
 * environments without `window.matchMedia`, which resolve to `false` in the effect).
 * Callers that hide/show UI based on the result must treat `null` as "not yet known"
 * and render the safe default — never the mobile-only or desktop-only branch — so
 * nothing is invisible before the effect runs.
 */
export function useMediaQuery(query: string): boolean | null {
  const [matches, setMatches] = useState<boolean | null>(null)

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      setMatches(false)
      return
    }
    const mql = window.matchMedia(query)
    const update = () => setMatches(mql.matches)
    update()

    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', update)
      return () => mql.removeEventListener('change', update)
    }
    // Fallback for older Safari
    mql.addListener(update)
    return () => mql.removeListener(update)
  }, [query])

  return matches
}
