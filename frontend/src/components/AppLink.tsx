import type { ComponentProps } from 'react'
import Link from 'next/link'

export type AppLinkProps = ComponentProps<typeof Link>

/**
 * Shared internal link wrapper that disables eager Next.js viewport and hover
 * prefetching by default. Pass `prefetch={true}` only when a route explicitly
 * warrants speculative preloading.
 */
export function AppLink({ prefetch = false, ...props }: AppLinkProps) {
  return <Link prefetch={prefetch} {...props} />
}

export default AppLink
