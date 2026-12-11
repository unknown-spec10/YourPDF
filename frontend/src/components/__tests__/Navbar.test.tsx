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

    const themeButton = screen.getByRole('button', { name: 'Toggle theme' })
    expect(themeButton).toHaveAttribute('aria-pressed', 'true')
    expect(themeButton.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')

    fireEvent.click(themeButton)
    expect(themeButton).toHaveAttribute('aria-pressed', 'false')
    expect(themeButton.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')

    fireEvent.click(themeButton)
    expect(themeButton).toHaveAttribute('aria-pressed', 'true')
  })

  it('links the mobile menu button to mobile-nav-panel via aria-controls and closes on Escape', () => {
    render(<Navbar />)

    const menuButton = screen.getByRole('button', { name: 'Toggle mobile menu' })
    expect(menuButton).toHaveAttribute('aria-expanded', 'false')
    expect(menuButton).toHaveAttribute('aria-controls', 'mobile-nav-panel')
    expect(menuButton.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')
    expect(document.getElementById('mobile-nav-panel')).toBeNull()

    fireEvent.click(menuButton)
    expect(menuButton).toHaveAttribute('aria-expanded', 'true')
    expect(document.getElementById('mobile-nav-panel')).toBeInTheDocument()
    expect(menuButton.querySelector('svg')).toHaveAttribute('aria-hidden', 'true')

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(menuButton).toHaveAttribute('aria-expanded', 'false')
    expect(document.activeElement).toBe(menuButton)
  })
})
