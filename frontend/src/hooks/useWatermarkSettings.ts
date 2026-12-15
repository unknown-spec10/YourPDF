'use client'

import { useRef, useState } from 'react'
import type { ChangeEvent, Dispatch, RefObject, SetStateAction } from 'react'
import { useImagePreview, type ImagePreviewStatus } from '@/hooks/useImagePreview'
import {
  validateWatermarkImage,
  type BaseWatermarkArgs,
  type WatermarkMode,
  type WatermarkPosition,
} from '@/lib/watermark'
import {
  normalizeHexColor,
  resolveWatermarkFontName,
  type WatermarkFontFamily,
} from '@/lib/watermarkTypography'

export interface UseWatermarkSettingsOptions {
  defaultText?: string
  defaultRotation?: number
  /** Initial bold state for text watermarks (PDF pages start regular, image pages bold). */
  defaultBold?: boolean
}

export interface UseWatermarkSettingsReturn {
  mode: WatermarkMode
  setMode: Dispatch<SetStateAction<WatermarkMode>>
  text: string
  setText: Dispatch<SetStateAction<string>>
  imageFile: File | null
  imageError: string | null
  color: string
  setColor: Dispatch<SetStateAction<string>>
  opacity: number
  setOpacity: Dispatch<SetStateAction<number>>
  rotation: number
  setRotation: Dispatch<SetStateAction<number>>
  fontSize: number
  setFontSize: Dispatch<SetStateAction<number>>
  imageScale: number
  setImageScale: Dispatch<SetStateAction<number>>
  position: WatermarkPosition
  setPosition: Dispatch<SetStateAction<WatermarkPosition>>
  tile: boolean
  setTile: Dispatch<SetStateAction<boolean>>
  fontFamily: WatermarkFontFamily
  setFontFamily: Dispatch<SetStateAction<WatermarkFontFamily>>
  isBold: boolean
  setIsBold: Dispatch<SetStateAction<boolean>>
  isItalic: boolean
  setIsItalic: Dispatch<SetStateAction<boolean>>
  hexInput: string
  setHexInput: Dispatch<SetStateAction<string>>
  /** Resolved backend font name for the current family/bold/italic selection. */
  fontName: string
  /** Normalized #RRGGBB when the hex input is non-empty and valid, else null. */
  normalizedHex: string | null
  isHexValid: boolean
  /** Submit/preview color: normalized hex when entered, otherwise the preset name. */
  effectiveColor: string
  imageUrl: string | null
  imagePreviewStatus: ImagePreviewStatus
  isImagePreviewLoading: boolean
  isImagePreviewUnavailable: boolean
  imagePreviewFormatLabel: string
  imageInputRef: RefObject<HTMLInputElement | null>
  hasWatermarkContent: boolean
  /** True when any setting deviates from its default (drives dirty-state guards). */
  isModified: boolean
  baseArgs: BaseWatermarkArgs
  handleImageChange: (e: ChangeEvent<HTMLInputElement>) => void
  handleRemoveImage: () => void
  /** Wire to logo `<img onError>` so HEIC/AVIF logos fall back to a server preview. */
  handleImagePreviewError: () => void
  /** Re-trigger `/api/v1/image/preview` for the selected logo without re-selecting it. */
  retryImagePreview: () => void
  resetWatermark: () => void
}

