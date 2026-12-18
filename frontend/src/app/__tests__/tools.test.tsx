import { fireEvent, render, screen, within } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, test, vi } from 'vitest'

import ToolsPage from '@/app/tools/page'
import { IMAGE_TOOLS, OFFICE_TOOLS, PDF_TOOLS, TOOL_COUNT, TOOLS } from '@/lib/tools'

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
  beforeEach(() => {
    navigationState.search = ''
    navigationState.push.mockReset()
  })

  it('renders All ahead of PDF, Image, and Office tabs with inline counts and All selected by default', () => {
    render(<ToolsPage />)

    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual([
      `All ${TOOL_COUNT}`,
      `PDF ${PDF_TOOLS.length}`,
      `Image ${IMAGE_TOOLS.length}`,
      `Office ${OFFICE_TOOLS.length}`,
    ])
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByPlaceholderText(`Search all ${TOOL_COUNT} tools...`)).toBeInTheDocument()

    const status = screen.getByRole('status')
    expect(status).not.toHaveClass('sr-only')
    expect(status).toHaveTextContent(`Showing ${TOOL_COUNT} tools across all suites`)
  })

  it('groups all 32 standalone tools under Organize, Optimize, Convert, and Security headings without Custom Workflows', () => {
    render(<ToolsPage />)

    const organizeCount = TOOLS.filter((t) => t.tone === 'organize').length
    const optimizeCount = TOOLS.filter((t) => t.tone === 'optimize').length
    const convertCount = TOOLS.filter((t) => t.tone === 'convert').length
    const securityCount = TOOLS.filter((t) => t.tone === 'security').length

    const organizeSection = screen.getByRole('heading', { name: 'Organize', level: 2 }).closest('section')!
    const optimizeSection = screen.getByRole('heading', { name: 'Optimize', level: 2 }).closest('section')!
    const convertSection = screen.getByRole('heading', { name: 'Convert', level: 2 }).closest('section')!
    const securitySection = screen.getByRole('heading', { name: 'Security', level: 2 }).closest('section')!

    expect(within(organizeSection).getByText(String(organizeCount))).toBeInTheDocument()
    expect(within(organizeSection).getAllByRole('link')).toHaveLength(organizeCount)
    expect(within(organizeSection).getByRole('link', { name: /Compare PDF/i })).toBeInTheDocument()

    expect(within(optimizeSection).getByText(String(optimizeCount))).toBeInTheDocument()
    expect(within(optimizeSection).getAllByRole('link')).toHaveLength(optimizeCount)
    expect(within(optimizeSection).getByRole('link', { name: /Compress PDF/i })).toBeInTheDocument()

    expect(within(convertSection).getByText(String(convertCount))).toBeInTheDocument()
    expect(within(convertSection).getAllByRole('link')).toHaveLength(convertCount)

    expect(within(securitySection).getByText(String(securityCount))).toBeInTheDocument()
    expect(within(securitySection).getAllByRole('link')).toHaveLength(securityCount)

    expect(screen.getAllByRole('link')).toHaveLength(TOOL_COUNT)
    expect(screen.queryByRole('link', { name: /Custom Workflows/i })).not.toBeInTheDocument()

    // Suite badges appear on cards in the All tab
    const pptCard = screen.getByRole('link', { name: /PPT to PDF/i })
    expect(within(pptCard).getByText('Office')).toBeInTheDocument()
    const resizeCard = screen.getByRole('link', { name: /Resize Image/i })
    expect(within(resizeCard).getByText('Image')).toBeInTheDocument()
  })

  it('renders flat grids for Image and Office, keeping Related PDF exports below Office', () => {
    const { rerender } = render(<ToolsPage />)

    fireEvent.click(screen.getByRole('tab', { name: /^Image\b/i }))
    rerender(<ToolsPage />)
    expect(screen.getAllByRole('link')).toHaveLength(IMAGE_TOOLS.length)
    expect(screen.queryByRole('heading', { name: 'Organize', level: 2 })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Optimize', level: 2 })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Convert', level: 2 })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Security', level: 2 })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Image Metadata/i })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: /^Office\b/i }))
    rerender(<ToolsPage />)
    expect(screen.queryByRole('heading', { name: 'Organize', level: 2 })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Convert', level: 2 })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Excel to PDF/i })).toBeInTheDocument()
    const relatedSection = screen
      .getByRole('heading', { name: 'Related PDF exports', level: 2 })
      .closest('section')!
    expect(within(relatedSection).getByRole('link', { name: /PDF to Word/i })).toBeInTheDocument()
    expect(within(relatedSection).getByRole('link', { name: /PDF to Excel/i })).toBeInTheDocument()
    expect(within(relatedSection).getByRole('link', { name: /PDF to PPT/i })).toBeInTheDocument()
    expect(screen.getAllByRole('link')).toHaveLength(OFFICE_TOOLS.length + 3)
  })

  it('shows a visible heading and drag-and-drop tip and highlights cards on file drag-over', () => {
    render(<ToolsPage />)

    const heading = screen.getByRole('heading', { name: 'Tools', level: 1 })
    expect(heading).not.toHaveClass('sr-only')
    expect(screen.getByText(/Drop one or more files onto any tool card/i)).toBeInTheDocument()

    const compressCard = screen.getByRole('link', { name: /Compress PDF/i })
    expect(compressCard).not.toHaveClass('ring-2')

    fireEvent.dragOver(compressCard, { dataTransfer: { types: ['Files'] } })
    expect(compressCard).toHaveClass('ring-2')

    fireEvent.dragLeave(compressCard)
    expect(compressCard).not.toHaveClass('ring-2')
  })

  test('renders initial SSR markup without inline opacity:0', () => {
    const html = renderToStaticMarkup(<ToolsPage />)
    expect(html).toContain('Merge PDF')
    expect(html).not.toMatch(/style="[^"]*opacity\s*:\s*0(?:[;\s"]|$)/i)
  })

  it('disables eager prefetching on all tool card links', () => {
    render(<ToolsPage />)
    const links = screen.getAllByRole('link')
    expect(links.length).toBeGreaterThan(8)
    for (const link of links) {
      expect(link).toHaveAttribute('data-prefetch', 'false')
    }
  })

  it('switches the highlighted tab to All during global search and restores the suite tab on clear', () => {
    navigationState.search = 'category=image'
    render(<ToolsPage />)

    expect(screen.getByRole('tab', { name: /^Image\b/i })).toHaveAttribute('aria-selected', 'true')

    const searchInput = screen.getByRole('searchbox', { name: 'Search tools' })
    for (const [query, expectedTool, expectedSuite] of [
      ['ppt', 'PPT to PDF', 'Office'],
      ['resize', 'Resize Image', 'Image'],
      ['crop', 'Crop Image', 'Image'],
      ['merge word', 'Merge Word', 'Office'],
      ['docx', 'Word to PDF', 'Office'],
      ['pptx', 'PPT to PDF', 'Office'],
    ] as const) {
      fireEvent.change(searchInput, { target: { value: query } })

      // Highlighted tab aligns with global search scope
      expect(screen.getByRole('tab', { name: /^All\b/i })).toHaveAttribute('aria-selected', 'true')
      expect(screen.getByRole('tab', { name: /^Image\b/i })).toHaveAttribute('aria-selected', 'false')

      expect(screen.queryByText('No tools found')).not.toBeInTheDocument()
      const card = screen.getByRole('link', { name: new RegExp(expectedTool, 'i') })
      expect(card).toBeInTheDocument()
      expect(within(card).getByText(expectedSuite)).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent(/across all suites/i)
    }

    const clearBtn = screen.getByRole('button', { name: 'Clear search' })
    fireEvent.click(clearBtn)

    expect(searchInput).toHaveValue('')
    expect(screen.getByRole('tab', { name: /^Image\b/i })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('link', { name: /Resize Image/i })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /PPT to PDF/i })).not.toBeInTheDocument()
  })

  it('clears the search query when a user selects a specific suite tab', () => {
    const { rerender } = render(<ToolsPage />)

    const searchInput = screen.getByRole('searchbox', { name: 'Search tools' })
    fireEvent.change(searchInput, { target: { value: 'ppt' } })
    expect(searchInput).toHaveValue('ppt')

    fireEvent.click(screen.getByRole('tab', { name: /^Image\b/i }))
    rerender(<ToolsPage />)

    expect(searchInput).toHaveValue('')
    expect(screen.getByRole('tab', { name: /^Image\b/i })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('status')).toHaveTextContent(
      `Showing ${IMAGE_TOOLS.length} image tools`,
    )
  })

  test('switches category tabs and filters tools via search', () => {
    const { rerender } = render(<ToolsPage />)

    const allTab = screen.getByRole('tab', { name: /^All\b/i })
    const pdfTab = screen.getByRole('tab', { name: /^PDF\b/i })
    const imageTab = screen.getByRole('tab', { name: /^Image\b/i })
    const officeTab = screen.getByRole('tab', { name: /^Office\b/i })

    expect(allTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Merge PDF')).toBeInTheDocument()

    fireEvent.click(imageTab)
    rerender(<ToolsPage />)
    expect(imageTab).toHaveAttribute('aria-selected', 'true')

    fireEvent.click(officeTab)
    rerender(<ToolsPage />)
    expect(officeTab).toHaveAttribute('aria-selected', 'true')

    fireEvent.click(pdfTab)
    rerender(<ToolsPage />)
    expect(pdfTab).toHaveAttribute('aria-selected', 'true')

    const searchInput = screen.getByRole('searchbox', { name: /Search tools/i })
    fireEvent.change(searchInput, { target: { value: 'zzzz-no-match' } })
    expect(screen.getByText('No tools found')).toBeInTheDocument()

    // Both the input's clear (×) button and the empty-state button are named
    // "Clear search"; click the empty-state one (it carries visible text).
    const clearButtons = screen.getAllByRole('button', { name: /Clear search/i })
    fireEvent.click(clearButtons.find((btn) => btn.textContent?.trim() === 'Clear search') ?? clearButtons[0])
    expect(searchInput).toHaveValue('')
  })
})
