import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ submitJob: vi.fn() }))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => '/unlock',
}))

vi.mock('@/components/PdfPreviewModal', () => ({ default: () => <div /> }))

import UnlockPage from '../unlock/page'

describe('unlock page', () => {
  beforeEach(() => {
    mocks.submitJob.mockReset()
    mocks.submitJob.mockResolvedValue({
      ok: true,
      status: 200,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-type'
            ? 'application/pdf'
            : name.toLowerCase() === 'content-disposition'
              ? 'attachment; filename="unlocked_doc.pdf"'
              : null,
      },
      blob: async () => new Blob(['%PDF'], { type: 'application/pdf' }),
      json: async () => ({}),
    })
  })

  function upload() {
    const file = new File(['%PDF-1.4'], 'restricted.pdf', { type: 'application/pdf' })
    const dropzone = document.querySelector('[role="presentation"]') as HTMLElement
    fireEvent.drop(dropzone, { dataTransfer: { files: [file], types: ['Files'] } })
  }

  it('submits restriction-only PDFs even when no password is typed', async () => {
    render(<UnlockPage />)
    upload()

    const button = await screen.findByRole('button', { name: /Unlock PDF/ })
    await waitFor(() => expect(button).not.toBeDisabled())
    fireEvent.click(button)

    await waitFor(() => expect(mocks.submitJob).toHaveBeenCalled())
    const [endpoint, form] = mocks.submitJob.mock.calls[0]
    expect(endpoint).toBe('/api/v1/unlock')
    // An empty password is dropped by multipart, which is what the backend now expects
    // for an owner-only file - the page must not block the submit locally.
    expect(form.get('file')).toBeInstanceOf(File)
    expect(form.get('password')).toBe('')
  })
})
