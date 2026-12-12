import { render, screen, within } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import { HOMEPAGE_SUITES } from '@/lib/tools'
import Home from '../page'

test('renders brand landing heading', () => {
  render(<Home />)
  const heading = screen.getByRole('heading', { level: 1 })
  expect(heading).toBeInTheDocument()
  expect(heading).toHaveTextContent(/Your PDF tools/i)
})

test('renders catalog-driven suite cards with clickable tool links and suite deep links', () => {
  render(<Home />)

  for (const suite of HOMEPAGE_SUITES) {
    const suiteHeading = screen.getByRole('heading', { name: suite.title })
    expect(suiteHeading).toBeInTheDocument()
    // Two suites can share a tool count (Image and Office both have 6), so
    // scope the badge assertion to this suite's card.
    const suiteCard = suiteHeading.closest('article')!
    expect(within(suiteCard).getByText(`${suite.toolCount} tools`)).toBeInTheDocument()

    for (const tool of suite.featuredTools) {
      const toolLink = screen.getByRole('link', { name: tool.name })
      expect(toolLink).toHaveAttribute('href', tool.href)
    }

    const exploreLink = screen.getByRole('link', {
      name: `Explore all ${suite.toolCount} ${suite.shortLabel} tools`,
    })
    expect(exploreLink).toHaveAttribute('href', suite.href)
  }

  const workflowsLink = screen.getByRole('link', { name: /Open Workflows/i })
  expect(workflowsLink).toHaveAttribute('href', '/workflows')
})

test('renders initial SSR markup without inline opacity:0', () => {
  const html = renderToStaticMarkup(<Home />)
  expect(html).toContain('Your PDF tools.')
  expect(html).toContain('Get started')
  expect(html).toContain('Complete toolkit for every workflow')
  expect(html).not.toMatch(/style="[^"]*opacity\s*:\s*0(?:[;\s"]|$)/i)
})
