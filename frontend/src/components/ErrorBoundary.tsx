'use client'

import { Component, type ErrorInfo, type ReactNode } from 'react'
import { AlertTriangle, RefreshCw } from 'lucide-react'

export interface PreviewErrorFallbackProps {
  onRetry: () => void
  title?: string
  description?: string
  note?: string
  retryLabel?: string
  className?: string
}

/**
 * Branded inline recovery card shown when a client-side document preview crashes.
 * Uses only semantic theme tokens so it stays legible in both dark charcoal and warm paper light themes.
 */
export function PreviewErrorFallback({
  onRetry,
  title = 'Preview could not render',
  description = 'This file could not be previewed in your browser, but your file is still ready to process.',
  note = 'Server processing still works without a browser preview.',
  retryLabel = 'Retry preview',
  className = '',
}: PreviewErrorFallbackProps) {
  return (
    <div
      role="alert"
      className={`flex min-h-[280px] w-full flex-col items-center justify-center rounded-xl px-6 py-8 text-center ${className}`.trim()}
    >
      <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full border border-danger/25 bg-danger-subtle text-danger">
        <AlertTriangle className="h-6 w-6" strokeWidth={1.8} aria-hidden="true" />
      </div>
      <h3 className="text-base font-semibold tracking-tight text-foreground">
        {title}
      </h3>
      <p className="mt-1.5 max-w-sm text-[13px] leading-relaxed text-muted">
        {description}
      </p>
      <button
        type="button"
        onClick={onRetry}
        className="mt-5 inline-flex h-10 cursor-pointer items-center justify-center gap-2 rounded-lg border border-border bg-surface-2 px-4 text-[13px] font-medium text-foreground transition-colors duration-150 hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
      >
        <RefreshCw className="h-3.5 w-3.5 text-muted" aria-hidden="true" />
        <span>{retryLabel}</span>
      </button>
      {note && (
        <p className="mt-4 max-w-sm text-xs text-muted">
          {note}
        </p>
      )}
    </div>
  )
}

export interface ErrorBoundaryProps {
  children: ReactNode
  /** Custom fallback element or render prop receiving a `reset` callback. */
  fallback?: ReactNode | ((args: { reset: () => void }) => ReactNode)
  /** When any value in this array changes (compared with Object.is), an active error state clears automatically. */
  resetKeys?: ReadonlyArray<unknown>
  onReset?: () => void
  onError?: (error: Error, info: ErrorInfo) => void
  /** Optional copy overrides for the default PreviewErrorFallback. */
  fallbackTitle?: string
  fallbackDescription?: string
  fallbackNote?: string
  retryLabel?: string
  fallbackClassName?: string
}

interface ErrorBoundaryState {
  hasError: boolean
}

function resetKeysChanged(
  prevKeys?: ReadonlyArray<unknown>,
  nextKeys?: ReadonlyArray<unknown>,
): boolean {
  if (prevKeys === nextKeys) return false
  if (!prevKeys || !nextKeys) return true
  if (prevKeys.length !== nextKeys.length) return true
  for (let i = 0; i < prevKeys.length; i += 1) {
    if (!Object.is(prevKeys[i], nextKeys[i])) return true
  }
  return false
}

export default class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    if (this.props.onError) {
      this.props.onError(error, info)
    } else {
      // No consumer wired a handler: log for diagnosability instead of failing
      // silently (the fallback UI itself never leaks error details to users).
      console.error('Preview error boundary caught:', error, info.componentStack)
    }
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (
      this.state.hasError &&
      resetKeysChanged(prevProps.resetKeys, this.props.resetKeys)
    ) {
      this.reset()
    }
  }

  reset = (): void => {
    this.setState({ hasError: false })
    this.props.onReset?.()
  }

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children
    }

    const {
      fallback,
      fallbackTitle,
      fallbackDescription,
      fallbackNote,
      retryLabel,
      fallbackClassName,
    } = this.props

    if (typeof fallback === 'function') {
      return fallback({ reset: this.reset })
    }

    if (fallback !== undefined) {
      return fallback
    }

    return (
      <PreviewErrorFallback
        onRetry={this.reset}
        title={fallbackTitle}
        description={fallbackDescription}
        note={fallbackNote}
        retryLabel={retryLabel}
        className={fallbackClassName}
      />
    )
  }
}
