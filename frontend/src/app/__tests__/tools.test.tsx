import { fireEvent, render, screen, within } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, test, vi } from 'vitest'

import ToolsPage from '@/app/tools/page'
import { PDF_TOOLS, TOOL_COUNT } from '@/lib/tools'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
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

vi.mock('framer-motion', () => ({
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  motion: {
    div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
      <div {...props}>{children}</div>
    ),
  },
}))

describe('ToolsPage', () => {
  it('renders All ahead of PDF, Image, and Office tabs with PDF selected by default', () => {
    render(<ToolsPage />)

    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(['All', 'PDF', 'Image', 'Office'])
    expect(tabs[1]).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByPlaceholderText(`Search all ${TOOL_COUNT} tools...`)).toBeInTheDocument()
  })

  it('groups PDF tools under Organize, Convert, and Security headings with accurate counts', () => {
    render(<ToolsPage />)

    const organizeCount = PDF_TOOLS.filter((t) => t.tone === 'organize').length
    const convertCount = PDF_TOOLS.filter((t) => t.tone === 'convert').length
    const securityCount = PDF_TOOLS.filter((t) => t.tone === 'security').length

    const organizeSection = screen.getByRole('heading', { name: 'Organize', level: 2 }).closest('section')!
    const convertSection = screen.getByRole('heading', { name: 'Convert', level: 2 }).closest('section')!
    const securitySection = screen.getByRole('heading', { name: 'Security', level: 2 }).closest('section')!

    expect(within(organizeSection).getByText(String(organizeCount))).toBeInTheDocument()
    expect(within(organizeSection).getAllByRole('link')).toHaveLength(organizeCount)

    expect(within(convertSection).getByText(String(convertCount))).toBeInTheDocument()
    expect(within(convertSection).getAllByRole('link')).toHaveLength(convertCount)

    expect(within(securitySection).getByText(String(securityCount))).toBeInTheDocument()
    expect(within(securitySection).getAllByRole('link')).toHaveLength(securityCount)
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

  it('displays all 33 tools grouped by task section with suite badges when All tab is selected', () => {
    render(<ToolsPage />)

    fireEvent.click(screen.getByRole('tab', { name: 'All' }))

    expect(screen.getByRole('tab', { name: 'All' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('heading', { name: 'Organize', level: 2 })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Convert', level: 2 })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Security', level: 2 })).toBeInTheDocument()
    expect(screen.getAllByRole('link')).toHaveLength(TOOL_COUNT)

    // Suite badges appear on cards in the All tab
    const pptCard = screen.getByRole('link', { name: /PPT to PDF/i })
    expect(within(pptCard).getByText('Office')).toBeInTheDocument()
    const resizeCard = screen.getByRole('link', { name: /Resize Image/i })
    expect(within(resizeCard).getByText('Image')).toBeInTheDocument()
  })

  it('searches across all suites from the PDF tab and announces global result counts', () => {
    render(<ToolsPage />)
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

      expect(screen.queryByText('No tools found')).not.toBeInTheDocument()
      const card = screen.getByRole('link', { name: new RegExp(expectedTool, 'i') })
      expect(card).toBeInTheDocument()
      expect(within(card).getByText(expectedSuite)).toBeInTheDocument()
      expect(screen.getByRole('status')).toHaveTextContent(/across all suites/i)
    }
  })

  it('clears the search via inline clear button and returns to the previously selected suite tab', () => {
    render(<ToolsPage />)

    fireEvent.click(screen.getByRole('tab', { name: 'Image' }))
    expect(screen.getByRole('tab', { name: 'Image' })).toHaveAttribute('aria-selected', 'true')

    const searchInput = screen.getByRole('searchbox', { name: 'Search tools' })
    fireEvent.change(searchInput, { target: { value: 'ppt' } })

    expect(screen.getByRole('link', { name: /PPT to PDF/i })).toBeInTheDocument()
    const clearBtn = screen.getByRole('button', { name: 'Clear search' })
    fireEvent.click(clearBtn)

    expect(searchInput).toHaveValue('')
    expect(screen.getByRole('tab', { name: 'Image' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('link', { name: /Resize Image/i })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /PPT to PDF/i })).not.toBeInTheDocument()
  })

  test('switches category tabs and filters tools via search', async () => {
    render(<ToolsPage />)

    const pdfTab = screen.getByRole('tab', { name: /PDF/i })
    const imageTab = screen.getByRole('tab', { name: /Image/i })
    const officeTab = screen.getByRole('tab', { name: /Office/i })

    expect(pdfTab).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByText('Merge PDF')).toBeInTheDocument()

    fireEvent.click(imageTab)
    expect(imageTab).toHaveAttribute('aria-selected', 'true')

    fireEvent.click(officeTab)
    expect(officeTab).toHaveAttribute('aria-selected', 'true')

    fireEvent.click(pdfTab)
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
