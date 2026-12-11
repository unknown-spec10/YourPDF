import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import ErrorBoundary from '../ErrorBoundary'

function ThrowingChild({ shouldThrow, message = 'Internal pdfjs-dist worker crash' }: { shouldThrow: boolean; message?: string }) {
  if (shouldThrow) {
    throw new Error(message)
  }
  return <div data-testid="healthy-preview">Healthy preview content</div>
}

describe('ErrorBoundary', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
  })

  it('renders children normally when no error is thrown', () => {
    render(
      <ErrorBoundary>
        <ThrowingChild shouldThrow={false} />
      </ErrorBoundary>,
    )

    expect(screen.getByTestId('healthy-preview')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('catches render errors without leaking raw error details and recovers on Retry preview', () => {
    let shouldThrow = true
    const onError = vi.fn()
    const onReset = vi.fn()

    function ToggleableThrow() {
      if (shouldThrow) {
        throw new Error('Secret internal parser stack trace')
      }
      return <div data-testid="recovered-preview">Recovered preview</div>
    }

    render(
      <ErrorBoundary onError={onError} onReset={onReset}>
        <ToggleableThrow />
      </ErrorBoundary>,
    )

    const alert = screen.getByRole('alert')
    expect(alert).toBeInTheDocument()
    expect(screen.getByText('Preview could not render')).toBeInTheDocument()
    expect(alert).not.toHaveTextContent('Secret internal parser stack trace')
    expect(onError).toHaveBeenCalledTimes(1)

    shouldThrow = false
    fireEvent.click(screen.getByRole('button', { name: /retry preview/i }))

    expect(onReset).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('recovered-preview')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('logs caught errors to console when no onError handler is wired', () => {
    render(
      <ErrorBoundary>
        <ThrowingChild shouldThrow />
      </ErrorBoundary>,
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      'Preview error boundary caught:',
      expect.any(Error),
      expect.any(String),
    )
  })

  it('resets automatically when resetKeys change', () => {
    const { rerender } = render(
      <ErrorBoundary resetKeys={['file-a.pdf']}>
        <ThrowingChild shouldThrow />
      </ErrorBoundary>,
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()

    rerender(
      <ErrorBoundary resetKeys={['file-b.pdf']}>
        <ThrowingChild shouldThrow={false} />
      </ErrorBoundary>,
    )

    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByTestId('healthy-preview')).toBeInTheDocument()
  })

  it('supports a custom fallback render prop with reset callback', () => {
    let shouldThrow = true

    function FlakyPreview() {
      if (shouldThrow) throw new Error('boom')
      return <span data-testid="custom-ok">OK</span>
    }

    render(
      <ErrorBoundary
        fallback={({ reset }) => (
          <div role="alert">
            <span>Custom fallback</span>
            <button type="button" onClick={reset}>
              Reset custom
            </button>
          </div>
        )}
      >
        <FlakyPreview />
      </ErrorBoundary>,
    )

    expect(screen.getByText('Custom fallback')).toBeInTheDocument()
    shouldThrow = false
    fireEvent.click(screen.getByRole('button', { name: 'Reset custom' }))
    expect(screen.getByTestId('custom-ok')).toBeInTheDocument()
  })
})
