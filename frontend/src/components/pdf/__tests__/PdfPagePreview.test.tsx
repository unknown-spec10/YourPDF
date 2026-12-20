import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pdf = vi.hoisted(() => {
  const getDocument = vi.fn()
  return { getDocument }
})

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: '' },
  getDocument: pdf.getDocument,
}))

import PdfPagePreview from '../PdfPagePreview'

/**
 * Behaviour, not markup: a corrupt file must say so instead of leaving a blank canvas, and a
 * slow parse must show a loading line. Both states come from `usePdfDocument`.
 */
describe('PdfPagePreview', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // jsdom has no IntersectionObserver (or one that never fires): the preview only starts
    // parsing once it is "visible", so the stub reports intersecting immediately.
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(private readonly callback: IntersectionObserverCallback) {}
        observe(target: Element) {
          this.callback(
            [{ isIntersecting: true, target } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          )
        }
        unobserve() {}
        disconnect() {}
      },
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('shows the placeholder when the document cannot be opened', async () => {
    pdf.getDocument.mockReturnValue({
      // Reject asynchronously: the loader attaches its handler after a dynamic import,
      // so a synchronously rejected promise would be an unhandled rejection in the test.
      promise: new Promise((_, reject) => setTimeout(() => reject(new Error('corrupt')), 0)),
      destroy: vi.fn(),
    })
    render(<PdfPagePreview source="blob:broken" />)
    expect(await screen.findByText('Preview unavailable.')).toBeInTheDocument()
    expect(document.querySelector('canvas')).not.toBeInTheDocument()
  })

  it('shows a loading line while the document is parsing', async () => {
    pdf.getDocument.mockReturnValue({
      promise: new Promise(() => {}),
      destroy: vi.fn(),
    })
    render(<PdfPagePreview source="blob:slow" />)
    expect(await screen.findByText('Rendering preview.')).toBeInTheDocument()
  })

  it('shows lock-specific copy when PDF.js throws PasswordException', async () => {
    const passwordErr = Object.assign(new Error('No password given'), { name: 'PasswordException' })
    pdf.getDocument.mockReturnValue({
      promise: new Promise((_, reject) => setTimeout(() => reject(passwordErr), 0)),
      destroy: vi.fn(),
    })
    render(<PdfPagePreview source="blob:locked-preview" />)
    expect(await screen.findByText('Password-protected PDF')).toBeInTheDocument()
    expect(screen.queryByText('Preview unavailable.')).not.toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  // No success-render test in jsdom: the render effect needs a measured frame
  // (ResizeObserver reports 0x0 in jsdom), so it would only assert that the loader ran.
  // A real-browser canvas paint check lives in dogfood-output/adversarial-2026-12-07/
  // regression-check.md (3200 opaque sampled pixels on all six preview pages).
})
