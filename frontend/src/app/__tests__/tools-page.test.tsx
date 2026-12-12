import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import ToolsPage from '../tools/page'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}))

describe('ToolsPage category query parameter', () => {
  afterEach(() => {
    window.history.replaceState({}, '', '/tools')
  })

  it('activates the Image tab when ?category=image is present', async () => {
    window.history.replaceState({}, '', '/tools?category=image')
    render(<ToolsPage />)

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'Image' })).toHaveAttribute('aria-selected', 'true')
    })
    expect(screen.getByRole('tab', { name: 'PDF' })).toHaveAttribute('aria-selected', 'false')
  })

  it('activates the Office tab when ?category=office is present', async () => {
    window.history.replaceState({}, '', '/tools?category=office')
    render(<ToolsPage />)

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'Office' })).toHaveAttribute('aria-selected', 'true')
    })
    expect(screen.getByRole('tab', { name: 'PDF' })).toHaveAttribute('aria-selected', 'false')
  })

  it('defaults to the PDF tab when category is missing or invalid', async () => {
    window.history.replaceState({}, '', '/tools?category=unknown')
    render(<ToolsPage />)

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: 'PDF' })).toHaveAttribute('aria-selected', 'true')
    })
  })
})

describe('ToolsPage category tabs reflow layout', () => {
  afterEach(() => {
    window.history.replaceState({}, '', '/tools')
  })

  it('renders the Tool categories tablist with flex-wrap and responsive tab padding', () => {
    render(<ToolsPage />)

    const tablist = screen.getByRole('tablist', { name: 'Tool categories' })
    expect(tablist).toHaveClass('flex-wrap', 'rounded-2xl', 'sm:rounded-full')

    const tabs = screen.getAllByRole('tab')
    expect(tabs).toHaveLength(4)
    for (const tab of tabs) {
      expect(tab).toHaveClass('flex-auto', 'min-w-0', 'px-2.5', 'sm:px-3.5')
      const icon = tab.querySelector('svg')
      if (icon) {
        expect(icon).toHaveClass('shrink-0')
      }
    }
  })

  it('preserves aria-selected state when switching category tabs', () => {
    render(<ToolsPage />)

    const pdfTab = screen.getByRole('tab', { name: 'PDF' })
    const officeTab = screen.getByRole('tab', { name: 'Office' })

    expect(pdfTab).toHaveAttribute('aria-selected', 'true')
    expect(officeTab).toHaveAttribute('aria-selected', 'false')

    fireEvent.click(officeTab)

    expect(officeTab).toHaveAttribute('aria-selected', 'true')
    expect(pdfTab).toHaveAttribute('aria-selected', 'false')
  })
})
