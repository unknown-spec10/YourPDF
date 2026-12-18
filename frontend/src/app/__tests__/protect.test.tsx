import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ submitJob: vi.fn() }))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/protect',
}))

vi.mock('@/components/PdfPreviewModal', () => ({ default: () => <div /> }))

vi.mock('@/components/pdf/PdfFirstPage', () => ({
  default: ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="mock-pdf-first-page">{children}</div>
  ),
}))

import ProtectPage from '../protect/page'
import { useAppStore } from '@/lib/store'

describe('Protect PDF page', () => {
  beforeEach(() => {
    mocks.submitJob.mockReset()
    useAppStore.getState().clearDirtyWorkspace()
    URL.createObjectURL = vi.fn(() => 'blob:mock')
    URL.revokeObjectURL = vi.fn()
    mocks.submitJob.mockResolvedValue({
      ok: true,
      status: 200,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-type'
            ? 'application/pdf'
            : name.toLowerCase() === 'content-disposition'
              ? 'attachment; filename="protected_doc.pdf"'
              : null,
      },
      blob: async () => new Blob(['%PDF'], { type: 'application/pdf' }),
      json: async () => ({}),
    })
  })

  afterEach(() => {
    useAppStore.getState().clearDirtyWorkspace()
  })

  function uploadFiles(names: string[]) {
    const files = names.map((name) => new File(['%PDF-1.4'], name, { type: 'application/pdf' }))
    const dropzone = screen.getByRole('button', { name: /drop/i })
    fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
  }

  it('blocks submission on open password mismatch with accessible inline error and submits when matched', async () => {
    render(<ProtectPage />)
    uploadFiles(['report.pdf'])

    const openInput = await screen.findByLabelText('Choose open password')
    const confirmInput = screen.getByLabelText('Confirm open password')
    const submitBtn = screen.getByRole('button', { name: /Encrypt PDF/ })

    expect(submitBtn).toBeDisabled()

    fireEvent.change(openInput, { target: { value: 'Secret123!' } })
    expect(submitBtn).toBeDisabled()

    fireEvent.change(confirmInput, { target: { value: 'Secret123?' } })
    expect(submitBtn).toBeDisabled()
    expect(confirmInput).toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByText('Open passwords do not match.')).toBeInTheDocument()

    fireEvent.change(confirmInput, { target: { value: 'Secret123!' } })
    expect(confirmInput).not.toHaveAttribute('aria-invalid')
    expect(screen.getByText(/Passwords match/)).toBeInTheDocument()
    expect(submitBtn).not.toBeDisabled()

    fireEvent.click(submitBtn)

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/protect')
    expect(form.get('file')).toBeInstanceOf(File)
    expect(form.get('password')).toBe('Secret123!')
    expect(form.get('owner_password')).toBeNull()
    expect(form.get('permissions_flag')).toBeNull()
  })

  it('keeps Advanced permissions collapsed by default and supports restriction-only encryption', async () => {
    render(<ProtectPage />)
    uploadFiles(['report.pdf'])

    const disclosure = await screen.findByRole('button', { name: 'Advanced permissions' })
    expect(disclosure).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByLabelText('Permissions password')).not.toBeInTheDocument()

    fireEvent.click(disclosure)
    expect(disclosure).toHaveAttribute('aria-expanded', 'true')

    const ownerInput = screen.getByLabelText('Permissions password')
    const confirmOwnerInput = screen.getByLabelText('Confirm permissions password')
    const submitBtn = screen.getByRole('button', { name: /Encrypt PDF/ })

    // All 7 permissions are checked by default
    const printCb = screen.getByLabelText('Allow printing')
    const highResCb = screen.getByLabelText('High-res printing')
    const copyCb = screen.getByLabelText('Copy text & images')
    const editCb = screen.getByLabelText('Edit document')
    const commentsCb = screen.getByLabelText('Add comments')
    const formsCb = screen.getByLabelText('Fill forms')
    const assembleCb = screen.getByLabelText('Assemble pages')

    for (const cb of [printCb, highResCb, copyCb, editCb, commentsCb, formsCb, assembleCb]) {
      expect(cb).toBeChecked()
    }

    // Unchecking printing without an owner password shows inline error and blocks submit
    fireEvent.click(printCb)
    expect(screen.getByText('Required when restricting permissions.')).toBeInTheDocument()
    expect(ownerInput).toHaveAttribute('aria-invalid', 'true')
    expect(submitBtn).toBeDisabled()

    // Uncheck copying and editing too
    fireEvent.click(copyCb)
    fireEvent.click(editCb)

    // Enter mismatched permissions password
    fireEvent.change(ownerInput, { target: { value: 'Owner#99' } })
    fireEvent.change(confirmOwnerInput, { target: { value: 'Owner#00' } })
    expect(screen.getByText('Permissions passwords do not match.')).toBeInTheDocument()
    expect(submitBtn).toBeDisabled()

    // Fix confirmation
    fireEvent.change(confirmOwnerInput, { target: { value: 'Owner#99' } })
    expect(submitBtn).not.toBeDisabled()
    expect(screen.getByText('Restrictions only')).toBeInTheDocument()
    expect(
      screen.getByText(/Opens without a password\. Printing, copying, and editing restricted\./),
    ).toBeInTheDocument()

    fireEvent.click(submitBtn)

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalledTimes(1))
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/protect')
    expect(form.get('password')).toBeNull()
    expect(form.get('owner_password')).toBe('Owner#99')
    // Allowed: highResPrint (2048) | comments (32) | fillForms (256) | assemble (1024) = 3360
    expect(form.get('permissions_flag')).toBe(String(2048 | 32 | 256 | 1024))
  })

  it('applies open password, owner password, and permissions_flag to every file in batch mode', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        ({
          ok: true,
          status: 200,
          headers: new Headers({
            'content-type': 'application/pdf',
            'content-disposition': 'attachment; filename="protected_doc.pdf"',
          }),
          blob: async () => new Blob(['%PDF'], { type: 'application/pdf' }),
          json: async () => ({}),
        }) as unknown as Response,
    )

    try {
      render(<ProtectPage />)
      uploadFiles(['a.pdf', 'b.pdf'])

      const openInput = await screen.findByLabelText('Choose open password')
      const confirmInput = screen.getByLabelText('Confirm open password')
      fireEvent.change(openInput, { target: { value: 'Open#1' } })
      fireEvent.change(confirmInput, { target: { value: 'Open#1' } })

      fireEvent.click(screen.getByRole('button', { name: 'Advanced permissions' }))
      fireEvent.change(screen.getByLabelText('Permissions password'), {
        target: { value: 'Admin#1' },
      })
      fireEvent.change(screen.getByLabelText('Confirm permissions password'), {
        target: { value: 'Admin#1' },
      })
      fireEvent.click(screen.getByLabelText('Allow printing'))

      const batchSubmit = await screen.findByRole('button', { name: /Process 2 files/i })
      expect(batchSubmit).not.toBeDisabled()
      fireEvent.click(batchSubmit)

      await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2))
      const expectedFlag = String(2048 | 16 | 512 | 8 | 32 | 256 | 1024)
      for (const [url, init] of fetchSpy.mock.calls) {
        expect(String(url)).toMatch(/\/api\/v1\/protect$/)
        const form = init?.body as FormData
        expect(form).toBeInstanceOf(FormData)
        expect(form.get('password')).toBe('Open#1')
        expect(form.get('owner_password')).toBe('Admin#1')
        expect(form.get('permissions_flag')).toBe(expectedFlag)
      }
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('hides Preview PDF on the done screen when an open password is set and explains why', async () => {
    render(<ProtectPage />)
    uploadFiles(['report.pdf'])

    fireEvent.change(await screen.findByLabelText('Choose open password'), {
      target: { value: 'Secret123!' },
    })
    fireEvent.change(screen.getByLabelText('Confirm open password'), {
      target: { value: 'Secret123!' },
    })
    fireEvent.click(screen.getByRole('button', { name: /Encrypt PDF/ }))

    expect(await screen.findByText('PDF Encrypted!')).toBeInTheDocument()
    expect(screen.getByText(/browser preview is unavailable/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Preview PDF/i })).not.toBeInTheDocument()
  })

  it('keeps Preview PDF enabled on the done screen when only owner restrictions are set', async () => {
    render(<ProtectPage />)
    uploadFiles(['report.pdf'])

    fireEvent.click(await screen.findByRole('button', { name: 'Advanced permissions' }))
    fireEvent.change(screen.getByLabelText('Permissions password'), {
      target: { value: 'Owner#99' },
    })
    fireEvent.change(screen.getByLabelText('Confirm permissions password'), {
      target: { value: 'Owner#99' },
    })
    fireEvent.click(screen.getByLabelText('Allow printing'))
    fireEvent.click(screen.getByRole('button', { name: /Encrypt PDF/ }))

    expect(await screen.findByText('PDF Encrypted!')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Preview PDF/i })).toBeInTheDocument()
  })

  it('toggles password visibility with title tooltips and resets visibility on file replacement and reset', async () => {
    render(<ProtectPage />)
    uploadFiles(['report.pdf'])

    const openInput = await screen.findByLabelText('Choose open password')
    const confirmInput = screen.getByLabelText('Confirm open password')

    fireEvent.click(screen.getByRole('button', { name: 'Advanced permissions' }))
    const ownerInput = screen.getByLabelText('Permissions password')
    const confirmOwnerInput = screen.getByLabelText('Confirm permissions password')

    const openToggle = screen.getByRole('button', { name: 'Show open password' })
    const confirmToggle = screen.getByRole('button', { name: 'Show confirm open password' })
    const ownerToggle = screen.getByRole('button', { name: 'Show permissions password' })
    const confirmOwnerToggle = screen.getByRole('button', {
      name: 'Show confirm permissions password',
    })

    expect(openToggle).toHaveAttribute('title', 'Show open password')
    fireEvent.click(openToggle)
    fireEvent.click(confirmToggle)
    fireEvent.click(ownerToggle)
    fireEvent.click(confirmOwnerToggle)

    expect(openInput).toHaveAttribute('type', 'text')
    expect(confirmInput).toHaveAttribute('type', 'text')
    expect(ownerInput).toHaveAttribute('type', 'text')
    expect(confirmOwnerInput).toHaveAttribute('type', 'text')
    expect(openToggle).toHaveAttribute('title', 'Hide open password')

    // Replacing the file discards edited settings and collapses advanced permissions.
    const replaceButton = screen.getByRole('button', { name: 'Replace' })
    const replaceInput = replaceButton.nextElementSibling as HTMLInputElement
    const replacement = new File(['%PDF-1.4'], 'next.pdf', { type: 'application/pdf' })
    fireEvent.change(replaceInput, { target: { files: [replacement] } })

    expect(await screen.findByLabelText('Choose open password')).toHaveAttribute('type', 'password')
    expect(screen.getByLabelText('Choose open password')).toHaveValue('')
    expect(screen.getByLabelText('Confirm open password')).toHaveAttribute('type', 'password')
    expect(screen.getByLabelText('Confirm open password')).toHaveValue('')
    expect(screen.queryByLabelText('Permissions password')).not.toBeInTheDocument()
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Advanced permissions' }))
    expect(screen.getByLabelText('Permissions password')).toHaveAttribute('type', 'password')
    expect(screen.getByLabelText('Confirm permissions password')).toHaveAttribute('type', 'password')

    // Reveal again, then reset via Remove file and upload a new file.
    fireEvent.click(screen.getByRole('button', { name: 'Show open password' }))
    expect(screen.getByLabelText('Choose open password')).toHaveAttribute('type', 'text')

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    uploadFiles(['fresh.pdf'])

    expect(await screen.findByLabelText('Choose open password')).toHaveAttribute('type', 'password')
  })

  it('registers dirty state on password or permission edits, guards reset, and clears on reset or completion', async () => {
    render(<ProtectPage />)
    uploadFiles(['contract.pdf'])

    const openInput = await screen.findByLabelText('Choose open password')
    const confirmInput = screen.getByLabelText('Confirm open password')

    // Clean defaults -> not dirty
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()

    // Restricting a permission marks dirty; re-checking clears it
    fireEvent.click(screen.getByRole('button', { name: 'Advanced permissions' }))
    const printCheckbox = screen.getByLabelText('Allow printing')
    fireEvent.click(printCheckbox)
    expect(useAppStore.getState().dirtyWorkspace).toMatchObject({
      route: '/protect',
      toolTitle: 'Protect PDF',
      reason: 'edits',
      fileName: 'contract.pdf',
    })
    fireEvent.click(printCheckbox)
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()

    // Typing into confirm open password alone also marks dirty; clearing resets it
    fireEvent.change(confirmInput, { target: { value: 'open-val-0' } })
    expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/protect')
    fireEvent.change(confirmInput, { target: { value: '' } })
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()

    // Typing a password marks dirty and guards Remove file
    fireEvent.change(openInput, { target: { value: 'open-val-1' } })
    expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/protect')

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    expect(screen.getByText('Discard unsaved edits?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/protect')

    fireEvent.click(screen.getByRole('button', { name: 'Remove file' }))
    fireEvent.click(screen.getByRole('button', { name: 'Discard and remove' }))
    expect(await screen.findByRole('button', { name: /drop/i })).toBeInTheDocument()
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()

    // Re-load, set matching open password, and complete job -> dirty state clears
    uploadFiles(['contract.pdf'])
    fireEvent.change(await screen.findByLabelText('Choose open password'), {
      target: { value: 'open-val-2' },
    })
    fireEvent.change(screen.getByLabelText('Confirm open password'), {
      target: { value: 'open-val-2' },
    })
    expect(useAppStore.getState().dirtyWorkspace?.route).toBe('/protect')

    fireEvent.click(screen.getByRole('button', { name: /Encrypt PDF/ }))
    expect(await screen.findByText('PDF Encrypted!')).toBeInTheDocument()
    expect(useAppStore.getState().dirtyWorkspace).toBeNull()
  })
})
