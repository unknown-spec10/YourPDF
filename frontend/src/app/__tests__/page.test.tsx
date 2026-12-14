import { fireEvent, render, screen, within } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, test, vi } from 'vitest'
import { HOMEPAGE_QUICK_TOOLS, HOMEPAGE_SUITES, TOOL_COUNT } from '@/lib/tools'
import Home from '../page'

const mockPush = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}))

beforeEach(() => {
  mockPush.mockReset()
})

test('renders inclusive brand landing heading and six quick-task chips', () => {
  render(<Home />)
  const heading = screen.getByRole('heading', { level: 1 })
  expect(heading).toBeInTheDocument()
  expect(heading).toHaveTextContent(/Your PDF, Image & Office tools\./i)
  expect(heading).toHaveTextContent(/Private by default\./i)

  const quickNav = screen.getByRole('navigation', { name: 'Quick tasks' })
  const quickLinks = within(quickNav).getAllByRole('link')
  expect(quickLinks).toHaveLength(6)
  for (const tool of HOMEPAGE_QUICK_TOOLS) {
    const chip = within(quickNav).getByRole('link', { name: tool.name })
    expect(chip).toHaveAttribute('href', tool.href)
  }
})

test('filters tools in the hero search bar and navigates on Enter', () => {
  render(<Home />)
  const searchInput = screen.getByRole('searchbox', { name: `Search all ${TOOL_COUNT} tools` })

  fireEvent.change(searchInput, { target: { value: 'compress' } })
  const results = within(document.getElementById('hero-search-results')!)
  expect(results.getByRole('link', { name: /Compress PDF/i })).toHaveAttribute('href', '/compress')
  expect(results.getByRole('link', { name: /Compress Image/i })).toHaveAttribute(
    'href',
    '/compress-image',
  )

  fireEvent.keyDown(searchInput, { key: 'Enter' })
  expect(mockPush).toHaveBeenCalledWith('/compress')

  fireEvent.change(searchInput, { target: { value: 'word' } })
  expect(
    within(document.getElementById('hero-search-results')!).getByRole('link', {
      name: /Word to PDF/i,
    }),
  ).toHaveAttribute('href', '/docx-to-pdf')
})

test('toggles hero button between Browse all and Search and preserves typed query on submit', () => {
  render(<Home />)
  const searchInput = screen.getByRole('searchbox', { name: `Search all ${TOOL_COUNT} tools` })

  const browseButton = screen.getByRole('button', { name: 'Browse all' })
  fireEvent.click(browseButton)
  expect(mockPush).toHaveBeenCalledWith('/tools')

  mockPush.mockReset()
  fireEvent.change(searchInput, { target: { value: 'url' } })
  expect(
    within(document.getElementById('hero-search-results')!).getByRole('link', {
      name: /HTML to PDF/i,
    }),
  ).toHaveAttribute('href', '/html-to-pdf')

  const searchButton = screen.getByRole('button', { name: 'Search' })
  fireEvent.click(searchButton)
  expect(mockPush).toHaveBeenCalledWith('/tools?q=url')

  mockPush.mockReset()
  fireEvent.change(searchInput, { target: { value: 'workflow' } })
  expect(
    within(document.getElementById('hero-search-results')!).getByRole('link', {
      name: /Custom Workflows/i,
    }),
  ).toHaveAttribute('href', '/workflows')

  fireEvent.click(screen.getByRole('button', { name: 'Search' }))
  expect(mockPush).toHaveBeenCalledWith('/tools?q=workflow')
})

test('renders catalog-driven suite cards with clickable tool links and suite deep links', () => {
  render(<Home />)

  for (const suite of HOMEPAGE_SUITES) {
    const suiteHeading = screen.getByRole('heading', { name: suite.title })
    expect(suiteHeading).toBeInTheDocument()
    // Two suites can share a tool count (Image and Office both have 6), and
    // featured tools can also appear in the hero quick-task chips, so scope
    // assertions to this suite's card.
    const suiteCard = suiteHeading.closest('article')!
    expect(within(suiteCard).getByText(`${suite.toolCount} tools`)).toBeInTheDocument()

    for (const tool of suite.featuredTools) {
      const toolLink = within(suiteCard).getByRole('link', { name: tool.name })
      expect(toolLink).toHaveAttribute('href', tool.href)
    }

    const exploreLink = within(suiteCard).getByRole('link', {
      name: `Explore all ${suite.toolCount} ${suite.shortLabel} tools`,
    })
    expect(exploreLink).toHaveAttribute('href', suite.href)
  }

  const workflowsLink = screen.getByRole('link', { name: /Open Workflows/i })
  expect(workflowsLink).toHaveAttribute('href', '/workflows')
})

test('renders initial SSR markup without inline opacity:0', () => {
  const html = renderToStaticMarkup(<Home />)
  expect(html).toContain('Your PDF, Image &amp; Office tools.')
  expect(html).toContain('Browse all')
  expect(html).toContain('Complete toolkit for every workflow')
  expect(html).not.toMatch(/style="[^"]*opacity\s*:\s*0(?:[;\s"]|$)/i)
})
