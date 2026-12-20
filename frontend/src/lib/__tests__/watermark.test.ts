import { describe, expect, it, vi } from 'vitest'
import {
  appendBaseWatermarkFormData,
  getWatermarkSubmitHint,
  IMAGE_WATERMARK_EXTENSIONS,
  imageFormatLabel,
  MAX_WATERMARK_IMAGE_BYTES,
  PDF_WATERMARK_COLOR_HEX,
  PDF_WATERMARK_COLOR_OPTIONS,
  PDF_WATERMARK_IMAGE_EXTENSIONS,
  POSITION_LABEL,
  POSITION_OPTIONS,
  previewFontSize,
  selectMobileWatermarkMode,
  validateWatermarkImage,
  WATERMARK_FONT_OPTIONS,
  WATERMARK_FONT_SIZE_MAX,
  WATERMARK_FONT_SIZE_MIN,
  WATERMARK_IMAGE_SCALE_MAX,
  WATERMARK_IMAGE_SCALE_MIN,
  WATERMARK_LAYER_OPTIONS,
  WATERMARK_REF_WIDTH,
  WATERMARK_ROTATION_MAX,
  WATERMARK_ROTATION_MIN,
  type BaseWatermarkArgs,
} from '@/lib/watermark'

describe('watermark helpers', () => {
  it('computes previewFontSize relative to WATERMARK_REF_WIDTH', () => {
    expect(WATERMARK_REF_WIDTH).toBe(612)
    expect(previewFontSize(61.2)).toBe('10.000cqw')
    expect(previewFontSize(48)).toBe('7.843cqw')
  })

  it('maps all 9 position options to labels', () => {
    expect(POSITION_OPTIONS).toHaveLength(9)
    expect(POSITION_LABEL['top-left']).toBe('Top Left')
    expect(POSITION_LABEL.center).toBe('Center')
    expect(POSITION_LABEL['bottom-right']).toBe('Bottom Right')
  })

  it('exports separate PDF and image watermark extension lists', () => {
    expect(PDF_WATERMARK_IMAGE_EXTENSIONS).toEqual(['.png', '.jpg', '.jpeg', '.webp'])
    expect(IMAGE_WATERMARK_EXTENSIONS).toEqual([
      '.png',
      '.jpg',
      '.jpeg',
      '.webp',
      '.heic',
      '.heif',
      '.avif',
    ])
  })

  it('exports shared PDF watermark colors, layers, fonts, and bounds', () => {
    expect(PDF_WATERMARK_COLOR_OPTIONS).toHaveLength(5)
    expect(PDF_WATERMARK_COLOR_HEX).toEqual({
      gray: '#808080',
      red: '#DC2626',
      green: '#16A34A',
      blue: '#2563EB',
      black: '#111111',
    })
    expect(WATERMARK_LAYER_OPTIONS).toEqual([
      { value: 'over', label: 'Over content' },
      { value: 'below', label: 'Below content' },
    ])
    expect(WATERMARK_FONT_OPTIONS).toHaveLength(12)
    expect(WATERMARK_IMAGE_SCALE_MIN).toBe(0.05)
    expect(WATERMARK_IMAGE_SCALE_MAX).toBe(1.0)
    expect(WATERMARK_ROTATION_MIN).toBe(0)
    expect(WATERMARK_ROTATION_MAX).toBe(359)
    expect(WATERMARK_FONT_SIZE_MIN).toBe(12)
    expect(WATERMARK_FONT_SIZE_MAX).toBe(200)
  })

  describe('imageFormatLabel', () => {
    it('returns JPEG for jpg and jpeg extensions (case-insensitive)', () => {
      expect(imageFormatLabel(new File(['a'], 'logo.jpg', { type: 'image/jpeg' }))).toBe('JPEG')
      expect(imageFormatLabel(new File(['a'], 'logo.JPEG', { type: 'image/jpeg' }))).toBe('JPEG')
    })

    it('returns WEBP for webp extension', () => {
      expect(imageFormatLabel(new File(['a'], 'mark.webp', { type: 'image/webp' }))).toBe('WEBP')
    })

    it('falls back to PNG for png and unknown extensions', () => {
      expect(imageFormatLabel(new File(['a'], 'mark.png', { type: 'image/png' }))).toBe('PNG')
      expect(imageFormatLabel(new File(['a'], 'noext', { type: 'image/png' }))).toBe('PNG')
    })
  })

  describe('validateWatermarkImage', () => {
    it('accepts valid PNG, JPG, and WEBP files up to 5 MB', () => {
      expect(validateWatermarkImage(new File(['x'], 'a.png', { type: 'image/png' }))).toBeNull()
      expect(validateWatermarkImage(new File(['x'], 'a.jpg', { type: 'image/jpeg' }))).toBeNull()
      expect(validateWatermarkImage(new File(['x'], 'a.webp', { type: 'image/webp' }))).toBeNull()
      // Accepts by extension even if browser omits MIME type
      expect(validateWatermarkImage(new File(['x'], 'brand.JPEG', { type: '' }))).toBeNull()
      // Exact 5 MB boundary is allowed
      const exactLimit = new File([new Uint8Array(MAX_WATERMARK_IMAGE_BYTES)], 'limit.png', {
        type: 'image/png',
      })
      expect(validateWatermarkImage(exactLimit)).toBeNull()
    })

    it('rejects unsupported file types', () => {
      const svg = new File(['<svg/>'], 'icon.svg', { type: 'image/svg+xml' })
      expect(validateWatermarkImage(svg)).toBe('Please select a PNG, JPG, WEBP, HEIC, HEIF, or AVIF image.')
    })

    it('rejects files larger than 5 MB', () => {
      const oversized = new File([new Uint8Array(MAX_WATERMARK_IMAGE_BYTES + 1)], 'huge.png', {
        type: 'image/png',
      })
      expect(validateWatermarkImage(oversized)).toBe('Watermark image must be 5 MB or smaller.')
    })
  })

  describe('appendBaseWatermarkFormData', () => {
    const sourceFile = new File(['source'], 'doc.pdf', { type: 'application/pdf' })

    const baseTextArgs: BaseWatermarkArgs = {
      mode: 'text',
      text: 'CONFIDENTIAL',
      image: null,
      color: 'red',
      font_name: 'Helvetica',
      opacity: 0.4,
      rotation: 45,
      font_size: 64,
      image_scale: 0.25,
      position: 'center',
      tile: false,
    }

    it('appends text watermark fields and omits image fields in text mode', () => {
      const form = appendBaseWatermarkFormData(new FormData(), sourceFile, baseTextArgs)
      expect((form.get('file') as File).name).toBe('doc.pdf')
      expect(form.get('text')).toBe('CONFIDENTIAL')
      expect(form.get('color')).toBe('red')
      expect(form.get('font_size')).toBe('64')
      expect(form.get('opacity')).toBe('0.4')
      expect(form.get('rotation')).toBe('45')
      expect(form.get('position')).toBe('center')
      expect(form.get('tile')).toBe('false')
      expect(form.get('image')).toBeNull()
      expect(form.get('image_scale')).toBeNull()
    })

    it('appends image watermark fields and omits text fields in image mode', () => {
      const logo = new File(['logo'], 'stamp.webp', { type: 'image/webp' })
      const form = appendBaseWatermarkFormData(new FormData(), sourceFile, {
        ...baseTextArgs,
        mode: 'image',
        image: logo,
        image_scale: 0.35,
        position: 'bottom-right',
        tile: true,
      })
      expect((form.get('file') as File).name).toBe('doc.pdf')
      expect((form.get('image') as File).name).toBe('stamp.webp')
      expect(form.get('image_scale')).toBe('0.35')
      expect(form.get('opacity')).toBe('0.4')
      expect(form.get('rotation')).toBe('45')
      expect(form.get('position')).toBe('bottom-right')
      expect(form.get('tile')).toBe('true')
      expect(form.get('text')).toBeNull()
      expect(form.get('color')).toBeNull()
      expect(form.get('font_size')).toBeNull()
    })
  })

  describe('getWatermarkSubmitHint', () => {
    it('returns undefined when watermark content is present', () => {
      expect(getWatermarkSubmitHint('text', true)).toBeUndefined()
      expect(getWatermarkSubmitHint('image', true)).toBeUndefined()
    })

    it('returns image upload hint when image mode has no logo', () => {
      expect(getWatermarkSubmitHint('image', false)).toBe(
        'Upload a watermark image in Watermark settings.',
      )
    })

    it('returns text entry hint when text mode has empty text', () => {
      expect(getWatermarkSubmitHint('text', false)).toBe(
        'Enter watermark text in Watermark settings.',
      )
    })
  })

  describe('selectMobileWatermarkMode', () => {
    it('switches to image mode and opens mobile settings when no logo is uploaded', () => {
      const setMode = vi.fn()
      const setMobileSettingsOpen = vi.fn()
      selectMobileWatermarkMode('image', {
        imageFile: null,
        setMode,
        setMobileSettingsOpen,
      })
      expect(setMode).toHaveBeenCalledWith('image')
      expect(setMobileSettingsOpen).toHaveBeenCalledWith(true)
    })

    it('switches to image mode without reopening mobile settings when a logo exists', () => {
      const setMode = vi.fn()
      const setMobileSettingsOpen = vi.fn()
      const logo = new File(['png'], 'logo.png', { type: 'image/png' })
      selectMobileWatermarkMode('image', {
        imageFile: logo,
        setMode,
        setMobileSettingsOpen,
      })
      expect(setMode).toHaveBeenCalledWith('image')
      expect(setMobileSettingsOpen).not.toHaveBeenCalled()
    })

    it('switches to text mode without opening mobile settings', () => {
      const setMode = vi.fn()
      const setMobileSettingsOpen = vi.fn()
      selectMobileWatermarkMode('text', {
        imageFile: null,
        setMode,
        setMobileSettingsOpen,
      })
      expect(setMode).toHaveBeenCalledWith('text')
      expect(setMobileSettingsOpen).not.toHaveBeenCalled()
    })
  })
})
