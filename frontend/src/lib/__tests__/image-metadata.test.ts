import { describe, expect, it } from 'vitest'

import {
  formatColorProfileSummary,
  formatHiddenSummary,
  formatImageMetadataTagLabel,
  formatScrubDoneBody,
  type ImageMetadataInspectData,
} from '@/lib/image-metadata'

function makeInspectData(
  overrides: Partial<ImageMetadataInspectData> = {},
): ImageMetadataInspectData {
  return {
    format: 'HEIC',
    width: 4032,
    height: 3024,
    file_size: 3500000,
    has_metadata: true,
    has_exif: true,
    has_gps: true,
    gps: {
      latitude: 37.7749,
      longitude: -122.4194,
      altitude: 15,
      latitude_display: '37° 46\' 29.6" N',
      longitude_display: '122° 25\' 9.8" W',
    },
    camera: {
      make: 'Apple',
      model: 'iPhone 15 Pro',
      lens: '',
      focal_length: '24mm',
      aperture: 'f/1.8',
      exposure_time: '1/120 s',
      iso: '64',
    },
    timestamps: {
      date_time_original: '2026:10:14 16:42:11',
      date_time_digitized: '',
      date_time: '',
    },
    software: 'iOS 18',
    artist: '',
    copyright: '',
    orientation: 1,
    has_xmp: false,
    has_iptc: false,
    png_text_keys: [],
    has_comment: false,
    has_icc_profile: true,
    icc_profile_name: 'Display P3',
    tags: [
      { tag: 'GPSLatitude', value: '37° 46\' 29.6" N', category: 'gps' },
      { tag: 'GPSLongitude', value: '122° 25\' 9.8" W', category: 'gps' },
      { tag: 'FNumber', value: 'f/1.8', category: 'camera' },
      { tag: 'ISOSpeedRatings', value: '64', category: 'camera' },
      { tag: 'DateTimeOriginal', value: '2026:10:14 16:42:11', category: 'timestamps' },
      { tag: 'Model', value: 'iPhone 15 Pro', category: 'camera' },
    ],
    ...overrides,
  }
}

describe('formatImageMetadataTagLabel', () => {
  it('maps common raw EXIF and Pillow keys to plain-language labels', () => {
    expect(formatImageMetadataTagLabel('GPSLatitude')).toBe('GPS latitude')
    expect(formatImageMetadataTagLabel('GPSLongitude')).toBe('GPS longitude')
    expect(formatImageMetadataTagLabel('GPSAltitude')).toBe('GPS altitude')
    expect(formatImageMetadataTagLabel('FNumber')).toBe('Aperture')
    expect(formatImageMetadataTagLabel('ISOSpeedRatings')).toBe('ISO sensitivity')
    expect(formatImageMetadataTagLabel('PhotographicSensitivity')).toBe('ISO sensitivity')
    expect(formatImageMetadataTagLabel('DateTimeOriginal')).toBe('Date taken')
    expect(formatImageMetadataTagLabel('DateTimeDigitized')).toBe('Date digitized')
    expect(formatImageMetadataTagLabel('DateTime')).toBe('Date modified')
    expect(formatImageMetadataTagLabel('Make')).toBe('Camera make')
    expect(formatImageMetadataTagLabel('Model')).toBe('Camera model')
    expect(formatImageMetadataTagLabel('ExposureTime')).toBe('Shutter speed')
    expect(formatImageMetadataTagLabel('XMP')).toBe('Embedded XMP metadata')
    expect(formatImageMetadataTagLabel('IPTC')).toBe('Embedded IPTC metadata')
    expect(formatImageMetadataTagLabel('Comment')).toBe('Image comment')
  })

  it('formats PNG:* keys cleanly', () => {
    expect(formatImageMetadataTagLabel('PNG:Software')).toBe('PNG text: Software')
    expect(formatImageMetadataTagLabel('PNG:Creation Time')).toBe('PNG text: Creation time')
    expect(formatImageMetadataTagLabel('PNG:XML:com.adobe.xmp')).toBe('PNG text: XMP metadata')
    expect(formatImageMetadataTagLabel('PNG:custom_author_note')).toBe(
      'PNG text: Custom author note',
    )
    expect(formatImageMetadataTagLabel('PNG:')).toBe('PNG text')
  })

  it('falls back cleanly for unknown keys while preserving acronyms', () => {
    expect(formatImageMetadataTagLabel('CustomCameraTag')).toBe('Custom camera tag')
    expect(formatImageMetadataTagLabel('my_custom_field')).toBe('My custom field')
    expect(formatImageMetadataTagLabel('GPSImgDirection')).toBe('GPS img direction')
    expect(formatImageMetadataTagLabel('PNG:constructor')).toBe('PNG text: Constructor')
    expect(formatImageMetadataTagLabel('PNG:__proto__')).toBe('PNG text: Proto')
    expect(formatImageMetadataTagLabel('PNG:toString')).toBe('PNG text: To string')
  })
})

describe('formatHiddenSummary and formatColorProfileSummary', () => {
  it('formats hidden data summary without redundant phrasing', () => {
    expect(formatHiddenSummary(makeInspectData({ has_xmp: true, has_comment: true }))).toEqual({
      text: 'XMP & Comment (will be removed)',
      warn: true,
    })
    expect(
      formatHiddenSummary(makeInspectData({ png_text_keys: ['Software', 'Author'] })),
    ).toEqual({
      text: '2 PNG text chunks (will be removed)',
      warn: true,
    })
    expect(formatHiddenSummary(makeInspectData())).toEqual({
      text: 'None detected',
      warn: false,
    })
  })

  it('formats color profile summary with kept / will be removed / not present states', () => {
    expect(formatColorProfileSummary(makeInspectData(), true)).toBe('Display P3 (kept)')
    expect(formatColorProfileSummary(makeInspectData(), false)).toBe(
      'Display P3 (will be removed)',
    )
    expect(formatColorProfileSummary(makeInspectData({ has_icc_profile: false }), true)).toBe(
      'Not present',
    )
  })
})

describe('formatScrubDoneBody', () => {
  it('reports detected metadata removal, GPS removal, and kept ICC profile', () => {
    expect(formatScrubDoneBody(makeInspectData(), true)).toBe(
      'Removed the detected metadata, including GPS location, while keeping visual orientation. Display P3 color profile was kept.',
    )
  })

  it('reports removed ICC profile when preserveIcc is false', () => {
    expect(formatScrubDoneBody(makeInspectData(), false)).toBe(
      'Removed the detected metadata, including GPS location, while keeping visual orientation. Display P3 color profile was removed.',
    )
  })

  it('handles detected metadata without GPS and without ICC profile', () => {
    const data = makeInspectData({
      has_gps: false,
      gps: null,
      has_icc_profile: false,
      icc_profile_name: '',
      tags: [{ tag: 'Software', value: 'Photoshop', category: 'software' }],
    })
    expect(formatScrubDoneBody(data, true)).toBe(
      'Removed the detected metadata (no GPS location was present) while keeping visual orientation. No color profile was embedded in this image.',
    )
  })

  it('handles zero detected tags accurately', () => {
    const data = makeInspectData({
      has_metadata: false,
      has_exif: false,
      has_gps: false,
      gps: null,
      has_icc_profile: true,
      icc_profile_name: 'sRGB',
      tags: [],
    })
    expect(formatScrubDoneBody(data, true)).toBe(
      'No metadata tags were detected (no GPS location was present). A metadata-free copy was saved while keeping visual orientation. sRGB color profile was kept.',
    )
  })
})
