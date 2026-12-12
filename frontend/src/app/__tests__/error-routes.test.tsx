import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import RouteError from '../error'
import GlobalError from '../global-error'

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
  it('renders a self-contained dark recovery page with Reload page and Back to home actions', () => {
    const reset = vi.fn()
    const error = new Error('Fatal RootLayout failure in Providers')
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      render(<GlobalError error={error} reset={reset} />)
    } finally {
      consoleErrorSpy.mockRestore()
    }

    const alert = screen.getByRole('alert')
    expect(alert).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /something went wrong/i })).toBeInTheDocument()
    expect(alert).not.toHaveTextContent('RootLayout')
    expect(alert).not.toHaveTextContent('Providers')

    expect(screen.getByRole('button', { name: /reload page/i })).toBeInTheDocument()
    const homeLink = screen.getByRole('link', { name: /back to home/i })
    expect(homeLink).toHaveAttribute('href', '/')
  })
})
