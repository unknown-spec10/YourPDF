import { fireEvent, render, screen, waitFor } from '@testing-library/react'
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
    { tag: 'Make', value: 'Apple', category: 'camera' },
    { tag: 'Model', value: 'iPhone 15 Pro', category: 'camera' },
    { tag: 'DateTimeOriginal', value: '2024:09:14 18:42:11', category: 'timestamps' },
    { tag: 'Software', value: '17.6.1', category: 'software' },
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

  it('inspects an uploaded image, displays audit summary and detected tags, and scrubs with ICC toggle', async () => {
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
    expect(screen.getByText('XMP & IPTC present (will be removed)')).toBeInTheDocument()
    expect(screen.getByText('Display P3 ICC (preserved)')).toBeInTheDocument()
    expect(screen.getByText('GPSLatitude')).toBeInTheDocument()
    expect(screen.getByText('DateTimeOriginal')).toBeInTheDocument()

    // Toggling off Keep color profile (ICC) updates the audit preview and sends preserve_icc_profile=false
    const iccCheckbox = screen.getByRole('checkbox', { name: /Keep color profile \(ICC\)/i })
    expect(iccCheckbox).toBeChecked()
    fireEvent.click(iccCheckbox)
    expect(iccCheckbox).not.toBeChecked()
    expect(screen.getByText('Display P3 ICC (will be removed)')).toBeInTheDocument()

    const scrubBtn = screen.getByRole('button', { name: 'Scrub metadata' })
    fireEvent.click(scrubBtn)

    await waitFor(() => {
      expect(screen.getByText('Metadata scrubbed')).toBeInTheDocument()
    })

    const scrubCall = mocks.submitJob.mock.calls.find(
      ([url]) => url === '/api/v1/image/metadata/scrub',
    )
    expect(scrubCall).toBeTruthy()
    const formData = scrubCall![1] as FormData
    expect(formData.get('preserve_icc_profile')).toBe('false')
  })

  it('surfaces Image Metadata when searching exif or gps in the tool catalog', () => {
    const exifMatches = searchTools('exif')
    const gpsMatches = searchTools('gps')

    expect(exifMatches.some((t) => t.href === '/image-metadata' && t.suite === 'image')).toBe(true)
    expect(gpsMatches.some((t) => t.href === '/image-metadata' && t.suite === 'image')).toBe(true)
  })
})
