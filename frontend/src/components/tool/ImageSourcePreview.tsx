'use client'

import type { CSSProperties, ReactNode } from 'react'
import { Image as ImageIcon } from 'lucide-react'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import { useObjectUrl } from '@/hooks/useObjectUrl'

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
 * Owns the object URL lifecycle via `useObjectUrl`, standardizes the scrollable frame
 * container and image height cap across image tools, and renders a consistent loading
 * fallback while the object URL is unavailable.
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
  const imgSrc = useObjectUrl(file)
  const mergedImgClassName = [CANONICAL_IMG_CLASS, imgClassName].filter(Boolean).join(' ')

  const imageElement = imgSrc ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={imgSrc}
      alt={alt}
      style={imgStyle}
      className={mergedImgClassName}
      onLoad={(e) => {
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
