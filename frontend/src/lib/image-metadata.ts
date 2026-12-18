export interface ImageGpsData {
  latitude: number | null
  longitude: number | null
  altitude: number | null
  latitude_display: string
  longitude_display: string
}

export interface ImageCameraData {
  make: string
  model: string
  lens: string
  focal_length: string
  aperture: string
  exposure_time: string
  iso: string
}

export interface ImageTimestampsData {
  date_time_original: string
  date_time_digitized: string
  date_time: string
}

export interface DetectedTag {
  tag: string
  value: string
  category: string
}

export interface ImageMetadataInspectData {
  format: string
  width: number
  height: number
  file_size: number
  has_metadata: boolean
  has_exif: boolean
  has_gps: boolean
  gps: ImageGpsData | null
  camera: ImageCameraData
  timestamps: ImageTimestampsData
  software: string
  artist: string
  copyright: string
  orientation: number | null
  has_xmp: boolean
  has_iptc: boolean
  png_text_keys: string[]
  has_comment: boolean
  has_icc_profile: boolean
  icc_profile_name: string
  tags: DetectedTag[]
}

const KNOWN_TAG_LABELS: Readonly<Record<string, string>> = {
  GPSLatitude: 'GPS latitude',
  GPSLongitude: 'GPS longitude',
  GPSAltitude: 'GPS altitude',
  Make: 'Camera make',
  Model: 'Camera model',
  LensModel: 'Lens model',
  LensMake: 'Lens make',
  FocalLength: 'Focal length',
  FocalLengthIn35mmFilm: 'Focal length (35mm equivalent)',
  FNumber: 'Aperture',
  ExposureTime: 'Shutter speed',
  ISOSpeedRatings: 'ISO sensitivity',
  PhotographicSensitivity: 'ISO sensitivity',
  DateTimeOriginal: 'Date taken',
  DateTimeDigitized: 'Date digitized',
  DateTime: 'Date modified',
  Software: 'Software',
  Artist: 'Author / Artist',
  Copyright: 'Copyright',
  Orientation: 'Orientation',
  XMP: 'Embedded XMP metadata',
  IPTC: 'Embedded IPTC metadata',
  Comment: 'Image comment',
  ExposureBiasValue: 'Exposure bias',
  ExposureProgram: 'Exposure program',
  ExposureMode: 'Exposure mode',
  MeteringMode: 'Metering mode',
  WhiteBalance: 'White balance',
  Flash: 'Flash',
  ColorSpace: 'Color space',
  ExifImageWidth: 'Image width',
  ExifImageHeight: 'Image height',
  ResolutionUnit: 'Resolution unit',
  XResolution: 'Horizontal resolution',
  YResolution: 'Vertical resolution',
  HostComputer: 'Device / Host',
  SubsecTimeOriginal: 'Sub-second time taken',
  OffsetTimeOriginal: 'Time zone offset',
  ImageDescription: 'Image description',
  CameraOwnerName: 'Camera owner',
  BodySerialNumber: 'Camera serial number',
  LensSerialNumber: 'Lens serial number',
}

const KNOWN_PNG_KEYS: Readonly<Record<string, string>> = {
  'xml:com.adobe.xmp': 'XMP metadata',
  'creation time': 'Creation time',
  software: 'Software',
  author: 'Author',
  title: 'Title',
  description: 'Description',
  copyright: 'Copyright',
  comment: 'Comment',
  source: 'Source',
  disclaimer: 'Disclaimer',
  warning: 'Warning',
}

const PRESERVED_ACRONYMS = new Set([
  'GPS',
  'ISO',
  'EXIF',
  'XMP',
  'IPTC',
  'ICC',
  'PNG',
  'RGB',
  'SRGB',
  'DPI',
  'URL',
  'URI',
  'UUID',
  'ID',
  'XML',
])

function humanizeUnknownKey(raw: string): string {
  const spaced = raw
    .trim()
    .replace(/[_:/-]+/g, ' ')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()

  if (!spaced) return raw

  const words = spaced.split(' ').map((word, index) => {
    const upper = word.toUpperCase()
    if (PRESERVED_ACRONYMS.has(upper)) {
      return upper === 'SRGB' ? 'sRGB' : upper
    }
    const lower = word.toLowerCase()
    if (index === 0) {
      return lower.charAt(0).toUpperCase() + lower.slice(1)
    }
    return lower
  })

  return words.join(' ')
}

