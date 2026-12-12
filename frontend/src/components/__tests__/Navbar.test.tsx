import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({
  usePathname: () => '/tools',
}))

import Navbar from '../Navbar'
import { useAppStore } from '@/lib/store'

describe('Navbar accessibility attributes', () => {
  beforeEach(() => {
    localStorage.clear()
    document.documentElement.classList.add('dark')
    useAppStore.setState({ theme: 'dark' })
  })

  it('exposes aria-pressed on the theme toggle and updates when clicked', () => {
    render(<Navbar />)

    const themeButton = screen.getByRole('button', { name: /dark theme on/i })
    expect(themeButton).toHaveAttribute('aria-pressed', 'true')
    expect(themeButton.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')

    fireEvent.click(themeButton)
    expect(themeButton).toHaveAttribute('aria-pressed', 'false')
    expect(
      screen.getByRole('button', { name: /light theme on/i }),
    ).toBe(themeButton)
    expect(themeButton.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')

    fireEvent.click(themeButton)
    expect(themeButton).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /dark theme on/i })).toBe(themeButton)
  })

  it('links the mobile menu button to mobile-nav-panel via aria-controls and closes on Escape', () => {
    render(<Navbar />)

    const menuButton = screen.getByRole('button', { name: 'Toggle mobile menu' })
    expect(menuButton).toHaveAttribute('aria-expanded', 'false')
    // Closed: panel is unmounted, so aria-controls must not dangle.
    expect(menuButton).not.toHaveAttribute('aria-controls')
    expect(menuButton.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
    expect(document.getElementById('mobile-nav-panel')).toBeNull()

    fireEvent.click(menuButton)
    expect(menuButton).toHaveAttribute('aria-expanded', 'true')
    expect(menuButton).toHaveAttribute('aria-controls', 'mobile-nav-panel')
    expect(document.getElementById('mobile-nav-panel')).toBeInTheDocument()
    expect(menuButton.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(menuButton).toHaveAttribute('aria-expanded', 'false')
    expect(document.activeElement).toBe(menuButton)
  })

  it('defers both theme lockup images with lazy loading and async decoding', () => {
    render(<Navbar />)

    const lockups = screen.getAllByAltText('YourPDF')
    expect(lockups).toHaveLength(2)
    for (const img of lockups) {
      expect(img).toHaveAttribute('loading', 'lazy')
      expect(img).toHaveAttribute('decoding', 'async')
    }
  })
})
