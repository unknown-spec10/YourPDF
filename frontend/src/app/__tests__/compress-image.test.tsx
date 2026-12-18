import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
  takeFile: vi.fn(),
  stashFile: vi.fn(),
  clearHandoff: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/compress-image',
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

import CompressImagePage from '../compress-image/page'

function dropFiles(files: File[]) {
  const dropzone = screen.getByRole('button', { name: /drop/i })
  fireEvent.drop(dropzone, { dataTransfer: { files, types: ['Files'] } })
}

function makeResponse(
  byteLength: number,
  extraHeaders: Record<string, string> = {},
) {
  const headerMap: Record<string, string> = {
    'content-type': 'image/jpeg',
    'content-disposition': 'attachment; filename="compressed_photo.jpg"',
    ...extraHeaders,
  }
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => headerMap[name.toLowerCase()] ?? null,
    },
    json: async () => ({}),
    blob: async () => new Blob([new Uint8Array(byteLength)], { type: 'image/jpeg' }),
  }
}

describe('CompressImagePage completion feedback and MetadataStripBadge', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.takeFile.mockResolvedValue(null)
    URL.createObjectURL = vi.fn(() => 'blob:compress-image-preview')
    URL.revokeObjectURL = vi.fn()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('renders truthful copy and Metadata stripped badge for IMAGE_METADATA_STRIPPED_ONLY', async () => {
    mocks.submitJob.mockResolvedValue(
      makeResponse(1800, {
        'x-job-code': 'IMAGE_METADATA_STRIPPED_ONLY',
        'x-job-notice':
          'This image was already optimized, so it was re-encoded only to strip metadata.',
        'x-metadata-stripped': 'true',
      }),
    )

    render(<CompressImagePage />)
    dropFiles([new File([new Uint8Array(1200)], 'photo.jpg', { type: 'image/jpeg' })])

    fireEvent.click(await screen.findByRole('button', { name: 'Compress image' }))
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Metadata Stripped' })).toBeInTheDocument(),
    )

    expect(
      screen.getAllByText(
        /This image was already optimized, so it was re-encoded only to strip metadata\./i,
      ).length,
    ).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText(/was not compressed further/i)).toBeNull()
    expect(screen.getByText('Metadata stripped')).toBeInTheDocument()
  })

  it('renders Already Optimized and Metadata preserved badge for IMAGE_ALREADY_OPTIMIZED passthrough', async () => {
    mocks.submitJob.mockResolvedValue(
      makeResponse(1200, {
        'x-job-code': 'IMAGE_ALREADY_OPTIMIZED',
        'x-job-notice':
          'This image is already optimized at this level, so it was not compressed further.',
        'x-metadata-stripped': 'false',
      }),
    )

    render(<CompressImagePage />)
    dropFiles([new File([new Uint8Array(1200)], 'photo.jpg', { type: 'image/jpeg' })])

    fireEvent.click(await screen.findByRole('button', { name: 'Compress image' }))
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Already Optimized' })).toBeInTheDocument(),
    )

    expect(
      screen.getByText(/Compression would have made this image larger, so it was not compressed further\./i),
    ).toBeInTheDocument()
    expect(screen.getByText('Metadata preserved')).toBeInTheDocument()
  })

  it('renders truthful copy and Metadata stripped badge for TARGET_MET_METADATA_STRIPPED', async () => {
    mocks.submitJob.mockResolvedValue(
      makeResponse(1500, {
        'x-job-code': 'TARGET_MET_METADATA_STRIPPED',
        'x-job-notice':
          'This image was already at or below the target size, so it was re-encoded only to strip metadata.',
        'x-metadata-stripped': 'true',
      }),
    )

    render(<CompressImagePage />)
    dropFiles([new File([new Uint8Array(1200)], 'photo.jpg', { type: 'image/jpeg' })])

    fireEvent.click(await screen.findByRole('button', { name: 'Target size' }))
    fireEvent.click(screen.getByRole('button', { name: 'Compress to target' }))
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Metadata Stripped' })).toBeInTheDocument(),
    )

    expect(
      screen.getByText(
        /This image was already at or below 100 KB, so it was re-encoded only to strip metadata\./i,
      ),
    ).toBeInTheDocument()
    expect(screen.getByText('Metadata stripped')).toBeInTheDocument()
  })

  it('renders Already Under Target and Metadata preserved badge for TARGET_ALREADY_MET passthrough', async () => {
    mocks.submitJob.mockResolvedValue(
      makeResponse(1200, {
        'x-job-code': 'TARGET_ALREADY_MET',
        'x-job-notice':
          'The file is already at or below the target size, so it was not compressed further.',
        'x-metadata-stripped': 'false',
      }),
    )

    render(<CompressImagePage />)
    dropFiles([new File([new Uint8Array(1200)], 'photo.jpg', { type: 'image/jpeg' })])

    fireEvent.click(await screen.findByRole('button', { name: 'Target size' }))
    fireEvent.click(screen.getByRole('button', { name: 'Compress to target' }))
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Already Under Target' })).toBeInTheDocument(),
    )

    expect(
      screen.getByText(/This image is already at or below 100 KB, so it was not compressed further\./i),
    ).toBeInTheDocument()
    expect(screen.getByText('Metadata preserved')).toBeInTheDocument()
  })

  it('renders Compression complete and Metadata stripped badge on standard compression', async () => {
    mocks.submitJob.mockResolvedValue(
      makeResponse(600, {
        'x-metadata-stripped': 'true',
      }),
    )

    render(<CompressImagePage />)
    dropFiles([new File([new Uint8Array(1200)], 'photo.jpg', { type: 'image/jpeg' })])

    fireEvent.click(await screen.findByRole('button', { name: 'Compress image' }))
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Compression complete' })).toBeInTheDocument(),
    )

    expect(screen.getByText('Metadata stripped')).toBeInTheDocument()
  })
})
