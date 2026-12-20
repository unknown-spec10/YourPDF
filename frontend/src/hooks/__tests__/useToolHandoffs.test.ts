import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { MAX_FILE_SIZE_BYTES, MAX_FILE_SIZE_MB } from '@/lib/limits'

const pushMock = vi.hoisted(() => vi.fn())
const stashFileMock = vi.hoisted(() => vi.fn())
const clearHandoffMock = vi.hoisted(() => vi.fn())
const handoffResultFileMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: stashFileMock,
  clearHandoff: clearHandoffMock,
}))

vi.mock('@/lib/chainHandoff', () => ({
  handoffResultFile: handoffResultFileMock,
}))

import {
  useReturnHandoffLifecycle,
  useReturnToolHandoff,
  useToolHandoffs,
} from '../useToolHandoffs'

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

    it('tracks unlockBusy and recovery.busyItemId while stashing a batch item', async () => {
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
      expect(result.current.recovery.busyItemId).toBe('row-42')

      await act(async () => {
        resolveStash()
        await pending
      })

      expect(result.current.unlockBusy).toBeNull()
      expect(result.current.recovery.busyItemId).toBeNull()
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

  describe('unified recovery controller (CORRUPT_PDF)', () => {
    it('stashes damaged files for /repair, tracks busyItemId, and navigates with returnTo', async () => {
      let resolveStash!: () => void
      stashFileMock.mockReturnValue(
        new Promise<void>((resolve) => {
          resolveStash = resolve
        }),
      )
      const file = new File(['%PDF-1.4\nbroken'], 'damaged.pdf', { type: 'application/pdf' })
      const { result } = renderHook(() => useToolHandoffs('/workflows'))

      let pending!: Promise<void>
      act(() => {
        pending = result.current.recovery.handoff('CORRUPT_PDF', file, 'batch:row-99')
      })

      expect(result.current.recovery.busyCode).toBe('CORRUPT_PDF')
      expect(result.current.recovery.busyKey).toBe('batch:row-99')
      expect(result.current.recovery.busyItemId).toBe('row-99')

      await act(async () => {
        resolveStash()
        await pending
      })

      expect(stashFileMock).toHaveBeenCalledWith('/repair', file)
      expect(pushMock).toHaveBeenCalledWith('/repair?returnTo=%2Fworkflows')
      expect(result.current.recovery.busyItemId).toBeNull()
      expect(result.current.recovery.error).toBeNull()
    })

    it('enforces MAX_FILE_SIZE_BYTES and clears all recovery errors via clearRecoveryErrors', async () => {
      const oversized = new File([new Uint8Array(MAX_FILE_SIZE_BYTES + 1)], 'huge.pdf', {
        type: 'application/pdf',
      })
      const { result } = renderHook(() => useToolHandoffs('/flatten'))

      await act(async () => {
        await result.current.recovery.handoff('CORRUPT_PDF', oversized)
      })

      expect(stashFileMock).not.toHaveBeenCalled()
      expect(pushMock).not.toHaveBeenCalled()
      expect(result.current.recovery.errorCode).toBe('CORRUPT_PDF')
      expect(result.current.recovery.error).toBe(
        `This file is over the ${MAX_FILE_SIZE_MB} MB handoff limit — open Repair PDF and select it manually.`,
      )

      act(() => {
        result.current.clearRecoveryErrors()
      })
      expect(result.current.recovery.error).toBeNull()
      expect(result.current.repairError).toBeNull()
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
})

describe('useReturnToolHandoff', () => {
  beforeEach(() => {
    pushMock.mockReset()
    stashFileMock.mockReset()
    clearHandoffMock.mockReset()
    clearHandoffMock.mockResolvedValue(undefined)
    handoffResultFileMock.mockReset()
    handoffResultFileMock.mockImplementation(async (target, _blob, _name, navigate) => {
      navigate(target)
      return true
    })
    window.history.replaceState({}, '', '/')
  })

  it('resolves valid returnTo on mount, hands off the result file, and tracks isReturning', async () => {
    window.history.replaceState({}, '', '/ocr?returnTo=%2Fpdf-to-xlsx')
    let resolveHandoff!: (value: boolean) => void
    handoffResultFileMock.mockImplementation(
      (target, _blob, _name, navigate) =>
        new Promise<boolean>((resolve) => {
          resolveHandoff = (handed) => {
            if (handed) navigate(target)
            resolve(handed)
          }
        }),
    )

    const blob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })
    const { result } = renderHook(() =>
      useReturnToolHandoff({
        excludeRoute: '/ocr',
        resultBlob: blob,
        fileName: null,
        fallbackFileName: 'ocr_scan.pdf',
        resultLabel: 'searchable PDF',
      }),
    )

    expect(result.current.returnTool?.href).toBe('/pdf-to-xlsx')
    expect(result.current.returnTool?.name).toBe('PDF to Excel')
    expect(result.current.isReturning).toBe(false)
    expect(result.current.returnError).toBeNull()

    let pending!: Promise<void>
    act(() => {
      pending = result.current.handleReturnToTool()
    })

    expect(result.current.isReturning).toBe(true)

    await act(async () => {
      resolveHandoff(true)
      await pending
    })

    expect(handoffResultFileMock).toHaveBeenCalledWith(
      '/pdf-to-xlsx',
      blob,
      'ocr_scan.pdf',
      expect.any(Function),
      'ocr_scan.pdf',
    )
    expect(pushMock).toHaveBeenCalledWith('/pdf-to-xlsx')
    expect(result.current.isReturning).toBe(false)
    expect(result.current.returnError).toBeNull()
  })

  it('rejects external, unknown, or self-excluded returnTo values', () => {
    window.history.replaceState({}, '', '/repair?returnTo=https%3A%2F%2Fevil.example')
    const blob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })
    const { result, unmount } = renderHook(() =>
      useReturnToolHandoff({
        excludeRoute: '/repair',
        resultBlob: blob,
        fileName: 'repaired.pdf',
        fallbackFileName: 'repaired_document.pdf',
        resultLabel: 'repaired PDF',
      }),
    )
    expect(result.current.returnTool).toBeNull()
    unmount()

    window.history.replaceState({}, '', '/repair?returnTo=%2Frepair')
    const selfResult = renderHook(() =>
      useReturnToolHandoff({
        excludeRoute: '/repair',
        resultBlob: blob,
        fileName: 'repaired.pdf',
        fallbackFileName: 'repaired_document.pdf',
        resultLabel: 'repaired PDF',
      }),
    )
    expect(selfResult.result.current.returnTool).toBeNull()
  })

  it('syncs returnTool when window fires popstate', () => {
    window.history.replaceState({}, '', '/unlock')
    const blob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })
    const { result } = renderHook(() =>
      useReturnToolHandoff({
        excludeRoute: '/unlock',
        resultBlob: blob,
        fileName: 'unlocked.pdf',
        fallbackFileName: 'unlocked_document.pdf',
        resultLabel: 'unlocked PDF',
      }),
    )

    expect(result.current.returnTool).toBeNull()

    act(() => {
      window.history.replaceState({}, '', '/unlock?returnTo=%2Fcompress')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })

    expect(result.current.returnTool?.href).toBe('/compress')
    expect(result.current.returnTool?.name).toBe('Compress PDF')

    act(() => {
      window.history.replaceState({}, '', '/unlock')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })

    expect(result.current.returnTool).toBeNull()
  })

  it('does not hand off when enabled is false', async () => {
    window.history.replaceState({}, '', '/ocr?returnTo=%2Fpdf-to-xlsx')
    const blob = new Blob(['extracted text'], { type: 'text/plain' })
    const { result } = renderHook(() =>
      useReturnToolHandoff({
        excludeRoute: '/ocr',
        resultBlob: blob,
        fileName: 'ocr_scan.txt',
        fallbackFileName: 'ocr_scan.pdf',
        resultLabel: 'searchable PDF',
        enabled: false,
      }),
    )

    expect(result.current.returnTool?.href).toBe('/pdf-to-xlsx')

    await act(async () => {
      await result.current.handleReturnToTool()
    })

    expect(handoffResultFileMock).not.toHaveBeenCalled()
    expect(pushMock).not.toHaveBeenCalled()
    expect(result.current.returnError).toBeNull()
  })

  it('formats the size-limit error when handoffResultFile returns false and clears it via clearReturnError', async () => {
    window.history.replaceState({}, '', '/repair?returnTo=%2Fcompress')
    handoffResultFileMock.mockResolvedValue(false)
    const blob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })
    const { result } = renderHook(() =>
      useReturnToolHandoff({
        excludeRoute: '/repair',
        resultBlob: blob,
        fileName: 'repaired_huge.pdf',
        fallbackFileName: 'repaired_document.pdf',
        resultLabel: 'repaired PDF',
      }),
    )

    await act(async () => {
      await result.current.handleReturnToTool()
    })

    expect(pushMock).not.toHaveBeenCalled()
    expect(result.current.isReturning).toBe(false)
    expect(result.current.returnError).toBe(
      `This repaired PDF is too large for automatic handoff (${MAX_FILE_SIZE_MB} MB limit) — download it and open Compress PDF manually.`,
    )

    act(() => {
      result.current.clearReturnError()
    })
    expect(result.current.returnError).toBeNull()
  })

  it('surfaces a storage error message when handoffResultFile throws', async () => {
    window.history.replaceState({}, '', '/unlock?returnTo=%2Fcompress')
    handoffResultFileMock.mockRejectedValue(new Error('IndexedDB quota exceeded'))
    const blob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })
    const { result } = renderHook(() =>
      useReturnToolHandoff({
        excludeRoute: '/unlock',
        resultBlob: blob,
        fileName: 'unlocked_doc.pdf',
        fallbackFileName: 'unlocked_document.pdf',
        resultLabel: 'unlocked PDF',
      }),
    )

    await act(async () => {
      await result.current.handleReturnToTool()
    })

    expect(pushMock).not.toHaveBeenCalled()
    expect(result.current.isReturning).toBe(false)
    expect(result.current.returnError).toBe(
      'Could not prepare this file for Compress PDF — download it and open it there manually.',
    )
  })

  it('clears returnTool, returnError, pending handoff, and returnTo query param while preserving other params and hash', async () => {
    window.history.replaceState({}, '', '/unlock?foo=1&returnTo=%2Fcompress&bar=2#section')
    handoffResultFileMock.mockRejectedValue(new Error('IndexedDB quota exceeded'))
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState')
    const pushStateSpy = vi.spyOn(window.history, 'pushState')

    const blob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })
    const { result } = renderHook(() =>
      useReturnToolHandoff({
        excludeRoute: '/unlock',
        resultBlob: blob,
        fileName: 'unlocked_doc.pdf',
        fallbackFileName: 'unlocked_document.pdf',
        resultLabel: 'unlocked PDF',
      }),
    )

    expect(result.current.returnTool?.href).toBe('/compress')

    await act(async () => {
      await result.current.handleReturnToTool()
    })
    expect(result.current.returnError).not.toBeNull()

    replaceStateSpy.mockClear()
    pushStateSpy.mockClear()

    act(() => {
      result.current.clearReturnTool()
    })

    expect(result.current.returnTool).toBeNull()
    expect(result.current.returnError).toBeNull()
    expect(clearHandoffMock).toHaveBeenCalledWith('/unlock')
    expect(window.location.pathname).toBe('/unlock')
    expect(window.location.search).toBe('?foo=1&bar=2')
    expect(window.location.hash).toBe('#section')
    expect(replaceStateSpy).toHaveBeenCalledTimes(1)
    expect(pushStateSpy).not.toHaveBeenCalled()

    replaceStateSpy.mockRestore()
    pushStateSpy.mockRestore()
  })

  it('strips returnTo cleanly when it is the only query parameter and keeps popstate sync working', () => {
    window.history.replaceState({}, '', '/repair?returnTo=%2Fmerge')
    const blob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })
    const { result } = renderHook(() =>
      useReturnToolHandoff({
        excludeRoute: '/repair',
        resultBlob: blob,
        fileName: 'repaired.pdf',
        fallbackFileName: 'repaired_document.pdf',
        resultLabel: 'repaired PDF',
      }),
    )

    expect(result.current.returnTool?.href).toBe('/merge')

    act(() => {
      result.current.clearReturnTool()
    })

    expect(result.current.returnTool).toBeNull()
    expect(window.location.pathname).toBe('/repair')
    expect(window.location.search).toBe('')
    expect(clearHandoffMock).toHaveBeenCalledWith('/repair')

    act(() => {
      window.history.replaceState({}, '', '/repair?returnTo=%2Fcompress')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })

    expect(result.current.returnTool?.href).toBe('/compress')
  })
})

