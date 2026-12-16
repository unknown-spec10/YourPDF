'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Image as ImageIcon, ImageOff, Loader2, RefreshCw } from 'lucide-react'
import { ScrollableRegion } from '@/components/tool/PreviewPane'
import { useImagePreview } from '@/hooks/useImagePreview'
import { formatBytes } from '@/lib/format'

export type ImageRotation = number
export type CornerFill = 'transparent' | 'white' | 'black'

interface ImageSourcePreviewProps {
  file: Blob | null | undefined
  alt?: string
  ariaLabel?: string
  imgStyle?: CSSProperties
  imgClassName?: string
  overlay?: ReactNode
  rotation?: ImageRotation
  flipHorizontal?: boolean
  flipVertical?: boolean
  cornerFill?: CornerFill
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
export default function ImageSourcePreview({
  file,
  alt = 'Source image preview',
  ariaLabel = 'Source image preview',
  imgStyle,
  imgClassName,
  overlay,
  rotation,
  flipHorizontal = false,
  flipVertical = false,
  cornerFill,
  onDimensionsLoad,
}: ImageSourcePreviewProps) {
  const {
    status,
    src: imgSrc,
    originalDimensions,
    formatLabel,
    handleImageError,
    retry,
    canRetry,
  } = useImagePreview(file)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [naturalState, setNaturalState] = useState<{
    src: string
    width: number
    height: number
  } | null>(null)
  const [containerBox, setContainerBox] = useState<{ width: number; height: number } | null>(null)

  const naturalDims =
    imgSrc && naturalState && naturalState.src === imgSrc
      ? { width: naturalState.width, height: naturalState.height }
      : null

  const hasTransform = rotation !== undefined || flipHorizontal || flipVertical
  const angleDeg = rotation ?? 0

  const updateContainerBox = useCallback(() => {
    const node = containerRef.current
    if (!node) return
    const next = measureAvailableBox(node)
    setContainerBox((prev) =>
      prev && prev.width === next.width && prev.height === next.height ? prev : next,
    )
  }, [])

  useEffect(() => {
    if (!hasTransform) return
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
  }, [hasTransform, updateContainerBox])

  const mod180 = ((angleDeg % 180) + 180) % 180
  const isCustomAngle = mod180 !== 0 && mod180 !== 90
  const rad = (angleDeg * Math.PI) / 180
  const cosA = mod180 === 0 ? 1 : mod180 === 90 ? 0 : Math.abs(Math.cos(rad))
  const sinA = mod180 === 0 ? 0 : mod180 === 90 ? 1 : Math.abs(Math.sin(rad))

  let rotatedMetrics: {
    boxWidth: number
    boxHeight: number
    imgWidth: number
    imgHeight: number
  } | null = null

  if (
    hasTransform &&
    naturalDims &&
    containerBox &&
    containerBox.width > 0 &&
    containerBox.height > 0
  ) {
    const { width: natW, height: natH } = naturalDims
    const { width: availW, height: availH } = containerBox
    const rotNatW = natW * cosA + natH * sinA
    const rotNatH = natW * sinA + natH * cosA
    const scale = Math.min(availW / rotNatW, availH / rotNatH, 1)
    const imgWidth = Math.max(1, Math.round(natW * scale))
    const imgHeight = Math.max(1, Math.round(natH * scale))
    rotatedMetrics = {
      boxWidth: Math.max(1, Math.round(rotNatW * scale)),
      boxHeight: Math.max(1, Math.round(rotNatH * scale)),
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

  const scaleX = flipHorizontal ? -1 : 1
  const scaleY = flipVertical ? -1 : 1
  // CSS applies transforms right-to-left on element coordinates, so `rotate(...) scale(...)`
  // flips first and rotates second, matching Pillow's flip-then-rotate pipeline.
  const transformValue =
    flipHorizontal || flipVertical
      ? `rotate(${angleDeg}deg) scale(${scaleX}, ${scaleY})`
      : `rotate(${angleDeg}deg)`

  const computedImgStyle: CSSProperties | undefined = hasTransform
    ? {
        ...imgStyle,
        transform: transformValue,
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

  const cornerFillStyle: CSSProperties | undefined =
    isCustomAngle && cornerFill
      ? cornerFill === 'white'
        ? { backgroundColor: '#ffffff' }
        : cornerFill === 'black'
          ? { backgroundColor: '#000000' }
          : {
              backgroundImage:
                'linear-gradient(45deg, rgba(128,128,128,0.18) 25%, transparent 25%), ' +
                'linear-gradient(-45deg, rgba(128,128,128,0.18) 25%, transparent 25%), ' +
                'linear-gradient(45deg, transparent 75%, rgba(128,128,128,0.18) 75%), ' +
                'linear-gradient(-45deg, transparent 75%, rgba(128,128,128,0.18) 75%)',
              backgroundSize: '16px 16px',
              backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0px',
            }
      : undefined

  const imageElement =
    status === 'ready' && imgSrc ? (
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
        onError={handleImageError}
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
              ...cornerFillStyle,
            }}
            className={`relative flex shrink-0 items-center justify-center overflow-hidden ${
              cornerFillStyle ? 'rounded-md' : ''
            }`}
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
          ...cornerFillStyle,
        }}
        className={`relative flex shrink-0 items-center justify-center overflow-hidden ${
          cornerFillStyle ? 'rounded-md' : ''
        }`}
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
      {status === 'unavailable' ? (
        <div
          role="status"
          data-testid="image-preview-fallback"
          className="flex max-w-sm flex-col items-center gap-2 rounded-xl border border-border bg-surface px-6 py-6 text-center"
        >
          <div className="flex h-11 w-11 items-center justify-center rounded-full border border-border bg-surface-2 text-muted">
            <ImageOff className="h-5 w-5" aria-hidden="true" />
          </div>
          <span className="font-mono text-[11px] uppercase tracking-wider text-muted">
            {formatLabel}
          </span>
          <p className="text-sm font-semibold text-foreground">Preview unavailable</p>
          <p className="text-xs leading-relaxed text-muted">
            We could not load a preview for this file in your browser. Your file is loaded and ready
            to process.
          </p>
          {(fileName || fileSize) && (
            <p className="mt-1 max-w-full truncate rounded-md border border-border bg-background px-2.5 py-1 font-mono text-[11px] tabular-nums text-muted">
              {[fileName, fileSize].filter(Boolean).join(' · ')}
            </p>
          )}
          {canRetry && (
            <button
              type="button"
              onClick={retry}
              className="mt-2 inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-xs font-semibold text-accent-foreground hover:bg-accent-hover transition-colors cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Retry preview
            </button>
          )}
        </div>
      ) : renderedImage ? (
        renderedImage
      ) : (
        <div
          role="status"
          data-testid="image-preview-loading"
          className="flex flex-col items-center gap-2 p-6 text-xs text-muted"
        >
          {status === 'loading-server' ? (
            <Loader2 className="h-6 w-6 animate-spin text-muted" aria-hidden="true" />
          ) : (
            <ImageIcon className="h-7 w-7 text-muted/40" aria-hidden="true" />
          )}
          <span>Loading preview…</span>
        </div>
      )}
    </ScrollableRegion>
  )
}
