'use client'

import type { ComponentProps, MouseEvent } from 'react'
import Link from 'next/link'
import { useAppStore } from '@/lib/store'
import { formatLinkHref, shouldGuardNavigation } from '@/lib/navigationGuard'

type AppLinkProps = ComponentProps<typeof Link>

/**
 * Shared internal link wrapper that disables eager Next.js viewport and hover
 * prefetching by default, and intercepts unmodified left-clicks when an active
 * workspace has unsaved edits or undownloaded batch results.
 *
 * Pass `prefetch={true}` only when a route explicitly warrants speculative preloading.
 *
 * Rationale (owner decision, Dec 2026): with ~38 statically exported routes, the
 * default prefetch fanned out to ~84 idle requests per page view for negligible
 * perceived-speed gain on a same-origin static deployment. Blanket-off is the
 * policy; do not "optimize" individual links back on without measuring.
 */
export default function AppLink({
  prefetch = false,
  onClick,
  href,
  target,
  download,
  replace,
  scroll,
  ...props
}: AppLinkProps) {
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event)

    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      (target && target !== '_self') ||
      download !== undefined
    ) {
      return
    }

    const resolvedHref = formatLinkHref(href)
    if (!resolvedHref) return

    const { dirtyWorkspace, setPendingNavigation } = useAppStore.getState()
    if (!shouldGuardNavigation(resolvedHref, dirtyWorkspace)) return

    event.preventDefault()
    setPendingNavigation({
      href: resolvedHref,
      replace,
      scroll,
    })
  }

  return (
    <Link
      prefetch={prefetch}
      href={href}
      target={target}
      download={download}
      replace={replace}
      scroll={scroll}
      onClick={handleClick}
      {...props}
    />
  )
}