describe('useReturnHandoffLifecycle', () => {
  beforeEach(() => {
    pushMock.mockReset()
    stashFileMock.mockReset()
    clearHandoffMock.mockReset()
    clearHandoffMock.mockResolvedValue(undefined)
    handoffResultFileMock.mockReset()
    handoffResultFileMock.mockImplementation(async (target, _blob, _name, navigate) => {
      navigate(target)
      return true
    })
    window.history.replaceState({}, '', '/repair?returnTo=%2Fcompress')
  })

  it('clears stale returnError before calling resetJob on onRetry', async () => {
    handoffResultFileMock.mockRejectedValue(new Error('IndexedDB quota exceeded'))
    const blob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })
    const initialFile = new File(['%PDF-1.4'], 'broken.pdf', { type: 'application/pdf' })
    const setFile = vi.fn()
    const events: string[] = []
    const resetJob = vi.fn(() => {
      events.push('resetJob')
    })

    const { result } = renderHook(() =>
      useReturnHandoffLifecycle({
        excludeRoute: '/repair',
        resultBlob: blob,
        fileName: 'repaired_broken.pdf',
        fallbackFileName: 'repaired_document.pdf',
        resultLabel: 'repaired PDF',
        file: initialFile,
        setFile,
        resetJob,
      }),
    )

    await act(async () => {
      await result.current.handleReturnToTool()
    })
    expect(result.current.returnError).toBe(
      'Could not prepare this file for Compress PDF — download it and open it there manually.',
    )

    act(() => {
      result.current.onRetry()
    })

    expect(result.current.returnError).toBeNull()
    expect(result.current.returnTool?.href).toBe('/compress')
    expect(resetJob).toHaveBeenCalledTimes(1)
    expect(events).toEqual(['resetJob'])
    expect(setFile).not.toHaveBeenCalled()
  })

  it('keeps returnTool on initial file accept, clears it on file replacement, and runs onAfterFileAccepted', () => {
    const firstFile = new File(['%PDF-1.4'], 'first.pdf', { type: 'application/pdf' })
    const secondFile = new File(['%PDF-1.4'], 'second.pdf', { type: 'application/pdf' })
    const setFile = vi.fn()
    const resetJob = vi.fn()
    const onAfterFileAccepted = vi.fn()

    const { result, rerender } = renderHook(
      ({ file }: { file: File | null }) =>
        useReturnHandoffLifecycle({
          excludeRoute: '/unlock',
          resultBlob: null,
          fileName: null,
          fallbackFileName: 'unlocked_document.pdf',
          resultLabel: 'unlocked PDF',
          file,
          setFile,
          resetJob,
          onAfterFileAccepted,
        }),
      { initialProps: { file: null as File | null } },
    )

    expect(result.current.returnTool?.href).toBe('/compress')

    // Initial file acceptance preserves returnTo context
    act(() => {
      result.current.onFileAccepted(firstFile)
    })

    expect(setFile).toHaveBeenCalledWith(firstFile)
    expect(onAfterFileAccepted).toHaveBeenCalledWith(firstFile)
    expect(result.current.returnTool?.href).toBe('/compress')
    expect(window.location.search).toBe('?returnTo=%2Fcompress')

    // Replacing an active file clears returnTo context
    rerender({ file: firstFile })
    act(() => {
      result.current.onFileAccepted(secondFile)
    })

    expect(setFile).toHaveBeenCalledWith(secondFile)
    expect(onAfterFileAccepted).toHaveBeenCalledWith(secondFile)
    expect(result.current.returnTool).toBeNull()
    expect(window.location.search).toBe('')
    expect(clearHandoffMock).toHaveBeenCalledWith('/unlock')
  })

  it('keeps returnTool context when onFileUnlocked updates the same document', () => {
    const lockedFile = new File(['%PDF-1.4'], 'locked.pdf', { type: 'application/pdf' })
    const unlockedFile = new File(['%PDF-1.4'], 'unlocked.pdf', { type: 'application/pdf' })
    const setFile = vi.fn()
    const resetJob = vi.fn()

    const { result } = renderHook(() =>
      useReturnHandoffLifecycle({
        excludeRoute: '/repair',
        resultBlob: null,
        fileName: null,
        fallbackFileName: 'repaired_document.pdf',
        resultLabel: 'repaired PDF',
        file: lockedFile,
        setFile,
        resetJob,
      }),
    )

    act(() => {
      result.current.onFileUnlocked(unlockedFile)
    })

    expect(setFile).toHaveBeenCalledWith(unlockedFile)
    expect(result.current.returnTool?.href).toBe('/compress')
    expect(window.location.search).toBe('?returnTo=%2Fcompress')
    expect(clearHandoffMock).not.toHaveBeenCalled()
  })

  it('runs setFile(null), onAfterReset, clearReturnTool, and resetJob in order on onReset', () => {
    const file = new File(['%PDF-1.4'], 'scan.pdf', { type: 'application/pdf' })
    const callOrder: string[] = []
    const setFile = vi.fn(() => callOrder.push('setFile'))
    const onAfterReset = vi.fn(() => callOrder.push('onAfterReset'))
    const resetJob = vi.fn(() => callOrder.push('resetJob'))
    clearHandoffMock.mockImplementation(() => {
      callOrder.push('clearHandoff')
      return Promise.resolve()
    })

    const { result } = renderHook(() =>
      useReturnHandoffLifecycle({
        excludeRoute: '/ocr',
        resultBlob: null,
        fileName: null,
        fallbackFileName: 'ocr_scan.pdf',
        resultLabel: 'searchable PDF',
        file,
        setFile,
        resetJob,
        onAfterReset,
      }),
    )

    act(() => {
      result.current.onReset()
    })

    expect(setFile).toHaveBeenCalledWith(null)
    expect(callOrder).toEqual(['setFile', 'onAfterReset', 'clearHandoff', 'resetJob'])
    expect(result.current.returnTool).toBeNull()
    expect(window.location.search).toBe('')
  })

  it('clears returnTool on onBatchModeChange(true), forwards batch state, and clears file/job on onBatchEscalate', () => {
    const file = new File(['%PDF-1.4'], 'scan.pdf', { type: 'application/pdf' })
    const setFile = vi.fn()
    const resetJob = vi.fn()
    const onBatchModeChange = vi.fn()

    const { result } = renderHook(() =>
      useReturnHandoffLifecycle({
        excludeRoute: '/ocr',
        resultBlob: null,
        fileName: null,
        fallbackFileName: 'ocr_scan.pdf',
        resultLabel: 'searchable PDF',
        file,
        setFile,
        resetJob,
        onBatchModeChange,
      }),
    )

    act(() => {
      result.current.onBatchModeChange(false)
    })
    expect(onBatchModeChange).toHaveBeenCalledWith(false)
    expect(result.current.returnTool?.href).toBe('/compress')

    act(() => {
      result.current.onBatchModeChange(true)
    })
    expect(onBatchModeChange).toHaveBeenCalledWith(true)
    expect(result.current.returnTool).toBeNull()
    expect(window.location.search).toBe('')
    expect(clearHandoffMock).toHaveBeenCalledWith('/ocr')

    act(() => {
      result.current.onBatchEscalate()
    })
    expect(setFile).toHaveBeenCalledWith(null)
    expect(resetJob).toHaveBeenCalledTimes(1)
  })
})
