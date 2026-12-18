import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  pdfPageCount: vi.fn(),
  push: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('@/components/pdf/usePdfDocument', () => ({
  usePdfDocument: (file: File | null) => {
    if (!file) {
      return { doc: null, pageCount: 0, error: null, isEncrypted: false, loading: false }
    }
    return {
      doc: null,
      pageCount: 0,
      error: 'Invalid PDF structure.',
      isEncrypted: false,
      loading: false,
    }
  },
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/sign',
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
  return {
    ...actual,
    submitJob: mocks.submitJob,
    pdfPageCount: mocks.pdfPageCount,
  }
})

import SignPage from '../sign/page'

function pdfResponse() {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-type') return 'application/pdf'
        if (lower === 'content-disposition') return 'attachment; filename="signed_contract.pdf"'
        return null
      },
    },
    json: async () => ({}),
    blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
  }
}

function signedVerifyPayload() {
  return {
    signed: true,
    signature_count: 1,
    all_valid: true,
    summary: '1 signature valid',
    signatures: [
      {
        field_name: 'Signature_1',
        signer_name: 'Alex Rivera',
        signer_email: 'alex@example.com',
        issuer: 'YourPDF Test CA',
        serial_number: '1234ABCD',
        signing_time: '2026-12-17T23:15:00Z',
        timestamp_time: null,
        has_timestamp: false,
        reason: 'Approved for execution',
        location: 'San Francisco, CA',
        contact_info: 'alex@example.com',
        valid_from: '2026-01-01T00:00:00Z',
        valid_to: '2028-01-01T00:00:00Z',
        certificate_expired: false,
        integrity_intact: true,
        covers_whole_document: true,
        modified_after_signing: false,
        status: 'valid' as const,
        summary: 'Signature is cryptographically intact and the document is unchanged.',
      },
    ],
  }
}

function dropPdf() {
  const file = new File(['%PDF-1.4'], 'contract-2026.pdf', { type: 'application/pdf' })
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
  return file
}

describe('Sign PDF Digital Certificate & Verify Signatures modes', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    mocks.takeFile.mockResolvedValue(null)
    mocks.pdfPageCount.mockResolvedValue(4)
    mocks.submitJob.mockResolvedValue(pdfResponse())
    URL.createObjectURL = vi.fn(() => 'blob:page-preview')
    URL.revokeObjectURL = vi.fn()
    global.fetch = vi.fn().mockImplementation((input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('/signatures/verify')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => signedVerifyPayload(),
        })
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        blob: async () => new Blob(['png'], { type: 'image/png' }),
      })
    }) as unknown as typeof fetch
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('auto-detects existing signatures, shows badge and Visual Stamp warning, and jumps to Verify Signatures', async () => {
    render(<SignPage />)
    dropPdf()

    const badge = await screen.findByTestId('signature-status-badge')
    expect(badge).toHaveTextContent('1 signature valid')

    // Visual Stamp warning is displayed when the loaded PDF already has a signature
    expect(screen.getByTestId('visual-signed-warning')).toBeInTheDocument()

    // Clicking the badge jumps straight to Verify Signatures mode
    fireEvent.click(badge)
    const verifyPanel = await screen.findByTestId('verify-signatures-panel')
    expect(verifyPanel).toHaveTextContent('Alex Rivera')
    expect(verifyPanel).toHaveTextContent('Issued by YourPDF Test CA')
    expect(verifyPanel).toHaveTextContent('Document unchanged')
    expect(verifyPanel).toHaveTextContent('Approved for execution')
  })

  it('switches to Digital Certificate mode, uploads a .p12 bundle, and submits to /api/v1/sign/certificate', async () => {
    render(<SignPage />)
    dropPdf()

    const certTabs = await screen.findAllByRole('tab', { name: 'Digital Certificate' })
    fireEvent.click(certTabs[0])

    expect(await screen.findByTestId('certificate-sign-panel')).toBeInTheDocument()
    // Visible box is rendered on preview by default
    expect(await screen.findByTestId('cert-visible-box')).toBeInTheDocument()

    // Upload a .p12 certificate
    const certInput = screen.getByLabelText('Upload PKCS#12 certificate')
    const p12File = new File(['pkcs12-bytes'], 'alex-rivera-signing.p12', {
      type: 'application/x-pkcs12',
    })
    fireEvent.change(certInput, { target: { files: [p12File] } })

    expect(await screen.findByText('alex-rivera-signing.p12')).toBeInTheDocument()

    // Enter passphrase and metadata
    fireEvent.change(screen.getByPlaceholderText('Enter certificate passphrase'), {
      target: { value: 'test-passphrase' },
    })
    fireEvent.change(screen.getByLabelText('Reason'), {
      target: { value: 'Approved for execution' },
    })
    fireEvent.change(screen.getByLabelText('Location'), {
      target: { value: 'San Francisco, CA' },
    })
    fireEvent.change(screen.getByLabelText('Contact info'), {
      target: { value: 'alex@example.com' },
    })

    // Submit
    fireEvent.click(screen.getByRole('button', { name: 'Sign PDF with Certificate' }))

    await waitFor(() => {
      expect(mocks.submitJob).toHaveBeenCalledTimes(1)
    })
    const [endpoint, formData] = mocks.submitJob.mock.calls[0] as [string, FormData]
    expect(endpoint).toBe('/api/v1/sign/certificate')
    expect(formData.get('passphrase')).toBe('test-passphrase')
    expect(formData.get('visible')).toBe('true')
    expect(formData.get('reason')).toBe('Approved for execution')
    expect(formData.get('location')).toBe('San Francisco, CA')
    expect(formData.get('contact_info')).toBe('alex@example.com')
    expect((formData.get('certificate') as File)?.name).toBe('alex-rivera-signing.p12')
  })

  it('toggles between Visible on page and Invisible signature appearance', async () => {
    render(<SignPage />)
    dropPdf()

    const certTabs = await screen.findAllByRole('tab', { name: 'Digital Certificate' })
    fireEvent.click(certTabs[0])

    expect(await screen.findByTestId('cert-visible-box')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Invisible' }))
    expect(screen.queryByTestId('cert-visible-box')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Visible on page' }))
    expect(screen.getByTestId('cert-visible-box')).toBeInTheDocument()
  })
})