export function useWatermarkSettings({
  defaultText = '',
  defaultRotation = 0,
  defaultBold = false,
}: UseWatermarkSettingsOptions = {}): UseWatermarkSettingsReturn {
  const [mode, setMode] = useState<WatermarkMode>('text')
  const [text, setText] = useState<string>(defaultText)
  const [imageFile, setImageFile] = useState<File | null>(null)
  const [imageError, setImageError] = useState<string | null>(null)
  const [color, setColor] = useState<string>('gray')
  const [opacity, setOpacity] = useState<number>(0.3)
  const [rotation, setRotation] = useState<number>(defaultRotation)
  const [fontSize, setFontSize] = useState<number>(48)
  const [imageScale, setImageScale] = useState<number>(0.25)
  const [position, setPosition] = useState<WatermarkPosition>('center')
  const [tile, setTile] = useState<boolean>(false)
  const [fontFamily, setFontFamily] = useState<WatermarkFontFamily>('helvetica')
  const [isBold, setIsBold] = useState<boolean>(defaultBold)
  const [isItalic, setIsItalic] = useState<boolean>(false)
  const [hexInput, setHexInput] = useState<string>('')

  // Logo preview goes through useImagePreview so HEIC/HEIF/AVIF logos that the browser
  // cannot decode natively fall back to the server-rendered preview on <img> error.
  const logoPreview = useImagePreview(imageFile)
  const imageUrl = logoPreview.src
  const imageInputRef = useRef<HTMLInputElement>(null)

  const hasWatermarkContent = mode === 'image' ? Boolean(imageFile) : Boolean(text.trim())

  const fontName = resolveWatermarkFontName(fontFamily, isBold, isItalic)
  const normalizedHex = normalizeHexColor(hexInput)
  const isHexValid = hexInput.trim() === '' || normalizedHex !== null
  const effectiveColor = normalizedHex ?? color

  const isModified =
    imageFile !== null ||
    text !== defaultText ||
    color !== 'gray' ||
    opacity !== 0.3 ||
    rotation !== defaultRotation ||
    fontSize !== 48 ||
    imageScale !== 0.25 ||
    position !== 'center' ||
    tile ||
    fontFamily !== 'helvetica' ||
    isBold !== defaultBold ||
    isItalic ||
    hexInput !== ''

  const baseArgs: BaseWatermarkArgs = {
    mode,
    text: text.trim(),
    image: imageFile,
    color: effectiveColor,
    font_name: fontName,
    opacity,
    rotation,
    font_size: fontSize,
    image_scale: imageScale,
    position,
    tile,
  }

  const handleImageChange = (e: ChangeEvent<HTMLInputElement>) => {
    setImageError(null)
    const picked = e.target.files?.[0]
    if (!picked) return
    const error = validateWatermarkImage(picked)
    if (error) {
      setImageError(error)
      e.target.value = ''
      return
    }
    setImageFile(picked)
  }

  const handleRemoveImage = () => {
    setImageFile(null)
    setImageError(null)
    if (imageInputRef.current) {
      imageInputRef.current.value = ''
    }
  }

  const resetWatermark = () => {
    setMode('text')
    setText(defaultText)
    setImageFile(null)
    setImageError(null)
    if (imageInputRef.current) {
      imageInputRef.current.value = ''
    }
    setColor('gray')
    setOpacity(0.3)
    setRotation(defaultRotation)
    setFontSize(48)
    setImageScale(0.25)
    setPosition('center')
    setTile(false)
    setFontFamily('helvetica')
    setIsBold(defaultBold)
    setIsItalic(false)
    setHexInput('')
  }

  return {
    mode,
    setMode,
    text,
    setText,
    imageFile,
    imageError,
    color,
    setColor,
    opacity,
    setOpacity,
    rotation,
    setRotation,
    fontSize,
    setFontSize,
    imageScale,
    setImageScale,
    position,
    setPosition,
    tile,
    setTile,
    fontFamily,
    setFontFamily,
    isBold,
    setIsBold,
    isItalic,
    setIsItalic,
    hexInput,
    setHexInput,
    fontName,
    normalizedHex,
    isHexValid,
    effectiveColor,
    imageUrl,
    imagePreviewStatus: logoPreview.status,
    isImagePreviewLoading: logoPreview.isLoading,
    isImagePreviewUnavailable: logoPreview.isFallbackUnavailable,
    imagePreviewFormatLabel: logoPreview.formatLabel,
    imageInputRef,
    hasWatermarkContent,
    isModified,
    baseArgs,
    handleImageChange,
    handleRemoveImage,
    handleImagePreviewError: logoPreview.handleImageError,
    retryImagePreview: logoPreview.retry,
    resetWatermark,
  }
}
