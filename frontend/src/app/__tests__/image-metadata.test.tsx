import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  submitJob: vi.fn(),
  push: vi.fn(),
}))

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, submitJob: mocks.submitJob }
})

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/image-metadata',
}))

import ImageMetadataPage, { type ImageMetadataInspectData } from '../image-metadata/page'
import { searchTools } from '@/lib/tools'

const MOCK_INSPECT_PAYLOAD: ImageMetadataInspectData = {
  format: 'HEIC',
  width: 4032,
  height: 3024,
  file_size: 3984588,
  has_metadata: true,
  has_exif: true,
  has_gps: true,
  gps: {
    latitude: 37.7749,
    longitude: -122.4194,
    altitude: 15,
    latitude_display: '37° 46\' 29.64" N',
    longitude_display: '122° 25\' 9.84" W',
  },
  camera: {
    make: 'Apple',
    model: 'iPhone 15 Pro',
    lens: 'iPhone 15 Pro back triple camera 6.765mm f/1.78',
    focal_length: '24mm',
    aperture: 'f/1.78',
    exposure_time: '1/120 s',
    iso: '100',
  },
  timestamps: {
    date_time_original: '2024:09:14 18:42:11',
    date_time_digitized: '2024:09:14 18:42:11',
    date_time: '2024:09:14 18:42:11',
  },
  software: '17.6.1',
  artist: '',
  copyright: '',
  orientation: 1,
  has_xmp: true,
  has_iptc: true,
  png_text_keys: [],
  has_comment: false,
  has_icc_profile: true,
  icc_profile_name: 'Display P3',
  tags: [
    { tag: 'GPSLatitude', value: '37° 46\' 29.64" N', category: 'gps' },
    { tag: 'GPSLongitude', value: '122° 25\' 9.84" W', category: 'gps' },
    { tag: 'FNumber', value: 'f/1.78', category: 'camera' },
    { tag: 'ISOSpeedRatings', value: '100', category: 'camera' },
    { tag: 'DateTimeOriginal', value: '2024:09:14 18:42:11', category: 'timestamps' },
    { tag: 'PNG:Software', value: 'Preview', category: 'hidden' },
  ],
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? 'application/json' : null,
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

function blobResponse(filename = 'scrubbed_IMG_4821.heic') {
  const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/heic' })
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) => {
        const lower = name.toLowerCase()
        if (lower === 'content-disposition') return `attachment; filename="${filename}"`
        if (lower === 'x-metadata-stripped') return 'true'
        return null
      },
    },
    blob: async () => blob,
  }
}

