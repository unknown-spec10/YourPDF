import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  submitJob: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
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

  it('offers 10 workflow tools including Extract Pages and Organize Pages', async () => {
    render(<WorkflowsPage />)

    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    const values = Array.from(add.options)
      .map((option) => option.value)
      .filter(Boolean)

    expect(values).toHaveLength(10)
    expect(values).toContain('split_range')
    expect(values).toContain('organize')

    fireEvent.change(add, { target: { value: 'split_range' } })
    fireEvent.change(add, { target: { value: 'organize' } })

    expect(stepLabels()).toEqual(['1. Extract Pages', '2. Organize Pages'])
    fireEvent.change(screen.getByLabelText('Extract pages range'), {
      target: { value: '1-2' },
    })
    fireEvent.change(screen.getByLabelText('Organize page order'), {
      target: { value: '2, 1' },
    })

    dropPdfs(1)
    await screen.findByText('doc-1.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(JSON.parse(form.get('steps') as string)).toEqual([
      { tool: 'split_range', options: { pages: '1-2' } },
      { tool: 'organize', options: { page_order: '2, 1' } },
    ])
  })

  it('renders ChainBar on completion and hands off resultBlob to the chosen tool', async () => {
    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
    dropPdfs(1)
    await screen.findByText('doc-1.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

    expect(await screen.findByText('Workflow complete')).toBeTruthy()
    expect(screen.getByText('Continue with this file')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /More tools/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Sign PDF' }))

    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledTimes(1))
    expect(mocks.stashFile.mock.calls[0][0]).toBe('/sign')
    expect(mocks.stashFile.mock.calls[0][1]).toBeInstanceOf(File)
    expect(mocks.push).toHaveBeenCalledWith('/sign')
  })

  it('reorders Merge input PDFs with Move up and Move down before submitting', async () => {
    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /Merge, Compress & Number/ }))
    dropPdfs(3)
    await screen.findByText('doc-3.pdf')

    // Move doc-3.pdf up twice -> doc-3.pdf, doc-1.pdf, doc-2.pdf
    fireEvent.click(screen.getByRole('button', { name: 'Move doc-3.pdf up' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move doc-3.pdf up' }))
    // Move doc-1.pdf down once -> doc-3.pdf, doc-2.pdf, doc-1.pdf
    fireEvent.click(screen.getByRole('button', { name: 'Move doc-1.pdf down' }))

    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    const submittedNames = (form.getAll('files') as File[]).map((file) => file.name)
    expect(submittedNames).toEqual(['doc-3.pdf', 'doc-2.pdf', 'doc-1.pdf'])
  })

  it('pauses extra files when switching to a single-PDF recipe and restores them on Merge', async () => {
    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /Merge, Compress & Number/ }))
    dropPdfs(3)
    await screen.findByText('doc-3.pdf')

    // Switch to Compress & Protect (single-PDF recipe)
    fireEvent.click(screen.getByRole('button', { name: /Compress & Protect/ }))

    expect(screen.getByText(/2 extra files paused/)).toBeTruthy()
    expect(screen.getAllByText('Paused')).toHaveLength(2)

    // Running submits only the first active file
    fireEvent.change(screen.getByLabelText('Protect password'), {
      target: { value: 'secret' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const singleForm = mocks.submitJob.mock.calls[0][1] as FormData
    expect((singleForm.getAll('files') as File[]).map((file) => file.name)).toEqual(['doc-1.pdf'])

    // Switching back to Merge restores all 3 files without losing them
    fireEvent.click(screen.getByRole('button', { name: /Merge, Compress & Number/ }))
    expect(screen.queryByText(/extra files paused/)).toBeNull()
    expect(screen.getByText('doc-1.pdf')).toBeTruthy()
    expect(screen.getByText('doc-2.pdf')).toBeTruthy()
    expect(screen.getByText('doc-3.pdf')).toBeTruthy()

    // Switching again and clicking Remove extra files trims to the active file
    fireEvent.click(screen.getByRole('button', { name: /Compress & Protect/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove extra files' }))
    expect(screen.queryByText('doc-2.pdf')).toBeNull()
    expect(screen.queryByText('doc-3.pdf')).toBeNull()
    expect(screen.getByText('doc-1.pdf')).toBeTruthy()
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
