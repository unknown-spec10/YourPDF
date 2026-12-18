import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IMAGE_TOOLS, OFFICE_TOOLS, PDF_TOOLS, TOOL_COUNT, groupToolsByTone } from '@/lib/tools'

const navigationState = vi.hoisted(() => ({
  pathname: '/',
  push: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  usePathname: () => navigationState.pathname,
  useRouter: () => ({ push: navigationState.push }),
}))

import Navbar from '../Navbar'
import { useAppStore } from '@/lib/store'

describe('Navbar tool switcher', () => {
  beforeEach(() => {
    navigationState.pathname = '/'
    navigationState.push.mockReset()
    localStorage.clear()
    useAppStore.getState().clearDirtyWorkspace()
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

  it('finds Custom Workflows and HTML to PDF in desktop menu search and anchors menu to the header', async () => {
    render(<Navbar />)

    const toolsButton = screen.getByRole('button', { name: /^Tools$/i })
    fireEvent.click(toolsButton)

    const menu = document.getElementById('desktop-tools-menu')
    expect(menu).not.toBeNull()
    expect(menu?.parentElement?.tagName).toBe('HEADER')
    expect(menu).toHaveClass('w-[min(46rem,calc(100vw-2rem))]')

    const searchInput = await screen.findByRole('searchbox', { name: 'Search tools' })
    fireEvent.change(searchInput, { target: { value: 'workflow' } })
    expect(screen.getByRole('link', { name: /Custom Workflows/i })).toHaveAttribute('href', '/workflows')

    fireEvent.change(searchInput, { target: { value: 'url' } })
    expect(screen.getByRole('link', { name: /HTML to PDF/i })).toHaveAttribute('href', '/html-to-pdf')
  })

  it('filters all searchable tools live inside the mobile drawer and resets when cleared or closed', async () => {
    render(<Navbar />)

    const mobileToggle = screen.getByRole('button', { name: /Toggle mobile menu/i })
    fireEvent.click(mobileToggle)

    const searchInput = await screen.findByRole('searchbox', { name: 'Search tools' })
    fireEvent.change(searchInput, { target: { value: 'pipeline' } })

    expect(screen.getByRole('status')).toHaveTextContent(/matching “pipeline”/i)
    const workflowsResult = screen.getByRole('link', { name: /Custom Workflows/i })
    expect(workflowsResult).toHaveAttribute('href', '/workflows')
    expect(workflowsResult).toHaveTextContent('Workflow')
    expect(screen.queryByRole('button', { name: /PDF tools/i })).toBeNull()

    fireEvent.change(searchInput, { target: { value: 'website' } })
    expect(screen.getByRole('link', { name: /HTML to PDF/i })).toHaveAttribute('href', '/html-to-pdf')

    // Clearing restores the collapsible suite accordions
    fireEvent.click(screen.getByRole('button', { name: 'Clear mobile tools search' }))
    expect(searchInput).toHaveValue('')
    expect(screen.getByRole('button', { name: /PDF tools/i })).toBeInTheDocument()

    // Typing again and closing the drawer resets the search when reopened
    fireEvent.change(searchInput, { target: { value: 'workflow' } })
    expect(screen.getByRole('link', { name: /Custom Workflows/i })).toBeInTheDocument()

    fireEvent.click(mobileToggle)
    expect(mobileToggle).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(mobileToggle)
    expect(screen.getByRole('searchbox', { name: 'Search tools' })).toHaveValue('')
    expect(screen.getByRole('button', { name: /PDF tools/i })).toBeInTheDocument()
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

  it('bounds desktop Tools menu to the viewport as a flex column and groups PDF tools by task', async () => {
    render(<Navbar />)

    fireEvent.click(screen.getByRole('button', { name: /^Tools$/i }))

    const menu = document.getElementById('desktop-tools-menu')
    expect(menu).not.toBeNull()
    expect(menu).toHaveClass('max-h-[calc(100dvh-5.5rem)]', 'overflow-hidden', 'md:flex', 'md:flex-col')

    const searchInput = await screen.findByRole('searchbox', { name: 'Search tools' })
    expect(searchInput).toHaveAttribute('placeholder', `Search ${TOOL_COUNT} tools...`)
    expect(screen.getByRole('link', { name: new RegExp(`All tools\\s*${TOOL_COUNT}`, 'i') })).toBeInTheDocument()

    // PDF tools grouped under Organize, Optimize, Convert, and Security subheaders
    const scopedMenu = within(menu!)
    expect(scopedMenu.getByText('Organize')).toBeInTheDocument()
    expect(scopedMenu.getByText('Optimize')).toBeInTheDocument()
    expect(scopedMenu.getByText('Convert')).toBeInTheDocument()
    expect(scopedMenu.getByText('Security')).toBeInTheDocument()
    expect(scopedMenu.getByText('Image')).toBeInTheDocument()
    expect(scopedMenu.getByText('Office')).toBeInTheDocument()
    expect(scopedMenu.getByRole('link', { name: 'Merge PPT' })).toHaveAttribute('href', '/merge-pptx')
  })

  it('supports ArrowDown, ArrowUp, hover, and Enter navigation in desktop and mobile search and badges Custom Workflows as Workflow', async () => {
    render(<Navbar />)

    // Desktop search
    const toolsButton = screen.getByRole('button', { name: /^Tools$/i })
    fireEvent.click(toolsButton)

    const desktopInput = await screen.findByRole('searchbox', { name: 'Search tools' })
    fireEvent.change(desktopInput, { target: { value: 'workflow' } })
    const desktopWorkflowLink = screen.getByRole('link', { name: /Custom Workflows/i })
    expect(desktopWorkflowLink).toHaveTextContent('Workflow')

    fireEvent.change(desktopInput, { target: { value: 'word' } })
    const desktopResults = within(document.getElementById('desktop-tools-menu')!)
      .getAllByRole('link')
      .filter((link) => link.getAttribute('href') !== '/tools')
    expect(desktopResults.length).toBeGreaterThanOrEqual(2)
    expect(desktopResults[0]).toHaveAttribute('data-active', 'true')

    fireEvent.keyDown(desktopInput, { key: 'ArrowDown' })
    expect(desktopResults[1]).toHaveAttribute('data-active', 'true')

    fireEvent.keyDown(desktopInput, { key: 'Enter' })
    expect(navigationState.push).toHaveBeenCalledWith(desktopResults[1].getAttribute('href'))
    expect(toolsButton).toHaveAttribute('aria-expanded', 'false')

    // Mobile search
    navigationState.push.mockReset()
    const mobileToggle = screen.getByRole('button', { name: /Toggle mobile menu/i })
    fireEvent.click(mobileToggle)

    const mobileInput = await screen.findByRole('searchbox', { name: 'Search tools' })
    expect(mobileInput).toHaveAttribute('placeholder', `Search ${TOOL_COUNT} tools...`)
    fireEvent.change(mobileInput, { target: { value: 'word' } })

    const mobilePanel = document.getElementById('mobile-nav-panel')!
    const mobileResults = within(mobilePanel)
      .getAllByRole('link')
      .filter((link) => {
        const href = link.getAttribute('href')
        return href !== '/tools' && href !== '/workflows' && href !== '/how-it-works' && !href?.startsWith('https://')
      })
    expect(mobileResults.length).toBeGreaterThanOrEqual(2)
    expect(mobileResults[0]).toHaveAttribute('data-active', 'true')

    fireEvent.keyDown(mobileInput, { key: 'ArrowDown' })
    expect(mobileResults[1]).toHaveAttribute('data-active', 'true')

    fireEvent.keyDown(mobileInput, { key: 'ArrowUp' })
    expect(mobileResults[0]).toHaveAttribute('data-active', 'true')

    fireEvent.mouseEnter(mobileResults[1])
    expect(mobileResults[1]).toHaveAttribute('data-active', 'true')

    fireEvent.keyDown(mobileInput, { key: 'Enter' })
    expect(navigationState.push).toHaveBeenCalledWith(mobileResults[1].getAttribute('href'))
    expect(mobileToggle).toHaveAttribute('aria-expanded', 'false')
  })

  it('renders every catalog tool exactly once in the desktop browse view', async () => {
    render(<Navbar />)

    fireEvent.click(screen.getByRole('button', { name: /^Tools$/i }))
    await screen.findByRole('searchbox', { name: 'Search tools' })

    const links = within(document.getElementById('desktop-tools-menu')!)
      .getAllByRole('link')
      .map((link) => link.getAttribute('href'))
      .filter((href): href is string => Boolean(href) && href !== '/tools')
    const expected = new Set(
      [...PDF_TOOLS, ...IMAGE_TOOLS, ...OFFICE_TOOLS].map((tool) => tool.href),
    )

    expect(new Set(links)).toEqual(expected)
    expect(links).toHaveLength(expected.size)
  })

  it('shows the bottom scroll fade cue when desktop menu overflows and hides it at the bottom', async () => {
    render(<Navbar />)

    fireEvent.click(screen.getByRole('button', { name: /^Tools$/i }))
    const scrollContainer = await screen.findByTestId('desktop-tools-scroll-container')

    Object.defineProperty(scrollContainer, 'scrollHeight', { configurable: true, value: 800 })
    Object.defineProperty(scrollContainer, 'clientHeight', { configurable: true, value: 450 })
    Object.defineProperty(scrollContainer, 'scrollTop', { configurable: true, writable: true, value: 0 })

    fireEvent.scroll(scrollContainer)
    expect(screen.getByTestId('desktop-tools-scroll-fade')).toBeInTheDocument()

    scrollContainer.scrollTop = 350
    fireEvent.scroll(scrollContainer)
    expect(screen.queryByTestId('desktop-tools-scroll-fade')).toBeNull()
  })

  it('intercepts desktop Tools search Enter navigation when a workspace is dirty and closes the menu', async () => {
    navigationState.pathname = '/sign'
    useAppStore.getState().setDirtyWorkspace({
      route: '/sign',
      toolTitle: 'Sign PDF',
      reason: 'edits',
      undownloadedBatchCount: 0,
    })

    render(<Navbar />)

    const toolsButton = screen.getByRole('button', { name: /^Tools$/i })
    fireEvent.click(toolsButton)

    const searchInput = await screen.findByRole('searchbox', { name: 'Search tools' })
    fireEvent.change(searchInput, { target: { value: 'word' } })
    fireEvent.keyDown(searchInput, { key: 'Enter' })

    expect(navigationState.push).not.toHaveBeenCalled()
    expect(useAppStore.getState().pendingNavigation).toEqual({
      href: '/pdf-to-docx',
      replace: undefined,
      scroll: undefined,
    })
    expect(toolsButton).toHaveAttribute('aria-expanded', 'false')
  })

  it('intercepts mobile Tools search Enter navigation when a workspace is dirty and closes the drawer', async () => {
    navigationState.pathname = '/compress'
    useAppStore.getState().setDirtyWorkspace({
      route: '/compress',
      toolTitle: 'Compress PDF',
      reason: 'batch-results',
      undownloadedBatchCount: 2,
    })

    render(<Navbar />)

    const mobileToggle = screen.getByRole('button', { name: 'Toggle mobile menu' })
    fireEvent.click(mobileToggle)

    const mobileInput = await screen.findByRole('searchbox', { name: 'Search tools' })
    fireEvent.change(mobileInput, { target: { value: 'merge' } })
    fireEvent.keyDown(mobileInput, { key: 'Enter' })

    expect(navigationState.push).not.toHaveBeenCalled()
    expect(useAppStore.getState().pendingNavigation?.href).toBe('/merge')
    expect(mobileToggle).toHaveAttribute('aria-expanded', 'false')
  })

  it('groups expanded mobile PDF tools into tone sections with counts and tone-tinted icons while keeping Image and Office flat', async () => {
    navigationState.pathname = '/compress'
    render(<Navbar />)

    const mobileToggle = screen.getByRole('button', { name: /Toggle mobile menu/i })
    fireEvent.click(mobileToggle)

    const pdfSuiteToggle = await screen.findByRole('button', { name: /PDF tools/i })
    expect(pdfSuiteToggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(pdfSuiteToggle)
    expect(pdfSuiteToggle).toHaveAttribute('aria-expanded', 'true')
    expect(pdfSuiteToggle).toHaveAttribute('aria-controls', 'mobile-suite-pdf')

    const pdfPanel = document.getElementById('mobile-suite-pdf')!
    expect(pdfPanel).not.toBeNull()
    const scopedPdf = within(pdfPanel)

    for (const section of groupToolsByTone(PDF_TOOLS)) {
      const labelEl = scopedPdf.getByText(section.label)
      expect(labelEl).toHaveClass('uppercase')
      expect(labelEl.parentElement).toHaveTextContent(String(section.tools.length))
    }

    const pdfLinks = scopedPdf.getAllByRole('link')
    expect(pdfLinks).toHaveLength(PDF_TOOLS.length)
    expect(scopedPdf.queryByRole('link', { name: /Custom Workflows/i })).toBeNull()

    const compressLink = scopedPdf.getByRole('link', { name: 'Compress PDF' })
    expect(compressLink).toHaveAttribute('aria-current', 'page')
    expect(compressLink.querySelector('.tone-optimize')).not.toBeNull()
    expect(scopedPdf.getByRole('link', { name: 'Merge PDF' }).querySelector('.tone-organize')).not.toBeNull()
    expect(scopedPdf.getByRole('link', { name: 'PDF to Word' }).querySelector('.tone-convert')).not.toBeNull()
    expect(scopedPdf.getByRole('link', { name: 'Protect PDF' }).querySelector('.tone-security')).not.toBeNull()

    // Image tools stay a flat list with no tone subheaders
    const imageSuiteToggle = screen.getByRole('button', { name: /Image tools/i })
    fireEvent.click(imageSuiteToggle)
    const imagePanel = document.getElementById('mobile-suite-image')!
    expect(imagePanel.tagName).toBe('UL')
    expect(within(imagePanel).getAllByRole('link')).toHaveLength(IMAGE_TOOLS.length)
    for (const label of ['Organize', 'Optimize', 'Convert', 'Security']) {
      expect(within(imagePanel).queryByText(label)).toBeNull()
    }

    // Office tools stay a flat list with no tone subheaders
    const officeSuiteToggle = screen.getByRole('button', { name: /Office tools/i })
    fireEvent.click(officeSuiteToggle)
    const officePanel = document.getElementById('mobile-suite-office')!
    expect(officePanel.tagName).toBe('UL')
    expect(within(officePanel).getAllByRole('link')).toHaveLength(OFFICE_TOOLS.length)
    for (const label of ['Organize', 'Optimize', 'Convert', 'Security']) {
      expect(within(officePanel).queryByText(label)).toBeNull()
    }
  })
})
