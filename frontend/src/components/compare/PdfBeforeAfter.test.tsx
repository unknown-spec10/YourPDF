import { render, screen, waitFor } from '@testing-library/react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

const mockDoc = {
  getPage: vi.fn().mockResolvedValue({
    getViewport: () => ({ width: 612, height: 792 }),
    render: () => ({ promise: Promise.resolve(), cancel: vi.fn() }),
  }),
}

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: () => ({
    doc: mockDoc,
    pageCount: 2,
    error: null,
    loading: false,
  }),
}))

import PdfBeforeAfter from './PdfBeforeAfter'

describe('PdfBeforeAfter', () => {
  const beforeFile = new File(['%PDF-1.4'], 'before.pdf', { type: 'application/pdf' })
  const afterFile = new File(['%PDF-1.4'], 'after.pdf', { type: 'application/pdf' })

  beforeAll(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      {} as CanvasRenderingContext2D,
    )
  })

  it('appends beforeDescription and afterDescription to canvas aria-labels', async () => {
    render(
      <PdfBeforeAfter
        beforeFile={beforeFile}
        afterBlob={afterFile}
        pageA={1}
        pageB={1}
        beforeDescription="Changed, 4 removed"
        afterDescription="Changed, 5 added"
      />,
    )

    expect(
      await screen.findByRole('img', { name: 'Before page 2, Changed, 4 removed' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('img', { name: 'After page 2, Changed, 5 added' }),
    ).toBeInTheDocument()
    await waitFor(() => expect(mockDoc.getPage).toHaveBeenCalled())
  })

  it('keeps default canvas aria-labels when descriptions are omitted', async () => {
    render(<PdfBeforeAfter beforeFile={beforeFile} afterBlob={afterFile} pageA={0} pageB={0} />)

    expect(await screen.findByRole('img', { name: 'Before page 1' })).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'After page 1' })).toBeInTheDocument()
    await waitFor(() => expect(mockDoc.getPage).toHaveBeenCalled())
  })
})
