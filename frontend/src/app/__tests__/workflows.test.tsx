import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  submitJob: vi.fn(),
  takeFiles: vi.fn(),
  stashFile: vi.fn(),
  stashFiles: vi.fn(),
  clearHandoff: vi.fn(),
  failZip: false,
}))

vi.mock('fflate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fflate')>()
  return {
    ...actual,
    zip: (...args: Parameters<typeof actual.zip>) => {
      if (mocks.failZip) {
        const cb = args[1] as (err: Error | null, data: Uint8Array) => void
        cb(new Error('fflate async zip failure'), new Uint8Array())
        return () => {}
      }
      return actual.zip(...args)
    },
    zipSync: (...args: Parameters<typeof actual.zipSync>) => {
      if (mocks.failZip) {
        throw new Error('fflate sync zip failure')
      }
      return actual.zipSync(...args)
    },
  }
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: mocks.stashFiles,
  takeFiles: mocks.takeFiles,
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

import { resetOcrLanguagesCache } from '@/lib/ocr'
import { loadCustomRecipes } from '@/lib/workflows'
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
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
  return files
}

function stepLabels() {
  return screen.getAllByTestId('workflow-step-tool').map((node) => node.textContent)
}

describe('Custom Workflows page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetOcrLanguagesCache()
    window.localStorage.clear()
    mocks.takeFiles.mockResolvedValue([])
    mocks.stashFiles.mockResolvedValue(undefined)
    mocks.submitJob.mockResolvedValue(pdfResponse())
    mocks.failZip = false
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
    expect(url).toBe('/api/v1/workflow/run')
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

  it('offers 16 workflow tools including Repair, Crop, Metadata, Extract Pages, Organize Pages, Flatten, N-up, and Resize Pages', async () => {
    render(<WorkflowsPage />)

    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    const values = Array.from(add.options)
      .map((option) => option.value)
      .filter(Boolean)

    expect(values).toHaveLength(16)
    expect(values).toContain('nup')
    expect(values).toContain('resize')
    expect(values).toContain('split_range')
    expect(values).toContain('organize')
    expect(values).toContain('flatten')
    expect(values).toContain('repair')
    expect(values).toContain('crop')
    expect(values).toContain('metadata')

    fireEvent.change(add, { target: { value: 'split_range' } })
    fireEvent.change(add, { target: { value: 'organize' } })

    expect(stepLabels()).toEqual(['1. Extract Pages', '2. Organize Pages'])
    expect(screen.getByText(/puts page 2 first, then 1, then page 3 to the end/)).toBeTruthy()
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

  it('switches loaded files seamlessly between Merge combined mode and non-Merge batch queue', async () => {
    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /Merge, Compress & Number/ }))
    dropPdfs(3)
    await screen.findByText('doc-3.pdf')

    // Switch to Compress & Protect (non-Merge recipe) — all 3 files stay active in the batch queue
    fireEvent.click(screen.getByRole('button', { name: /Compress & Protect/ }))

    expect(screen.queryByText(/extra files paused/i)).toBeNull()
    expect(await screen.findByTestId('batch-queue')).toBeTruthy()
    expect(screen.getByText('doc-1.pdf')).toBeTruthy()
    expect(screen.getByText('doc-2.pdf')).toBeTruthy()
    expect(screen.getByText('doc-3.pdf')).toBeTruthy()

    // Switching back to Merge restores all 3 files in combined-file mode
    fireEvent.click(screen.getByRole('button', { name: /Merge, Compress & Number/ }))
    expect(screen.queryByTestId('batch-queue')).toBeNull()
    expect(screen.getByText('doc-1.pdf')).toBeTruthy()
    expect(screen.getByText('doc-2.pdf')).toBeTruthy()
    expect(screen.getByText('doc-3.pdf')).toBeTruthy()
    expect(screen.getByText(/30 MB combined limit/i)).toBeTruthy()
  })

  it('queues multiple PDFs for a non-Merge workflow, runs per-file requests, retries failed, and downloads ZIP', async () => {
    let workflowCallCount = 0
    const workflowCalls: Array<[string, RequestInit | undefined]> = []
    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/ocr/languages')) {
        return new Response(JSON.stringify({ languages: [], max_languages: 3 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      workflowCallCount += 1
      workflowCalls.push([url, init])
      if (workflowCallCount === 2) {
        return {
          ok: false,
          status: 400,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          json: async () => ({ detail: 'Temporary error' }),
          text: async () => JSON.stringify({ detail: 'Temporary error' }),
        }
      }
      const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46])
      const blob = new Blob([pdfBytes], { type: 'application/pdf' })
      // jsdom Blob may lack arrayBuffer(); attach it so fflate ZIP download works in tests.
      if (typeof blob.arrayBuffer !== 'function') {
        Object.defineProperty(blob, 'arrayBuffer', {
          value: async () => pdfBytes.buffer.slice(0),
        })
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="workflow_doc-${workflowCallCount}.pdf"`,
        }),
        blob: async () => blob,
      }
    })
    vi.stubGlobal('fetch', fetchMock)

    try {
      render(<WorkflowsPage />)

      fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
      dropPdfs(3)

      expect(await screen.findByTestId('batch-queue')).toBeTruthy()
      expect(screen.queryByText(/paused/i)).toBeNull()
      expect(screen.getByText('doc-1.pdf')).toBeTruthy()
      expect(screen.getByText('doc-2.pdf')).toBeTruthy()
      expect(screen.getByText('doc-3.pdf')).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: 'Process 3 files' }))

      await waitFor(() => expect(workflowCalls).toHaveLength(3))
      expect(await screen.findByText('Temporary error')).toBeTruthy()
      expect(screen.getByRole('button', { name: 'Retry failed' })).toBeTruthy()

      // Retry failed file
      fireEvent.click(screen.getByRole('button', { name: 'Retry failed' }))
      await waitFor(() => expect(workflowCalls).toHaveLength(4))
      await waitFor(() => expect(screen.getByText('3 / 3 completed')).toBeTruthy())

      // Verify each batch request sent 1 file to /api/v1/workflow/run
      for (const [url, init] of workflowCalls) {
        expect(url).toContain('/api/v1/workflow/run')
        const body = init?.body as FormData
        expect(body.getAll('files')).toHaveLength(1)
      }

      // Trigger ZIP download
      const downloadAll = screen.getByRole('button', { name: /Download All \(\.zip\)/i })
      fireEvent.click(downloadAll)
      await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled())
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('exports recipe JSON without passwords and imports JSON with error feedback on malformed input', async () => {
    const readBlob = (blob: Blob) =>
      new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result ?? ''))
        reader.onerror = () => reject(reader.error ?? new Error('Read failed'))
        reader.readAsText(blob)
      })

    render(<WorkflowsPage />)

    // Load Compress & Protect and enter a password
    fireEvent.click(await screen.findByRole('button', { name: /Compress & Protect/ }))
    fireEvent.change(screen.getByLabelText('Protect password'), {
      target: { value: 'super-secret' },
    })

    // Capture the Blob passed to URL.createObjectURL on Export JSON
    let exportedBlob: Blob | null = null
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      exportedBlob = blob as Blob
      return 'blob:recipe-json'
    })

    fireEvent.click(screen.getByRole('button', { name: 'Export JSON' }))
    expect(exportedBlob).not.toBeNull()
    const exportedText = await readBlob(exportedBlob!)
    expect(exportedText).not.toContain('super-secret')
    expect(JSON.parse(exportedText).steps.map((s: { tool: string }) => s.tool)).toEqual([
      'compress',
      'protect',
    ])

    // Import malformed JSON -> shows clear error and never opens ConfirmDialog
    const importBtn = screen.getByRole('button', { name: 'Import JSON' })
    const importInput = importBtn.nextElementSibling as HTMLInputElement
    const badFile = new File(['{not valid json'], 'bad.json', { type: 'application/json' })
    fireEvent.change(importInput, { target: { files: [badFile] } })
    expect(await screen.findByText(/Invalid JSON file/i)).toBeTruthy()
    expect(screen.queryByText('Discard unsaved workflow changes?')).toBeNull()

    // Import valid JSON while unsaved password change exists -> opens ConfirmDialog before persisting
    const validRecipe = JSON.stringify({
      version: 1,
      name: 'Team Watermark',
      steps: [
        {
          tool: 'watermark',
          options: { text: 'TEAM', color: 'blue', opacity: 0.5, rotation: 30, font_size: 60, pages: 'all' },
        },
        { tool: 'compress', options: { level: 'high' } },
      ],
    })
    const goodFile = new File([validRecipe], 'team-watermark.json', { type: 'application/json' })
    fireEvent.change(importInput, { target: { files: [goodFile] } })

    expect(await screen.findByText('Discard unsaved workflow changes?')).toBeInTheDocument()
    expect(loadCustomRecipes()).toEqual([])
    expect(stepLabels()).toEqual(['1. Compress', '2. Protect'])

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(loadCustomRecipes()).toEqual([])
    expect(stepLabels()).toEqual(['1. Compress', '2. Protect'])

    fireEvent.change(importInput, { target: { files: [goodFile] } })
    expect(await screen.findByText('Discard unsaved workflow changes?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Discard and import' }))

    expect(await screen.findByText(/Imported "Team Watermark"/i)).toBeTruthy()
    expect(stepLabels()).toEqual(['1. Watermark', '2. Compress'])
    expect(loadCustomRecipes().map((r) => r.name)).toEqual(['Team Watermark'])
  })

  it('reorders steps via drag-and-drop, disables draggable while editing inputs, and rejects invalid Merge/Protect moves', async () => {
    render(<WorkflowsPage />)

    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    fireEvent.change(add, { target: { value: 'watermark' } })
    fireEvent.change(add, { target: { value: 'compress' } })
    expect(stepLabels()).toEqual(['1. Watermark', '2. Compress'])

    const card0 = screen.getByTestId('workflow-step-card-0')
    const card1 = screen.getByTestId('workflow-step-card-1')
    expect(card0.getAttribute('draggable')).toBe('true')

    // Focusing an input inside the step card disables draggable so text selection works
    const textInput = screen.getByLabelText('Watermark text')
    fireEvent.focus(textInput)
    expect(card0.getAttribute('draggable')).toBe('false')
    fireEvent.blur(textInput)
    expect(card0.getAttribute('draggable')).toBe('true')

    // Drag step 0 onto step 1 -> reorders to Compress, Watermark
    const dataTransfer = {
      effectAllowed: 'move',
      dropEffect: 'move',
      setData: vi.fn(),
      getData: () => '0',
    }
    fireEvent.dragStart(card0, { dataTransfer })
    fireEvent.dragOver(card1, { dataTransfer })
    fireEvent.drop(card1, { dataTransfer })
    fireEvent.dragEnd(card0)
    expect(stepLabels()).toEqual(['1. Compress', '2. Watermark'])

    // Adding Protect and attempting to drag it before the final step is rejected
    fireEvent.change(add, { target: { value: 'protect' } })
    expect(stepLabels()).toEqual(['1. Compress', '2. Watermark', '3. Protect'])

    const protectCard = screen.getByTestId('workflow-step-card-2')
    const firstCard = screen.getByTestId('workflow-step-card-0')
    const protectTransfer = {
      effectAllowed: 'move',
      dropEffect: 'move',
      setData: vi.fn(),
      getData: () => '2',
    }
    fireEvent.dragStart(protectCard, { dataTransfer: protectTransfer })
    fireEvent.dragOver(firstCard, { dataTransfer: protectTransfer })
    fireEvent.drop(firstCard, { dataTransfer: protectTransfer })
    fireEvent.dragEnd(protectCard)

    expect(stepLabels()).toEqual(['1. Compress', '2. Watermark', '3. Protect'])
    expect(screen.getByText(/Protect PDF must be the final workflow step/i)).toBeTruthy()
  })

  it('renders watermark color, rotation, and font size controls and submits them', async () => {
    render(<WorkflowsPage />)

    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    fireEvent.change(add, { target: { value: 'watermark' } })

    fireEvent.change(screen.getByLabelText('Watermark text'), { target: { value: 'DRAFT' } })
    const opacityInput = screen.getByLabelText('Opacity (%)') as HTMLInputElement
    expect(opacityInput.value).toBe('30')
    fireEvent.change(opacityInput, { target: { value: '50' } })
    expect(opacityInput.value).toBe('50')
    fireEvent.change(screen.getByLabelText('Color'), { target: { value: 'red' } })
    fireEvent.change(screen.getByLabelText('Rotation (°)'), { target: { value: '30' } })
    fireEvent.change(screen.getByLabelText('Font size (pt)'), { target: { value: '64' } })

    dropPdfs(1)
    await screen.findByText('doc-1.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(JSON.parse(form.get('steps') as string)).toEqual([
      {
        tool: 'watermark',
        options: {
          text: 'DRAFT',
          color: 'red',
          opacity: 0.5,
          rotation: 30,
          font_size: 64,
          pages: 'all',
        },
      },
    ])
  })

  it('forwards chosen OCR languages, mode, and auto-rotate in workflow steps', async () => {
    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
    const langInput = await screen.findByLabelText('OCR language')
    fireEvent.focus(langInput)
    fireEvent.change(langInput, { target: { value: 'German' } })
    fireEvent.click(await screen.findByRole('option', { name: /German/ }))

    expect(
      screen.getByText('Only recognize pages that do not already have selectable text.'),
    ).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Workflow OCR mode'), {
      target: { value: 'redo' },
    })
    expect(
      screen.getByText('Replace an existing text layer with fresh text recognition.'),
    ).toBeTruthy()
    expect(screen.getByLabelText('Straighten pages and remove shadows first')).toBeTruthy()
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

  it('confirms before switching recipes when the current workflow has unsaved step edits', async () => {
    render(<WorkflowsPage />)

    // Load a preset and add an unsaved step
    fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    fireEvent.change(add, { target: { value: 'rotate' } })
    expect(stepLabels()).toEqual(['1. OCR', '2. Compress', '3. Rotate'])

    // Clicking another preset opens ConfirmDialog instead of overwriting steps
    fireEvent.click(screen.getByRole('button', { name: /Compress & Protect/ }))
    expect(screen.getByText('Discard unsaved workflow changes?')).toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep editing' }))

    // Keeping edits preserves the modified steps
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(stepLabels()).toEqual(['1. OCR', '2. Compress', '3. Rotate'])

    // Confirming switches to the target preset
    fireEvent.click(screen.getByRole('button', { name: /Compress & Protect/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard and switch' }))
    expect(stepLabels()).toEqual(['1. Compress', '2. Protect'])
  })

  it('confirms before New workflow discards unsaved step edits', async () => {
    render(<WorkflowsPage />)

    // Run a preset to completion (the New workflow button lives on the done screen),
    // then dirty the steps so the guard has something to protect.
    fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
    dropPdfs(1)
    await screen.findByText('doc-1.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))
    expect(await screen.findByText('Workflow complete')).toBeTruthy()

    // Dirty the workflow by renaming it (adding a step would reset the done screen).
    fireEvent.change(screen.getByLabelText('Workflow name'), { target: { value: 'My edits' } })

    const doneCard = screen.getByText('Workflow complete').closest('div')!
    fireEvent.click(within(doneCard).getByRole('button', { name: 'New workflow' }))
    expect(screen.getByText('Discard unsaved workflow changes?')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(screen.getByLabelText('Workflow name')).toHaveValue('My edits')

    fireEvent.click(within(doneCard).getByRole('button', { name: 'New workflow' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard and start new' }))
    expect(screen.queryAllByTestId('workflow-step-tool')).toHaveLength(0)
    expect(screen.getByLabelText('Workflow name')).toHaveValue('')
  })

  it('confirms before deleting a saved workflow from browser storage', async () => {
    render(<WorkflowsPage />)

    // Build and save a custom workflow
    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    fireEvent.change(add, { target: { value: 'compress' } })
    fireEvent.change(screen.getByLabelText('Workflow name'), {
      target: { value: 'Quick Shrink' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Save/i }))

    const deleteBtn = await screen.findByRole('button', { name: 'Delete Quick Shrink' })
    fireEvent.click(deleteBtn)

    // Dialog opens and safe button has focus; recipe is still saved until confirmed
    expect(screen.getByText('Delete saved workflow?')).toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep workflow' }))
    expect(screen.getByText('Quick Shrink')).toBeInTheDocument()

    // Cancelling preserves the saved recipe
    fireEvent.click(screen.getByRole('button', { name: 'Keep workflow' }))
    expect(screen.getByText('Quick Shrink')).toBeInTheDocument()

    // Confirming deletes the recipe from state and storage
    fireEvent.click(screen.getByRole('button', { name: 'Delete Quick Shrink' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete workflow' }))
    expect(screen.queryByRole('button', { name: 'Delete Quick Shrink' })).toBeNull()
    expect(loadCustomRecipes()).toEqual([])
  })

  it('displays explicit outcome preset labels for Compress steps while preserving high/medium/low wire values', async () => {
    render(<WorkflowsPage />)

    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    fireEvent.change(add, { target: { value: 'compress' } })

    const modeSelect = screen.getByLabelText('Step compression mode') as HTMLSelectElement
    expect(Array.from(modeSelect.options).map((option) => [option.value, option.text])).toEqual([
      ['level', 'Preset'],
      ['target', 'Target size'],
    ])

    const levelSelect = screen.getByLabelText('Step compression level') as HTMLSelectElement
    expect(Array.from(levelSelect.options).map((option) => [option.value, option.text])).toEqual([
      ['high', 'Max compression (Smallest file)'],
      ['medium', 'Balanced (Recommended)'],
      ['low', 'Max quality (Print quality)'],
    ])
    expect(levelSelect.value).toBe('medium')

    fireEvent.change(levelSelect, { target: { value: 'high' } })
    expect(levelSelect.value).toBe('high')

    dropPdfs(1)
    await screen.findByText('doc-1.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(JSON.parse(form.get('steps') as string)).toEqual([
      { tool: 'compress', options: { level: 'high' } },
    ])
  })

  it('rejects non-PDF files via Add more PDFs, shows dismissible ZIP failure AlertBanner, and guards Clear all and beforeunload', async () => {
    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/ocr/languages')) {
        return new Response(JSON.stringify({ languages: [], max_languages: 3 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46])
      const blob = new Blob([pdfBytes], { type: 'application/pdf' })
      if (typeof blob.arrayBuffer !== 'function') {
        Object.defineProperty(blob, 'arrayBuffer', {
          value: async () => pdfBytes.buffer.slice(0),
        })
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="workflow_doc.pdf"',
        }),
        blob: async () => blob,
      }
    })
    vi.stubGlobal('fetch', fetchMock)

    try {
      render(<WorkflowsPage />)

      fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
      dropPdfs(2)
      expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

      // Reject unsupported file via Add more PDFs
      const addMoreBtn = screen.getByRole('button', { name: /Add more PDFs/i })
      const fileInput = addMoreBtn.nextElementSibling as HTMLInputElement
      fireEvent.change(fileInput, {
        target: { files: [new File(['not a pdf'], 'photo.png', { type: 'image/png' })] },
      })
      expect(await screen.findByText(/photo\.png.*only \.PDF files are supported/i)).toBeInTheDocument()
      expect(screen.getByTestId('batch-queue').children).toHaveLength(2)

      // Process queue
      fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
      await waitFor(() => expect(screen.getByText('2 / 2 completed')).toBeInTheDocument())

      // Trigger ZIP failure -> shows dismissible AlertBanner
      mocks.failZip = true
      fireEvent.click(screen.getByRole('button', { name: /Download All \(\.zip\)/i }))
      expect(
        await screen.findByText(
          /Could not create the ZIP archive in your browser\. Download each finished file below instead\./i,
        ),
      ).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }))
      expect(screen.queryByText(/Could not create the ZIP archive/i)).toBeNull()

      // beforeunload is guarded for undownloaded results
      const dirtyUnload = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(dirtyUnload)
      expect(dirtyUnload.defaultPrevented).toBe(true)

      // Clear all opens ConfirmDialog; cancelling preserves results
      fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
      expect(screen.getByText('Discard undownloaded batch results?')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Keep results' }))
      expect(screen.getByTestId('batch-queue')).toBeInTheDocument()

      // Confirming clears the queue
      fireEvent.click(screen.getByRole('button', { name: 'Clear all' }))
      fireEvent.click(screen.getByRole('button', { name: 'Discard and clear' }))
      expect(screen.queryByTestId('batch-queue')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('supports inline Retry and Unlock PDF handoff on failed batch rows in /workflows', async () => {
    let failTransient = true
    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/ocr/languages')) {
        return new Response(JSON.stringify({ languages: [], max_languages: 3 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      const file = (init?.body as FormData).get('files') as File
      if (file.name === 'doc-1.pdf' && failTransient) {
        return {
          ok: false,
          status: 500,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          json: async () => ({ detail: 'Transient timeout' }),
          text: async () => JSON.stringify({ detail: 'Transient timeout' }),
        }
      }
      if (file.name === 'doc-2.pdf') {
        return {
          ok: false,
          status: 422,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          json: async () => ({
            detail: 'This PDF is password-protected.',
            code: 'ENCRYPTED_PDF',
          }),
          text: async () =>
            JSON.stringify({
              detail: 'This PDF is password-protected.',
              code: 'ENCRYPTED_PDF',
            }),
        }
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="workflow_${file.name}"`,
        }),
        blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
      }
    })
    vi.stubGlobal('fetch', fetchMock)

    try {
      render(<WorkflowsPage />)
      fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
      const dropped = dropPdfs(2)
      expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
      expect(await screen.findByText('Transient timeout')).toBeInTheDocument()
      expect(screen.getByText('This PDF is password-protected.')).toBeInTheDocument()

      // Inline Retry retries only doc-1.pdf
      const retryButtons = screen.getAllByRole('button', { name: 'Retry' })
      expect(retryButtons).toHaveLength(2)
      failTransient = false
      fireEvent.click(retryButtons[0])
      await waitFor(() => expect(screen.getByText('Done')).toBeInTheDocument())
      expect(screen.getByText('This PDF is password-protected.')).toBeInTheDocument()

      // Clicking Unlock PDF warns about 1 undownloaded finished file, then hands off to /unlock?returnTo=%2Fworkflows
      fireEvent.click(screen.getByRole('button', { name: /Unlock PDF/i }))
      expect(
        screen.getByText(/1 finished file has not been downloaded yet\. Leave this queue to unlock\?/i),
      ).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Open Unlock PDF' }))

      await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledWith('/unlock', dropped[1]))
      expect(mocks.push).toHaveBeenCalledWith('/unlock?returnTo=%2Fworkflows')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shows inline unlock card on single-file ENCRYPTED_PDF workflow errors and hands off with returnTo=/workflows', async () => {
    mocks.submitJob.mockResolvedValueOnce({
      ok: false,
      status: 422,
      headers: {
        get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null),
      },
      json: async () => ({
        detail: 'Unlock this PDF before running this workflow.',
        code: 'ENCRYPTED_PDF',
      }),
      blob: async () => new Blob(),
    })

    render(<WorkflowsPage />)
    fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
    const [lockedFile] = dropPdfs(1)
    await screen.findByText('doc-1.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

    expect(await screen.findByTestId('inline-pdf-unlock-card')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Unlock & continue/i })).toBeInTheDocument()

    const fallbackButton = screen.getByRole('button', { name: /Open Unlock PDF/i })
    fireEvent.click(fallbackButton)

    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledWith('/unlock', lockedFile))
    expect(mocks.push).toHaveBeenCalledWith('/unlock?returnTo=%2Fworkflows')
  })

  it('shows Repair PDF on single-file CORRUPT_PDF workflow errors, hands off to /repair?returnTo=%2Fworkflows, and shows dismissible handoff errors', async () => {
    mocks.submitJob.mockResolvedValueOnce({
      ok: false,
      status: 422,
      headers: {
        get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null),
      },
      json: async () => ({
        detail: 'Step 1 (flatten) failed: This file could not be read as a PDF. It may be corrupt or truncated.',
        code: 'CORRUPT_PDF',
      }),
      blob: async () => new Blob(),
    })

    render(<WorkflowsPage />)
    fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
    const [damagedFile] = dropPdfs(1)
    await screen.findByText('doc-1.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

    const repairButton = await screen.findByRole('button', { name: /Repair PDF/i })

    // First click: IndexedDB stash fails -> dismissible AlertBanner shown
    mocks.stashFile.mockRejectedValueOnce(new Error('IndexedDB unavailable'))
    fireEvent.click(repairButton)
    expect(await screen.findByText(/Could not send this file to Repair PDF/i)).toBeInTheDocument()
    expect(mocks.push).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }))
    expect(screen.queryByText(/Could not send this file to Repair PDF/i)).toBeNull()

    // Second click: succeeds -> stashes for /repair and navigates with returnTo=/workflows
    mocks.stashFile.mockResolvedValueOnce(undefined)
    fireEvent.click(repairButton)
    await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledWith('/repair', damagedFile))
    expect(mocks.push).toHaveBeenCalledWith('/repair?returnTo=%2Fworkflows')
  })

  it('supports Repair PDF handoff and dismissible stash error banner on CORRUPT_PDF batch rows in /workflows', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const form = init?.body as FormData
      const file = form.get('files') as File
      if (file.name === 'doc-2.pdf') {
        return {
          ok: false,
          status: 422,
          headers: new Headers({ 'Content-Type': 'application/json' }),
          json: async () => ({
            detail: 'Step 1 (flatten) failed: This file could not be read as a PDF. It may be corrupt or truncated.',
            code: 'CORRUPT_PDF',
          }),
          text: async () =>
            JSON.stringify({
              detail:
                'Step 1 (flatten) failed: This file could not be read as a PDF. It may be corrupt or truncated.',
              code: 'CORRUPT_PDF',
            }),
        }
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="workflow_${file.name}"`,
        }),
        blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
      }
    })
    vi.stubGlobal('fetch', fetchMock)

    try {
      render(<WorkflowsPage />)
      fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
      const dropped = dropPdfs(2)
      expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
      expect(await screen.findByRole('button', { name: /Repair PDF/i })).toBeInTheDocument()

      // First attempt: stash fails after confirmation -> dismissible AlertBanner
      mocks.stashFile.mockRejectedValueOnce(new Error('QuotaExceededError'))
      fireEvent.click(screen.getByRole('button', { name: /Repair PDF/i }))
      expect(
        screen.getByText(/1 finished file has not been downloaded yet\. Leave this queue to repair\?/i),
      ).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Open Repair PDF' }))

      expect(await screen.findByText(/Could not send this file to Repair PDF/i)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert' }))
      expect(screen.queryByText(/Could not send this file to Repair PDF/i)).toBeNull()

      // Second attempt: succeeds -> stashes for /repair and navigates with returnTo=/workflows
      mocks.stashFile.mockResolvedValueOnce(undefined)
      fireEvent.click(screen.getByRole('button', { name: /Repair PDF/i }))
      fireEvent.click(screen.getByRole('button', { name: 'Open Repair PDF' }))

      await waitFor(() => expect(mocks.stashFile).toHaveBeenCalledWith('/repair', dropped[1]))
      expect(mocks.push).toHaveBeenCalledWith('/repair?returnTo=%2Fworkflows')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('validates out-of-range watermark Opacity (%) with percentage wording and min=0', async () => {
    render(<WorkflowsPage />)

    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    fireEvent.change(add, { target: { value: 'watermark' } })

    const opacityInput = screen.getByLabelText('Opacity (%)') as HTMLInputElement
    expect(opacityInput).toHaveAttribute('min', '0')
    expect(opacityInput).toHaveAttribute('max', '100')

    fireEvent.change(opacityInput, { target: { value: '150' } })
    expect(screen.getByText('Watermark opacity must be between 0% and 100%.')).toBeInTheDocument()

    fireEvent.change(opacityInput, { target: { value: '-5' } })
    expect(screen.getByText('Watermark opacity must be between 0% and 100%.')).toBeInTheDocument()

    fireEvent.change(opacityInput, { target: { value: '0' } })
    expect(screen.queryByText('Watermark opacity must be between 0% and 100%.')).toBeNull()
  })

  it('renders scoped 12px semantic notices in builderPanel, inputPanel, and next to ChainBar', async () => {
    render(<WorkflowsPage />)

    // Builder notice: saving renders 12px green success callout in builderPanel
    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    fireEvent.change(add, { target: { value: 'compress' } })
    fireEvent.change(screen.getByLabelText('Workflow name'), { target: { value: 'Shrink' } })
    fireEvent.click(screen.getByRole('button', { name: /Save Workflow/i }))

    const savedText = await screen.findByText('Workflow saved. Passwords are not stored.')
    const savedCallout = savedText.closest('p')!
    expect(savedCallout.className).toContain('text-xs')
    expect(savedCallout.className).toContain('text-success')
    expect(savedCallout.className).toContain('bg-success-subtle')
    expect(savedCallout.closest('aside')).not.toBeNull()

    // Upload notice: budget skip renders in inputPanel (inside <section>, not <aside>)
    fireEvent.click(screen.getByRole('button', { name: /Merge, Compress & Number/ }))
    const oversizedA = new File(['%PDF-1.4'], 'big-a.pdf', { type: 'application/pdf' })
    const oversizedB = new File(['%PDF-1.4'], 'big-b.pdf', { type: 'application/pdf' })
    Object.defineProperty(oversizedA, 'size', { value: 20 * 1024 * 1024 })
    Object.defineProperty(oversizedB, 'size', { value: 20 * 1024 * 1024 })
    const dropzone = screen.getByRole('button', { name: /drop/i })
    fireEvent.drop(dropzone, { dataTransfer: { files: [oversizedA, oversizedB], types: ['Files'] } })

    const skipText = await screen.findByText(/1 file not added — the request limit is 30 MB\./i)
    const skipCallout = skipText.closest('p')!
    expect(skipCallout.className).toContain('text-xs')
    expect(skipCallout.className).toContain('text-warning')
    expect(skipCallout.closest('section')).not.toBeNull()

    // Chain notice: ChainBar failure renders danger callout directly below ChainBar in <section>
    fireEvent.click(screen.getByRole('button', { name: 'New workflow' }))
    fireEvent.click(screen.getByRole('button', { name: /OCR English & Compress/ }))
    dropPdfs(1)
    await screen.findByText('doc-1.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))
    expect(await screen.findByText('Workflow complete')).toBeTruthy()

    mocks.stashFile.mockRejectedValueOnce(new Error('IndexedDB unavailable'))
    fireEvent.click(screen.getByRole('button', { name: /More tools/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Sign PDF' }))

    const chainErr = await screen.findByText(/Could not prepare this result for the next tool/i)
    const chainCallout = chainErr.closest('p')!
    expect(chainCallout.className).toContain('text-xs')
    expect(chainCallout.className).toContain('text-danger')
    expect(chainCallout.closest('section')).not.toBeNull()
  })

  it('provides a pre-run New workflow button that resets clean drafts immediately and confirms dirty drafts', async () => {
    render(<WorkflowsPage />)

    const newBtn = screen.getByRole('button', { name: 'New workflow' }) as HTMLButtonElement
    expect(newBtn.disabled).toBe(true)

    // Loading a clean preset enables New workflow and resets immediately without dialog
    fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
    expect(newBtn.disabled).toBe(false)
    fireEvent.click(newBtn)
    expect(screen.queryByText('Discard unsaved workflow changes?')).toBeNull()
    expect(screen.queryAllByTestId('workflow-step-tool')).toHaveLength(0)
    expect(newBtn.disabled).toBe(true)

    // Adding an unsaved step triggers ConfirmDialog
    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    fireEvent.change(add, { target: { value: 'rotate' } })
    expect(newBtn.disabled).toBe(false)
    fireEvent.click(newBtn)
    expect(screen.getByText('Discard unsaved workflow changes?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Discard and start new' }))
    expect(screen.queryAllByTestId('workflow-step-tool')).toHaveLength(0)
    expect(newBtn.disabled).toBe(true)
  })

  it('orders presets and Step chain first on mobile and uses 36px mobile touch targets for step and file controls', async () => {
    const { container } = render(<WorkflowsPage />)

    const aside = container.querySelector('aside')!
    const section = container.querySelector('section')!
    expect(aside.className).toContain('order-1')
    expect(section.className).toContain('order-2')

    fireEvent.click(await screen.findByRole('button', { name: /Merge, Compress & Number/ }))
    dropPdfs(2)
    await screen.findByText('doc-2.pdf')

    const stepUp = screen.getByRole('button', { name: 'Move step 1 up' })
    const stepDown = screen.getByRole('button', { name: 'Move step 1 down' })
    const stepRemove = screen.getByRole('button', { name: 'Remove step 1' })
    const fileUp = screen.getByRole('button', { name: 'Move doc-1.pdf up' })
    const fileDown = screen.getByRole('button', { name: 'Move doc-1.pdf down' })
    const fileRemove = screen.getByRole('button', { name: 'Remove doc-1.pdf' })

    for (const button of [stepUp, stepDown, stepRemove, fileUp, fileDown, fileRemove]) {
      expect(button.className).toContain('h-9')
      expect(button.className).toContain('w-9')
      expect(button.className).toContain('sm:h-7')
      expect(button.className).toContain('sm:w-7')
    }
  })

  it('expands Page Numbers, Watermark, and OCR disclosures and submits coerced options', async () => {
    render(<WorkflowsPage />)

    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    fireEvent.change(add, { target: { value: 'watermark' } })
    fireEvent.change(add, { target: { value: 'page_numbers' } })
    fireEvent.change(add, { target: { value: 'ocr' } })

    // Watermark advanced disclosure
    fireEvent.click(screen.getByRole('button', { name: /Advanced options: Center, Over content/i }))
    fireEvent.change(screen.getByLabelText('Watermark position'), { target: { value: 'top-left' } })
    fireEvent.change(screen.getByLabelText('Watermark layer'), { target: { value: 'below' } })
    fireEvent.click(screen.getByLabelText('Tile watermark across page'))

    // Page Numbers advanced disclosure
    fireEvent.click(
      within(screen.getByTestId('workflow-step-card-1')).getByRole('button', {
        name: /^Advanced options$/i,
      }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Facing pages' }))
    fireEvent.change(screen.getByLabelText('Page number format'), { target: { value: '{n} / {total}' } })
    fireEvent.change(screen.getByLabelText('Page number start'), { target: { value: '5' } })
    fireEvent.change(screen.getByLabelText('Page number skip first'), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText('Page number pages'), { target: { value: '2-10' } })
    fireEvent.change(screen.getByLabelText('Page number font'), { target: { value: 'Courier-Bold' } })
    fireEvent.change(screen.getByLabelText('Page number font size'), { target: { value: '14' } })
    fireEvent.change(screen.getByLabelText('Page number color'), { target: { value: 'dark-blue' } })
    fireEvent.change(screen.getByLabelText('Page number margin'), { target: { value: '48' } })
    fireEvent.change(screen.getByLabelText('Page number Footer Left zone template'), {
      target: { value: 'Case {n}' },
    })
    fireEvent.change(screen.getByLabelText('Page number Bates prefix'), {
      target: { value: 'EXH-' },
    })
    fireEvent.change(screen.getByLabelText('Page number Bates suffix'), {
      target: { value: '-A' },
    })
    fireEvent.change(screen.getByLabelText('Page number Bates digits'), {
      target: { value: '8' },
    })
    fireEvent.change(screen.getByLabelText('Page number date format'), {
      target: { value: 'MM/DD/YYYY' },
    })

    // OCR scan cleanup disclosure
    fireEvent.click(screen.getByRole('button', { name: /Scan cleanup options/i }))
    fireEvent.change(screen.getByLabelText('OCR cleanup mode'), { target: { value: 'bw_print' } })
    fireEvent.change(screen.getByLabelText('OCR cleanup DPI'), { target: { value: '200' } })
    fireEvent.click(screen.getByLabelText('Remove scan shadows'))

    dropPdfs(1)
    await screen.findByText('doc-1.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(JSON.parse(form.get('steps') as string)).toEqual([
      {
        tool: 'watermark',
        options: {
          text: 'CONFIDENTIAL',
          color: 'gray',
          opacity: 0.3,
          rotation: 45,
          font_size: 48,
          pages: 'all',
          position: 'top-left',
          layer: 'below',
          tile: true,
        },
      },
      {
        tool: 'page_numbers',
        options: {
          position: 'bottom-center',
          page_mode: 'facing',
          format_template: '{n} / {total}',
          slots: { 'bottom-left': 'Case {n}' },
          bates_prefix: 'EXH-',
          bates_suffix: '-A',
          bates_digits: 8,
          date_format: 'MM/DD/YYYY',
          start_number: 5,
          skip_first: 1,
          pages: '2-10',
          font_name: 'Courier-Bold',
          font_size: 14,
          color: 'dark-blue',
          margin: 48,
        },
      },
      {
        tool: 'ocr',
        options: {
          language: 'eng',
          preprocess: true,
          mode: 'bw_print',
          dpi: 200,
          remove_shadows: false,
        },
      },
    ])
    // Integration-heavy (three disclosures + submit): exceeds the 5s default on loaded runners.
  }, 20_000)

  it('supports Protect permissions-only mode, enforces owner password for restrictions, and rejects matching passwords', async () => {
    render(<WorkflowsPage />)

    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    fireEvent.change(add, { target: { value: 'protect' } })
    dropPdfs(1)
    await screen.findByText('doc-1.pdf')

    fireEvent.click(screen.getByRole('button', { name: /Permissions & owner password/i }))

    // Unchecking a permission without owner password blocks run even if open password is set
    fireEvent.change(screen.getByLabelText('Protect password'), { target: { value: 'open123' } })
    fireEvent.click(screen.getByLabelText('Allow printing'))
    expect(
      screen.getByText('Protect needs a permissions password when restricting permissions.'),
    ).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Run Workflow' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    // Matching open and permissions passwords is rejected
    fireEvent.change(screen.getByLabelText('Protect permissions password'), {
      target: { value: 'open123' },
    })
    expect(
      screen.getAllByText('Open password and permissions password must be different.').length,
    ).toBeGreaterThan(0)
    expect((screen.getByRole('button', { name: 'Run Workflow' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    // Permissions-only mode (clear open password, keep owner password) succeeds
    fireEvent.change(screen.getByLabelText('Protect password'), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('Protect permissions password'), {
      target: { value: 'owner456' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    const submittedSteps = JSON.parse(form.get('steps') as string)
    expect(submittedSteps).toHaveLength(1)
    expect(submittedSteps[0].tool).toBe('protect')
    expect(submittedSteps[0].options.password).toBeUndefined()
    expect(submittedSteps[0].options.owner_password).toBe('owner456')
    expect(typeof submittedSteps[0].options.permissions_flag).toBe('number')
    expect(submittedSteps[0].options.permissions_flag & 4).toBe(0)
  })

  it('shows an actionable error when opening a #r= share link with conflicting OCR flags', async () => {
    const rawHash = btoa(
      JSON.stringify({
        id: 'shared-conflict',
        name: 'Broken OCR',
        steps: [{ tool: 'ocr', options: { language: 'eng', preprocess: true, ocr_mode: 'redo' } }],
      }),
    )
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    window.history.replaceState(null, '', `#r=${rawHash}`)

    render(<WorkflowsPage />)

    expect(
      await screen.findByText(/OCR scan cleanup \(preprocess\) only supports Skip text mode/i),
    ).toBeTruthy()
    window.history.replaceState(null, '', window.location.pathname)
  })

  it('guards tab close via beforeunload while hasUnsavedSteps is true and imports JSON immediately when clean', async () => {
    render(<WorkflowsPage />)

    const cleanEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanEvent)
    expect(cleanEvent.defaultPrevented).toBe(false)

    // Clean state: valid JSON import runs immediately without ConfirmDialog
    const validRecipe = JSON.stringify({
      version: 1,
      name: 'Clean Import',
      steps: [{ tool: 'compress', options: { level: 'medium' } }],
    })
    const importBtn = screen.getByRole('button', { name: 'Import JSON' })
    const importInput = importBtn.nextElementSibling as HTMLInputElement
    fireEvent.change(importInput, {
      target: { files: [new File([validRecipe], 'clean.json', { type: 'application/json' })] },
    })

    expect(await screen.findByText(/Imported "Clean Import"/i)).toBeInTheDocument()
    expect(screen.queryByText('Discard unsaved workflow changes?')).toBeNull()

    // Adding an unsaved step activates beforeunload
    fireEvent.change(screen.getByLabelText('Add step'), { target: { value: 'rotate' } })
    const dirtyEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirtyEvent)
    expect(dirtyEvent.defaultPrevented).toBe(true)
  })

  it('shows inline field errors, collapsed disclosure badges, and concise Pipeline summary across multiple invalid steps', async () => {
    render(<WorkflowsPage />)

    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    fireEvent.change(add, { target: { value: 'split_range' } })
    fireEvent.change(add, { target: { value: 'watermark' } })
    fireEvent.change(add, { target: { value: 'page_numbers' } })
    dropPdfs(1)
    await screen.findByText('doc-1.pdf')

    // Break Step 1 (Extract Pages) with reversed range 5-2
    const extractPages = screen.getAllByLabelText('Pages')[0] as HTMLInputElement
    fireEvent.change(extractPages, { target: { value: '5-2' } })
    expect(extractPages).toHaveAttribute('aria-invalid', 'true')
    const describedBy = extractPages.getAttribute('aria-describedby')
    expect(describedBy).toBeTruthy()
    expect(document.getElementById(describedBy!)?.textContent).toBe(
      "Start page exceeds end page in '5-2'.",
    )

    // Step 2 (Watermark): verify open-start '-3' is accepted
    const watermarkPages = screen.getAllByLabelText('Pages')[1] as HTMLInputElement
    fireEvent.change(watermarkPages, { target: { value: '-3' } })
    expect(watermarkPages).not.toHaveAttribute('aria-invalid', 'true')

    // Step 3 (Page Numbers): expand Advanced options, enter invalid page spec, then collapse
    const advTriggers = screen.getAllByRole('button', { name: /Advanced options/i })
    fireEvent.click(advTriggers[1])
    const pageNumPages = screen.getAllByLabelText('Pages')[2] as HTMLInputElement
    fireEvent.change(pageNumPages, { target: { value: 'abc' } })
    expect(pageNumPages).toHaveAttribute('aria-invalid', 'true')
    fireEvent.click(screen.getAllByRole('button', { name: /Advanced options/i })[1])

    // Collapsed Step 3 trigger displays "1 issue" badge
    expect(screen.getByText('1 issue')).toBeInTheDocument()

    // Pipeline banner shows concise multi-step summary and Run Workflow is disabled
    expect(screen.getByText('Fix 2 issues in Step 1 and Step 3 before running.')).toBeInTheDocument()
    expect((screen.getByRole('button', { name: 'Run Workflow' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    // Fix both errors -> banner clears and Run Workflow becomes enabled
    fireEvent.change(extractPages, { target: { value: '1-3' } })
    fireEvent.click(screen.getAllByRole('button', { name: /Advanced options/i })[1])
    const pageNumPagesAgain = screen.getAllByLabelText('Pages')[2] as HTMLInputElement
    fireEvent.change(pageNumPagesAgain, { target: { value: '-2' } })

    expect(screen.queryByText(/Fix .* before running\./i)).not.toBeInTheDocument()
    expect(screen.queryByText('1 issue')).not.toBeInTheDocument()
    expect((screen.getByRole('button', { name: 'Run Workflow' }) as HTMLButtonElement).disabled).toBe(
      false,
    )
  })

  it('shows calm first-run guidance with zero red danger alerts before any step is added', () => {
    const { container } = render(<WorkflowsPage />)

    expect(
      screen.getByText('Choose a preset or add a step above to build your pipeline.'),
    ).toBeInTheDocument()
    expect(screen.queryByText('Add at least one workflow step.')).not.toBeInTheDocument()
    expect(container.querySelector('.bg-danger-subtle')).toBeNull()
    expect((screen.getByRole('button', { name: 'Run Workflow' }) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  it('supports editable output filename, Web Share, Adjust settings preservation, and sorted ChainBar on single-file completion', async () => {
    const originalCanShare = Object.getOwnPropertyDescriptor(navigator, 'canShare')
    const originalShare = Object.getOwnPropertyDescriptor(navigator, 'share')
    const shareMock = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'canShare', {
      configurable: true,
      value: vi.fn(() => true),
    })
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: shareMock,
    })

    try {
      render(<WorkflowsPage />)

      fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
      dropPdfs(1)
      await screen.findByText('doc-1.pdf')
      fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

      expect(await screen.findByText('Workflow complete')).toBeInTheDocument()

      // Editable output filename updates Download link and Share title
      const filenameInput = screen.getByLabelText('Output filename') as HTMLInputElement
      expect(filenameInput.value).toBe('report_workflow')
      fireEvent.change(filenameInput, { target: { value: 'final_invoice' } })

      const downloadLink = screen.getByRole('link', { name: 'Download PDF' })
      expect(downloadLink).toHaveAttribute('download', 'final_invoice.pdf')

      // Feature-detected Web Share button shares the edited filename
      const shareBtn = screen.getByRole('button', { name: 'Share' })
      fireEvent.click(shareBtn)
      await waitFor(() => expect(shareMock).toHaveBeenCalledTimes(1))
      expect(shareMock.mock.calls[0][0].title).toBe('final_invoice.pdf')
      expect(await screen.findByText('Shared successfully.')).toBeInTheDocument()

      // Priority-sorted ChainBar quick targets include Compress, Redact, Protect, Page Numbers
      expect(screen.getByRole('button', { name: 'Compress' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Redact' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Protect' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Page Numbers' })).toBeInTheDocument()

      // Adjust settings resets only the job state and keeps uploaded file and steps intact
      fireEvent.click(screen.getByRole('button', { name: 'Adjust settings' }))
      expect(screen.queryByText('Workflow complete')).not.toBeInTheDocument()
      expect(screen.getByText('doc-1.pdf')).toBeInTheDocument()
      expect(stepLabels()).toEqual(['1. OCR', '2. Compress'])
    } finally {
      if (originalCanShare) {
        Object.defineProperty(navigator, 'canShare', originalCanShare)
      } else {
        delete (navigator as Partial<Navigator>).canShare
      }
      if (originalShare) {
        Object.defineProperty(navigator, 'share', originalShare)
      } else {
        delete (navigator as Partial<Navigator>).share
      }
    }
  })

  it('chains all completed batch workflow outputs to a compatible multi-file tool', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/v1/workflow/run')) {
        return pdfResponse()
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ languages: [], max_languages: 3 }),
      }
    })
    vi.stubGlobal('fetch', fetchMock)

    try {
      render(<WorkflowsPage />)

      fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
      dropPdfs(2)
      await screen.findByText('Batch queue')

      fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
      await waitFor(() => expect(screen.getByText('2 / 2 completed')).toBeInTheDocument())

      const continueAllBtn = await screen.findByRole('button', { name: /Continue all with/i })
      fireEvent.click(continueAllBtn)
      fireEvent.click(screen.getByRole('button', { name: 'Merge PDF' }))

      await waitFor(() => expect(mocks.stashFiles).toHaveBeenCalledTimes(1))
      expect(mocks.stashFiles.mock.calls[0][0]).toBe('/merge')
      expect(mocks.stashFiles.mock.calls[0][1]).toHaveLength(2)
      expect(mocks.push).toHaveBeenCalledWith('/merge')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('picks up multiple handed-off PDFs via takeFiles and loads them into the batch queue', async () => {
    const handed = [
      new File(['%PDF-1.4'], 'handed-1.pdf', { type: 'application/pdf' }),
      new File(['%PDF-1.4'], 'handed-2.pdf', { type: 'application/pdf' }),
    ]
    mocks.takeFiles.mockResolvedValue(handed)

    render(<WorkflowsPage />)

    expect(await screen.findByText('Batch queue')).toBeInTheDocument()
    expect(screen.getByText('handed-1.pdf')).toBeInTheDocument()
    expect(screen.getByText('handed-2.pdf')).toBeInTheDocument()
  })

  it('adds an N-up step, validates its fields with plain-language copy, and submits numeric options', async () => {
    mocks.submitJob.mockResolvedValue(pdfResponse())
    render(<WorkflowsPage />)

    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    fireEvent.change(add, { target: { value: 'nup' } })
    expect(stepLabels()).toEqual(['1. Multiple Pages per Sheet'])

    const pps = screen.getByLabelText('N-up pages per sheet') as HTMLSelectElement
    expect(pps.value).toBe('4')
    fireEvent.change(pps, { target: { value: '2' } })
    fireEvent.change(screen.getByLabelText('N-up paper size'), { target: { value: 'letter' } })
    fireEvent.change(screen.getByLabelText('N-up orientation'), { target: { value: 'landscape' } })

    fireEvent.click(screen.getByRole('button', { name: /Advanced options/i }))
    const marginInput = screen.getByLabelText('N-up margin') as HTMLInputElement
    const spacingInput = screen.getByLabelText('N-up spacing') as HTMLInputElement
    fireEvent.change(marginInput, { target: { value: '301' } })
    expect(screen.getByText('Margin must be between 0 and 300 pt.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Run Workflow' })).toBeDisabled()

    fireEvent.change(marginInput, { target: { value: '12' } })
    fireEvent.change(spacingInput, { target: { value: '301' } })
    expect(screen.getByText('Spacing must be between 0 and 300 pt.')).toBeInTheDocument()
    fireEvent.change(spacingInput, { target: { value: '8' } })

    fireEvent.change(screen.getByLabelText('N-up page order'), { target: { value: 'rtl' } })
    fireEvent.click(screen.getByLabelText('Draw page borders'))
    fireEvent.change(screen.getByLabelText('N-up border color'), { target: { value: 'blue' } })
    fireEvent.change(screen.getByLabelText('N-up pages'), { target: { value: '1-4' } })

    dropPdfs(1)
    await screen.findByText('doc-1.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [, form] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(JSON.parse(form.get('steps') as string)).toEqual([
      {
        tool: 'nup',
        options: {
          pages_per_sheet: 2,
          paper_size: 'letter',
          orientation: 'landscape',
          order: 'rtl',
          margin: 12,
          spacing: 8,
          border: true,
          border_color: 'blue',
          pages: '1-4',
        },
      },
    ])
  })

  it('submits repair, compress grayscale/linearize, crop, and metadata scrub steps', async () => {
    render(<WorkflowsPage />)

    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    fireEvent.change(add, { target: { value: 'repair' } })
    fireEvent.change(add, { target: { value: 'compress' } })
    fireEvent.change(add, { target: { value: 'crop' } })
    fireEvent.change(add, { target: { value: 'metadata' } })

    expect(stepLabels()).toEqual([
      '1. Repair',
      '2. Compress',
      '3. Crop',
      '4. Metadata',
    ])

    // Toggle Compress grayscale + fast web view
    fireEvent.click(screen.getByLabelText('Convert to grayscale'))
    fireEvent.click(screen.getByLabelText('Optimize for Fast Web View'))

    // Adjust Crop left margin to 10% (x0 = 0.1)
    fireEvent.change(screen.getByLabelText('Left (%)'), { target: { value: '10' } })

    // Metadata defaults to Scrub all metadata
    dropPdfs(1)
    await screen.findByText('doc-1.pdf')
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(JSON.parse(form.get('steps') as string)).toEqual([
      { tool: 'repair', options: { mode: 'auto' } },
      { tool: 'compress', options: { level: 'medium', grayscale: true, linearize: true } },
      { tool: 'crop', options: { x0: 0.1, y0: 0.05, x1: 0.95, y1: 0.95, pages: 'all' } },
      { tool: 'metadata', options: { mode: 'scrub' } },
    ])
  })

  it('submits rotate per-page overrides and watermark image stamp assets', async () => {
    render(<WorkflowsPage />)

    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    fireEvent.change(add, { target: { value: 'rotate' } })
    fireEvent.change(add, { target: { value: 'watermark' } })

    // Add per-page rotation override (page 2 -> -45)
    fireEvent.click(screen.getByRole('button', { name: /Per-page overrides/i }))
    fireEvent.change(screen.getByLabelText('Override page number'), { target: { value: '2' } })
    fireEvent.change(screen.getByLabelText('Override rotation angle'), { target: { value: '-45' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))

    // Switch Watermark to Image mode and attach a PNG stamp
    const wmGroup = screen.getByRole('group', { name: 'Watermark mode' })
    fireEvent.click(within(wmGroup).getByRole('button', { name: 'Image' }))

    dropPdfs(1)
    await screen.findByText('doc-1.pdf')

    // Run is blocked until stamp image is attached
    expect(screen.getByText(/Attach a .*watermark image/i)).toBeInTheDocument()
    expect((screen.getByRole('button', { name: 'Run Workflow' }) as HTMLButtonElement).disabled).toBe(
      true,
    )

    const attachBtn = screen.getByRole('button', { name: 'Attach watermark image' })
    const attachInput = attachBtn.nextElementSibling as HTMLInputElement
    const stampFile = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'logo.png', {
      type: 'image/png',
    })
    fireEvent.change(attachInput, { target: { files: [stampFile] } })

    expect(await screen.findByText(/logo\.png/i)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const form = mocks.submitJob.mock.calls[0][1] as FormData
    const stepsPayload = JSON.parse(form.get('steps') as string)
    expect(stepsPayload[0]).toEqual({
      tool: 'rotate',
      options: { angle: 90, page_rotations: { '2': -45 } },
    })
    expect(stepsPayload[1].tool).toBe('watermark')
    expect(stepsPayload[1].options.asset_key).toBe('wm_2')
    expect(stepsPayload[1].options.image_scale).toBe(0.25)
    expect(stepsPayload[1].options.watermark_mode).toBeUndefined()
    expect(form.getAll('asset_keys')).toEqual(['wm_2'])
    expect((form.getAll('assets') as File[]).map((f) => f.name)).toEqual(['logo.png'])
  })

  it('prompts to re-attach watermark image when loading a shared #r= image-watermark recipe', async () => {
    const payload = {
      id: 'shared-img',
      name: 'Brand Stamp',
      steps: [
        {
          tool: 'watermark',
          options: { watermark_mode: 'image', image_scale: 0.25, opacity: 0.3, rotation: 0, pages: 'all' },
        },
      ],
    }
    const encoded = btoa(JSON.stringify(payload))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    window.history.replaceState(null, '', `#r=${encoded}`)

    try {
      render(<WorkflowsPage />)
      expect(
        await screen.findByText(/Re-attach your stamp image before running/i),
      ).toBeInTheDocument()
      expect(screen.getByText(/No stamp image attached/i)).toBeInTheDocument()
    } finally {
      window.history.replaceState(null, '', window.location.pathname)
    }
  })

  it('supports Crop percentage margin presets, proportional preview, saved recipe round-trip, and overlap errors', async () => {
    // Load a saved recipe with { x0: 0.05, y0: 0.05, x1: 0.95, y1: 0.95 }
    const savedPayload = {
      id: 'saved-crop',
      name: 'Saved Crop',
      steps: [
        { tool: 'crop', options: { x0: 0.05, y0: 0.05, x1: 0.95, y1: 0.95, pages: 'all' } },
      ],
    }
    const encoded = btoa(JSON.stringify(savedPayload))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    window.history.replaceState(null, '', `#r=${encoded}`)

    try {
      render(<WorkflowsPage />)

      const topInput = (await screen.findByLabelText('Top (%)')) as HTMLInputElement
      const rightInput = screen.getByLabelText('Right (%)') as HTMLInputElement
      const bottomInput = screen.getByLabelText('Bottom (%)') as HTMLInputElement
      const leftInput = screen.getByLabelText('Left (%)') as HTMLInputElement

      // Saved recipe decodes normalized bounds to 5% on all sides
      expect([topInput.value, rightInput.value, bottomInput.value, leftInput.value]).toEqual([
        '5',
        '5',
        '5',
        '5',
      ])

      // Click 10% preset -> updates all four inputs and preview box
      fireEvent.click(screen.getByRole('button', { name: '10%' }))
      expect([topInput.value, rightInput.value, bottomInput.value, leftInput.value]).toEqual([
        '10',
        '10',
        '10',
        '10',
      ])
      const previewKeep = screen.getByTestId('crop-inset-preview-keep')
      expect(previewKeep).toHaveStyle({ top: '10%', right: '10%', bottom: '10%', left: '10%' })

      // Entering overlapping margins (left = 60, right = 50) shows plain-language inline error
      fireEvent.change(leftInput, { target: { value: '60' } })
      fireEvent.change(rightInput, { target: { value: '50' } })
      expect(
        screen.getByText('Left and right margins must total less than 100%.'),
      ).toBeInTheDocument()
      expect(leftInput).toHaveAttribute('aria-invalid', 'true')
      expect(rightInput).toHaveAttribute('aria-invalid', 'true')
      expect(screen.queryByTestId('crop-inset-preview-keep')).toBeNull()

      // Clicking Reset clears overlap and sets 0% on all sides, then 5% restores 0.05/0.95
      fireEvent.click(screen.getByRole('button', { name: 'Reset' }))
      expect([topInput.value, rightInput.value, bottomInput.value, leftInput.value]).toEqual([
        '0',
        '0',
        '0',
        '0',
      ])
      expect(screen.queryByText('Left and right margins must total less than 100%.')).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: '5%' }))
      dropPdfs(1)
      await screen.findByText('doc-1.pdf')
      fireEvent.click(screen.getByRole('button', { name: 'Run Workflow' }))

      await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
      const form = mocks.submitJob.mock.calls[0][1] as FormData
      expect(JSON.parse(form.get('steps') as string)).toEqual([
        { tool: 'crop', options: { x0: 0.05, y0: 0.05, x1: 0.95, y1: 0.95, pages: 'all' } },
      ])
    } finally {
      window.history.replaceState(null, '', window.location.pathname)
    }
  })

  it('shows inline validation errors on invalid Rotate override and Metadata custom field Add clicks and clears them on edit', async () => {
    render(<WorkflowsPage />)

    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    fireEvent.change(add, { target: { value: 'rotate' } })
    fireEvent.change(add, { target: { value: 'metadata' } })

    // Rotate per-page override: page 0 -> inline error
    const rotateCard = screen.getByTestId('workflow-step-card-0')
    fireEvent.click(within(rotateCard).getByRole('button', { name: /Per-page overrides/i }))
    const pageInput = within(rotateCard).getByLabelText('Override page number')
    const angleInput = within(rotateCard).getByLabelText('Override rotation angle')
    const rotateAddBtn = within(rotateCard).getByRole('button', { name: 'Add' })

    fireEvent.change(pageInput, { target: { value: '0' } })
    fireEvent.click(rotateAddBtn)
    expect(within(rotateCard).getByText('Enter a page number of 1 or higher.')).toBeInTheDocument()
    expect(pageInput).toHaveAttribute('aria-invalid', 'true')

    // Editing page clears error; angle 0 shows angle error
    fireEvent.change(pageInput, { target: { value: '2' } })
    expect(within(rotateCard).queryByText('Enter a page number of 1 or higher.')).toBeNull()
    fireEvent.change(angleInput, { target: { value: '0' } })
    fireEvent.click(rotateAddBtn)
    expect(
      within(rotateCard).getByText('Enter a non-zero angle between -359° and 359°.'),
    ).toBeInTheDocument()
    expect(angleInput).toHaveAttribute('aria-invalid', 'true')

    fireEvent.change(angleInput, { target: { value: '90' } })
    expect(
      within(rotateCard).queryByText('Enter a non-zero angle between -359° and 359°.'),
    ).toBeNull()

    // Metadata custom field: empty key -> inline error, cleared on edit
    const metaCard = screen.getByTestId('workflow-step-card-1')
    expect(
      within(metaCard).getByText(
        'Removes all document properties, hidden metadata, interactive scripts, and page thumbnails.',
      ),
    ).toBeInTheDocument()
    fireEvent.click(within(metaCard).getByRole('button', { name: 'Edit fields' }))
    expect(within(metaCard).getByLabelText('Clear hidden metadata')).toBeInTheDocument()

    fireEvent.click(within(metaCard).getByRole('button', { name: /More fields & custom keys/i }))
    const metaKeyInput = within(metaCard).getByLabelText('Custom metadata key')
    fireEvent.click(within(metaCard).getByRole('button', { name: 'Add' }))
    expect(
      within(metaCard).getByText('Enter a custom field key before adding.'),
    ).toBeInTheDocument()
    expect(metaKeyInput).toHaveAttribute('aria-invalid', 'true')

    fireEvent.change(metaKeyInput, { target: { value: 'Department' } })
    expect(within(metaCard).queryByText('Enter a custom field key before adding.')).toBeNull()
  })

  it('renders PasswordInput visibility toggles for Protect open, Protect permissions, and Unlock passwords and plain-language Repair options', async () => {
    render(<WorkflowsPage />)

    const add = screen.getByLabelText('Add step') as HTMLSelectElement
    fireEvent.change(add, { target: { value: 'repair' } })
    fireEvent.change(add, { target: { value: 'unlock' } })
    fireEvent.change(add, { target: { value: 'protect' } })

    // Repair uses plain-language 'Deep rebuild' without Ghostscript
    const repairSelect = screen.getByLabelText('Repair mode') as HTMLSelectElement
    expect(Array.from(repairSelect.options).map((o) => o.text)).toEqual([
      'Auto (fast + deep fallback)',
      'Deep rebuild',
    ])

    // Unlock password toggle
    const unlockInput = screen.getByLabelText('Unlock password') as HTMLInputElement
    expect(unlockInput.type).toBe('password')
    fireEvent.click(screen.getByRole('button', { name: 'Show unlock password' }))
    expect(unlockInput.type).toBe('text')
    fireEvent.click(screen.getByRole('button', { name: 'Hide unlock password' }))
    expect(unlockInput.type).toBe('password')

    // Protect open password toggle
    const openInput = screen.getByLabelText('Protect password') as HTMLInputElement
    expect(openInput.type).toBe('password')
    fireEvent.click(screen.getByRole('button', { name: 'Show open password' }))
    expect(openInput.type).toBe('text')
    fireEvent.click(screen.getByRole('button', { name: 'Hide open password' }))
    expect(openInput.type).toBe('password')

    // Protect permissions password toggle
    fireEvent.click(screen.getByRole('button', { name: /Permissions & owner password/i }))
    const ownerInput = screen.getByLabelText('Protect permissions password') as HTMLInputElement
    expect(ownerInput.type).toBe('password')
    fireEvent.click(screen.getByRole('button', { name: 'Show permissions password' }))
    expect(ownerInput.type).toBe('text')
    fireEvent.click(screen.getByRole('button', { name: 'Hide permissions password' }))
    expect(ownerInput.type).toBe('password')
  })

  it('defers fetching /api/v1/ocr/languages until an OCR workflow step is added', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        languages: [
          { code: 'eng', label: 'English' },
          { code: 'deu', label: 'German' },
        ],
        max_languages: 3,
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    try {
      render(<WorkflowsPage />)

      const languageCalls = () =>
        fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/v1/ocr/languages'))

      expect(languageCalls()).toHaveLength(0)

      // Adding an OCR preset activates OCR language fetching once.
      fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))

      await waitFor(() => expect(languageCalls()).toHaveLength(1))
    } finally {
      vi.unstubAllGlobals()
    }
  })
  it('renders shared Opacity (%), Pages, and Rotation (°) fields consistently across watermark modes with mode-specific rotation fallbacks', async () => {
    const payload = {
      id: 'wm-shared-fields',
      name: 'Shared Watermark Fields',
      steps: [
        {
          tool: 'watermark',
          options: { text: 'DRAFT', opacity: 0.3, pages: 'all' },
        },
        {
          tool: 'watermark',
          options: { watermark_mode: 'image', image_scale: 0.25, opacity: 0.3, pages: 'all' },
        },
      ],
    }
    const encoded = btoa(JSON.stringify(payload))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    window.history.replaceState(null, '', `#r=${encoded}`)

    try {
      render(<WorkflowsPage />)

      const opacityInputs = (await screen.findAllByLabelText('Opacity (%)')) as HTMLInputElement[]
      const pagesInputs = screen.getAllByLabelText('Pages') as HTMLInputElement[]
      const rotationInputs = screen.getAllByLabelText('Rotation (°)') as HTMLInputElement[]

      expect(opacityInputs).toHaveLength(2)
      expect(pagesInputs).toHaveLength(2)
      expect(rotationInputs).toHaveLength(2)

      // Both text (index 0) and image (index 1) modes share unified Opacity (%) styling and bounds
      for (const opacityInput of opacityInputs) {
        expect(opacityInput.className).toContain('font-mono')
        expect(opacityInput).toHaveAttribute('min', '0')
        expect(opacityInput).toHaveAttribute('max', '100')
        expect(opacityInput.value).toBe('30')
      }

      // Both modes share unified Pages placeholder and styling
      for (const pagesInput of pagesInputs) {
        expect(pagesInput).toHaveAttribute('placeholder', 'all')
        expect(pagesInput.className).toContain('font-mono')
        expect(pagesInput.value).toBe('all')
      }

      // Undefined rotation falls back to 45 in text mode and 0 in image mode
      expect(rotationInputs[0].value).toBe('45')
      expect(rotationInputs[1].value).toBe('0')

      // Updating shared fields works in both modes
      fireEvent.change(opacityInputs[0], { target: { value: '60' } })
      fireEvent.change(pagesInputs[0], { target: { value: '1-2' } })
      fireEvent.change(rotationInputs[0], { target: { value: '15' } })
      expect(opacityInputs[0].value).toBe('60')
      expect(pagesInputs[0].value).toBe('1-2')
      expect(rotationInputs[0].value).toBe('15')

      fireEvent.change(opacityInputs[1], { target: { value: '80' } })
      fireEvent.change(pagesInputs[1], { target: { value: '3' } })
      fireEvent.change(rotationInputs[1], { target: { value: '-30' } })
      expect(opacityInputs[1].value).toBe('80')
      expect(pagesInputs[1].value).toBe('3')
      expect(rotationInputs[1].value).toBe('-30')
    } finally {
      window.history.replaceState(null, '', window.location.pathname)
    }
  })

  it('matches DropZone limit captions to mergeFirst vs non-merge mode and uses plain-language single-run footer', async () => {
    render(<WorkflowsPage />)

    // Default (non-merge) mode shows per-file batch limit caption
    expect(screen.getByText('1 to 20 files · Maximum 30 MB per file')).toBeInTheDocument()
    expect(
      screen.getByText(
        'Runs all steps in order. Temporary files are deleted automatically after each step.',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText(/synchronous request/i)).toBeNull()

    // Merge-first preset switches DropZone caption to per-request limit
    fireEvent.click(await screen.findByRole('button', { name: /Merge, Compress & Number/ }))
    expect(screen.getByText('Maximum 30 MB per request')).toBeInTheDocument()
    expect(screen.queryByText('1 to 20 files · Maximum 30 MB per file')).toBeNull()
  })

  it('shows the detailed rejection notice for a mixed drop in merge-first mode', async () => {
    render(<WorkflowsPage />)
    fireEvent.click(await screen.findByRole('button', { name: /Merge, Compress & Number/ }))

    const validA = new File(['%PDF-1.4'], 'doc-a.pdf', { type: 'application/pdf' })
    const validB = new File(['%PDF-1.4'], 'doc-b.pdf', { type: 'application/pdf' })
    const invalid = new File(['not a pdf'], 'notes.txt', { type: 'text/plain' })
    fireEvent.drop(screen.getByRole('button', { name: /drop/i }), {
      dataTransfer: { files: [validA, validB, invalid], types: ['Files'] },
    })

    expect(await screen.findByText('doc-a.pdf')).toBeInTheDocument()
    expect(await screen.findByText('doc-b.pdf')).toBeInTheDocument()
    expect(
      await screen.findByText(/1 file not added \(notes\.txt\).*only \.PDF files are supported\./),
    ).toBeInTheDocument()
  })

  it('keeps mixed-drop rejection notice visible after entering batch mode and clears it on a subsequent clean upload', async () => {
    render(<WorkflowsPage />)

    fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))

    const validA = new File(['%PDF-1.4'], 'doc-a.pdf', { type: 'application/pdf' })
    const validB = new File(['%PDF-1.4'], 'doc-b.pdf', { type: 'application/pdf' })
    const invalid = new File(['not a pdf'], 'notes.txt', { type: 'text/plain' })

    const dropzone = screen.getByRole('button', { name: /drop/i })
    fireEvent.drop(dropzone, { dataTransfer: { files: [validA, validB, invalid], types: ['Files'] } })

    expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()
    expect(
      await screen.findByText(
        '1 file not added (notes.txt) — only .PDF files are supported.',
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/Each file runs through the workflow separately, up to \d+ at a time\./),
    ).toBeInTheDocument()
    expect(screen.queryByText(/One request per file|Concurrency:/i)).toBeNull()

    // Subsequent clean upload via Add more PDFs clears the stale rejection notice
    const addMoreBtn = screen.getByRole('button', { name: /Add more PDFs/i })
    const fileInput = addMoreBtn.nextElementSibling as HTMLInputElement
    fireEvent.change(fileInput, {
      target: { files: [new File(['%PDF-1.4'], 'doc-c.pdf', { type: 'application/pdf' })] },
    })

    await waitFor(() =>
      expect(
        screen.queryByText('1 file not added (notes.txt) — only .PDF files are supported.'),
      ).toBeNull(),
    )
    expect(screen.getByTestId('batch-queue').children).toHaveLength(3)
  })

  it('opens the discard confirmation dialog when removing the last remaining completed item in batch mode', async () => {
    const fetchMock = vi.fn().mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/ocr/languages')) {
        return new Response(JSON.stringify({ languages: [], max_languages: 3 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      const blob = new Blob(['%PDF-1.4'], { type: 'application/pdf' })
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="workflow_doc.pdf"',
        }),
        blob: async () => blob,
      }
    })
    vi.stubGlobal('fetch', fetchMock)

    try {
      render(<WorkflowsPage />)

      fireEvent.click(await screen.findByRole('button', { name: /OCR English & Compress/ }))
      dropPdfs(2)
      expect(await screen.findByTestId('batch-queue')).toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'Process 2 files' }))
      await waitFor(() => expect(screen.getByText('2 / 2 completed')).toBeInTheDocument())

      // Remove the first completed item -> 1 item remains
      fireEvent.click(screen.getByRole('button', { name: 'Remove doc-1.pdf' }))
      expect(screen.queryByText('doc-1.pdf')).toBeNull()
      expect(screen.getByText('doc-2.pdf')).toBeInTheDocument()

      // Removing the sole remaining completed item must trigger requestClearBatch confirmation
      fireEvent.click(screen.getByRole('button', { name: 'Remove doc-2.pdf' }))
      expect(screen.getByText('Discard undownloaded batch results?')).toBeInTheDocument()

      // Cancelling preserves the remaining item
      fireEvent.click(screen.getByRole('button', { name: 'Keep results' }))
      expect(screen.getByText('doc-2.pdf')).toBeInTheDocument()

      // Confirming clears the queue
      fireEvent.click(screen.getByRole('button', { name: 'Remove doc-2.pdf' }))
      fireEvent.click(screen.getByRole('button', { name: 'Discard and clear' }))
      expect(screen.queryByTestId('batch-queue')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

})
