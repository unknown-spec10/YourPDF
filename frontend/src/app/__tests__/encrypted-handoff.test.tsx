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
      actionPrompt: /continue rotating in place/i,
    },
    {
      route: '/watermark',
      Component: WatermarkPage,
      submitName: /Add Watermark/i,
      actionPrompt: /continue watermarking in place/i,
    },
    {
      route: '/add-page-numbers',
      Component: AddPageNumbersPage,
      submitName: /Add Page Numbers/i,
      actionPrompt: /continue numbering in place/i,
    },
    {
      route: '/split',
      Component: SplitPage,
      submitName: /Split PDF/i,
      actionPrompt: /continue splitting in place/i,
    },
    {
      route: '/protect',
      Component: ProtectPage,
      submitName: /Encrypt PDF/i,
      actionPrompt: /continue protecting in place/i,
    },
  ])(
    'shows centralized inline unlock card and hides submit until unlocked on $route',
    async ({ route, Component, submitName, actionPrompt }) => {
      mocks.pathname = route
      const locked = makeLockedPdf()

      render(<Component />)
      dropSingleFile(locked)

      expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
      expect(screen.getByText(actionPrompt)).toBeInTheDocument()
      expect(screen.getByLabelText(/PDF password/i)).toBeInTheDocument()
      expect(screen.queryByText(/reading…/i)).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: submitName })).toBeNull()

      const fallbackBtn = screen.getByRole('button', { name: /Open Unlock PDF/i })
      fireEvent.click(fallbackBtn)
      await waitFor(() => {
        expect(mocks.stashFile).toHaveBeenCalledWith('/unlock', locked)
        expect(mocks.push).toHaveBeenCalledWith(`/unlock?returnTo=${encodeURIComponent(route)}`)
      })
    },
  )
})
