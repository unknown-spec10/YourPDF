import { useAppStore, type DirtyWorkspace, type PendingNavigation } from '@/lib/store'

export type LinkHref =
  | string
  | {
      pathname?: string | null
      search?: string | null
      query?: string | Record<string, unknown> | null
      hash?: string | null
    }

const FALLBACK_ORIGIN = 'http://localhost'

/**
 * Normalizes a route pathname by stripping trailing slashes (except root `/`).
 */
export function normalizeRoutePath(path: string | null | undefined): string {
  if (!path || path === '/') return '/'
  return path.replace(/\/+$/, '') || '/'
}

/**
 * Converts a Next.js `Link` `href` (string or `UrlObject`) into a string href.
 * Returns `null` when the href is empty or cannot be represented.
 */
export function formatLinkHref(href: LinkHref): string | null {
  if (typeof href === 'string') {
    const trimmed = href.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (!href || typeof href !== 'object') return null

  const pathname = typeof href.pathname === 'string' ? href.pathname : ''
  let search = ''
  if (typeof href.search === 'string' && href.search.length > 0) {
    search = href.search.startsWith('?') ? href.search : `?${href.search}`
  } else if (typeof href.query === 'string' && href.query.length > 0) {
    search = href.query.startsWith('?') ? href.query : `?${href.query}`
  } else if (href.query && typeof href.query === 'object') {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(href.query)) {
      if (value === undefined || value === null) continue
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item !== undefined && item !== null) params.append(key, String(item))
        }
      } else {
        params.set(key, String(value))
      }
    }
    const serialized = params.toString()
    if (serialized) search = `?${serialized}`
  }

  let hash = ''
  if (typeof href.hash === 'string' && href.hash.length > 0) {
    hash = href.hash.startsWith('#') ? href.hash : `#${href.hash}`
  }

  const combined = `${pathname}${search}${hash}`
  return combined.length > 0 ? combined : null
}

/**
 * Returns true when navigating to `rawHref` should be intercepted by the global
 * dirty-workspace confirmation dialog.
 *
 * Never intercepts:
 * - Clean workspaces (`dirtyWorkspace === null`)
 * - External origins or non-HTTP(S) schemes (`mailto:`, `tel:`, `javascript:`, etc.)
 * - Same-page hash anchors (`#privacy`)
 * - Links targeting the same normalized route as the active dirty workspace
 */
export function shouldGuardNavigation(
  rawHref: string,
  dirtyWorkspace: DirtyWorkspace | null,
): boolean {
  if (!dirtyWorkspace) return false

  const trimmed = rawHref.trim()
  if (!trimmed || trimmed.startsWith('#')) return false

  // Protocol-relative URLs (e.g. `//example.com`) and explicit non-same-origin schemes are external.
  if (trimmed.startsWith('//')) return false

  const baseOrigin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : FALLBACK_ORIGIN

  let parsed: URL
  try {
    const baseHref =
      typeof window !== 'undefined' && window.location?.href
        ? window.location.href
        : `${FALLBACK_ORIGIN}/`
    parsed = new URL(trimmed, baseHref)
  } catch {
    return false
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false
  }
  if (parsed.origin !== baseOrigin) {
    return false
  }

  const targetRoute = normalizeRoutePath(parsed.pathname)
  const dirtyRoute = normalizeRoutePath(dirtyWorkspace.route)
  return targetRoute !== dirtyRoute
}

/**
 * Shared programmatic navigation guard helper (used by tool pickers such as `NavbarToolsMenu`).
 *
 * When a dirty workspace is active and `href` targets a different internal route, stores the
 * pending navigation in the global store (opening the confirmation dialog) and returns `false`.
 * Otherwise invokes `navigate(href)` immediately and returns `true`.
 */
export function navigateWithGuard(
  href: string,
  navigate: (href: string) => void,
  options?: Omit<PendingNavigation, 'href'>,
): boolean {
  const { dirtyWorkspace, setPendingNavigation } = useAppStore.getState()
  if (shouldGuardNavigation(href, dirtyWorkspace)) {
    setPendingNavigation({
      href,
      replace: options?.replace,
      scroll: options?.scroll,
    })
    return false
  }
  navigate(href)
  return true
}
