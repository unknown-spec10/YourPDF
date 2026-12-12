import { render, screen } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'
import ToolsPage from '../tools/page'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}))

vi.mock('next/link', () => ({
  default: ({
    href,
    prefetch,
    children,
    ...rest
  }: {
    href: string
    prefetch?: boolean
    children: React.ReactNode
    [key: string]: unknown
  }) => (
    <a href={href} data-prefetch={String(prefetch)} {...rest}>
      {children}
    </a>
  ),
}))

describe('ToolsPage', () => {
  test('disables eager prefetching on all tool card links', () => {
    render(<ToolsPage />)
    const links = screen.getAllByRole('link')
    expect(links.length).toBeGreaterThan(8)
    for (const link of links) {
      expect(link).toHaveAttribute('data-prefetch', 'false')
    }
  })
})
