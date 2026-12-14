import type { ComponentProps } from 'react'
import Link from 'next/link'

export type AppLinkProps = ComponentProps<typeof Link>

/**
 * Shared internal link wrapper that disables eager Next.js viewport and hover
 * prefetching by default. Pass `prefetch={true}` only when a route explicitly
 * warrants speculative preloading.
 *
 * Rationale (owner decision, Dec 2026): with ~38 statically exported routes, the
 * default prefetch fanned out to ~84 idle requests per page view for negligible
 * perceived-speed gain on a same-origin static deployment. Blanket-off is the
 * policy; do not "optimize" individual links back on without measuring.
 */
export function AppLink({ prefetch = false, ...props }: AppLinkProps) {
  return <Link prefetch={prefetch} {...props} />
}

export default AppLink
