import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import Footer from '@/components/Footer'
import HowItWorksPage from '../how-it-works/page'

describe('Privacy copy and /how-it-works progressive disclosure', () => {
  it('renders immediate-deletion status in Footer and links Privacy to /how-it-works#privacy', () => {
    render(<Footer />)

    expect(screen.getByText('No data stored · Deleted immediately')).toBeInTheDocument()
    expect(screen.queryByText(/auto-expire/i)).not.toBeInTheDocument()

    const privacyLink = screen.getByRole('link', { name: 'Privacy' })
    expect(privacyLink).toHaveAttribute('href', '/how-it-works#privacy')
  })

  it('uses plain language in the collapsed /how-it-works view and reveals technical details on expand', () => {
    const { container } = render(<HowItWorksPage />)

    const privacySection = container.querySelector('#privacy')
    expect(privacySection).not.toBeNull()

    const details = privacySection!.querySelector('details') as HTMLDetailsElement | null
    expect(details).not.toBeNull()
    expect(details!.open).toBe(false)

    const summary = details!.querySelector('summary')
    expect(summary).not.toBeNull()
    expect(summary).toHaveTextContent('Technical architecture details')

    // Clone container without the collapsed <details> body to verify default visible copy
    const clone = container.cloneNode(true) as HTMLElement
    clone.querySelectorAll('details > :not(summary)').forEach((el) => el.remove())
    const collapsedText = clone.textContent ?? ''

    for (const jargon of ['multipart', '202 Accepted', '400', '413', 'finally', 'web/Dockerfile']) {
      expect(collapsedText).not.toContain(jargon)
    }

    expect(collapsedText).toContain('1. Upload and check')
    expect(collapsedText).toContain('2. Process and download')
    expect(collapsedText).toContain('Private by design, nothing stored')
    expect(collapsedText).toContain('Deleted immediately')

    // Expanding the native disclosure reveals the developer details
    fireEvent.click(summary!)
    expect(details!.open).toBe(true)
    expect(details!.textContent).toContain('multipart')
    expect(details!.textContent).toContain('202 Accepted')
    expect(details!.textContent).toContain('400')
    expect(details!.textContent).toContain('413')
    expect(details!.textContent).toContain('finally')
    expect(details!.textContent).toContain('web/Dockerfile')
  })
})
