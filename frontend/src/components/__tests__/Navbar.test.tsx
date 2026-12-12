import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({
  usePathname: () => '/tools',
}))

import Navbar from '../Navbar'
import { useAppStore } from '@/lib/store'

function setHeadIconLinks(hrefs: string[]) {
  document.head.querySelectorAll('link[rel~="icon"]').forEach((node) => node.remove())
  return hrefs.map((href) => {
    const link = document.createElement('link')
    link.rel = 'icon'
    link.type = 'image/png'
    link.sizes = '64x64'
    link.setAttribute('href', href)
    document.head.appendChild(link)
    return link
  })
}

describe('Navbar accessibility attributes', () => {
  beforeEach(() => {
    localStorage.clear()
    document.documentElement.classList.add('dark')
    document.head.querySelectorAll('link[rel~="icon"]').forEach((node) => node.remove())
    useAppStore.setState({ theme: 'dark' })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    document.head.querySelectorAll('link[rel~="icon"]').forEach((node) => node.remove())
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

  it('renders only the active theme lockup with matching intrinsic width across theme toggles', () => {
    render(<Navbar />)

    const getLockups = () => screen.getAllByRole('img', { name: 'YourPDF' })
    expect(getLockups()).toHaveLength(1)
    expect(getLockups()[0]).toHaveAttribute('src', '/brand/yourpdf-lockup-dark.png')
    expect(getLockups()[0]).toHaveAttribute('width', '428')
    expect(getLockups()[0]).toHaveAttribute('height', '140')

    const themeButton = screen.getByRole('button', { name: /dark theme on/i })
    fireEvent.click(themeButton)

    expect(getLockups()).toHaveLength(1)
    expect(getLockups()[0]).toHaveAttribute('src', '/brand/yourpdf-lockup-light.png')
    expect(getLockups()[0]).toHaveAttribute('width', '414')
    expect(getLockups()[0]).toHaveAttribute('height', '140')

    fireEvent.click(themeButton)

    expect(getLockups()).toHaveLength(1)
    expect(getLockups()[0]).toHaveAttribute('src', '/brand/yourpdf-lockup-dark.png')
    expect(getLockups()[0]).toHaveAttribute('width', '428')
    expect(getLockups()[0]).toHaveAttribute('height', '140')
  })

  it('skips favicon DOM writes on dark cold load and updates only when theme changes', () => {
    const [iconLink] = setHeadIconLinks(['/brand/yourpdf-favicon-dark.png'])
    const hrefSetter = vi.spyOn(HTMLLinkElement.prototype, 'href', 'set')

    render(<Navbar />)

    expect(hrefSetter).not.toHaveBeenCalled()
    expect(iconLink.getAttribute('href')).toBe('/brand/yourpdf-favicon-dark.png')

    const themeButton = screen.getByRole('button', { name: /dark theme on/i })
    fireEvent.click(themeButton)

    expect(hrefSetter).toHaveBeenCalledTimes(1)
    expect(hrefSetter).toHaveBeenLastCalledWith('/brand/yourpdf-favicon-light.png')
    expect(iconLink.getAttribute('href')).toBe('/brand/yourpdf-favicon-light.png')

    fireEvent.click(themeButton)

    expect(hrefSetter).toHaveBeenCalledTimes(2)
    expect(hrefSetter).toHaveBeenLastCalledWith('/brand/yourpdf-favicon-dark.png')
    expect(iconLink.getAttribute('href')).toBe('/brand/yourpdf-favicon-dark.png')
  })

  it('removes duplicate icon links and hydrates saved light theme lockup and favicon', () => {
    localStorage.setItem('yourpdf-theme', 'light')
    setHeadIconLinks(['/brand/yourpdf-favicon-dark.png', '/brand/yourpdf-favicon-light.png'])

    render(<Navbar />)

    const lockups = screen.getAllByRole('img', { name: 'YourPDF' })
    expect(lockups).toHaveLength(1)
    expect(lockups[0]).toHaveAttribute('src', '/brand/yourpdf-lockup-light.png')
    expect(lockups[0]).toHaveAttribute('width', '414')

    const iconLinks = document.head.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]')
    expect(iconLinks).toHaveLength(1)
    expect(iconLinks[0].getAttribute('href')).toBe('/brand/yourpdf-favicon-light.png')
  })
})
