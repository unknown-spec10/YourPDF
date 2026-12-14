'use client'

import { useRef, useState } from 'react'
import type { ChangeEvent, Dispatch, RefObject, SetStateAction } from 'react'
import { useImagePreview } from '@/hooks/useImagePreview'
import {
  validateWatermarkImage,
  type BaseWatermarkArgs,
  type WatermarkMode,
  type WatermarkPosition,
} from '@/lib/watermark'

export interface UseWatermarkSettingsOptions {
  defaultText?: string
  defaultRotation?: number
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
  imageUrl: string | null
  imageInputRef: RefObject<HTMLInputElement | null>
  hasWatermarkContent: boolean
  /** True when any setting deviates from its default (drives dirty-state guards). */
  isModified: boolean
  baseArgs: BaseWatermarkArgs
  handleImageChange: (e: ChangeEvent<HTMLInputElement>) => void
  handleRemoveImage: () => void
  /** Wire to logo `<img onError>` so HEIC/AVIF logos fall back to a server preview. */
  handleImagePreviewError: () => void
  resetWatermark: () => void
}

export function useWatermarkSettings({
  defaultText = '',
  defaultRotation = 0,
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

  // Logo preview goes through useImagePreview so HEIC/HEIF/AVIF logos that the browser
  // cannot decode natively fall back to the server-rendered preview on <img> error.
  const logoPreview = useImagePreview(imageFile)
  const imageUrl = logoPreview.src
  const imageInputRef = useRef<HTMLInputElement>(null)

  const hasWatermarkContent = mode === 'image' ? Boolean(imageFile) : Boolean(text.trim())

  const isModified =
    imageFile !== null ||
    text !== defaultText ||
    color !== 'gray' ||
    opacity !== 0.3 ||
    rotation !== defaultRotation ||
    fontSize !== 48 ||
    imageScale !== 0.25 ||
    position !== 'center' ||
    tile

  const baseArgs: BaseWatermarkArgs = {
    mode,
    text: text.trim(),
    image: imageFile,
    color,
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
    imageUrl,
    imageInputRef,
    hasWatermarkContent,
    isModified,
    baseArgs,
    handleImageChange,
    handleRemoveImage,
    handleImagePreviewError: logoPreview.handleImageError,
    resetWatermark,
  }
}
