'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Image as ImageIcon, ImageOff } from 'lucide-react'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import { useImagePreview } from '@/hooks/useImagePreview'
import { formatBytes } from '@/lib/format'

export type ImageRotation = 0 | 90 | 180 | 270

export interface ImageSourcePreviewProps {
  file: Blob | null | undefined
  alt?: string
  ariaLabel?: string
  imgStyle?: CSSProperties
  imgClassName?: string
  overlay?: ReactNode
  rotation?: ImageRotation
  onDimensionsLoad?: (dims: { width: number; height: number }) => void
}

const CANONICAL_IMG_CLASS =
  'max-h-[50vh] lg:max-h-[66vh] w-auto max-w-full object-contain select-none'

const DEFAULT_PADDING_PX = 24

function measureAvailableBox(node: HTMLDivElement): { width: number; height: number } {
  const styles = typeof window !== 'undefined' ? window.getComputedStyle(node) : null
  const padX = styles
    ? (parseFloat(styles.paddingLeft) || 0) + (parseFloat(styles.paddingRight) || 0)
    : DEFAULT_PADDING_PX
  const padY = styles
    ? (parseFloat(styles.paddingTop) || 0) + (parseFloat(styles.paddingBottom) || 0)
    : DEFAULT_PADDING_PX

  const width = Math.max(0, node.clientWidth - padX)

  const parsedMaxHeight = styles ? parseFloat(styles.maxHeight) : Number.NaN
  let rawHeight = Number.isFinite(parsedMaxHeight) && parsedMaxHeight > 0 ? parsedMaxHeight : 0
  if (rawHeight <= 0) {
    if (node.clientHeight > 0) {
      rawHeight = node.clientHeight
    } else if (typeof window !== 'undefined' && window.innerHeight > 0) {
      rawHeight = Math.round(window.innerHeight * (window.innerWidth >= 1024 ? 0.66 : 0.5))
    }
  }
  const height = Math.max(0, rawHeight - padY)
  return { width, height }
}

/**
 * Shared source-image preview for single-image tool pages.
 *
 * Owns the preview URL lifecycle via `useImagePreview` (native object URL first, bounded
 * server preview fallback when the browser cannot decode HEIC/HEIF), standardizes the
 * scrollable frame container and image height cap across image tools, renders a centered
 * fallback card with file details while recovery is in flight or decoding ultimately
 * fails, and computes rotated bounding boxes via ResizeObserver when `rotation` is
 * provided so 90°/270° landscape images fit without clipping.
 */
