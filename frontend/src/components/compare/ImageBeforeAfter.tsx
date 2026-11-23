'use client'

import { useObjectUrl } from '@/hooks/useObjectUrl'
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

function ImageLayer({ url, alt }: { url: string | null; alt: string }) {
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
          className="pointer-events-none h-full w-full select-none object-contain"
        />
      ) : (
        <span className="text-xs text-muted">Loading preview…</span>
      )}
    </div>
  )
}

/**
 * Image wrapper for the comparison slider.
 *
 * Both object URLs are owned by `useObjectUrl`, which revokes them when the blob changes or the
 * component unmounts — a result image can be many megabytes, and a leaked URL pins it for the
 * lifetime of the tab.
 */
export default function ImageBeforeAfter({
  beforeFile,
  afterBlob,
  beforeLabel,
  afterLabel,
  alt = 'Image',
  initialPosition = 50,
}: ImageBeforeAfterProps) {
  const beforeUrl = useObjectUrl(beforeFile)
  const afterUrl = useObjectUrl(afterBlob)

  return (
    <BeforeAfterSlider
      beforeLabel={beforeLabel}
      afterLabel={afterLabel}
      initialPosition={initialPosition}
      before={<ImageLayer url={beforeUrl} alt={`${alt} before`} />}
      after={<ImageLayer url={afterUrl} alt={`${alt} after`} />}
    />
  )
}
