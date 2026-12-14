'use client'

import type { CSSProperties, ReactNode } from 'react'
import { Image as ImageIcon } from 'lucide-react'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import { useImagePreview } from '@/hooks/useImagePreview'

export interface ImageSourcePreviewProps {
  file: Blob | null | undefined
  alt?: string
  ariaLabel?: string
  imgStyle?: CSSProperties
  imgClassName?: string
  overlay?: ReactNode
  onDimensionsLoad?: (dims: { width: number; height: number }) => void
}

const CANONICAL_IMG_CLASS =
  'max-h-[50vh] lg:max-h-[66vh] w-auto max-w-full object-contain select-none'

/**
 * Shared source-image preview for single-image tool pages.
 *
 * Owns the object URL lifecycle via `useImagePreview`, falls back to the bounded server preview
 * endpoint when a browser cannot natively decode HEIC/HEIF, standardizes the scrollable frame
 * container and image height cap across image tools, and renders a consistent loading or
 * unavailable fallback without ever showing a broken image icon.
 */
export function ImageSourcePreview({
  file,
  alt = 'Source image preview',
  ariaLabel = 'Source image preview',
  imgStyle,
  imgClassName,
  overlay,
  onDimensionsLoad,
}: ImageSourcePreviewProps) {
  const {
    src: imgSrc,
    isFallbackUnavailable,
    originalDimensions,
    formatLabel,
    handleImageError,
  } = useImagePreview(file)
  const mergedImgClassName = [CANONICAL_IMG_CLASS, imgClassName].filter(Boolean).join(' ')

  const imageElement = imgSrc ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={imgSrc}
      alt={alt}
      style={imgStyle}
      className={mergedImgClassName}
      onError={handleImageError}
      onLoad={(e) => {
        if (originalDimensions) {
          onDimensionsLoad?.(originalDimensions)
          return
        }
        const { naturalWidth, naturalHeight } = e.currentTarget
        if (naturalWidth > 0 && naturalHeight > 0) {
          onDimensionsLoad?.({ width: naturalWidth, height: naturalHeight })
        }
      }}
    />
  ) : null

  return (
    <ScrollableRegion
      variant="image"
      aria-label={ariaLabel}
      className="flex items-center justify-center bg-background rounded-lg border border-border p-3"
    >
      {imageElement ? (
        overlay != null && overlay !== false ? (
          <div className="relative inline-block max-w-full min-w-0">
            {imageElement}
            <div
              className="pointer-events-none absolute inset-0 overflow-hidden"
              style={{ containerType: 'inline-size' }}
            >
              {overlay}
            </div>
          </div>
        ) : (
          imageElement
        )
      ) : isFallbackUnavailable ? (
        <div className="flex flex-col items-center text-center text-xs text-muted p-6 gap-1.5">
          <ImageIcon className="h-7 w-7 text-muted/50" aria-hidden="true" />
          <span className="font-mono text-[11px] uppercase tracking-wide text-foreground">
            {formatLabel}
          </span>
          <span>
            Preview unavailable in this browser — your image will still process normally.
          </span>
        </div>
      ) : (
        <div className="flex flex-col items-center text-xs text-muted p-6">
          <ImageIcon className="h-7 w-7 text-muted/40 mb-2" aria-hidden="true" />
          <span>Loading preview…</span>
        </div>
      )}
    </ScrollableRegion>
  )
}

export default ImageSourcePreview
