import { render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ImageResultCompare from './ImageResultCompare'

const originalCreate = URL.createObjectURL
const originalRevoke = URL.revokeObjectURL

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:compare')
  URL.revokeObjectURL = vi.fn()
})

afterEach(() => {
  URL.createObjectURL = originalCreate
  URL.revokeObjectURL = originalRevoke
  vi.restoreAllMocks()
})

describe('ImageResultCompare', () => {
  it('renders ImageBeforeAfter with formatted byte-size labels when both blobs are provided', () => {
    const beforeFile = new File([new Uint8Array(2048)], 'photo.png', { type: 'image/png' })
    const afterBlob = new Blob([new Uint8Array(1024)], { type: 'image/png' })

    render(
      <ImageResultCompare
        beforeFile={beforeFile}
        afterBlob={afterBlob}
        alt="Compressed image"
      />,
    )

    expect(screen.getByText('Before • 2 KB')).toBeInTheDocument()
    expect(screen.getByText('After • 1 KB')).toBeInTheDocument()
    expect(screen.getByAltText('Compressed image before')).toBeInTheDocument()
    expect(screen.getByAltText('Compressed image after')).toBeInTheDocument()
    expect(screen.getByRole('slider')).toBeInTheDocument()
  })

  it('returns null when beforeFile is missing', () => {
    const afterBlob = new Blob(['after'], { type: 'image/png' })
    const { container } = render(
      <ImageResultCompare beforeFile={null} afterBlob={afterBlob} alt="Compressed image" />,
    )

    expect(container).toBeEmptyDOMElement()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it('returns null when afterBlob is missing', () => {
    const beforeFile = new File(['before'], 'photo.png', { type: 'image/png' })
    const { container } = render(
      <ImageResultCompare beforeFile={beforeFile} afterBlob={null} alt="Compressed image" />,
    )

    expect(container).toBeEmptyDOMElement()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it('returns null when disabled is true', () => {
    const beforeFile = new File(['before'], 'photo.png', { type: 'image/png' })
    const afterBlob = new Blob(['after'], { type: 'image/tiff' })
    const { container } = render(
      <ImageResultCompare
        beforeFile={beforeFile}
        afterBlob={afterBlob}
        disabled
        alt="TIFF conversion"
      />,
    )

    expect(container).toBeEmptyDOMElement()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })
})
