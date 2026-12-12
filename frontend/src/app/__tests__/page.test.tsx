import { render, screen } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import Home from '../page'

test('renders brand landing heading', () => {
  render(<Home />)
  const heading = screen.getByRole('heading', { level: 1 })
  expect(heading).toBeInTheDocument()
  expect(heading).toHaveTextContent(/Your PDF tools/i)
})

test('renders initial SSR markup without inline opacity:0', () => {
  const html = renderToStaticMarkup(<Home />)
  expect(html).toContain('Your PDF tools.')
  expect(html).toContain('Get started')
  expect(html).toContain('Complete toolkit for every workflow')
  expect(html).not.toMatch(/style="[^"]*opacity\s*:\s*0(?:[;\s"]|$)/i)
})
