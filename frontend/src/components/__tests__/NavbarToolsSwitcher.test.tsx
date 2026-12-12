import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const pathnameState = vi.hoisted(() => ({ current: '/' }))

vi.mock('next/navigation', () => ({
  usePathname: () => pathnameState.current,
}))

import Navbar from '../Navbar'

describe('Navbar tool switcher', () => {
  beforeEach(() => {
    pathnameState.current = '/'
    localStorage.clear()
  })

  it('keeps /tools directly reachable via link alongside a disclosure toggle without aria-haspopup', () => {
    render(<Navbar />)

    const toolsLink = screen.getByRole('link', { name: /^Tools$/i })
    expect(toolsLink).toHaveAttribute('href', '/tools')

    const toolsToggle = screen.getByRole('button', { name: /Toggle tools menu/i })
    expect(toolsToggle).toHaveAttribute('aria-expanded', 'false')
    expect(toolsToggle).not.toHaveAttribute('aria-haspopup')
    expect(toolsToggle).not.toHaveAttribute('aria-controls')
  })

  it('lazy-loads the desktop Tools menu with All tools and grouped suites, and closes on tool click', async () => {
    render(<Navbar />)

    const toolsToggle = screen.getByRole('button', { name: /Toggle tools menu/i })
    fireEvent.click(toolsToggle)
    expect(toolsToggle).toHaveAttribute('aria-expanded', 'true')
    expect(toolsToggle).toHaveAttribute('aria-controls', 'desktop-tools-menu')

    const allToolsLink = await screen.findByRole('link', { name: /All tools/i })
    expect(allToolsLink).toHaveAttribute('href', '/tools')

    const mergeLink = screen.getByRole('link', { name: 'Merge PDF' })
    const cropLink = screen.getByRole('link', { name: 'Crop Image' })
    const pptLink = screen.getByRole('link', { name: 'PPT to PDF' })

    expect(mergeLink).toHaveAttribute('href', '/merge')
    expect(cropLink).toHaveAttribute('href', '/crop-image')
    expect(pptLink).toHaveAttribute('href', '/pptx-to-pdf')

    fireEvent.click(cropLink)
    expect(toolsToggle).toHaveAttribute('aria-expanded', 'false')
    expect(toolsToggle).not.toHaveAttribute('aria-controls')
  })

  it('closes the desktop Tools menu on Escape and restores focus to the trigger button', async () => {
    render(<Navbar />)

    const toolsToggle = screen.getByRole('button', { name: /Toggle tools menu/i })
    fireEvent.click(toolsToggle)
    expect(toolsToggle).toHaveAttribute('aria-expanded', 'true')

    const cropLink = await screen.findByRole('link', { name: 'Crop Image' })
    cropLink.focus()
    expect(document.activeElement).toBe(cropLink)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(toolsToggle).toHaveAttribute('aria-expanded', 'false')
    expect(document.activeElement).toBe(toolsToggle)
  })

  it('closes the desktop Tools menu on outside click and on pathname change', async () => {
    const { rerender } = render(<Navbar />)

    const toolsToggle = screen.getByRole('button', { name: /Toggle tools menu/i })
    fireEvent.click(toolsToggle)
    await screen.findByRole('link', { name: 'Merge PDF' })
    expect(toolsToggle).toHaveAttribute('aria-expanded', 'true')

    fireEvent.mouseDown(document.body)
    expect(toolsToggle).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(toolsToggle)
    expect(toolsToggle).toHaveAttribute('aria-expanded', 'true')

    pathnameState.current = '/crop-image'
    rerender(<Navbar />)
    expect(toolsToggle).toHaveAttribute('aria-expanded', 'false')
  })

  it('expands suite links inside the mobile navigation panel with non-dangling aria-controls', async () => {
    render(<Navbar />)

    const mobileToggle = screen.getByRole('button', { name: /Toggle mobile menu/i })
    fireEvent.click(mobileToggle)

    const imageSuiteToggle = await screen.findByRole('button', { name: /Image tools/i })
    expect(imageSuiteToggle).toHaveAttribute('aria-expanded', 'false')
    expect(imageSuiteToggle).not.toHaveAttribute('aria-controls')

    fireEvent.click(imageSuiteToggle)
    expect(imageSuiteToggle).toHaveAttribute('aria-expanded', 'true')
    expect(imageSuiteToggle).toHaveAttribute('aria-controls', 'mobile-suite-image')
    expect(screen.getByRole('link', { name: 'Crop Image' })).toHaveAttribute('href', '/crop-image')
  })

  it('keeps the Workflows top-level link reachable and marks it active on /workflows', () => {
    pathnameState.current = '/workflows'
    render(<Navbar />)

    const workflowsLink = screen.getByRole('link', { name: /^Workflows$/i })
    expect(workflowsLink).toHaveAttribute('href', '/workflows')
    expect(workflowsLink).toHaveAttribute('aria-current', 'page')

    const toolsLink = screen.getByRole('link', { name: /^Tools$/i })
    expect(toolsLink).not.toHaveAttribute('aria-current')
  })
})
