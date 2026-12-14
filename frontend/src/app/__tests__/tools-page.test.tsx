import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import ToolsPage from '../tools/page'

const navigationState = vi.hoisted(() => ({
  search: '',
  push: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: (href: string, options?: { scroll?: boolean }) => {
      navigationState.push(href, options)
      const [, qs = ''] = href.split('?')
      navigationState.search = qs
    },
  }),
  useSearchParams: () => new URLSearchParams(navigationState.search),
}))

describe('ToolsPage category query parameter', () => {
  beforeEach(() => {
    navigationState.search = ''
    navigationState.push.mockReset()
  })

  afterEach(() => {
    navigationState.search = ''
  })

  it('activates the Image tab when ?category=image is present', () => {
    navigationState.search = 'category=image'
    render(<ToolsPage />)

    expect(screen.getByRole('tab', { name: /^Image\b/i })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: /^All\b/i })).toHaveAttribute('aria-selected', 'false')
  })

  it('activates the Office tab when ?category=office is present', () => {
    navigationState.search = 'category=office'
    render(<ToolsPage />)

    expect(screen.getByRole('tab', { name: /^Office\b/i })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: /^All\b/i })).toHaveAttribute('aria-selected', 'false')
  })

  it('activates the PDF tab when ?category=pdf is present', () => {
    navigationState.search = 'category=pdf'
    render(<ToolsPage />)

    expect(screen.getByRole('tab', { name: /^PDF\b/i })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: /^All\b/i })).toHaveAttribute('aria-selected', 'false')
  })

  it('defaults to the All tab when category is missing, all, or invalid', () => {
    for (const search of ['', 'category=all', 'category=unknown']) {
      navigationState.search = search
      const { unmount } = render(<ToolsPage />)
      expect(screen.getByRole('tab', { name: /^All\b/i })).toHaveAttribute('aria-selected', 'true')
      unmount()
    }
  })

  it('syncs tab selection to the URL via router.push and reacts to query string changes', () => {
    const { rerender } = render(<ToolsPage />)

    const imageTab = screen.getByRole('tab', { name: /^Image\b/i })
    fireEvent.click(imageTab)
    expect(navigationState.push).toHaveBeenCalledWith('/tools?category=image', { scroll: false })

    rerender(<ToolsPage />)
    expect(screen.getByRole('tab', { name: /^Image\b/i })).toHaveAttribute('aria-selected', 'true')

    // Simulate footer link or browser Back restoring another category
    navigationState.search = 'category=office'
    rerender(<ToolsPage />)
    expect(screen.getByRole('tab', { name: /^Office\b/i })).toHaveAttribute('aria-selected', 'true')

    // Clicking All returns to clean /tools URL
    fireEvent.click(screen.getByRole('tab', { name: /^All\b/i }))
    expect(navigationState.push).toHaveBeenCalledWith('/tools', { scroll: false })
  })

  it('initializes and syncs the search input from the q query parameter', () => {
    navigationState.search = 'q=workflow'
    const { rerender } = render(<ToolsPage />)

    const searchInput = screen.getByRole('searchbox', { name: 'Search tools' })
    expect(searchInput).toHaveValue('workflow')
    expect(screen.getByRole('link', { name: /Custom Workflows/i })).toHaveAttribute('href', '/workflows')

    // React to URL query change (e.g. navigating from hero search or browser Back)
    navigationState.search = 'q=url'
    rerender(<ToolsPage />)
    expect(searchInput).toHaveValue('url')
    expect(screen.getByRole('link', { name: /HTML to PDF/i })).toHaveAttribute('href', '/html-to-pdf')

    // Clearing search removes the q query parameter from the URL
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(navigationState.push).toHaveBeenCalledWith('/tools', { scroll: false })
    rerender(<ToolsPage />)
    expect(searchInput).toHaveValue('')
  })
})

describe('ToolsPage category tabs reflow layout', () => {
  beforeEach(() => {
    navigationState.search = ''
    navigationState.push.mockReset()
  })

  it('renders the Tool categories tablist with flex-wrap and responsive tab padding', () => {
    render(<ToolsPage />)

    const tablist = screen.getByRole('tablist', { name: 'Tool categories' })
    expect(tablist).toHaveClass('flex-wrap', 'rounded-2xl', 'sm:rounded-full')

    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(4)
    for (const tab of tabs) {
      expect(tab).toHaveClass('flex-auto', 'min-w-0', 'px-2.5', 'sm:px-3.5')
      const icon = tab.querySelector('svg')
      if (icon) {
        expect(icon).toHaveClass('shrink-0')
      }
    }
  })

  it('preserves aria-selected state when switching category tabs', () => {
    const { rerender } = render(<ToolsPage />)

    const allTab = screen.getByRole('tab', { name: /^All\b/i })
    const officeTab = screen.getByRole('tab', { name: /^Office\b/i })

    expect(allTab).toHaveAttribute('aria-selected', 'true')
    expect(officeTab).toHaveAttribute('aria-selected', 'false')

    fireEvent.click(officeTab)
    rerender(<ToolsPage />)

    expect(officeTab).toHaveAttribute('aria-selected', 'true')
    expect(allTab).toHaveAttribute('aria-selected', 'false')
  })
})
