import { fireEvent, render, screen } from '@testing-library/react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  pathname: '/sign',
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => mocks.pathname,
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

import ToolShell from '../ToolShell'

const baseJob = {
  isSubmitting: false,
  isDone: false,
  isError: false,
  submitError: null,
  downloadUrl: null,
  resultBlob: null,
  notice: null,
  fileName: null,
}

function stubMobileViewport(matches: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query.includes('1023px') ? matches : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  )
}

describe('ToolShell preview-first mobile workspace', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.takeFile.mockResolvedValue(null)
    mocks.stashFile.mockResolvedValue(undefined)
    mocks.clearHandoff.mockResolvedValue(undefined)
    document.body.style.overflow = ''

    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute('open', '')
      }
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute('open')
        this.dispatchEvent(new Event('close'))
      }
    }
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    document.body.style.overflow = ''
  })

  it('renders sticky bottom bar, quick bar, and accessible settings bottom sheet below lg', () => {
    stubMobileViewport(true)
    const onSubmit = vi.fn()
    const onReset = vi.fn()
    const file = new File(['%PDF-1.4'], 'sample.pdf', { type: 'application/pdf' })

    render(
      <ToolShell
        icon={<span />}
        title="Sign PDF"
        subtitle="Sign your document"
        file={file}
        onFileAccepted={vi.fn()}
        onReset={onReset}
        job={baseJob}
        onSubmit={onSubmit}
        submitLabel="Sign PDF"
        mobileQuickBar={<div data-testid="quick-strip">Quick tools</div>}
        settings={
          <div>
            <label htmlFor="demo-setting">Demo setting</label>
            <input id="demo-setting" type="text" />
          </div>
        }
        preview={{
          title: '02 — Source & preview',
          aside: <span>Aside tabs</span>,
          children: <div data-testid="preview-body">Preview content</div>,
        }}
        busyMessage="Signing..."
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download PDF"
        errorTitle="Failed"
      />,
    )

    // Quick bar and preview are rendered above the fold
    expect(screen.getByTestId('quick-strip')).toBeInTheDocument()
    expect(screen.getByTestId('preview-body')).toBeInTheDocument()

    // Preview title does not force ellipsis truncation on mobile
    const titleEl = screen.getByText('02 — Source & preview')
    expect(titleEl).toHaveClass('sm:truncate')
    expect(titleEl).not.toHaveClass('truncate')

    // Sticky mobile bottom bar has Settings trigger and primary CTA
    const bottomBar = screen.getByTestId('mobile-bottom-bar')
    expect(bottomBar).toBeInTheDocument()
    const settingsBtn = screen.getByRole('button', { name: 'Settings' })
    const submitBtn = screen.getByRole('button', { name: 'Sign PDF' })

    // Submitting from sticky bottom bar invokes onSubmit directly
    fireEvent.click(submitBtn)
    expect(onSubmit).toHaveBeenCalledTimes(1)

    // Opening the bottom sheet locks body scroll and mounts settings inside the dialog
    fireEvent.click(settingsBtn)
    const sheet = screen.getByTestId('mobile-settings-sheet')
    expect(sheet).toHaveAttribute('open')
    expect(document.body.style.overflow).toBe('hidden')
    expect(screen.getByLabelText('Demo setting')).toBeInTheDocument()

    // Pressing Escape closes the sheet without triggering ToolShell's Escape-to-reset
    fireEvent.keyDown(sheet, { key: 'Escape' })
    expect(sheet).not.toHaveAttribute('open')
    expect(onReset).not.toHaveBeenCalled()
    expect(document.body.style.overflow).toBe('')
    expect(document.activeElement).toBe(settingsBtn)
  })

  it('keeps settings visible in SSR/first-paint markup before the media query resolves', () => {
    // No matchMedia stub: effects never run during static rendering, so the viewport is
    // unresolved (null). The settings column must render in the stacked, visible branch —
    // never `hidden lg:flex` (invisible on mobile) without the bottom bar below it.
    const file = new File(['%PDF-1.4'], 'sample.pdf', { type: 'application/pdf' })
    const html = renderToStaticMarkup(
      <ToolShell
        icon={<span />}
        title="Sign PDF"
        subtitle="Sign your document"
        file={file}
        onFileAccepted={vi.fn()}
        onReset={vi.fn()}
        job={baseJob}
        onSubmit={vi.fn()}
        submitLabel="Sign PDF"
        settings={<div>First paint settings</div>}
        preview={{
          title: '02 — Source & preview',
          children: <div>Preview content</div>,
        }}
        busyMessage="Signing..."
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download PDF"
        errorTitle="Failed"
      />,
    )

    expect(html).toContain('First paint settings')
    expect(html).not.toContain('hidden lg:flex')
    expect(html).not.toContain('mobile-bottom-bar')
  })

  it('supports custom mobileSettingsLabel and hideFileBar', () => {
    stubMobileViewport(true)
    const file = new File(['%PDF-1.4'], 'sample.pdf', { type: 'application/pdf' })

    render(
      <ToolShell
        icon={<span />}
        title="HTML to PDF"
        subtitle="Export HTML"
        file={file}
        hideFileBar
        mobileSettingsLabel="Layout"
        onFileAccepted={vi.fn()}
        onReset={vi.fn()}
        job={baseJob}
        onSubmit={vi.fn()}
        submitLabel="Export PDF"
        settings={<div>Layout controls</div>}
        preview={{
          title: '02 — Source & preview',
          children: <div>Source area</div>,
        }}
        busyMessage="Exporting..."
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download PDF"
        errorTitle="Failed"
      />,
    )

    // File bar is omitted when hideFileBar is true
    expect(screen.queryByText('sample.pdf')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Layout' })).toBeInTheDocument()
  })
})
