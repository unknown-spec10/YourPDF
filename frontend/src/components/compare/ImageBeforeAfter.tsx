'use client'

import { Image as ImageIcon } from 'lucide-react'
import { useImagePreview } from '@/hooks/useImagePreview'
import BeforeAfterSlider from './BeforeAfterSlider'

export interface ImageBeforeAfterProps {
  beforeFile: Blob | null
  afterBlob: Blob | null
  beforeLabel?: string
  afterLabel?: string
  /** Base alt text; the sides become "<alt> before" / "<alt> after". */
  alt?: string
  initialPosition?: number
}

const FRAME_HEIGHT = 'clamp(220px, 52vh, 560px)'

function ImageLayer({
  url,
  alt,
  isUnavailable,
  formatLabel,
  onError,
}: {
  url: string | null
  alt: string
  isUnavailable: boolean
  formatLabel: string
  onError: () => void
}) {
  return (
    <div
      className="relative flex w-full items-center justify-center overflow-hidden bg-surface-2"
      style={{ height: FRAME_HEIGHT }}
    >
      {url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={url}
          alt={alt}
          draggable={false}
          onError={onError}
          className="pointer-events-none h-full w-full select-none object-contain"
        />
      ) : isUnavailable ? (
        <div className="flex flex-col items-center gap-1 px-4 text-center text-xs text-muted">
          <ImageIcon className="h-6 w-6 text-muted/50" aria-hidden="true" />
          <span className="font-mono text-[11px] uppercase">{formatLabel}</span>
          <span>Preview unavailable in this browser</span>
        </div>
      ) : (
        <span className="text-xs text-muted">Loading preview…</span>
      )}
    </div>
  )
}

/**
 * Image wrapper for the comparison slider.
 *
 * Both object URLs are owned by `useImagePreview`, which revokes them when the blob changes or
 * the component unmounts and falls back to the bounded server preview endpoint for HEIC/HEIF on
 * browsers without native HEIC rendering.
 */
export default function ImageBeforeAfter({
  beforeFile,
  afterBlob,
  beforeLabel,
  afterLabel,
  alt = 'Image',
  initialPosition = 50,
}: ImageBeforeAfterProps) {
  const beforePreview = useImagePreview(beforeFile)
  const afterPreview = useImagePreview(afterBlob)

  return (
    <BeforeAfterSlider
      beforeLabel={beforeLabel}
      afterLabel={afterLabel}
      initialPosition={initialPosition}
      before={
        <ImageLayer
          url={beforePreview.src}
          alt={`${alt} before`}
          isUnavailable={beforePreview.isFallbackUnavailable}
          formatLabel={beforePreview.formatLabel}
          onError={beforePreview.handleImageError}
        />
      }
      after={
        <ImageLayer
          url={afterPreview.src}
          alt={`${alt} after`}
          isUnavailable={afterPreview.isFallbackUnavailable}
          formatLabel={afterPreview.formatLabel}
          onError={afterPreview.handleImageError}
        />
      }
    />
  )
}
