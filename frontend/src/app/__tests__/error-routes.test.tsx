import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

import RouteError from '../error'
import GlobalError from '../global-error'
import HowItWorksPage from '../how-it-works/page'

describe('App Router error.tsx', () => {
  it('renders branded recovery actions without leaking raw error text and calls reset()', () => {
    const reset = vi.fn()
    const error = new Error('TypeError: Cannot read properties of undefined (reading pdfjsWorker)')

    render(<RouteError error={error} reset={reset} />)

    const alert = screen.getByRole('alert')
    expect(alert).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /this view ran into a problem/i })).toBeInTheDocument()
    expect(alert).not.toHaveTextContent('pdfjsWorker')

    fireEvent.click(screen.getByRole('button', { name: /try again/i }))
    expect(reset).toHaveBeenCalledTimes(1)

    const browseLink = screen.getByRole('link', { name: /browse tools/i })
    expect(browseLink.getAttribute('href')).toMatch(/^\/tools\/?$/)

    const homeLink = screen.getByRole('link', { name: /back to home/i })
    expect(homeLink).toHaveAttribute('href', '/')
  })
})

describe('App Router global-error.tsx', () => {
  afterEach(() => {
    localStorage.clear()
    document.documentElement.classList.remove('dark')
    vi.restoreAllMocks()
  })

  function renderGlobalError() {
    const reset = vi.fn()
    const error = new Error('Fatal RootLayout failure in Providers')
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      return render(<GlobalError error={error} reset={reset} />)
    } finally {
      consoleErrorSpy.mockRestore()
    }
  }

  it('renders a theme-aware recovery page with lockup image, Browse tools link, and CSS tokens', () => {
    renderGlobalError()

    const alert = screen.getByRole('alert')
    expect(alert).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /something went wrong/i })).toBeInTheDocument()
    expect(alert).not.toHaveTextContent('RootLayout')
    expect(alert).not.toHaveTextContent('Providers')

    const lockup = screen.getByRole('img', { name: /yourpdf/i })
    expect(lockup).toHaveAttribute('id', 'theme-lockup')
    expect(lockup).toHaveAttribute('src', '/brand/yourpdf-lockup-dark.png')

    expect(screen.getByRole('button', { name: /reload page/i })).toBeInTheDocument()
    const browseLink = screen.getByRole('link', { name: /browse tools/i })
    expect(browseLink).toHaveAttribute('href', '/tools/')

    const homeLink = screen.getByRole('link', { name: /back to home/i })
    expect(homeLink).toHaveAttribute('href', '/')

    const styles = Array.from(document.querySelectorAll('style'))
      .map((s) => s.textContent ?? '')
      .join('\n')
    expect(styles).toContain('color-scheme: light;')
    expect(styles).toContain('color-scheme: dark;')
    expect(styles).toContain('--background: #f5f2eb;')
    expect(styles).toContain('--background: #161614;')
    expect(styles).toContain('var(--background)')

    const scripts = Array.from(document.querySelectorAll('script')).map((s) => s.textContent ?? '')
    expect(scripts.some((s) => s.includes("localStorage.getItem('yourpdf-theme')"))).toBe(true)
    expect(scripts.some((s) => s.includes('/brand/yourpdf-lockup-light.png'))).toBe(true)
  })

  it('switches to the light lockup and removes .dark when yourpdf-theme is light', () => {
    localStorage.setItem('yourpdf-theme', 'light')
    document.documentElement.classList.add('dark')

    renderGlobalError()

    expect(document.documentElement.classList.contains('dark')).toBe(false)
    expect(screen.getByRole('img', { name: /yourpdf/i })).toHaveAttribute(
      'src',
      '/brand/yourpdf-lockup-light.png',
    )
  })

  it('falls back safely to dark mode when localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })

    renderGlobalError()

    expect(document.documentElement.classList.contains('dark')).toBe(true)
    expect(screen.getByRole('img', { name: /yourpdf/i })).toHaveAttribute(
      'src',
      '/brand/yourpdf-lockup-dark.png',
    )
  })
})

describe('How It Works CTA', () => {
  it('uses the standardized accent primary CTA styling', () => {
    render(<HowItWorksPage />)

    const cta = screen.getByRole('link', { name: /browse tools/i })
    expect(cta).toHaveAttribute('href', '/tools')
    expect(cta).toHaveClass('bg-accent', 'text-accent-foreground', 'hover:bg-accent-hover')
    expect(cta).not.toHaveClass('bg-foreground')
  })
})
