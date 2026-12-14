import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/markdown-to-pdf',
}))

vi.mock('@/lib/handoff', () => ({
  stashFile: mocks.stashFile,
  stashFiles: vi.fn().mockResolvedValue(undefined),
  takeFile: mocks.takeFile,
  takeFiles: async (path: string) => {
    const file = await mocks.takeFile(path)
    return file ? [file] : []
  },
  clearHandoff: mocks.clearHandoff,
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

import WebToPdfWorkspace from '@/components/web-to-pdf/WebToPdfWorkspace'

function pdfResponse() {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return 'application/pdf'
        if (lower === 'content-disposition') return 'attachment; filename="document.pdf"'
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
  }
}

function errorResponse(detail: string) {
  return {
    ok: false,
    status: 400,
    headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => ({ detail }),
    blob: async () => new Blob(),
  }
}

function previewDocument(): string {
  const frame = screen.getByTitle('Live preview') as HTMLIFrameElement
  return frame.getAttribute('srcdoc') ?? ''
}

describe('Markdown/HTML to PDF workspace', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.takeFile.mockResolvedValue(null)
    mocks.submitJob.mockResolvedValue(pdfResponse())
    URL.createObjectURL = vi.fn(() => 'blob:pdf')
    URL.revokeObjectURL = vi.fn()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  })

  it('edits Markdown, previews it sandboxed, and submits the options', async () => {
    render(<WebToPdfWorkspace mode="markdown" />)

    fireEvent.change(screen.getByLabelText('Markdown source'), {
      target: { value: '# Hello\n\n- [x] done\n\n| a | b |\n| - | - |\n| 1 | 2 |' },
    })

    const frame = screen.getByTitle('Live preview')
    expect(frame).toHaveAttribute('sandbox', '')
    const srcdoc = previewDocument()
    expect(srcdoc).toContain('Content-Security-Policy')
    expect(srcdoc).toContain('<h1>Hello</h1>')
    expect(srcdoc).toContain('task-list-item')
    expect(srcdoc).not.toContain('<script')

    fireEvent.click(screen.getByRole('button', { name: 'Export PDF' }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())

    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/markdown-to-pdf')
    expect((form as FormData).get('content')).toContain('# Hello')
    expect((form as FormData).get('page_size')).toBe('A4')
    expect((form as FormData).get('orientation')).toBe('portrait')
    expect((form as FormData).get('margins')).toBe('normal')
    expect((form as FormData).get('preset')).toBe('github')
    expect((form as FormData).get('allow_remote_images')).toBe('false')

    expect(await screen.findByText('Download PDF')).toBeInTheDocument()
  })

  it('sanitizes HTML preview and omits the Markdown preset', async () => {
    render(<WebToPdfWorkspace mode="html" />)

    fireEvent.click(screen.getByRole('tab', { name: 'HTML Editor' }))

    fireEvent.change(screen.getByLabelText('HTML source'), {
      target: {
        value:
          '<h1>Title</h1><script>alert(1)</script><img src="x" onerror="alert(1)">',
      },
    })

    const srcdoc = previewDocument()
    expect(srcdoc).not.toContain('<script')
    expect(srcdoc).not.toContain('onerror')
    expect(srcdoc).toContain('<h1>Title</h1>')

    fireEvent.click(screen.getByRole('button', { name: 'Export PDF' }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())

    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/html-to-pdf')
    expect((form as FormData).get('preset')).toBeNull()
    expect((form as FormData).get('url')).toBeNull()
    expect((form as FormData).get('content')).toContain('<h1>Title</h1>')
  })

  it('loads a Markdown file into the editor and shows its name', async () => {
    render(<WebToPdfWorkspace mode="markdown" />)

    const file = new File(['# From file\n\nBody'], 'notes.md', { type: 'text/markdown' })
    fireEvent.change(screen.getByLabelText('Load Markdown file'), {
      target: { files: [file] },
    })

    await waitFor(() =>
      expect((screen.getByLabelText('Markdown source') as HTMLTextAreaElement).value).toContain(
        '# From file',
      ),
    )
    expect(screen.getByText('notes.md')).toBeInTheDocument()
  })

  it('sends the selected page geometry and remote-image choice', async () => {
    render(<WebToPdfWorkspace mode="markdown" />)

    fireEvent.change(screen.getByLabelText('Markdown source'), {
      target: { value: '# Geometry' },
    })
    fireEvent.change(screen.getByLabelText('Page size'), { target: { value: 'Letter' } })
    fireEvent.change(screen.getByLabelText('Orientation'), { target: { value: 'landscape' } })
    fireEvent.change(screen.getByLabelText('Margins'), { target: { value: 'none' } })
    fireEvent.change(screen.getByLabelText('Style preset'), { target: { value: 'academic' } })
    fireEvent.click(screen.getByLabelText(/Allow remote images/))

    fireEvent.click(screen.getByRole('button', { name: 'Export PDF' }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())

    const form = mocks.submitJob.mock.calls[0][1] as FormData
    expect(form.get('page_size')).toBe('Letter')
    expect(form.get('orientation')).toBe('landscape')
    expect(form.get('margins')).toBe('none')
    expect(form.get('preset')).toBe('academic')
    expect(form.get('allow_remote_images')).toBe('true')
  })

  it('shows a server error without leaving the workspace', async () => {
    mocks.submitJob.mockResolvedValue(errorResponse('Content is over the 5 MB limit.'))

    render(<WebToPdfWorkspace mode="markdown" />)
    fireEvent.change(screen.getByLabelText('Markdown source'), {
      target: { value: '# Too big' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Export PDF' }))

    expect(await screen.findByText(/Content is over the 5 MB limit/)).toBeInTheDocument()
    expect(screen.getByText('Export failed')).toBeInTheDocument()
  })

  it('omits the top file bar, shows the active filename in the editor header, and clears cleanly', async () => {
    render(<WebToPdfWorkspace mode="html" />)

    // No top selected-file bar actions (Replace / Remove file)
    expect(screen.queryByRole('button', { name: 'Replace' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove file' })).toBeNull()

    // Switch to HTML Editor to check default filename pill
    fireEvent.click(screen.getByRole('tab', { name: 'HTML Editor' }))
    expect(screen.getByText('document.html')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Clear editor' })).toBeNull()

    // Switch to Upload File and load an .html file -> populates editor and switches to HTML Editor
    fireEvent.click(screen.getByRole('tab', { name: 'Upload File' }))
    const file = new File(['<h1>Loaded</h1>'], 'report.html', { type: 'text/html' })
    fireEvent.change(screen.getByLabelText('Load HTML file'), {
      target: { files: [file] },
    })

    await waitFor(() =>
      expect((screen.getByLabelText('HTML source') as HTMLTextAreaElement).value).toBe(
        '<h1>Loaded</h1>',
      ),
    )
    expect(screen.getByText('report.html')).toBeInTheDocument()

    // Clear button opens ConfirmDialog when editor has content; Keep editing preserves work
    const clearBtn = screen.getByRole('button', { name: 'Clear editor' })
    clearBtn.focus()
    fireEvent.click(clearBtn)
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    const keepBtn = screen.getByRole('button', { name: 'Keep editing' })
    expect(document.activeElement).toBe(keepBtn)

    fireEvent.click(keepBtn)
    expect((screen.getByLabelText('HTML source') as HTMLTextAreaElement).value).toBe('<h1>Loaded</h1>')
    expect(document.activeElement).toBe(clearBtn)

    // Confirming clears editor content and filename
    fireEvent.click(clearBtn)
    fireEvent.click(screen.getByRole('button', { name: 'Discard and clear' }))
    expect((screen.getByLabelText('HTML source') as HTMLTextAreaElement).value).toBe('')
    expect(screen.getByText('document.html')).toBeInTheDocument()
  })

  it('does not submit on Enter when the editor is empty', () => {
    render(<WebToPdfWorkspace mode="html" />)

    fireEvent.keyDown(window, { key: 'Enter' })
    expect(mocks.submitJob).not.toHaveBeenCalled()
  })

  it('submits a public URL with expanded page sizes and header/footer options', async () => {
    render(<WebToPdfWorkspace mode="html" />)

    expect(screen.getByRole('tab', { name: 'URL' })).toHaveAttribute('aria-selected', 'true')
    expect(
      screen.getByText(/Scripts are disabled and private network addresses are blocked/i),
    ).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Webpage URL'), {
      target: { value: 'https://docs.example.com/architecture-guide' },
    })
    fireEvent.change(screen.getByLabelText('Page size'), { target: { value: 'SinglePage' } })
    fireEvent.change(screen.getByLabelText('Orientation'), { target: { value: 'landscape' } })
    fireEvent.change(screen.getByLabelText('Margins'), { target: { value: 'narrow' } })
    fireEvent.change(screen.getByLabelText('Header text'), {
      target: { value: 'Quarterly Report' },
    })
    fireEvent.change(screen.getByLabelText('Footer text'), { target: { value: 'Confidential' } })
    fireEvent.click(screen.getByLabelText('Show page numbers'))

    fireEvent.click(screen.getByRole('button', { name: 'Export PDF' }))
    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())

    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/html-to-pdf')
    expect((form as FormData).get('url')).toBe('https://docs.example.com/architecture-guide')
    expect((form as FormData).get('content')).toBeNull()
    expect((form as FormData).get('page_size')).toBe('SinglePage')
    expect((form as FormData).get('orientation')).toBe('landscape')
    expect((form as FormData).get('margins')).toBe('narrow')
    expect((form as FormData).get('header_text')).toBe('Quarterly Report')
    expect((form as FormData).get('footer_text')).toBe('Confidential')
    expect((form as FormData).get('show_page_numbers')).toBe('true')
  })

  it('validates URL input and blocks private network targets and non-standard ports', () => {
    render(<WebToPdfWorkspace mode="html" />)

    const urlInput = screen.getByLabelText('Webpage URL')
    const exportBtn = screen.getByRole('button', { name: 'Export PDF' })
    expect(exportBtn).toBeDisabled()

    fireEvent.change(urlInput, { target: { value: 'http://127.0.0.1/secret' } })
    expect(exportBtn).toBeDisabled()
    expect(screen.getAllByText(/Private, loopback, and local network addresses are blocked/i).length).toBeGreaterThan(0)

    fireEvent.change(urlInput, { target: { value: 'https://example.com:8080/page' } })
    expect(exportBtn).toBeDisabled()
    expect(screen.getAllByText(/Only standard web ports \(80 and 443\) are supported/i).length).toBeGreaterThan(0)

    fireEvent.change(urlInput, { target: { value: 'https://example.com/page' } })
    expect(exportBtn).not.toBeDisabled()
  })

  it('updates live preview sheet geometry, margins, header, footer, and page numbers immediately', () => {
    render(<WebToPdfWorkspace mode="html" />)

    const sheet = screen.getByTestId('preview-paper-sheet')
    expect(sheet).toHaveAttribute('data-page-size', 'A4')
    expect(sheet).toHaveAttribute('data-orientation', 'portrait')
    expect(sheet).toHaveAttribute('data-margins', 'normal')
    expect(screen.getByTestId('preview-meta')).toHaveTextContent(
      'A4 · Portrait · 20 mm margins · Safe preview',
    )

    fireEvent.change(screen.getByLabelText('Page size'), { target: { value: 'Legal' } })
    fireEvent.change(screen.getByLabelText('Orientation'), { target: { value: 'landscape' } })
    fireEvent.change(screen.getByLabelText('Margins'), { target: { value: 'none' } })
    fireEvent.change(screen.getByLabelText('Header text'), { target: { value: 'Invoice #42' } })
    fireEvent.change(screen.getByLabelText('Footer text'), { target: { value: 'Acme Corp' } })
    fireEvent.click(screen.getByLabelText('Show page numbers'))

    expect(sheet).toHaveAttribute('data-page-size', 'Legal')
    expect(sheet).toHaveAttribute('data-orientation', 'landscape')
    expect(sheet).toHaveAttribute('data-margins', 'none')
    expect(sheet.style.padding).toBe('0px')
    expect(screen.getByTestId('preview-meta')).toHaveTextContent(
      'Legal · Landscape · 0 mm margins · Safe preview',
    )
    expect(screen.getByTestId('preview-header-bar')).toHaveTextContent('Invoice #42')
    expect(screen.getByTestId('preview-footer-text')).toHaveTextContent('Acme Corp')
    expect(screen.getByTestId('preview-page-number')).toHaveTextContent('Page 1 of 1')
  })

  it('updates Markdown live preview CSS and metadata immediately when switching style presets', () => {
    render(<WebToPdfWorkspace mode="markdown" />)

    fireEvent.change(screen.getByLabelText('Markdown source'), {
      target: { value: '# Architecture Review\n\nParagraph one.\n\nParagraph two.\n\n> Quote' },
    })

    const sheet = screen.getByTestId('preview-paper-sheet')
    expect(sheet).toHaveAttribute('data-preset', 'github')
    expect(screen.getByTestId('preview-meta')).toHaveTextContent(
      'A4 · Portrait · 20 mm margins · GitHub · Safe preview',
    )
    expect(previewDocument()).toContain('border-bottom: 1px solid #d0d7de')

    fireEvent.change(screen.getByLabelText('Style preset'), { target: { value: 'minimal' } })
    expect(sheet).toHaveAttribute('data-preset', 'minimal')
    expect(screen.getByTestId('preview-meta')).toHaveTextContent(
      'A4 · Portrait · 20 mm margins · Minimal · Safe preview',
    )
    expect(previewDocument()).toContain('background: #f7f7f7')
    expect(previewDocument()).not.toContain('border-bottom: 1px solid #d0d7de')

    fireEvent.change(screen.getByLabelText('Style preset'), { target: { value: 'academic' } })
    expect(sheet).toHaveAttribute('data-preset', 'academic')
    expect(screen.getByTestId('preview-meta')).toHaveTextContent(
      'A4 · Portrait · 20 mm margins · Academic · Safe preview',
    )
    const academicDoc = previewDocument()
    expect(academicDoc).toContain('"Noto Serif"')
    expect(academicDoc).toContain('text-indent: 1.5em')
    expect(academicDoc).toContain('font-style: italic')
    expect(screen.getByTitle('Live preview')).toHaveAttribute('sandbox', '')
    expect(academicDoc).toContain('Content-Security-Policy')
  })

  it('guards Clear and beforeunload in Markdown mode when non-empty and clears guard after export', async () => {
    render(<WebToPdfWorkspace mode="markdown" />)

    // Clean state: beforeunload is not prevented (await effect cleanup from prior renders)
    await waitFor(() => {
      const cleanEvent = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(cleanEvent)
      expect(cleanEvent.defaultPrevented).toBe(false)
    })

    // Typing content activates beforeunload and ConfirmDialog on Clear
    const textarea = screen.getByLabelText('Markdown source') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '# Unsaved draft' } })

    const dirtyEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirtyEvent)
    expect(dirtyEvent.defaultPrevented).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Clear editor' }))
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(textarea.value).toBe('# Unsaved draft')

    // Exporting clears the beforeunload guard once job.isDone is true
    fireEvent.click(screen.getByRole('button', { name: 'Export PDF' }))
    expect(await screen.findByText('PDF ready!')).toBeInTheDocument()

    // Effect cleanup removing the listener is async relative to the done render.
    await waitFor(() => {
      const doneEvent = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(doneEvent)
      expect(doneEvent.defaultPrevented).toBe(false)
    })
  })
})