export function formatImageMetadataTagLabel(rawKey: string): string {
  const trimmed = rawKey.trim()
  if (!trimmed) return rawKey

  if (Object.prototype.hasOwnProperty.call(KNOWN_TAG_LABELS, trimmed)) {
    return KNOWN_TAG_LABELS[trimmed]
  }

  if (trimmed.startsWith('PNG:')) {
    const inner = trimmed.slice(4).trim()
    if (!inner) return 'PNG text'
    const knownPng = KNOWN_PNG_KEYS[inner.toLowerCase()]
    if (knownPng) {
      return `PNG text: ${knownPng}`
    }
    return `PNG text: ${humanizeUnknownKey(inner)}`
  }

  return humanizeUnknownKey(trimmed)
}

export function formatGpsSummary(gps: ImageGpsData | null, hasGps: boolean): string {
  if (!hasGps) return 'None detected'
  if (gps && gps.latitude !== null && gps.longitude !== null) {
    const latHem = gps.latitude >= 0 ? 'N' : 'S'
    const lonHem = gps.longitude >= 0 ? 'E' : 'W'
    return `${Math.abs(gps.latitude).toFixed(4)}° ${latHem}, ${Math.abs(gps.longitude).toFixed(4)}° ${lonHem} (will be removed)`
  }
  return 'Present (will be removed)'
}

export function formatCameraSummary(camera: ImageCameraData): string {
  const deviceParts: string[] = []
  if (camera.make) deviceParts.push(camera.make)
  if (camera.model) {
    // Avoid duplicating make when model already starts with it (e.g. "Apple iPhone 15 Pro").
    const lowerMake = camera.make.toLowerCase()
    if (!lowerMake || !camera.model.toLowerCase().startsWith(lowerMake)) {
      deviceParts.push(camera.model)
    } else {
      deviceParts[0] = camera.model
    }
  }
  const device = deviceParts.join(' ')
  const opticsParts = [camera.focal_length, camera.aperture].filter(Boolean)
  const optics = opticsParts.length > 0 ? opticsParts.join(' ') : camera.lens
  const combined = [device, optics].filter(Boolean).join(' · ')
  return combined || 'None detected'
}

export function formatHiddenSummary(data: ImageMetadataInspectData): {
  text: string
  warn: boolean
} {
  const present: string[] = []
  if (data.has_xmp) present.push('XMP')
  if (data.has_iptc) present.push('IPTC')
  if (data.png_text_keys.length > 0) {
    present.push(
      data.png_text_keys.length === 1
        ? '1 PNG text chunk'
        : `${data.png_text_keys.length} PNG text chunks`,
    )
  }
  if (data.has_comment) present.push('Comment')

  if (present.length === 0) {
    return { text: 'None detected', warn: false }
  }
  const joined =
    present.length === 1
      ? present[0]
      : `${present.slice(0, -1).join(', ')} & ${present[present.length - 1]}`
  return { text: `${joined} (will be removed)`, warn: true }
}

export function formatColorProfileSummary(
  data: ImageMetadataInspectData,
  preserveIcc: boolean,
): string {
  if (!data.has_icc_profile) return 'Not present'
  const label = data.icc_profile_name || 'Embedded color profile'
  return `${label} (${preserveIcc ? 'kept' : 'will be removed'})`
}

export function formatScrubDoneBody(
  inspectData: ImageMetadataInspectData | null,
  preserveIcc: boolean,
): string {
  if (!inspectData) {
    const profileSentence = preserveIcc
      ? 'Color profile was kept if present.'
      : 'Any embedded color profile was removed.'
    return `Hidden photo metadata was removed while keeping visual orientation. ${profileSentence}`
  }

  const tagCount = inspectData.tags.length
  let tagSentence: string
  if (tagCount === 0) {
    tagSentence = inspectData.has_gps
      ? '0 metadata tags were detected, and GPS location data was removed while keeping visual orientation.'
      : '0 metadata tags were detected (no GPS location was present). A verified metadata-free copy was saved while keeping visual orientation.'
  } else {
    const tagPhrase = tagCount === 1 ? '1 metadata tag' : `${tagCount} metadata tags`
    const gpsPhrase = inspectData.has_gps
      ? 'including GPS location'
      : 'no GPS location was present'
    tagSentence = `Removed ${tagPhrase} (${gpsPhrase}) while keeping visual orientation.`
  }

  let profileSentence: string
  if (!inspectData.has_icc_profile) {
    profileSentence = 'No color profile was embedded in this image.'
  } else {
    const profileLabel = inspectData.icc_profile_name
      ? `${inspectData.icc_profile_name} color profile`
      : 'Embedded color profile'
    profileSentence = `${profileLabel} was ${preserveIcc ? 'kept' : 'removed'}.`
  }

  return `${tagSentence} ${profileSentence}`
}
