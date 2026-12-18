import { act, fireEvent, render, screen, within } from '@testing-library/react'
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
      dispatchEvent: vi.fn(),
    })),
  )
}

describe('ToolShell mobile layout modes', () => {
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

  it('defaults to form-first mobile layout with inline settings above preview and a sticky bottom submit bar', () => {
    stubMobileViewport(true)
    const onSubmit = vi.fn()
    const file = new File(['%PDF-1.4'], 'quarterly-report.pdf', { type: 'application/pdf' })

    const { rerender } = render(
      <ToolShell
        icon={<span />}
        title="Protect PDF"
        subtitle="Encrypt your document"
        file={file}
        onFileAccepted={vi.fn()}
        onReset={vi.fn()}
        job={baseJob}
        onSubmit={onSubmit}
        submitLabel="Encrypt PDF"
        submitHint="AES-256 encryption"
        settings={
          <div>
            <label htmlFor="open-password">Choose open password</label>
            <input id="open-password" type="password" />
          </div>
        }
        preview={{
          title: '02 — Security summary',
          children: <div data-testid="preview-body">No protection set</div>,
        }}
        busyMessage="Encrypting..."
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download PDF"
        errorTitle="Failed"
      />,
    )

    // Settings input is immediately visible inline above the preview without a drawer
    const passwordInput = screen.getByLabelText('Choose open password')
    const previewBody = screen.getByTestId('preview-body')
    expect(passwordInput).toBeInTheDocument()
    expect(previewBody).toBeInTheDocument()
    expect(
      passwordInput.compareDocumentPosition(previewBody) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(screen.queryByTestId('mobile-settings-sheet')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Settings' })).not.toBeInTheDocument()

    // Sticky bottom bar renders the single primary submit button and submitHint
    const bottomBar = screen.getByTestId('mobile-bottom-bar')
    expect(bottomBar).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Encrypt PDF' })).toHaveLength(1)
    const submitBtn = within(bottomBar).getByRole('button', { name: 'Encrypt PDF' })
    expect(within(bottomBar).getByText('AES-256 encryption')).toBeInTheDocument()
    expect(submitBtn).toBeEnabled()

    fireEvent.click(submitBtn)
    expect(onSubmit).toHaveBeenCalledTimes(1)

    // Respects submitDisabled in form-first sticky bottom bar
    rerender(
      <ToolShell
        icon={<span />}
        title="Protect PDF"
        subtitle="Encrypt your document"
        file={file}
        onFileAccepted={vi.fn()}
        onReset={vi.fn()}
        job={baseJob}
        onSubmit={onSubmit}
        submitLabel="Encrypt PDF"
        submitDisabled
        settings={
          <div>
            <label htmlFor="open-password">Choose open password</label>
            <input id="open-password" type="password" />
          </div>
        }
        preview={{
          title: '02 — Security summary',
          children: <div data-testid="preview-body">No protection set</div>,
        }}
        busyMessage="Encrypting..."
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download PDF"
        errorTitle="Failed"
      />,
    )
    expect(within(screen.getByTestId('mobile-bottom-bar')).getByRole('button', { name: 'Encrypt PDF' })).toBeDisabled()
  })

  it('renders sticky bottom bar, quick bar, and accessible settings bottom sheet with in-sheet submit footer in canvas-first mode', () => {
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
        submitHint="1 field placed"
        mobileLayout="canvas-first"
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

    // Sticky mobile bottom bar has Settings trigger, primary CTA, and submitHint directly below
    const bottomBar = screen.getByTestId('mobile-bottom-bar')
    expect(bottomBar).toBeInTheDocument()
    const settingsBtn = within(bottomBar).getByRole('button', { name: 'Settings' })
    const submitBtn = within(bottomBar).getByRole('button', { name: 'Sign PDF' })
    expect(within(bottomBar).getByText('1 field placed')).toBeInTheDocument()

    // Workspace container keeps extra bottom clearance when submitHint is shown in canvas-first mode
    expect(screen.getByRole('region', { name: 'Sign PDF workspace' })).toHaveClass('pb-32')

    // Submitting from sticky bottom bar invokes onSubmit directly
    fireEvent.click(submitBtn)
    expect(onSubmit).toHaveBeenCalledTimes(1)

    // Opening the bottom sheet locks body scroll and mounts settings + sticky submit footer inside the dialog
    fireEvent.click(settingsBtn)
    const sheet = screen.getByTestId('mobile-settings-sheet')
    expect(sheet).toHaveAttribute('open')
    expect(document.body.style.overflow).toBe('hidden')
    expect(screen.getByLabelText('Demo setting')).toBeInTheDocument()
    const footer = within(sheet).getByTestId('mobile-settings-footer')
    expect(within(footer).getByText('1 field placed')).toBeInTheDocument()

    // Pressing Escape closes the sheet without triggering ToolShell's Escape-to-reset
    fireEvent.keyDown(sheet, { key: 'Escape' })
    expect(sheet).not.toHaveAttribute('open')
    expect(onReset).not.toHaveBeenCalled()
    expect(document.body.style.overflow).toBe('')
    expect(document.activeElement).toBe(settingsBtn)

    // Re-opening and tapping the in-sheet submit button invokes onSubmit, closes the sheet, and restores scroll lock + focus
    fireEvent.click(settingsBtn)
    expect(sheet).toHaveAttribute('open')
    const inSheetSubmit = within(within(sheet).getByTestId('mobile-settings-footer')).getByRole(
      'button',
      { name: 'Sign PDF' },
    )
    fireEvent.click(inSheetSubmit)
    expect(onSubmit).toHaveBeenCalledTimes(2)
    expect(sheet).not.toHaveAttribute('open')
    expect(document.body.style.overflow).toBe('')
    expect(document.activeElement).toBe(settingsBtn)
  })

  it('respects submitDisabled, overBudget, and isSubmitting on the MobileSettingsSheet footer submit button', () => {
    stubMobileViewport(true)
    const onSubmit = vi.fn()
    const file = new File(['%PDF-1.4'], 'sample.pdf', { type: 'application/pdf' })
    const overBudgetFile = new File(['%PDF-1.4'], 'huge.pdf', { type: 'application/pdf' })
    Object.defineProperty(overBudgetFile, 'size', { value: 40 * 1024 * 1024 })

    const makeProps = (overrides?: {
      file?: File
      submitDisabled?: boolean
      isSubmitting?: boolean
    }) => ({
      icon: <span />,
      title: 'Sign PDF',
      subtitle: 'Sign your document',
      file: overrides?.file ?? file,
      onFileAccepted: vi.fn(),
      onReset: vi.fn(),
      job: { ...baseJob, isSubmitting: overrides?.isSubmitting ?? false },
      onSubmit,
      submitLabel: 'Sign PDF',
      submitDisabled: overrides?.submitDisabled ?? false,
      mobileLayout: 'canvas-first' as const,
      mobileSettingsLabel: 'Signatures',
      settings: <div>Signature controls</div>,
      preview: {
        title: '02 — Source & preview',
        children: <div>Preview content</div>,
      },
      busyMessage: 'Signing...',
      doneTitle: 'Done',
      doneBody: 'Ready',
      downloadLabel: 'Download PDF',
      errorTitle: 'Failed',
    })

    const { rerender } = render(<ToolShell {...makeProps({ submitDisabled: true })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Signatures' }))
    const sheet = screen.getByTestId('mobile-settings-sheet')
    expect(sheet).toHaveAttribute('open')

    const disabledBtn = within(within(sheet).getByTestId('mobile-settings-footer')).getByRole(
      'button',
      { name: 'Sign PDF' },
    )
    expect(disabledBtn).toBeDisabled()
    fireEvent.click(disabledBtn)
    expect(onSubmit).not.toHaveBeenCalled()

    // Over-budget file also disables the in-sheet submit button
    rerender(<ToolShell {...makeProps({ file: overBudgetFile })} />)
    const overBudgetBtn = within(within(sheet).getByTestId('mobile-settings-footer')).getByRole(
      'button',
      { name: 'Sign PDF' },
    )
    expect(overBudgetBtn).toBeDisabled()

    // Transitioning to isSubmitting closes/unmounts the sheet and clears scroll lock
    rerender(<ToolShell {...makeProps({ isSubmitting: true })} />)
    expect(screen.queryByTestId('mobile-settings-sheet')).not.toBeInTheDocument()
    expect(document.body.style.overflow).toBe('')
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
        mobileLayout="canvas-first"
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

  it('supports controlled mobileSettingsOpen and onMobileSettingsOpenChange', () => {
    stubMobileViewport(true)
    const file = new File(['%PDF-1.4'], 'sample.pdf', { type: 'application/pdf' })
    const onOpenChange = vi.fn()

    const renderShell = (open: boolean) => (
      <ToolShell
        icon={<span />}
        title="Sign PDF"
        subtitle="Sign your document"
        file={file}
        mobileLayout="canvas-first"
        mobileSettingsLabel="Signatures"
        mobileSettingsOpen={open}
        onMobileSettingsOpenChange={onOpenChange}
        onFileAccepted={vi.fn()}
        onReset={vi.fn()}
        job={baseJob}
        onSubmit={vi.fn()}
        submitLabel="Sign PDF"
        settings={<div>Controlled signature studio</div>}
        preview={{
          title: 'Placement · page 1 of 1',
          children: <div>Preview content</div>,
        }}
        busyMessage="Signing..."
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download PDF"
        errorTitle="Failed"
      />
    )

    const { rerender } = render(renderShell(false))
    const sheet = screen.getByTestId('mobile-settings-sheet')
    expect(sheet).not.toHaveAttribute('open')
    expect(screen.queryByText('Controlled signature studio')).not.toBeInTheDocument()

    // Clicking the trigger notifies parent without mutating controlled state internally
    fireEvent.click(screen.getByRole('button', { name: 'Signatures' }))
    expect(onOpenChange).toHaveBeenCalledWith(true)
    expect(sheet).not.toHaveAttribute('open')

    // Parent updates controlled prop to true -> sheet opens
    rerender(renderShell(true))
    expect(sheet).toHaveAttribute('open')
    expect(screen.getByText('Controlled signature studio')).toBeInTheDocument()

    // Pressing Escape notifies parent to close
    fireEvent.keyDown(sheet, { key: 'Escape' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('does not repeat onMobileSettingsOpenChange(false) when a controlled parent ignores it', () => {
    stubMobileViewport(true)
    const file = new File(['%PDF-1.4'], 'sample.pdf', { type: 'application/pdf' })
    const onOpenChange = vi.fn()

    const shell = (currentFile: File | null, onChange: typeof onOpenChange) => (
      <ToolShell
        icon={<span />}
        title="Sign PDF"
        subtitle="Sign your document"
        file={currentFile}
        mobileLayout="canvas-first"
        mobileSettingsLabel="Signatures"
        mobileSettingsOpen={true}
        onMobileSettingsOpenChange={onChange}
        onFileAccepted={vi.fn()}
        onReset={vi.fn()}
        job={baseJob}
        onSubmit={vi.fn()}
        submitLabel="Sign PDF"
        settings={<div>Controlled signature studio</div>}
        preview={{
          title: 'Placement · page 1 of 1',
          children: <div>Preview content</div>,
        }}
        busyMessage="Signing..."
        doneTitle="Done"
        doneBody="Ready"
        downloadLabel="Download PDF"
        errorTitle="Failed"
      />
    )

    const { rerender } = render(shell(file, onOpenChange))
    expect(onOpenChange).not.toHaveBeenCalled()

    // Leave workspace while the ignoring parent keeps the prop true: notify once.
    rerender(shell(null, onOpenChange))
    expect(onOpenChange).toHaveBeenCalledTimes(1)
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // Re-renders with a fresh inline callback identity must not re-notify.
    const secondOnChange = vi.fn()
    rerender(shell(null, secondOnChange))
    expect(secondOnChange).not.toHaveBeenCalled()
    expect(onOpenChange).toHaveBeenCalledTimes(1)
  })

  it('notifies onMobileSettingsOpenChange(false) when leaving workspace mode or switching to desktop width', () => {
    let mediaMatches = true
    const listeners: Array<() => void> = []
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        get matches() {
          return query.includes('1023px') ? mediaMatches : false
        },
        media: query,
        onchange: null,
        addEventListener: vi.fn((_type: string, cb: () => void) => {
          if (query.includes('1023px')) listeners.push(cb)
        }),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    )

    const file = new File(['%PDF-1.4'], 'sample.pdf', { type: 'application/pdf' })
    const onOpenChange = vi.fn()

    const makeProps = (overrides?: Partial<{ file: File | null; mobileSettingsOpen: boolean }>) => ({
      icon: <span />,
      title: 'Sign PDF',
      subtitle: 'Sign your document',
      file: overrides && 'file' in overrides ? overrides.file : file,
      mobileLayout: 'canvas-first' as const,
      mobileSettingsLabel: 'Signatures',
      mobileSettingsOpen: overrides?.mobileSettingsOpen ?? true,
      onMobileSettingsOpenChange: onOpenChange,
      onFileAccepted: vi.fn(),
      onReset: vi.fn(),
      job: baseJob,
      onSubmit: vi.fn(),
      submitLabel: 'Sign PDF',
      settings: <div>Controlled settings</div>,
      preview: {
        title: 'Placement · page 1 of 1',
        children: <div>Preview content</div>,
      },
      busyMessage: 'Signing...',
      doneTitle: 'Done',
      doneBody: 'Ready',
      downloadLabel: 'Download PDF',
      errorTitle: 'Failed',
    })

    // Leaving workspace mode (file cleared) notifies parent with false
    const { rerender } = render(<ToolShell {...makeProps()} />)
    expect(onOpenChange).not.toHaveBeenCalled()
    rerender(<ToolShell {...makeProps({ file: null })} />)
    expect(onOpenChange).toHaveBeenCalledWith(false)

    // Re-enter workspace on mobile with sheet open, then switch to desktop width
    onOpenChange.mockClear()
    rerender(<ToolShell {...makeProps({ file, mobileSettingsOpen: true })} />)
    expect(onOpenChange).not.toHaveBeenCalled()

    act(() => {
      mediaMatches = false
      for (const cb of listeners) {
        cb()
      }
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