export function ImageSourcePreview({
  file,
  alt = 'Source image preview',
  ariaLabel = 'Source image preview',
  imgStyle,
  imgClassName,
  overlay,
  rotation,
  onDimensionsLoad,
}: ImageSourcePreviewProps) {
  const {
    src: imgSrc,
    isFallbackUnavailable,
    isServerPreview,
    originalDimensions,
    formatLabel,
    handleImageError,
  } = useImagePreview(file)
  const containerRef = useRef<HTMLDivElement | null>(null)
  // Keyed on the failed *file*, not the src string: the preview hook nulls/changes
  // src across the server-fallback lifecycle, which must not hide the error state.
  const [failedFile, setFailedFile] = useState<Blob | null>(null)
  const [naturalState, setNaturalState] = useState<{
    src: string
    width: number
    height: number
  } | null>(null)
  const [containerBox, setContainerBox] = useState<{ width: number; height: number } | null>(null)

  const hasError = Boolean(file && failedFile === file && !isServerPreview)
  const naturalDims =
    imgSrc && naturalState && naturalState.src === imgSrc
      ? { width: naturalState.width, height: naturalState.height }
      : null

  const updateContainerBox = useCallback(() => {
    const node = containerRef.current
    if (!node) return
    const next = measureAvailableBox(node)
    setContainerBox((prev) =>
      prev && prev.width === next.width && prev.height === next.height ? prev : next,
    )
  }, [])

  useEffect(() => {
    if (rotation === undefined) return
    const node = containerRef.current
    if (!node) return
    updateContainerBox()
    let observer: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => updateContainerBox())
      observer.observe(node)
    }
    window.addEventListener('resize', updateContainerBox)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', updateContainerBox)
    }
  }, [rotation, updateContainerBox])

  const isRotated = rotation !== undefined
  const isQuarterTurn = rotation === 90 || rotation === 270

  let rotatedMetrics: {
    boxWidth: number
    boxHeight: number
    imgWidth: number
    imgHeight: number
  } | null = null

  if (
    isRotated &&
    naturalDims &&
    containerBox &&
    containerBox.width > 0 &&
    containerBox.height > 0
  ) {
    const { width: natW, height: natH } = naturalDims
    const { width: availW, height: availH } = containerBox
    const scale = isQuarterTurn
      ? Math.min(availH / natW, availW / natH, 1)
      : Math.min(availW / natW, availH / natH, 1)
    const imgWidth = Math.max(1, Math.round(natW * scale))
    const imgHeight = Math.max(1, Math.round(natH * scale))
    rotatedMetrics = {
      boxWidth: isQuarterTurn ? imgHeight : imgWidth,
      boxHeight: isQuarterTurn ? imgWidth : imgHeight,
      imgWidth,
      imgHeight,
    }
  }

  const mergedImgClassName = [
    rotatedMetrics ? 'object-contain select-none shrink-0' : CANONICAL_IMG_CLASS,
    imgClassName,
  ]
    .filter(Boolean)
    .join(' ')

  const computedImgStyle: CSSProperties | undefined = isRotated
    ? {
        ...imgStyle,
        transform: `rotate(${rotation}deg)`,
        ...(rotatedMetrics
          ? {
              width: `${rotatedMetrics.imgWidth}px`,
              height: `${rotatedMetrics.imgHeight}px`,
              maxWidth: 'none',
              maxHeight: 'none',
            }
          : null),
      }
    : imgStyle

  const imageElement =
    imgSrc && !hasError ? (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={imgSrc}
        alt={alt}
        style={computedImgStyle}
        className={mergedImgClassName}
        onLoad={(e) => {
          const { naturalWidth, naturalHeight } = e.currentTarget
          if (naturalWidth > 0 && naturalHeight > 0) {
            setNaturalState({ src: imgSrc, width: naturalWidth, height: naturalHeight })
          }
          if (originalDimensions) {
            onDimensionsLoad?.(originalDimensions)
          } else if (naturalWidth > 0 && naturalHeight > 0) {
            onDimensionsLoad?.({ width: naturalWidth, height: naturalHeight })
          }
        }}
        onError={() => {
          setFailedFile(file ?? null)
          handleImageError()
        }}
      />
    ) : null

  const fileName = file instanceof File ? file.name : null
  const fileSize = file ? formatBytes(file.size) : null

  const renderedImage = imageElement ? (
    overlay != null && overlay !== false ? (
      <div className="relative inline-block max-w-full min-w-0">
        {rotatedMetrics ? (
          <div
            data-testid="rotated-image-frame"
            style={{
              width: `${rotatedMetrics.boxWidth}px`,
              height: `${rotatedMetrics.boxHeight}px`,
            }}
            className="relative flex shrink-0 items-center justify-center overflow-hidden"
          >
            {imageElement}
          </div>
        ) : (
          imageElement
        )}
        <div
          className="pointer-events-none absolute inset-0 overflow-hidden"
          style={{ containerType: 'inline-size' }}
        >
          {overlay}
        </div>
      </div>
    ) : rotatedMetrics ? (
      <div
        data-testid="rotated-image-frame"
        style={{
          width: `${rotatedMetrics.boxWidth}px`,
          height: `${rotatedMetrics.boxHeight}px`,
        }}
        className="relative flex shrink-0 items-center justify-center overflow-hidden"
      >
        {imageElement}
      </div>
    ) : (
      imageElement
    )
  ) : null

  return (
    <ScrollableRegion
      ref={containerRef}
      variant="image"
      aria-label={ariaLabel}
      className="flex items-center justify-center bg-background rounded-lg border border-border p-3"
    >
      {hasError ? (
        <div
          role="status"
          data-testid="image-preview-fallback"
          className="flex max-w-sm flex-col items-center gap-2 rounded-lg border border-border bg-surface px-5 py-6 text-center"
        >
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-surface-2 text-muted">
            <ImageOff className="h-5 w-5" aria-hidden="true" />
          </div>
          <p className="text-sm font-semibold text-foreground">Preview unavailable in browser</p>
          <p className="text-xs leading-relaxed text-muted">
            Your browser cannot preview this image format, but your file is loaded and ready to
            convert.
          </p>
          {(fileName || fileSize) && (
            <p className="mt-1 max-w-full truncate rounded-md border border-border bg-background px-2.5 py-1 font-mono text-[11px] text-muted">
              {[fileName, fileSize].filter(Boolean).join(' · ')}
            </p>
          )}
          {isFallbackUnavailable && (
            <>
              <span className="font-mono text-[11px] uppercase tracking-wide text-foreground">
                {formatLabel}
              </span>
              <p className="text-xs leading-relaxed text-muted">
                Preview unavailable in this browser — your image will still process normally.
              </p>
            </>
          )}
        </div>
      ) : renderedImage ? (
        renderedImage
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
