import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const navigationState = vi.hoisted(() => ({
  pathname: '/',
  push: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  usePathname: () => navigationState.pathname,
  useRouter: () => ({ push: navigationState.push }),
}))

import Navbar from '../Navbar'

describe('Navbar tool switcher', () => {
  beforeEach(() => {
    navigationState.pathname = '/'
    navigationState.push.mockReset()
    localStorage.clear()
  })

  it('renders a single unified Tools disclosure button without aria-haspopup or split link', () => {
    render(<Navbar />)

    expect(screen.queryByRole('link', { name: /^Tools$/i })).toBeNull()

    const toolsButton = screen.getByRole('button', { name: /^Tools$/i })
    expect(toolsButton).toHaveAttribute('aria-expanded', 'false')
    expect(toolsButton).not.toHaveAttribute('aria-haspopup')
    expect(toolsButton).not.toHaveAttribute('aria-controls')
  })

  it('lazy-loads the desktop Tools menu with live search, All tools, grouped suites, and excludes Custom Workflows', async () => {
    render(<Navbar />)

    const toolsButton = screen.getByRole('button', { name: /^Tools$/i })
    fireEvent.click(toolsButton)
    expect(toolsButton).toHaveAttribute('aria-expanded', 'true')
    expect(toolsButton).toHaveAttribute('aria-controls', 'desktop-tools-menu')

    const allToolsLink = await screen.findByRole('link', { name: /All tools/i })
    expect(allToolsLink).toHaveAttribute('href', '/tools')

    const mergeLink = screen.getByRole('link', { name: 'Merge PDF' })
    const cropLink = screen.getByRole('link', { name: 'Crop Image' })
    const pptLink = screen.getByRole('link', { name: 'PPT to PDF' })

    expect(mergeLink).toHaveAttribute('href', '/merge')
    expect(cropLink).toHaveAttribute('href', '/crop-image')
    expect(pptLink).toHaveAttribute('href', '/pptx-to-pdf')
    expect(screen.queryByRole('link', { name: /Custom Workflows/i })).toBeNull()

    fireEvent.click(cropLink)
    expect(toolsButton).toHaveAttribute('aria-expanded', 'false')
    expect(toolsButton).not.toHaveAttribute('aria-controls')
  })

  it('filters desktop Tools menu live across all three suites and navigates on Enter', async () => {
    render(<Navbar />)

    const toolsButton = screen.getByRole('button', { name: /^Tools$/i })
    fireEvent.click(toolsButton)

    const searchInput = await screen.findByRole('searchbox', { name: 'Search tools' })
    expect(document.activeElement).toBe(searchInput)

    fireEvent.change(searchInput, { target: { value: 'word' } })
    expect(screen.getByRole('status')).toHaveTextContent(/matching “word”/i)
    expect(screen.getByRole('link', { name: /PDF to Word/i })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Word to PDF/i })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Crop Image/i })).toBeNull()

    fireEvent.keyDown(searchInput, { key: 'Enter' })
    expect(navigationState.push).toHaveBeenCalledWith('/pdf-to-docx')
    expect(toolsButton).toHaveAttribute('aria-expanded', 'false')
  })

  it('closes the desktop Tools menu on Escape from search input or links and restores focus to the unified Tools button', async () => {
    render(<Navbar />)

    const toolsButton = screen.getByRole('button', { name: /^Tools$/i })
    fireEvent.click(toolsButton)
    expect(toolsButton).toHaveAttribute('aria-expanded', 'true')

    const searchInput = await screen.findByRole('searchbox', { name: 'Search tools' })
    fireEvent.change(searchInput, { target: { value: 'compress' } })
    fireEvent.keyDown(searchInput, { key: 'Escape' })
    expect(toolsButton).toHaveAttribute('aria-expanded', 'false')
    expect(document.activeElement).toBe(toolsButton)

    fireEvent.click(toolsButton)
    const cropLink = await screen.findByRole('link', { name: 'Crop Image' })
    cropLink.focus()
    expect(document.activeElement).toBe(cropLink)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(toolsButton).toHaveAttribute('aria-expanded', 'false')
    expect(document.activeElement).toBe(toolsButton)
  })

  it('closes the desktop Tools menu on outside click and on pathname change', async () => {
    const { rerender } = render(<Navbar />)

    const toolsButton = screen.getByRole('button', { name: /^Tools$/i })
    fireEvent.click(toolsButton)
    await screen.findByRole('link', { name: 'Merge PDF' })
    expect(toolsButton).toHaveAttribute('aria-expanded', 'true')

    fireEvent.mouseDown(document.body)
    expect(toolsButton).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(toolsButton)
    expect(toolsButton).toHaveAttribute('aria-expanded', 'true')

    navigationState.pathname = '/crop-image'
    rerender(<Navbar />)
    expect(toolsButton).toHaveAttribute('aria-expanded', 'false')
  })

  it('expands suite links inside the mobile navigation panel without duplicating Custom Workflows', async () => {
    render(<Navbar />)

    const mobileToggle = screen.getByRole('button', { name: /Toggle mobile menu/i })
    fireEvent.click(mobileToggle)

    const pdfSuiteToggle = await screen.findByRole('button', { name: /PDF tools/i })
    fireEvent.click(pdfSuiteToggle)
    expect(screen.queryByRole('link', { name: /Custom Workflows/i })).toBeNull()

    const imageSuiteToggle = screen.getByRole('button', { name: /Image tools/i })
    expect(imageSuiteToggle).toHaveAttribute('aria-expanded', 'false')
    expect(imageSuiteToggle).not.toHaveAttribute('aria-controls')

    fireEvent.click(imageSuiteToggle)
    expect(imageSuiteToggle).toHaveAttribute('aria-expanded', 'true')
    expect(imageSuiteToggle).toHaveAttribute('aria-controls', 'mobile-suite-image')
    expect(screen.getByRole('link', { name: 'Crop Image' })).toHaveAttribute('href', '/crop-image')
  })

  it('keeps the Workflows top-level link reachable and marks it active on /workflows', () => {
    navigationState.pathname = '/workflows'
    render(<Navbar />)

    const workflowsLink = screen.getByRole('link', { name: /^Workflows$/i })
    expect(workflowsLink).toHaveAttribute('href', '/workflows')
    expect(workflowsLink).toHaveAttribute('aria-current', 'page')

    const toolsButton = screen.getByRole('button', { name: /^Tools$/i })
    expect(toolsButton).toHaveClass('text-muted')
  })

  it('highlights Tools only on /tools and known tool routes, not on unknown 404 routes', () => {
    navigationState.pathname = '/does-not-exist-404'
    const { rerender } = render(<Navbar />)

    const toolsButton = screen.getByRole('button', { name: /^Tools$/i })
    expect(toolsButton).toHaveClass('text-muted')
    expect(toolsButton.parentElement?.querySelector('.bg-accent')).toBeNull()

    navigationState.pathname = '/tools'
    rerender(<Navbar />)
    expect(toolsButton).toHaveClass('text-foreground')
    expect(toolsButton.parentElement?.querySelector('.bg-accent')).not.toBeNull()

    navigationState.pathname = '/compress'
    rerender(<Navbar />)
    expect(toolsButton).toHaveClass('text-foreground')
    expect(toolsButton.parentElement?.querySelector('.bg-accent')).not.toBeNull()
  })

  it('marks the active tool link with aria-current="page" and active styling in suite lists and search results', async () => {
    navigationState.pathname = '/crop-image'
    render(<Navbar />)

    const toolsButton = screen.getByRole('button', { name: /^Tools$/i })
    fireEvent.click(toolsButton)

    const activeSuiteLink = await screen.findByRole('link', { name: 'Crop Image' })
    expect(activeSuiteLink).toHaveAttribute('aria-current', 'page')
    expect(activeSuiteLink).toHaveClass('bg-surface-2', 'font-semibold', 'text-foreground')

    const inactiveSuiteLink = screen.getByRole('link', { name: 'Merge PDF' })
    expect(inactiveSuiteLink).not.toHaveAttribute('aria-current')
    expect(inactiveSuiteLink).toHaveClass('text-muted')

    const searchInput = screen.getByRole('searchbox', { name: 'Search tools' })
    fireEvent.change(searchInput, { target: { value: 'image' } })

    const activeSearchLink = screen.getByRole('link', { name: /Crop Image\s*Image/i })
    expect(activeSearchLink).toHaveAttribute('aria-current', 'page')
    expect(activeSearchLink).toHaveClass('bg-surface-2', 'font-semibold', 'text-foreground')

    const inactiveSearchLink = screen.getByRole('link', { name: /Resize Image\s*Image/i })
    expect(inactiveSearchLink).not.toHaveAttribute('aria-current')
    expect(inactiveSearchLink).toHaveClass('text-muted')
  })
})
