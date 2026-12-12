import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  takeFile: mocks.takeFile,
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

import WorkflowsPage from '../workflows/page'

function pdfResponse() {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return 'application/pdf'
        if (lower === 'content-disposition') return 'attachment; filename="report_workflow.pdf"'
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
  }
}

function dropPdfs(count = 1) {
  const files = Array.from(
    { length: count },
    (_, index) => new File(['%PDF-1.4'], `doc-${index + 1}.pdf`, { type: 'application/pdf' }),
  )
  const dropzone = document.querySelector('[role="presentation"]') as HTMLElement
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
  return files
}

function stepLabels() {
  return screen.getAllByTestId('workflow-step-tool').map((node) => node.textContent)
}

describe('Custom Workflows page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    mocks.takeFile.mockResolvedValue(null)
    mocks.submitJob.mockResolvedValue(pdfResponse())
    URL.createObjectURL = vi.fn(() => 'blob:workflow')
    URL.revokeObjectURL = vi.fn()
  })

  it('loads a preset into the step chain', async () => {
    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /Merge, Compress & Number/ }))

    expect(stepLabels()).toEqual([
      '1. Merge',
      '2. Compress',
      '3. Page Numbers',
    ])
    expect(screen.getByText(/accepts 2 or more PDFs/)).toBeTruthy()
  })

  it('runs a single-file chain and sends the step recipe', async () => {
    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
    dropPdfs(1)
    await screen.findByText('doc-1.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [url, form] = mocks.submitJob.mock.calls[0]
    expect(url).toBe('/api/workflow/run')
    expect(JSON.parse((form as FormData).get('steps') as string)).toEqual([
      { tool: 'ocr', options: { language: 'eng', preprocess: true } },
      { tool: 'compress', options: { level: 'medium' } },
    ])
    expect((form as FormData).getAll('files')).toHaveLength(1)

    expect(await screen.findByText('Workflow complete')).toBeTruthy()
  })

  it('blocks a merge-first run until two PDFs are added', async () => {
    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /Merge, Compress & Number/ }))
    dropPdfs(1)

    expect(screen.getByText('Merge needs at least 2 PDFs.')).toBeTruthy()
    const run = screen.getByRole('button', { name: 'Run Workflow' }) as HTMLButtonElement
    expect(run.disabled).toBe(true)
    expect(mocks.submitJob).not.toHaveBeenCalled()
  })

  it('requires a password before running a Protect chain', async () => {
    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /Compress & Protect/ }))
    dropPdfs(1)
    await screen.findByText('doc-1.pdf')

    expect(screen.getByText('Protect needs a password.')).toBeTruthy()

    fireEvent.change(screen.getByLabelText('Protect password'), {
      target: { value: 'secret' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(JSON.parse(form.get('steps') as string)[1].options.password).toBe('secret')
  })

  it('caps the chain at five steps', async () => {
    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
    const add = screen.getByLabelText('Add step') as HTMLSelectElement

    for (let index = 0; index < 3; index += 1) {
      fireEvent.change(add, { target: { value: 'rotate' } })
    }

    expect(stepLabels()).toHaveLength(5)
    expect(add.disabled).toBe(true)
  })

  it('disables Merge once the chain has started', async () => {
    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    const merge = Array.from(add.options).find((option) => option.value === 'merge')

    expect(merge?.disabled).toBe(true)
  })

  it('forwards chosen OCR languages, mode, and auto-rotate in workflow steps', async () => {
    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
    const langInput = await screen.findByLabelText('OCR language')
    fireEvent.focus(langInput)
    fireEvent.change(langInput, { target: { value: 'German' } })
    fireEvent.click(await screen.findByRole('button', { name: /German/ }))

    fireEvent.change(screen.getByLabelText('Workflow OCR mode'), {
      target: { value: 'redo' },
    })
    fireEvent.click(screen.getByLabelText('Auto-rotate pages in workflow OCR'))

    dropPdfs(1)
    await screen.findByText('doc-1.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(JSON.parse(form.get('steps') as string)[0]).toEqual({
      tool: 'ocr',
      options: {
        language: 'eng+deu',
        preprocess: false,
        ocr_mode: 'redo',
        auto_rotate: true,
      },
    })
  })
})
