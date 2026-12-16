import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  stashFile: vi.fn(),
  takeFiles: vi.fn(),
  clearHandoff: vi.fn(),
  pathname: '/watermark',
  pdfDocState: {
    doc: null as unknown,
    pageCount: 0,
    error: 'This PDF is password-protected. Unlock it first before continuing.',
    isEncrypted: true,
    loading: false,
  },
  pageCountState: {
    pageCount: null as number | null,
    loading: false,
    error: 'This PDF is password-protected. Unlock it first before continuing.',
    isEncrypted: true,
  },
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => mocks.pathname,
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: mocks.takeFiles,
  takeFile: vi.fn().mockResolvedValue(null),
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: () => mocks.pdfDocState,
  usePdfPageCount: () => mocks.pageCountState,
  usePdfDocumentCache: (entries: ReadonlyArray<{ id: string }>) =>
    Object.fromEntries(
      entries.map((entry) => [
        entry.id,
        {
          doc: null,
          pageCount: 0,
          error: 'This PDF is password-protected. Unlock it first before continuing.',
          isEncrypted: true,
          loading: false,
        },
      ]),
    ),
}))

import RotatePage from '../rotate/page'
import WatermarkPage from '../watermark/page'
import AddPageNumbersPage from '../add-page-numbers/page'
import SplitPage from '../split/page'
import ProtectPage from '../protect/page'

function makeLockedPdf(name = 'locked.pdf') {
  return new File(['%PDF-1.4'], name, { type: 'application/pdf' })
}

function dropSingleFile(file: File) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
}

describe('Encrypted PDF unlock handoff across interactive workspaces', () => {
  beforeEach(() => {
    mocks.push.mockReset()
    mocks.stashFile.mockReset()
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.takeFiles.mockReset()
    mocks.takeFiles.mockResolvedValue([])
    mocks.clearHandoff.mockReset()
    mocks.clearHandoff.mockResolvedValue(undefined)
    URL.createObjectURL = vi.fn(() => 'blob:locked-url')
    URL.revokeObjectURL = vi.fn()
  })

  it.each([
    {
      route: '/rotate',
      Component: RotatePage,
      submitName: /Rotate PDF/i,
      returnCaption: /returns to Rotate PDF once unlocked/i,
    },
    {
      route: '/watermark',
      Component: WatermarkPage,
      submitName: /Add Watermark/i,
      returnCaption: /returns to Watermark PDF once unlocked/i,
    },
    {
      route: '/add-page-numbers',
      Component: AddPageNumbersPage,
      submitName: /Add Page Numbers/i,
      returnCaption: /returns to Add Page Numbers once unlocked/i,
    },
    {
      route: '/split',
      Component: SplitPage,
      submitName: /Split PDF/i,
      returnCaption: /returns to Split PDF once unlocked/i,
    },
    {
      route: '/protect',
      Component: ProtectPage,
      submitName: /Encrypt PDF/i,
      returnCaption: /returns to Protect PDF once unlocked/i,
    },
  ])(
    'shows shared unlock handoff banner and disables submit on $route',
    async ({ route, Component, submitName, returnCaption }) => {
      mocks.pathname = route
      const locked = makeLockedPdf()

      render(<Component />)
      dropSingleFile(locked)

      const unlockBtn = await screen.findByRole('button', { name: /Unlock this PDF/i })
      expect(screen.getByText(returnCaption)).toBeInTheDocument()
      expect(screen.queryByText(/reading…/i)).not.toBeInTheDocument()

      const submitBtn = screen.getByRole('button', { name: submitName })
      expect(submitBtn).toBeDisabled()

      fireEvent.click(unlockBtn)
      await waitFor(() => {
        expect(mocks.stashFile).toHaveBeenCalledWith('/unlock', locked)
        expect(mocks.push).toHaveBeenCalledWith(`/unlock?returnTo=${encodeURIComponent(route)}`)
      })
    },
  )
})
