import { createRef } from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '@/lib/store'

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

  describe('global dirty navigation guard', () => {
    afterEach(() => {
      useAppStore.getState().clearDirtyWorkspace()
    })

    it('intercepts unmodified left-clicks targeting a different route while dirty', () => {
      useAppStore.getState().setDirtyWorkspace({
        route: '/sign',
        toolTitle: 'Sign PDF',
        reason: 'edits',
        undownloadedBatchCount: 0,
      })

      render(
        <AppLink href="/workflows" replace scroll={false}>
          Workflows
        </AppLink>,
      )

      const link = screen.getByRole('link', { name: 'Workflows' })
      const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
      const notPrevented = link.dispatchEvent(clickEvent)

      expect(notPrevented).toBe(false)
      expect(clickEvent.defaultPrevented).toBe(true)
      expect(useAppStore.getState().pendingNavigation).toEqual({
        href: '/workflows',
        replace: true,
        scroll: false,
      })
    })

    it('preserves browser default for modifier clicks, middle clicks, external links, same route, and hash anchors', () => {
      useAppStore.getState().setDirtyWorkspace({
        route: '/sign',
        toolTitle: 'Sign PDF',
        reason: 'edits',
        undownloadedBatchCount: 0,
      })

      render(
        <div>
          <AppLink href="/workflows">Workflows</AppLink>
          <AppLink href="/workflows" target="_blank">
            Workflows New Tab
          </AppLink>
          <AppLink href="https://example.com">External</AppLink>
          <AppLink href="#privacy">Hash Anchor</AppLink>
          <AppLink href="/sign/">Same Route</AppLink>
          <AppLink href="/sign#top">Same Route Hash</AppLink>
        </div>,
      )

      const workflows = screen.getByRole('link', { name: 'Workflows' })
      for (const init of [
        { metaKey: true },
        { ctrlKey: true },
        { shiftKey: true },
        { altKey: true },
        { button: 1 },
      ]) {
        const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...init })
        workflows.dispatchEvent(event)
        expect(event.defaultPrevented).toBe(false)
      }

      for (const name of [
        'Workflows New Tab',
        'External',
        'Hash Anchor',
        'Same Route',
        'Same Route Hash',
      ]) {
        const link = screen.getByRole('link', { name })
        const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })
        link.dispatchEvent(event)
        expect(event.defaultPrevented).toBe(false)
      }

      expect(useAppStore.getState().pendingNavigation).toBeNull()
    })
  })
})
