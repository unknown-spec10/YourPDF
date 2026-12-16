import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  stashFile: vi.fn(),
  takeFiles: vi.fn(),
  clearHandoff: vi.fn(),
  pathname: '/crop-pdf',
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

import CropPdfPage from '../crop-pdf/page'
import SignPage from '../sign/page'
import RedactPage from '../redact/page'
import ComparePage from '../compare/page'
import WatermarkPage from '../watermark/page'
import AddPageNumbersPage from '../add-page-numbers/page'
import SplitPage from '../split/page'
import OrganizePage from '../organize/page'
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
      route: '/crop-pdf',
      Component: CropPdfPage,
      submitName: /Crop and save PDF/i,
      returnCaption: /returns to Crop PDF once unlocked/i,
    },
    {
      route: '/sign',
      Component: SignPage,
      submitName: /^Sign PDF$/i,
      returnCaption: /returns to Sign PDF once unlocked/i,
    },
    {
      route: '/redact',
      Component: RedactPage,
      submitName: /Apply Redaction/i,
      returnCaption: /returns to True Redact once unlocked/i,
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
        expect(mocks.push).toHaveBeenCalledWith(
          `/unlock?returnTo=${encodeURIComponent(route)}`,
        )
      })
    },
  )

  it('shows per-slot unlock handoff cards and disables Compare on /compare', async () => {
    mocks.pathname = '/compare'
    const lockedA = makeLockedPdf('original-locked.pdf')
    const lockedB = makeLockedPdf('modified-locked.pdf')

    render(<ComparePage />)
    const dropzones = screen.getAllByRole('button', { name: /drop/i })
    fireEvent.drop(dropzones[0], { dataTransfer: { files: [lockedA], types: ['Files'] } })
    fireEvent.drop(dropzones[1], { dataTransfer: { files: [lockedB], types: ['Files'] } })

    const unlockButtons = await screen.findAllByRole('button', { name: /Unlock this PDF/i })
    expect(unlockButtons).toHaveLength(2)
    expect(screen.queryByText(/Loading original PDF/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/Loading modified PDF/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Compare PDFs/i })).toBeDisabled()

    fireEvent.click(unlockButtons[0])
    await waitFor(() => {
      expect(mocks.stashFile).toHaveBeenCalledWith('/unlock', lockedA)
      expect(mocks.push).toHaveBeenCalledWith('/unlock?returnTo=%2Fcompare')
    })
  })

  it('stashes an encrypted source with returnTo=/organize on /organize', async () => {
    mocks.pathname = '/organize'
    const locked = makeLockedPdf('locked-org.pdf')

    render(<OrganizePage />)
    dropSingleFile(locked)

    const unlockBtn = await screen.findByRole('button', { name: /Unlock this PDF/i })
    expect(
      screen.getByText(/returns to Organize PDF once unlocked/i),
    ).toBeInTheDocument()

    fireEvent.click(unlockBtn)
    await waitFor(() => {
      expect(mocks.stashFile).toHaveBeenCalledWith('/unlock', locked)
      expect(mocks.push).toHaveBeenCalledWith('/unlock?returnTo=%2Forganize')
    })
  })
})
