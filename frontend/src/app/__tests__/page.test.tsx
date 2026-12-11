import { render, screen } from '@testing-library/react'
import { expect, test } from 'vitest'
import Home from '../page'

test('renders brand landing heading', () => {
  render(<Home />)
  const heading = screen.getByRole('heading', { level: 1 })
  expect(heading).toBeInTheDocument()
  expect(heading).toHaveTextContent(/Your PDF tools/i)
})

test('renders clickable PDF, Image, and Office tool and suite links', () => {
  render(<Home />)

  expect(screen.getByRole('link', { name: 'Merge PDF' })).toHaveAttribute('href', '/merge')
  expect(screen.getByRole('link', { name: 'Split PDF' })).toHaveAttribute('href', '/split')
  expect(screen.getByRole('link', { name: 'Compress Image' })).toHaveAttribute('href', '/compress-image')
  expect(screen.getByRole('link', { name: 'Crop Image' })).toHaveAttribute('href', '/crop-image')
  expect(screen.getByRole('link', { name: 'Merge Word' })).toHaveAttribute('href', '/merge-docx')
  expect(screen.getByRole('link', { name: 'PPT to PDF' })).toHaveAttribute('href', '/pptx-to-pdf')

  expect(screen.getByRole('link', { name: /All \d+ PDF tools/i })).toHaveAttribute(
    'href',
    '/tools?category=pdf'
  )
  expect(screen.getByRole('link', { name: /All \d+ Image tools/i })).toHaveAttribute(
    'href',
    '/tools?category=image'
  )
  expect(screen.getByRole('link', { name: /All \d+ Office tools/i })).toHaveAttribute(
    'href',
    '/tools?category=office'
  )
})

