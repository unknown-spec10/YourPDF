import { beforeEach, describe, expect, it, vi } from 'vitest'

import { MAX_BATCH_FILES, MAX_FILE_SIZE_BYTES } from '@/lib/limits'

const stashFileMock = vi.hoisted(() => vi.fn())
const stashFilesMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/handoff', () => ({
  stashFile: stashFileMock,
  stashFiles: stashFilesMock,
}))

import { blobToFile, handoffResultFile, handoffResultFiles } from '../chainHandoff'

describe('handoffResultFile', () => {
  beforeEach(() => {
    stashFileMock.mockReset()
    stashFileMock.mockResolvedValue(undefined)
    stashFilesMock.mockReset()
    stashFilesMock.mockResolvedValue(undefined)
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

describe('handoffResultFiles', () => {
  beforeEach(() => {
    stashFilesMock.mockReset()
    stashFilesMock.mockResolvedValue(undefined)
  })

  it('stashes and navigates when all files are within limits', async () => {
    const navigate = vi.fn()
    const files = [
      new File(['%PDF-1'], 'a.pdf', { type: 'application/pdf' }),
      new File(['%PDF-2'], 'b.pdf', { type: 'application/pdf' }),
    ]

    await expect(handoffResultFiles('/compress', files, navigate)).resolves.toBe(true)
    expect(stashFilesMock).toHaveBeenCalledWith('/compress', files)
    expect(navigate).toHaveBeenCalledWith('/compress')
  })

  it('refuses empty lists, lists over MAX_BATCH_FILES, or files over MAX_FILE_SIZE_BYTES', async () => {
    const navigate = vi.fn()

    await expect(handoffResultFiles('/compress', [], navigate)).resolves.toBe(false)

    const tooMany = Array.from(
      { length: MAX_BATCH_FILES + 1 },
      (_, idx) => new File(['%PDF'], `doc-${idx}.pdf`, { type: 'application/pdf' }),
    )
    await expect(handoffResultFiles('/compress', tooMany, navigate)).resolves.toBe(false)

    const oversized = new File([new Uint8Array(MAX_FILE_SIZE_BYTES + 1)], 'huge.pdf', {
      type: 'application/pdf',
    })
    await expect(handoffResultFiles('/compress', [oversized], navigate)).resolves.toBe(false)

    expect(stashFilesMock).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
  })
})
