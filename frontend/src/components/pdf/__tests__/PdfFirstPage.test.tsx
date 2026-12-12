import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../PdfPagePreview', () => ({
  default: ({ title }: { title?: string }) => <div data-testid="mock-pdf-page">{title}</div>,
}))

import PdfFirstPage from '../PdfFirstPage'

describe('PdfFirstPage', () => {
  it('renders a plain non-interactive div when onClick is omitted', () => {
    const { container } = render(<PdfFirstPage url="blob:doc" title="Source page" />)

    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    const wrapper = container.firstElementChild
    expect(wrapper?.tagName).toBe('DIV')
    expect(wrapper).not.toHaveAttribute('tabindex')
    expect(screen.getByTestId('mock-pdf-page')).toHaveTextContent('Source page')
  })

  it('renders a PreviewTriggerButton when onClick is provided', () => {
    const onClick = vi.fn()

    render(
      <PdfFirstPage
        url="blob:doc"
        title="Watermark preview"
        buttonAriaLabel="Zoom watermark preview"
        onClick={onClick}
      />,
    )

    const button = screen.getByRole('button', { name: 'Zoom watermark preview' })
    expect(button).toHaveAttribute('type', 'button')
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})
