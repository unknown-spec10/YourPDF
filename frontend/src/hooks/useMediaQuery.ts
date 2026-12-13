'use client'

import { useEffect, useState } from 'react'

/**
 * Subscribes to a CSS media query on the client.
 *
 * Defaults to `false` during SSR and when `window.matchMedia` is unavailable so
 * static exports hydrate cleanly without layout mismatches and desktop tests keep
 * their default behavior.
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(false)

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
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
