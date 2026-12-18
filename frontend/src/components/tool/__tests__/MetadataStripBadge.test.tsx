import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import MetadataStripBadge from '../MetadataStripBadge'

describe('MetadataStripBadge', () => {
  it('renders "Metadata stripped" when metadataStripped is true', () => {
    render(<MetadataStripBadge metadataStripped={true} />)
    expect(screen.getByText('Metadata stripped')).toBeInTheDocument()
  })

  it('renders "Metadata preserved" when metadataStripped is false', () => {
    render(<MetadataStripBadge metadataStripped={false} />)
    expect(screen.getByText('Metadata preserved')).toBeInTheDocument()
  })

  it('renders nothing when metadataStripped is null or undefined', () => {
    const { container, rerender } = render(<MetadataStripBadge metadataStripped={null} />)
    expect(container).toBeEmptyDOMElement()

    rerender(<MetadataStripBadge metadataStripped={undefined} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('hides the preserved badge when no metadata was present and shows it when present', () => {
    const { container, rerender } = render(
      <MetadataStripBadge metadataStripped={false} metadataPresent={false} />,
    )
    expect(container).toBeEmptyDOMElement()

    rerender(<MetadataStripBadge metadataStripped={false} metadataPresent={true} />)
    expect(screen.getByText('Metadata preserved')).toBeInTheDocument()
  })

  it('renders nothing when hidden is true', () => {
    const { container, rerender } = render(
      <MetadataStripBadge metadataStripped={true} hidden />,
    )
    expect(container).toBeEmptyDOMElement()

    rerender(<MetadataStripBadge metadataStripped={false} hidden />)
    expect(container).toBeEmptyDOMElement()
  })
})
