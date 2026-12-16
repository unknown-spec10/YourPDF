import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { MAX_BATCH_FILES, MAX_FILE_SIZE_BYTES, MAX_FILE_SIZE_MB } from '@/lib/limits'

const pushMock = vi.hoisted(() => vi.fn())
const stashFileMock = vi.hoisted(() => vi.fn())
const handoffResultFileMock = vi.hoisted(() => vi.fn())
const handoffResultFilesMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: stashFileMock,
}))

vi.mock('@/lib/chainHandoff', () => ({
  handoffResultFile: handoffResultFileMock,
  handoffResultFiles: handoffResultFilesMock,
}))

import { useToolHandoffs } from '../useToolHandoffs'

describe('useToolHandoffs', () => {
  beforeEach(() => {
    pushMock.mockReset()
    stashFileMock.mockReset()
    stashFileMock.mockResolvedValue(undefined)
    handoffResultFileMock.mockReset()
    handoffResultFileMock.mockImplementation(async (target, _blob, _name, navigate) => {
      navigate(target)
      return true
    })
    handoffResultFilesMock.mockReset()
    handoffResultFilesMock.mockImplementation(async (target, _files, navigate) => {
      navigate(target)
      return true
    })
  })

  describe('handoffToUnlock', () => {
    it('stashes the file for /unlock and navigates with returnTo for the given route', async () => {
      const file = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
      const { result } = renderHook(() => useToolHandoffs('/workflows'))

      await act(async () => {
        await result.current.handoffToUnlock(file)
      })

      expect(stashFileMock).toHaveBeenCalledWith('/unlock', file)
      expect(pushMock).toHaveBeenCalledWith('/unlock?returnTo=%2Fworkflows')
      expect(result.current.unlockBusy).toBeNull()
      expect(result.current.unlockError).toBeNull()
    })

    it('tracks unlockBusy and busyUnlockItemId while stashing a batch item', async () => {
      let resolveStash!: () => void
      stashFileMock.mockReturnValue(
        new Promise<void>((resolve) => {
          resolveStash = resolve
        }),
      )
      const file = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
      const { result } = renderHook(() => useToolHandoffs('/compress'))

      let pending!: Promise<void>
      act(() => {
        pending = result.current.handoffToUnlock(file, 'batch:row-42')
      })

      expect(result.current.unlockBusy).toBe('batch:row-42')
      expect(result.current.busyUnlockItemId).toBe('row-42')

      await act(async () => {
        resolveStash()
        await pending
      })

      expect(result.current.unlockBusy).toBeNull()
      expect(result.current.busyUnlockItemId).toBeNull()
      expect(pushMock).toHaveBeenCalledWith('/unlock?returnTo=%2Fcompress')
    })

    it('rejects files over MAX_FILE_SIZE_BYTES without stashing or navigating', async () => {
      const oversized = new File([new Uint8Array(MAX_FILE_SIZE_BYTES + 1)], 'huge.pdf', {
        type: 'application/pdf',
      })
      const { result } = renderHook(() => useToolHandoffs('/workflows'))

      await act(async () => {
        await result.current.handoffToUnlock(oversized)
      })

      expect(stashFileMock).not.toHaveBeenCalled()
      expect(pushMock).not.toHaveBeenCalled()
      expect(result.current.unlockError).toBe(
        `This file is over the ${MAX_FILE_SIZE_MB} MB handoff limit — open Unlock PDF and select it manually.`,
      )

      act(() => {
        result.current.clearUnlockError()
      })
      expect(result.current.unlockError).toBeNull()
    })

    it('surfaces an error message when stashing fails', async () => {
      stashFileMock.mockRejectedValue(new Error('IndexedDB unavailable'))
      const file = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
      const { result } = renderHook(() => useToolHandoffs('/compress'))

      await act(async () => {
        await result.current.handoffToUnlock(file)
      })

      expect(pushMock).not.toHaveBeenCalled()
      expect(result.current.unlockBusy).toBeNull()
      expect(result.current.unlockError).toBe(
        'Could not send this file to Unlock PDF — open Unlock PDF and upload it manually.',
      )
    })
  })

  describe('handoffToOcr', () => {
    it('stashes the file for /ocr and navigates with returnTo for the given route', async () => {
      const file = new File(['%PDF-1.4'], 'scan.pdf', { type: 'application/pdf' })
      const { result } = renderHook(() => useToolHandoffs('/pdf-to-xlsx'))

      await act(async () => {
        await result.current.handoffToOcr(file)
      })

      expect(stashFileMock).toHaveBeenCalledWith('/ocr', file)
      expect(pushMock).toHaveBeenCalledWith('/ocr?returnTo=%2Fpdf-to-xlsx')
      expect(result.current.ocrBusy).toBeNull()
      expect(result.current.ocrError).toBeNull()
    })

    it('tracks ocrBusy while stashing', async () => {
      let resolveStash!: () => void
      stashFileMock.mockReturnValue(
        new Promise<void>((resolve) => {
          resolveStash = resolve
        }),
      )
      const file = new File(['%PDF-1.4'], 'scan.pdf', { type: 'application/pdf' })
      const { result } = renderHook(() => useToolHandoffs('/pdf-to-xlsx'))

      let pending!: Promise<void>
      act(() => {
        pending = result.current.handoffToOcr(file)
      })

      expect(result.current.ocrBusy).toBe('single')

      await act(async () => {
        resolveStash()
        await pending
      })

      expect(result.current.ocrBusy).toBeNull()
      expect(pushMock).toHaveBeenCalledWith('/ocr?returnTo=%2Fpdf-to-xlsx')
    })

    it('rejects files over MAX_FILE_SIZE_BYTES without stashing or navigating', async () => {
      const oversized = new File([new Uint8Array(MAX_FILE_SIZE_BYTES + 1)], 'huge-scan.pdf', {
        type: 'application/pdf',
      })
      const { result } = renderHook(() => useToolHandoffs('/pdf-to-xlsx'))

      await act(async () => {
        await result.current.handoffToOcr(oversized)
      })

      expect(stashFileMock).not.toHaveBeenCalled()
      expect(pushMock).not.toHaveBeenCalled()
      expect(result.current.ocrError).toBe(
        `This file is over the ${MAX_FILE_SIZE_MB} MB handoff limit — open OCR PDF and select it manually.`,
      )

      act(() => {
        result.current.clearOcrError()
      })
      expect(result.current.ocrError).toBeNull()
    })

    it('surfaces an error message when stashing fails', async () => {
      stashFileMock.mockRejectedValue(new Error('IndexedDB unavailable'))
      const file = new File(['%PDF-1.4'], 'scan.pdf', { type: 'application/pdf' })
      const { result } = renderHook(() => useToolHandoffs('/pdf-to-xlsx'))

      await act(async () => {
        await result.current.handoffToOcr(file)
      })

      expect(pushMock).not.toHaveBeenCalled()
      expect(result.current.ocrBusy).toBeNull()
      expect(result.current.ocrError).toBe(
        'Could not send this file to OCR PDF — open OCR PDF and upload it manually.',
      )
    })
  })

  describe('chainResultFile', () => {
    it('delegates to handoffResultFile with fallbackName and tracks busyKey', async () => {
      let resolveHandoff!: (value: boolean) => void
      handoffResultFileMock.mockReturnValue(
        new Promise<boolean>((resolve) => {
          resolveHandoff = resolve
        }),
      )
      const blob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })
      const { result } = renderHook(() => useToolHandoffs('/workflows'))

      let pending!: Promise<boolean>
      act(() => {
        pending = result.current.chainResultFile({
          target: '/compress',
          blob,
          fileName: 'out.pdf',
          busyKey: 'item-1:/compress',
          fallbackName: 'workflow.pdf',
        })
      })

      expect(result.current.chainBusy).toBe('item-1:/compress')

      let handed = false
      await act(async () => {
        resolveHandoff(true)
        handed = await pending
      })

      expect(handed).toBe(true)
      expect(handoffResultFileMock).toHaveBeenCalledWith(
        '/compress',
        blob,
        'out.pdf',
        expect.any(Function),
        'workflow.pdf',
      )
      expect(result.current.chainBusy).toBeNull()
      expect(result.current.chainError).toBeNull()
    })

    it('sets the default too-large error when handoffResultFile returns false', async () => {
      handoffResultFileMock.mockResolvedValue(false)
      const blob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })
      const { result } = renderHook(() => useToolHandoffs('/workflows'))

      let handed = true
      await act(async () => {
        handed = await result.current.chainResultFile({
          target: '/compress',
          blob,
          fileName: 'big.pdf',
          fallbackName: 'workflow.pdf',
        })
      })

      expect(handed).toBe(false)
      expect(result.current.chainBusy).toBeNull()
      expect(result.current.chainError).toBe(
        'This result is too large for another tool (30 MB limit). Download it and open it there manually.',
      )

      act(() => {
        result.current.clearChainError()
      })
      expect(result.current.chainError).toBeNull()
    })

    it('surfaces an error message when handoffResultFile throws', async () => {
      handoffResultFileMock.mockRejectedValue(new Error('quota exceeded'))
      const blob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })
      const { result } = renderHook(() => useToolHandoffs('/workflows'))

      let handed = true
      await act(async () => {
        handed = await result.current.chainResultFile({
          target: '/compress',
          blob,
          fileName: 'out.pdf',
          fallbackName: 'workflow.pdf',
        })
      })

      expect(handed).toBe(false)
      expect(result.current.chainBusy).toBeNull()
      expect(result.current.chainError).toBe(
        'Could not prepare this result for the next tool. Download it and open it there manually.',
      )
    })
  })

  describe('chainResultFiles', () => {
    it('delegates to handoffResultFiles and tracks busyChainAllTarget', async () => {
      let resolveHandoff!: (value: boolean) => void
      handoffResultFilesMock.mockReturnValue(
        new Promise<boolean>((resolve) => {
          resolveHandoff = resolve
        }),
      )
      const files = [
        new File(['%PDF-1.4'], 'a.pdf', { type: 'application/pdf' }),
        new File(['%PDF-1.4'], 'b.pdf', { type: 'application/pdf' }),
      ]
      const { result } = renderHook(() => useToolHandoffs('/workflows'))

      let pending!: Promise<boolean>
      act(() => {
        pending = result.current.chainResultFiles({
          target: '/merge',
          files,
        })
      })

      expect(result.current.chainBusy).toBe('all:/merge')
      expect(result.current.busyChainAllTarget).toBe('/merge')

      let handed = false
      await act(async () => {
        resolveHandoff(true)
        handed = await pending
      })

      expect(handed).toBe(true)
      expect(handoffResultFilesMock).toHaveBeenCalledWith('/merge', files, expect.any(Function))
      expect(result.current.chainBusy).toBeNull()
      expect(result.current.busyChainAllTarget).toBeNull()
      expect(result.current.chainError).toBeNull()
    })

    it('surfaces a batch limit error when handoffResultFiles returns false', async () => {
      handoffResultFilesMock.mockResolvedValue(false)
      const files = [
        new File(['%PDF-1.4'], 'a.pdf', { type: 'application/pdf' }),
        new File(['%PDF-1.4'], 'b.pdf', { type: 'application/pdf' }),
      ]
      const { result } = renderHook(() => useToolHandoffs('/workflows'))

      let handed = true
      await act(async () => {
        handed = await result.current.chainResultFiles({
          target: '/merge',
          files,
        })
      })

      expect(handed).toBe(false)
      expect(result.current.chainError).toBe(
        `Could not hand off all 2 files (max ${MAX_BATCH_FILES} files, ${MAX_FILE_SIZE_MB} MB each) — download the ZIP below and open them manually.`,
      )
    })

    it('surfaces an error when handoffResultFiles throws', async () => {
      handoffResultFilesMock.mockRejectedValue(new Error('IndexedDB unavailable'))
      const files = [new File(['%PDF-1.4'], 'a.pdf', { type: 'application/pdf' })]
      const { result } = renderHook(() => useToolHandoffs('/workflows'))

      let handed = true
      await act(async () => {
        handed = await result.current.chainResultFiles({
          target: '/merge',
          files,
        })
      })

      expect(handed).toBe(false)
      expect(result.current.chainError).toBe(
        'Could not prepare these files for the next tool — download the ZIP below and open the target tool manually.',
      )
    })
  })
})
