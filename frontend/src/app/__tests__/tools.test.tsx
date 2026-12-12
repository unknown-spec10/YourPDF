import { fireEvent, render, screen } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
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
  test('renders initial SSR markup without inline opacity:0', () => {
    const html = renderToStaticMarkup(<ToolsPage />)
    expect(html).toContain('Merge PDF')
    expect(html).not.toMatch(/style="[^"]*opacity\s*:\s*0(?:[;\s"]|$)/i)
  })

  test('disables eager prefetching on all tool card links', () => {
    render(<ToolsPage />)
    const links = screen.getAllByRole('link')
    expect(links.length).toBeGreaterThan(8)
    for (const link of links) {
      expect(link).toHaveAttribute('data-prefetch', 'false')
    }
  })

  test('switches category tabs and filters tools via search', async () => {
    render(<ToolsPage />)

    const pdfTab = screen.getByRole('tab', { name: /PDF/i })
    const imageTab = screen.getByRole('tab', { name: /Image/i })
    const officeTab = screen.getByRole('tab', { name: /Office/i })

    expect(pdfTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Merge PDF')).toBeInTheDocument()

    fireEvent.click(imageTab)
    expect(imageTab).toHaveAttribute('aria-selected', 'true')

    fireEvent.click(officeTab)
    expect(officeTab).toHaveAttribute('aria-selected', 'true')

    fireEvent.click(pdfTab)
    const searchInput = screen.getByRole('searchbox', { name: /Search tools/i })
    fireEvent.change(searchInput, { target: { value: 'zzzz-no-match' } })
    expect(screen.getByText('No tools found')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Clear search/i }))
    expect(searchInput).toHaveValue('')
  })
})
