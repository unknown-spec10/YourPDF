import { createRef } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

const linkProps = vi.hoisted(() => ({
  current: null as Record<string, unknown> | null,
}))

vi.mock('next/link', () => ({
  default: ({
    href,
    prefetch,
    children,
    ref,
    ...rest
  }: {
    href: string
    prefetch?: boolean | 'auto' | null
    children?: React.ReactNode
    ref?: React.Ref<HTMLAnchorElement>
    [key: string]: unknown
  }) => {
    linkProps.current = { href, prefetch, ...rest }
    return (
      <a ref={ref} href={href} data-prefetch={String(prefetch)} {...rest}>
        {children}
      </a>
    )
  },
}))

import AppLink from '../AppLink'

describe('AppLink', () => {
  it('defaults prefetch to false when omitted', () => {
    render(<AppLink href="/tools">Tools</AppLink>)
    const link = screen.getByRole('link', { name: 'Tools' })
    expect(link).toHaveAttribute('href', '/tools')
    expect(link).toHaveAttribute('data-prefetch', 'false')
  })

  it('allows callers to explicitly override prefetch', () => {
    render(
      <AppLink href="/merge" prefetch={true}>
        Merge PDF
      </AppLink>,
    )
    const link = screen.getByRole('link', { name: 'Merge PDF' })
    expect(link).toHaveAttribute('data-prefetch', 'true')
  })

  it('forwards refs, accessibility attributes, and event handlers', () => {
    const linkRef = createRef<HTMLAnchorElement>()
    const onClick = vi.fn((event: React.MouseEvent<HTMLAnchorElement>) => event.preventDefault())

    render(
      <AppLink
        ref={linkRef}
        href="/workflows"
        aria-current="page"
        className="custom-link"
        onClick={onClick}
      >
        Workflows
      </AppLink>,
    )

    const link = screen.getByRole('link', { name: 'Workflows' })
    expect(linkRef.current).toBe(link)
    expect(link).toHaveAttribute('aria-current', 'page')
    expect(link).toHaveClass('custom-link')

    fireEvent.click(link)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('forwards Link-specific props (scroll, replace, target, rel, onNavigate, prefetch=null) unchanged', () => {
    const onNavigate = vi.fn()

    render(
      <AppLink
        href="/merge"
        prefetch={null}
        scroll={false}
        replace
        target="_blank"
        rel="noopener"
        onNavigate={onNavigate}
      >
        Merge
      </AppLink>,
    )

    expect(linkProps.current).toMatchObject({
      href: '/merge',
      prefetch: null,
      scroll: false,
      replace: true,
      target: '_blank',
      rel: 'noopener',
    })
    expect(linkProps.current?.onNavigate).toBe(onNavigate)
  })
})
