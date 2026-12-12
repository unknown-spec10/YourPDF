import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { BatchToolbar } from '../BatchParts'

function renderToolbar(overrides: Partial<Parameters<typeof BatchToolbar>[0]> = {}) {
  return render(
    <BatchToolbar
      summary={{ total: 2, done: 2, failed: 0, queued: 0, processing: 0, cancelled: 0 }}
      isRunning={false}
      isZipping={false}
      canStart
      onStart={vi.fn()}
      onCancel={vi.fn()}
      onRetryFailed={vi.fn()}
      onDownloadAll={vi.fn()}
      onClear={vi.fn()}
      {...overrides}
    />,
  )
}

describe('BatchToolbar', () => {
  it('renders an enabled Download All (.zip) button when not zipping', () => {
    renderToolbar({ isZipping: false })

    const button = screen.getByRole('button', { name: 'Download All (.zip)' })
    expect(button).not.toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'false')
  })

  it('disables the download button, sets aria-busy, and renders Creating ZIP... while isZipping is true', () => {
    renderToolbar({ isZipping: true })

    const button = screen.getByRole('button', { name: 'Creating ZIP...' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
    expect(screen.queryByRole('button', { name: 'Download All (.zip)' })).toBeNull()
  })
})
