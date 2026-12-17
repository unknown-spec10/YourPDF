'use client'

import type { SyntheticEvent } from 'react'
import ReactCrop, { type Crop, type PercentCrop, type PixelCrop } from 'react-image-crop'

import 'react-image-crop/dist/ReactCrop.css'
import './ImageCropSurface.css'

export interface ImageCropSurfaceProps {
  src: string
  crop: Crop
  aspect?: number
  onChange: (pixelCrop: PixelCrop, percentCrop: PercentCrop) => void
  onImageLoad: (e: SyntheticEvent<HTMLImageElement>) => void
  onImageError: () => void
}

export default function ImageCropSurface({
  src,
  crop,
  aspect,
  onChange,
  onImageLoad,
  onImageError,
}: ImageCropSurfaceProps) {
  return (
    <ReactCrop
      crop={crop}
      aspect={aspect}
      onChange={onChange}
      className="crop-image-surface max-w-full"
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        onLoad={onImageLoad}
        onError={onImageError}
        alt="Source image to crop"
        className="max-h-[48vh] lg:max-h-[62vh] object-contain select-none"
      />
    </ReactCrop>
  )
}
