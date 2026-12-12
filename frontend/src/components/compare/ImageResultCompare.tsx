'use client'

import ImageBeforeAfter from '@/components/compare/ImageBeforeAfter'
import { formatBytes } from '@/lib/format'

export interface ImageResultCompareProps {
  beforeFile: Blob | null | undefined
  afterBlob: Blob | null | undefined
  alt?: string
  disabled?: boolean
  initialPosition?: number
}

/**
 * Before-and-after comparison wrapper for single-image tool result screens.
 *
 * Guards against missing source/result blobs or an explicit `disabled` flag (e.g. formats
 * browsers cannot preview such as TIFF), and formats the corner labels with `formatBytes`.
 */
export function ImageResultCompare({
  beforeFile,
  afterBlob,
  alt,
  disabled = false,
  initialPosition,
}: ImageResultCompareProps) {
  if (disabled || !beforeFile || !afterBlob) {
    return null
  }

  return (
    <ImageBeforeAfter
      beforeFile={beforeFile}
      afterBlob={afterBlob}
      beforeLabel={`Before • ${formatBytes(beforeFile.size)}`}
      afterLabel={`After • ${formatBytes(afterBlob.size)}`}
      alt={alt}
      initialPosition={initialPosition}
    />
  )
}

export default ImageResultCompare
