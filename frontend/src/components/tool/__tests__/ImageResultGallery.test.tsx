import { fireEvent, render, screen } from '@testing-library/react'
import { zipSync } from 'fflate'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import ImageResultGallery, { MAX_CLIENT_UNZIP_BYTES } from '../ImageResultGallery'

beforeAll(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value: function showModal(this: HTMLDialogElement) {
      this.open = true
    },
  })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value: function close(this: HTMLDialogElement) {
      if (!this.open) return
      this.open = false
      this.dispatchEvent(new Event('close'))
    },
  })
})

function makeZipBlob(files: Record<string, Uint8Array>): Blob {
  const archived = zipSync(files)
  const copy = new Uint8Array(archived.byteLength)
  copy.set(archived)
  return new Blob([copy], { type: 'application/zip' })
}

describe('ImageResultGallery', () => {
  let urlCounter = 0
  let createObjectUrlSpy: ReturnType<typeof vi.spyOn>
  let revokeObjectUrlSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    urlCounter = 0
    createObjectUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockImplementation(() => `blob:mock-${++urlCounter}`)
    revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('unpacks ZIP archives, displays thumbnails with per-image downloads, opens lightbox, and revokes URLs on unmount', async () => {
    const zipBlob = makeZipBlob({
      'image_p1_1.webp': new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]),
      'image_p2_1.webp': new Uint8Array([82, 73, 70, 70, 5, 6, 7, 8, 9]),
      'notes.txt': new Uint8Array([65, 66, 67]),
    })

    const { unmount } = render(
      <ImageResultGallery
        blob={zipBlob}
        fileName="images_report.zip"
        downloadUrl="blob:zip-url"
        mode="extract"
      />,
    )

    expect(await screen.findByTestId('image-result-gallery')).toBeInTheDocument()
    expect(screen.getByText('Extracted images (2 found)')).toBeInTheDocument()
    expect(screen.getByText('image_p1_1.webp')).toBeInTheDocument()
    expect(screen.getByText('image_p2_1.webp')).toBeInTheDocument()
    expect(screen.queryByText('notes.txt')).not.toBeInTheDocument()

    const download1 = screen.getByRole('link', { name: 'Download image_p1_1.webp' })
    expect(download1).toHaveAttribute('href', 'blob:mock-1')
    expect(download1).toHaveAttribute('download', 'image_p1_1.webp')

    fireEvent.click(screen.getByRole('button', { name: 'Preview image_p1_1.webp' }))
    expect(screen.getByTestId('zoom-lightbox-dialog')).toHaveAttribute('open')

    unmount()
    expect(createObjectUrlSpy).toHaveBeenCalledTimes(2)
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock-1')
    expect(revokeObjectUrlSpy).toHaveBeenCalledWith('blob:mock-2')
  })

  it('falls back to ZIP-only notice when archive exceeds 50 MB', () => {
    const bigBlob = new Blob([new Uint8Array(16)], { type: 'application/zip' })
    Object.defineProperty(bigBlob, 'size', { value: MAX_CLIENT_UNZIP_BYTES + 1 })

    render(
      <ImageResultGallery
        blob={bigBlob}
        fileName="images_huge.zip"
        downloadUrl="blob:huge-zip"
        mode="pages"
      />,
    )

    expect(screen.getByRole('status')).toHaveTextContent('50 MB')
    expect(screen.queryByTestId('image-result-gallery')).not.toBeInTheDocument()
    expect(createObjectUrlSpy).not.toHaveBeenCalled()
  })

  it('refuses gallery unpacking when the expanded size exceeds the limit even if compressed size is tiny', async () => {
    // One solid entry just over the cap: compresses to almost nothing (zeros), expands huge.
    const zipBlob = makeZipBlob({
      'big.png': new Uint8Array(MAX_CLIENT_UNZIP_BYTES + 1),
    })
    expect(zipBlob.size).toBeLessThan(MAX_CLIENT_UNZIP_BYTES)

    render(
      <ImageResultGallery
        blob={zipBlob}
        fileName="images_expanded.zip"
        downloadUrl="blob:zip-url"
        mode="extract"
      />,
    )

    expect(await screen.findByText(/expands to more than 50 MB/i)).toBeInTheDocument()
    expect(screen.queryByTestId('image-result-gallery')).not.toBeInTheDocument()
    expect(createObjectUrlSpy).not.toHaveBeenCalled()
  }, 30000)

  it('renders a single image card without unpacking when result is a direct image', () => {
    const imgBlob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })

    render(
      <ImageResultGallery
        blob={imgBlob}
        fileName="image_slide.png"
        downloadUrl="blob:single-img"
        mode="pages"
      />,
    )

    expect(screen.getByText('image_slide.png')).toBeInTheDocument()
    const downloadLink = screen.getByRole('link', { name: 'Download image_slide.png' })
    expect(downloadLink).toHaveAttribute('href', 'blob:single-img')
    expect(downloadLink).toHaveAttribute('download', 'image_slide.png')
    expect(createObjectUrlSpy).not.toHaveBeenCalled()
  })
})
