import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const pathnameState = vi.hoisted(() => ({ current: '/' }))

vi.mock('next/navigation', () => ({
  usePathname: () => pathnameState.current,
}))

import Navbar from '../Navbar'

describe('Navbar', () => {
  beforeEach(() => {
    pathnameState.current = '/'
    localStorage.clear()
  })

  it('opens the desktop Tools menu with All tools and grouped suites, and closes on tool click', () => {
    render(<Navbar />)

    const toolsButton = screen.getByRole('button', { name: /^Tools$/i })
    expect(toolsButton).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(toolsButton)
    expect(toolsButton).toHaveAttribute('aria-expanded', 'true')

    expect(screen.getByRole('link', { name: /All tools/i })).toHaveAttribute('href', '/tools')

    const mergeLink = screen.getByRole('link', { name: 'Merge PDF' })
    const cropLink = screen.getByRole('link', { name: 'Crop Image' })
    const pptLink = screen.getByRole('link', { name: 'PPT to PDF' })

    expect(mergeLink).toHaveAttribute('href', '/merge')
    expect(cropLink).toHaveAttribute('href', '/crop-image')
    expect(pptLink).toHaveAttribute('href', '/pptx-to-pdf')

    fireEvent.click(cropLink)
    expect(toolsButton).toHaveAttribute('aria-expanded', 'false')
  })

  it('closes the desktop Tools menu on Escape and restores focus to the trigger button', () => {
    render(<Navbar />)

    const toolsButton = screen.getByRole('button', { name: /^Tools$/i })
    fireEvent.click(toolsButton)
    expect(toolsButton).toHaveAttribute('aria-expanded', 'true')

    const cropLink = screen.getByRole('link', { name: 'Crop Image' })
    cropLink.focus()
    expect(document.activeElement).toBe(cropLink)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(toolsButton).toHaveAttribute('aria-expanded', 'false')
    expect(document.activeElement).toBe(toolsButton)
  })

  it('closes the desktop Tools menu on outside click and on pathname change', () => {
    const { rerender } = render(<Navbar />)

    const toolsButton = screen.getByRole('button', { name: /^Tools$/i })
    fireEvent.click(toolsButton)
    expect(toolsButton).toHaveAttribute('aria-expanded', 'true')

    fireEvent.mouseDown(document.body)
    expect(toolsButton).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(toolsButton)
    expect(toolsButton).toHaveAttribute('aria-expanded', 'true')

    pathnameState.current = '/crop-image'
    rerender(<Navbar />)
    expect(toolsButton).toHaveAttribute('aria-expanded', 'false')
  })

  it('expands suite links inside the mobile navigation panel', () => {
    render(<Navbar />)

    const mobileToggle = screen.getByRole('button', { name: /Toggle mobile menu/i })
    fireEvent.click(mobileToggle)

    const imageSuiteToggle = screen.getByRole('button', { name: /Image tools/i })
    expect(imageSuiteToggle).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(imageSuiteToggle)
    expect(imageSuiteToggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('link', { name: 'Crop Image' })).toHaveAttribute('href', '/crop-image')
  })
})
