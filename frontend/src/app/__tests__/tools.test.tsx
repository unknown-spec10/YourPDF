import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IMAGE_TOOLS, OFFICE_TOOLS, PDF_TOOLS, TOOLS } from '@/lib/tools'

const routerPush = vi.hoisted(() => vi.fn())
const searchParamsState = vi.hoisted(() => ({ current: new URLSearchParams() }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: routerPush }),
  useSearchParams: () => searchParamsState.current,
}))

import ToolsPage from '../tools/page'

describe('ToolsPage', () => {
  beforeEach(() => {
    routerPush.mockClear()
    searchParamsState.current = new URLSearchParams()
  })

  it('defaults to the All tab first and shows tools across all suites', () => {
    render(<ToolsPage />)

    const tabs = screen.getAllByRole('tab')
    expect(tabs.map((tab) => tab.textContent)).toEqual(['All', 'PDF', 'Image', 'Office'])
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true')

    expect(screen.getByPlaceholderText('Search all tools…')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Merge PDF/i })).toHaveAttribute('href', '/merge')
    expect(screen.getByRole('link', { name: /Crop Image/i })).toHaveAttribute('href', '/crop-image')
    expect(screen.getByRole('link', { name: /PPT to PDF/i })).toHaveAttribute('href', '/pptx-to-pdf')
    expect(screen.getByRole('status')).toHaveTextContent(`${TOOLS.length} tools`)
  })

  it('filters by suite when switching tabs', async () => {
    render(<ToolsPage />)

    fireEvent.click(screen.getByRole('tab', { name: 'Image' }))
    expect(screen.getByRole('tab', { name: 'Image' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('status')).toHaveTextContent(`${IMAGE_TOOLS.length} image tools`)
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: /Merge PDF/i })).not.toBeInTheDocument()
    })
    expect(screen.getByRole('link', { name: /Crop Image/i })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: 'Office' }))
    expect(screen.getByRole('status')).toHaveTextContent(`${OFFICE_TOOLS.length} Office tools`)
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: /Crop Image/i })).not.toBeInTheDocument()
    })
    expect(screen.getByRole('link', { name: /PPT to PDF/i })).toBeInTheDocument()
  })

  it('searches across all suites even when the PDF tab is active', async () => {
    render(<ToolsPage />)

    fireEvent.click(screen.getByRole('tab', { name: 'PDF' }))
    expect(screen.getByRole('status')).toHaveTextContent(`${PDF_TOOLS.length} PDF tools`)
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: /Crop Image/i })).not.toBeInTheDocument()
    })

    const searchInput = screen.getByRole('searchbox', { name: /Search all tools/i })

    fireEvent.change(searchInput, { target: { value: 'crop' } })
    expect(screen.getByRole('link', { name: /Crop Image/i })).toHaveAttribute('href', '/crop-image')
    expect(screen.queryByText(/No tools found/i)).not.toBeInTheDocument()

    fireEvent.change(searchInput, { target: { value: 'pptx' } })
    expect(screen.getByRole('link', { name: /PPT to PDF/i })).toHaveAttribute('href', '/pptx-to-pdf')
    expect(screen.getByRole('link', { name: /PPT to Images/i })).toHaveAttribute('href', '/pptx-to-images')
    expect(screen.getByRole('link', { name: /Merge PPT/i })).toHaveAttribute('href', '/merge-pptx')
  })

  it('shows updated empty state copy and clears search', () => {
    render(<ToolsPage />)

    const searchInput = screen.getByRole('searchbox', { name: /Search all tools/i })
    fireEvent.change(searchInput, { target: { value: 'nonexistent-tool-xyz' } })

    expect(screen.getByText('No tools found')).toBeInTheDocument()
    expect(
      screen.getByText(/Nothing across all tools matches “nonexistent-tool-xyz”/i)
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(searchInput).toHaveValue('')
    expect(screen.getByRole('link', { name: /Merge PDF/i })).toBeInTheDocument()
  })

  it('honors the category query parameter on initial load', () => {
    searchParamsState.current = new URLSearchParams('category=office')
    render(<ToolsPage />)

    expect(screen.getByRole('tab', { name: 'Office' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('link', { name: /Merge PPT/i })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Merge PDF/i })).not.toBeInTheDocument()
  })
})
