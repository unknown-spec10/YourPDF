import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useInlinePdfRepair } from '@/hooks/useInlinePdfRepair'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  stashFile: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/compare',
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFiles: vi.fn().mockResolvedValue([]),
  clearHandoff: vi.fn().mockResolvedValue(undefined),
}))

import InlinePdfRepairCard from '../InlinePdfRepairCard'

function okPdfResponse(bytes = '%PDF-1.4 repaired') {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? 'application/pdf' : null,
    },
    blob: async () => new Blob([bytes], { type: 'application/pdf' }),
    json: async () => ({}),
  }
}

function errorResponse(status: number, detail: string) {
  return {
    ok: false,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? 'application/json' : null,
    },
    json: async () => ({ detail }),
    blob: async () => new Blob(),
  }
}

describe('InlinePdfRepairCard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.stashFile.mockResolvedValue(undefined)
  })

  it('submits damaged PDF to /api/v1/repair with mode="auto" and calls onRepaired with swapped File', async () => {
    let resolveFetch!: (value: unknown) => void
    mocks.submitJob.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve
        }),
    )

    const corruptFile = new File(['%PDF-corrupt'], 'broken-report.pdf', {
      type: 'application/pdf',
    })
    const onRepaired = vi.fn()
    const onChooseAnotherFile = vi.fn()

    render(
      <InlinePdfRepairCard
        file={corruptFile}
        route="/compare"
        actionVerb="comparing"
        fileLabel="Modified PDF · broken-report.pdf"
        chooseAnotherLabel="Remove file"
        onRepaired={onRepaired}
        onChooseAnotherFile={onChooseAnotherFile}
      />,
    )

    expect(screen.getByText('This PDF appears damaged')).toBeInTheDocument()
    expect(screen.getByText('Modified PDF · broken-report.pdf')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /repair & continue/i }))

    expect(await screen.findByText('Repairing PDF...')).toBeInTheDocument()
    expect(mocks.submitJob).toHaveBeenCalledTimes(1)
    const [endpoint, formData, signal] = mocks.submitJob.mock.calls[0] as [
      string,
      FormData,
      AbortSignal,
    ]
    expect(endpoint).toBe('/api/v1/repair')
    expect(formData.get('file')).toBe(corruptFile)
    expect(formData.get('mode')).toBe('auto')
    expect(signal).toBeInstanceOf(AbortSignal)
    expect(signal.aborted).toBe(false)

    await act(async () => {
      resolveFetch(okPdfResponse())
    })

    await waitFor(() => {
      expect(onRepaired).toHaveBeenCalledTimes(1)
    })
    const repairedFile = onRepaired.mock.calls[0][0] as File
    expect(repairedFile).toBeInstanceOf(File)
    expect(repairedFile).not.toBe(corruptFile)
    expect(repairedFile.name).toBe('broken-report.pdf')
    expect(repairedFile.type).toBe('application/pdf')
  })

  it('displays repair errors inline in role="alert" and supports Open Repair PDF fallback handoff', async () => {
    mocks.submitJob.mockResolvedValueOnce(
      errorResponse(422, 'This file could not be repaired automatically.'),
    )

    const corruptFile = new File(['%PDF-corrupt'], 'damaged.pdf', { type: 'application/pdf' })
    const onRepaired = vi.fn()

    render(
      <InlinePdfRepairCard
        file={corruptFile}
        route="/compare"
        actionVerb="comparing"
        onRepaired={onRepaired}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: /repair & continue/i }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('This file could not be repaired automatically.')
    expect(onRepaired).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Open Repair PDF' }))
    await waitFor(() => {
      expect(mocks.stashFile).toHaveBeenCalledWith('/repair', corruptFile)
      expect(mocks.push).toHaveBeenCalledWith('/repair?returnTo=%2Fcompare')
    })
  })

  it('aborts an in-flight repair request when the file changes', async () => {
    let capturedSignal!: AbortSignal
    mocks.submitJob.mockImplementation((_endpoint: string, _form: FormData, signal: AbortSignal) => {
      capturedSignal = signal
      return new Promise(() => {})
    })

    const fileOne = new File(['%PDF-1'], 'one.pdf', { type: 'application/pdf' })
    const fileTwo = new File(['%PDF-2'], 'two.pdf', { type: 'application/pdf' })
    const onRepaired = vi.fn()

    const { result, rerender } = renderHook(
      ({ file }) => useInlinePdfRepair({ file, onRepaired }),
      { initialProps: { file: fileOne } },
    )

    act(() => {
      void result.current.repair()
    })
    expect(capturedSignal.aborted).toBe(false)

    rerender({ file: fileTwo })
    expect(capturedSignal.aborted).toBe(true)
  })
})