describe('ImageMetadataPage', () => {
  beforeEach(() => {
    mocks.submitJob.mockReset()
    mocks.push.mockReset()
  })

  it('inspects an uploaded image, displays plain-language audit summary, mobile cards, desktop table, and dynamic done copy', async () => {
    mocks.submitJob.mockImplementation(async (endpoint: string) => {
      if (endpoint === '/api/v1/image/metadata/inspect') {
        return jsonResponse(MOCK_INSPECT_PAYLOAD)
      }
      if (endpoint === '/api/v1/image/metadata/scrub') {
        return blobResponse()
      }
      throw new Error(`Unexpected endpoint: ${endpoint}`)
    })

    const { container } = render(<ImageMetadataPage />)
    expect(screen.getByText(/JPG, PNG, WEBP, HEIC, HEIF, or AVIF/i)).toBeInTheDocument()
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    expect(input).toBeTruthy()

    const photo = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], 'IMG_4821.heic', {
      type: 'image/heic',
    })
    fireEvent.change(input, { target: { files: [photo] } })

    await waitFor(() => {
      expect(screen.getByText('37.7749° N, 122.4194° W (will be removed)')).toBeInTheDocument()
    })

    expect(screen.getByText('Apple iPhone 15 Pro · 24mm f/1.78')).toBeInTheDocument()
    expect(screen.getByText('XMP & IPTC (will be removed)')).toBeInTheDocument()
    expect(screen.getByText('Display P3 (kept)')).toBeInTheDocument()
    expect(screen.getByText('Detected tags (6)')).toBeInTheDocument()

    // Mobile cards and desktop scrollable table both render plain-language tag labels
    const mobileCards = screen.getByTestId('detected-tags-mobile')
    expect(within(mobileCards).getByText('GPS latitude')).toBeInTheDocument()
    expect(within(mobileCards).getByText('Aperture')).toBeInTheDocument()
    expect(within(mobileCards).getByText('ISO sensitivity')).toBeInTheDocument()
    expect(within(mobileCards).getByText('Date taken')).toBeInTheDocument()
    expect(within(mobileCards).getByText('PNG text: Software')).toBeInTheDocument()

    const desktopTable = screen.getByTestId('detected-tags-table')
    expect(desktopTable.className).toContain('overflow-x-auto')
    expect(within(desktopTable).getByText('GPS latitude')).toBeInTheDocument()
    expect(within(desktopTable).getByText('Date taken')).toBeInTheDocument()

    // Toggling off Keep color profile (ICC) updates the audit preview and sends preserve_icc_profile=false
    const iccCheckbox = screen.getByRole('checkbox', { name: /Keep color profile \(ICC\)/i })
    expect(iccCheckbox).toBeChecked()
    fireEvent.click(iccCheckbox)
    expect(iccCheckbox).not.toBeChecked()
    expect(screen.getByText('Display P3 (will be removed)')).toBeInTheDocument()

    const scrubBtn = screen.getByRole('button', { name: 'Scrub metadata' })
    fireEvent.click(scrubBtn)

    await waitFor(() => {
      expect(screen.getByText('Metadata scrubbed')).toBeInTheDocument()
    })
    expect(
      screen.getByText(
        'Removed 6 metadata tags (including GPS location) while keeping visual orientation. Display P3 color profile was removed.',
      ),
    ).toBeInTheDocument()

    const scrubCall = mocks.submitJob.mock.calls.find(
      ([url]) => url === '/api/v1/image/metadata/scrub',
    )
    expect(scrubCall).toBeTruthy()
    const formData = scrubCall![1] as FormData
    expect(formData.get('preserve_icc_profile')).toBe('false')
  })

  it('routes inspection failures to ToolShell error state with Try again recovery and blocks scrubbing', async () => {
    let inspectAttempts = 0
    mocks.submitJob.mockImplementation(async (endpoint: string) => {
      if (endpoint === '/api/v1/image/metadata/inspect') {
        inspectAttempts += 1
        if (inspectAttempts === 1) {
          return jsonResponse(
            { detail: 'This image could not be read. It may be corrupt or truncated.' },
            400,
          )
        }
        return jsonResponse(MOCK_INSPECT_PAYLOAD)
      }
      throw new Error(`Unexpected endpoint: ${endpoint}`)
    })

    const { container } = render(<ImageMetadataPage />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    const photo = new File([new Uint8Array([0x00, 0x01])], 'corrupt.jpg', { type: 'image/jpeg' })
    fireEvent.change(input, { target: { files: [photo] } })

    await waitFor(() => {
      expect(screen.getByText('Could not inspect image')).toBeInTheDocument()
    })
    expect(
      screen.getByText('This image could not be read. It may be corrupt or truncated.'),
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Scrub metadata' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Try again/i }))

    await waitFor(() => {
      expect(screen.getByText('37.7749° N, 122.4194° W (will be removed)')).toBeInTheDocument()
    })
    expect(inspectAttempts).toBe(2)
    expect(screen.getByRole('button', { name: 'Scrub metadata' })).toBeEnabled()
  })

  it('aborts in-flight inspection on batch escalation and keeps BatchWorkspace submit enabled', async () => {
    let capturedSignal: AbortSignal | undefined
    mocks.submitJob.mockImplementation(
      async (endpoint: string, _formData: FormData, signal?: AbortSignal) => {
        if (endpoint === '/api/v1/image/metadata/inspect') {
          capturedSignal = signal
          return new Promise(() => {})
        }
        throw new Error(`Unexpected endpoint: ${endpoint}`)
      },
    )

    const { container } = render(<ImageMetadataPage />)
    const dropInput = container.querySelector('input[type="file"]') as HTMLInputElement
    const firstPhoto = new File([new Uint8Array([1, 2, 3])], 'first.jpg', { type: 'image/jpeg' })
    fireEvent.change(dropInput, { target: { files: [firstPhoto] } })

    await waitFor(() => {
      expect(screen.getByText(/Checking photo for location/i)).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: 'Scrub metadata' })).toBeDisabled()
    expect(capturedSignal?.aborted).toBe(false)

    // Escalate to batch mode via the "Add more files" input
    const addMoreBtn = screen.getByRole('button', { name: 'Add more files' })
    const addMoreInput = addMoreBtn.nextElementSibling as HTMLInputElement
    expect(addMoreInput?.tagName).toBe('INPUT')
    const secondPhoto = new File([new Uint8Array([4, 5, 6, 7])], 'second.jpg', {
      type: 'image/jpeg',
    })
    fireEvent.change(addMoreInput, { target: { files: [secondPhoto] } })

    await waitFor(() => {
      expect(capturedSignal?.aborted).toBe(true)
    })

    // BatchWorkspace submit button is enabled immediately
    const batchSubmitBtn = await screen.findByRole('button', { name: /Process 2 files/i })
    expect(batchSubmitBtn).toBeEnabled()
  })

  it('shows Scrubbing failed on scrub error and returns to audit workspace on Try again', async () => {
    mocks.submitJob.mockImplementation(async (endpoint: string) => {
      if (endpoint === '/api/v1/image/metadata/inspect') {
        return jsonResponse(MOCK_INSPECT_PAYLOAD)
      }
      if (endpoint === '/api/v1/image/metadata/scrub') {
        return jsonResponse({ detail: 'Server busy' }, 500)
      }
      throw new Error(`Unexpected endpoint: ${endpoint}`)
    })

    const { container } = render(<ImageMetadataPage />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    const photo = new File([new Uint8Array([1, 2, 3])], 'IMG_4821.heic', { type: 'image/heic' })
    fireEvent.change(input, { target: { files: [photo] } })

    await waitFor(() => {
      expect(screen.getByText('Detected tags (6)')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Scrub metadata' }))

    await waitFor(() => {
      expect(screen.getByText('Scrubbing failed')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: /Try again/i }))

    await waitFor(() => {
      expect(screen.getByText('Detected tags (6)')).toBeInTheDocument()
    })
  })

  it('reports zero-tag completion copy accurately when an image has no metadata', async () => {
    const cleanPayload: ImageMetadataInspectData = {
      ...MOCK_INSPECT_PAYLOAD,
      has_metadata: false,
      has_exif: false,
      has_gps: false,
      gps: null,
      has_xmp: false,
      has_iptc: false,
      has_comment: false,
      has_icc_profile: true,
      icc_profile_name: 'sRGB',
      tags: [],
    }
    mocks.submitJob.mockImplementation(async (endpoint: string) => {
      if (endpoint === '/api/v1/image/metadata/inspect') {
        return jsonResponse(cleanPayload)
      }
      if (endpoint === '/api/v1/image/metadata/scrub') {
        return blobResponse('scrubbed_clean.png')
      }
      throw new Error(`Unexpected endpoint: ${endpoint}`)
    })

    const { container } = render(<ImageMetadataPage />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    const photo = new File([new Uint8Array([1, 2, 3])], 'clean.png', { type: 'image/png' })
    fireEvent.change(input, { target: { files: [photo] } })

    await waitFor(() => {
      expect(screen.getByText(/No location, camera, or hidden metadata tags/i)).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Scrub metadata' }))

    await waitFor(() => {
      expect(screen.getByText('Metadata scrubbed')).toBeInTheDocument()
    })
    expect(
      screen.getByText(
        '0 metadata tags were detected (no GPS location was present). A verified metadata-free copy was saved while keeping visual orientation. sRGB color profile was kept.',
      ),
    ).toBeInTheDocument()
  })

  it('surfaces Image Metadata when searching exif or gps in the tool catalog', () => {
    const exifMatches = searchTools('exif')
    const gpsMatches = searchTools('gps')

    expect(exifMatches.some((t) => t.href === '/image-metadata' && t.suite === 'image')).toBe(true)
    expect(gpsMatches.some((t) => t.href === '/image-metadata' && t.suite === 'image')).toBe(true)
  })
})
