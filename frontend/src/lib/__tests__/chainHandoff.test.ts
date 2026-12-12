import { beforeEach, describe, expect, it, vi } from 'vitest'

import { MAX_FILE_SIZE_BYTES } from '@/lib/limits'

const stashFileMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/handoff', () => ({
  stashFile: stashFileMock,
}))

import { blobToFile, handoffResultFile } from '../chainHandoff'

describe('handoffResultFile', () => {
  beforeEach(() => {
    stashFileMock.mockReset()
    stashFileMock.mockResolvedValue(undefined)
  })

  it('stashes and navigates for a result within the per-file limit', async () => {
    const navigate = vi.fn()
    const blob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })

    await expect(handoffResultFile('/compress', blob, 'out.pdf', navigate)).resolves.toBe(true)
    expect(stashFileMock).toHaveBeenCalledTimes(1)
    expect(stashFileMock.mock.calls[0][0]).toBe('/compress')
    expect(navigate).toHaveBeenCalledWith('/compress')
  })

  it('refuses results over the per-file limit without stashing or navigating', async () => {
    const navigate = vi.fn()
    const oversized = new Blob([new Uint8Array(MAX_FILE_SIZE_BYTES + 1)], {
      type: 'application/pdf',
    })

    await expect(handoffResultFile('/compress', oversized, 'big.pdf', navigate)).resolves.toBe(
      false,
    )
    expect(stashFileMock).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('returns false without a blob', async () => {
    const navigate = vi.fn()
    await expect(handoffResultFile('/compress', null, 'x.pdf', navigate)).resolves.toBe(false)
    expect(stashFileMock).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
  })

  it('propagates stash failures so callers can surface them', async () => {
    stashFileMock.mockRejectedValue(new Error('quota exceeded'))
    const navigate = vi.fn()
    const blob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })

    await expect(handoffResultFile('/compress', blob, 'out.pdf', navigate)).rejects.toThrow(
      'quota exceeded',
    )
    expect(navigate).not.toHaveBeenCalled()
  })

  it('blobToFile falls back to the default name and pdf type', () => {
    const file = blobToFile(new Blob(['x']), null)
    expect(file?.name).toBe('yourpdf-result.pdf')
    expect(file?.type).toBe('application/pdf')
    expect(blobToFile(null, 'x.pdf')).toBeNull()
  })
})
