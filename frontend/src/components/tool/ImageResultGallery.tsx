'use client'

import { useCallback, useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, Download, Loader2, ZoomIn } from 'lucide-react'
import ZoomDialog from '@/components/tool/ZoomDialog'
import { formatBytes } from '@/lib/format'

/**
 * Client-side ZIP unpacking guard: skip in-browser decompression when the compressed blob
 * OR the total uncompressed image size exceeds 50 MB (solid-color PNGs compress tiny but
 * expand to hundreds of MB, so the compressed size alone is not a bound).
 */
export const MAX_CLIENT_UNZIP_BYTES = 50 * 1024 * 1024

export interface ImageResultGalleryProps {
  blob: Blob | null
  fileName: string | null
  downloadUrl: string | null
  mode: 'pages' | 'extract'
}

interface GalleryItem {
  name: string
  url: string
  size: number
  mime: string
}

interface Dimensions {
  width: number
  height: number
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
}

function mimeForEntry(name: string): string | null {
  if (name.endsWith('/')) return null
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  return IMAGE_MIME_BY_EXT[ext] ?? null
}

function baseName(entryName: string): string {
  const parts = entryName.split('/')
  return parts[parts.length - 1] || entryName
}

function isZipResult(blob: Blob, fileName: string | null): boolean {
  if ((fileName ?? '').toLowerCase().endsWith('.zip')) return true
  const mime = (blob.type || '').toLowerCase()
  return mime === 'application/zip' || mime === 'application/x-zip-compressed'
}

export default function ImageResultGallery({
  blob,
  fileName,
  downloadUrl,
  mode,
}: ImageResultGalleryProps) {
  const [items, setItems] = useState<GalleryItem[]>([])
  const [unpacking, setUnpacking] = useState(false)
  const [unpackError, setUnpackError] = useState<string | null>(null)
  const [dimensions, setDimensions] = useState<Record<string, Dimensions>>({})
  const [activeIndex, setActiveIndex] = useState<number | null>(null)

  const zipMode = blob ? isZipResult(blob, fileName) : false
  const exceedsLimit = Boolean(blob && zipMode && blob.size > MAX_CLIENT_UNZIP_BYTES)

  useEffect(() => {
    setDimensions({})
    setActiveIndex(null)
    setUnpackError(null)

    if (!blob || !zipMode || blob.size > MAX_CLIENT_UNZIP_BYTES) {
      setItems([])
      setUnpacking(false)
      return
    }

    let cancelled = false
    const createdUrls: string[] = []
    setUnpacking(true)

    void (async () => {
      try {
        const bytes = new Uint8Array(await blob.arrayBuffer())
        if (cancelled) return

        const fflate = await import('fflate')
        if (cancelled) return

        // Bound the *uncompressed* total before decompressing: fflate's filter sees each
        // entry's originalSize and can skip entries once the budget is exceeded.
        let unpackedBytes = 0
        let unpackedOverLimit = false
        const unzipOptions = {
          filter: (file: { name: string; originalSize: number }) => {
            if (mimeForEntry(file.name) === null) return false
            unpackedBytes += file.originalSize
            if (unpackedBytes > MAX_CLIENT_UNZIP_BYTES) unpackedOverLimit = true
            return !unpackedOverLimit
          },
        }

        let unzipped: Record<string, Uint8Array>
        try {
          unzipped = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
            fflate.unzip(bytes, unzipOptions, (err, data) => {
              if (err) reject(err)
              else resolve(data)
            })
          })
        } catch {
          unzipped = fflate.unzipSync(bytes)
          // Sync fallback has no filter: total what actually expanded before materializing blobs.
          unpackedOverLimit =
            unpackedOverLimit ||
            Object.entries(unzipped).reduce(
              (sum, [name, data]) => sum + (mimeForEntry(name) === null ? 0 : data.byteLength),
              0,
            ) > MAX_CLIENT_UNZIP_BYTES
        }
        if (cancelled) return
        if (unpackedOverLimit) {
          setItems([])
          setUnpackError(
            'This ZIP archive expands to more than 50 MB of images, which exceeds the in-browser gallery limit. Use Download ZIP below to inspect the images.',
          )
          return
        }

        const entryNames = Object.keys(unzipped)
          .filter((name) => mimeForEntry(name) !== null)
          .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))

        const nextItems: GalleryItem[] = []
        for (const entryName of entryNames) {
          const mime = mimeForEntry(entryName)
          const raw = unzipped[entryName]
          if (!mime || !raw) continue
          const copy = new Uint8Array(raw.byteLength)
          copy.set(raw)
          const entryBlob = new Blob([copy], { type: mime })
          const url = URL.createObjectURL(entryBlob)
          createdUrls.push(url)
          nextItems.push({
            name: baseName(entryName),
            url,
            size: entryBlob.size,
            mime,
          })
        }

        if (cancelled) {
          for (const url of createdUrls) URL.revokeObjectURL(url)
          return
        }

        setItems(nextItems)
      } catch {
        for (const url of createdUrls) URL.revokeObjectURL(url)
        if (!cancelled) {
          setItems([])
          setUnpackError(
            'Could not unpack the ZIP archive in your browser. Use Download ZIP below to inspect the images.',
          )
        }
      } finally {
        if (!cancelled) setUnpacking(false)
      }
    })()

    return () => {
      cancelled = true
      for (const url of createdUrls) {
        URL.revokeObjectURL(url)
      }
    }
  }, [blob, zipMode])

  const recordDimensions = useCallback((name: string, width: number, height: number) => {
    if (!width || !height) return
    setDimensions((prev) => {
      const existing = prev[name]
      if (existing && existing.width === width && existing.height === height) return prev
      return { ...prev, [name]: { width, height } }
    })
  }, [])

  if (!blob) return null

  if (exceedsLimit) {
    return (
      <div
        role="status"
        className="w-full max-w-2xl rounded-xl border border-card-border bg-surface px-4 py-3 text-left text-xs text-muted shadow-sm"
      >
        This ZIP archive is {formatBytes(blob.size)}, which exceeds the 50 MB in-browser gallery
        limit. Use <strong className="text-foreground">Download ZIP</strong> below to open all
        images locally.
      </div>
    )
  }

  if (!zipMode) {
    if (!downloadUrl) return null
    const singleName = fileName ?? 'image'
    const singleItem: GalleryItem = {
      name: singleName,
      url: downloadUrl,
      size: blob.size,
      mime: blob.type || 'image/png',
    }
    const singleDims = dimensions[singleName]

    return (
      <div className="w-full max-w-md rounded-xl border border-card-border bg-surface p-3 text-left shadow-sm">
        <button
          type="button"
          onClick={() => setActiveIndex(0)}
          aria-label={`Preview ${singleName}`}
          className="group relative flex aspect-video w-full cursor-pointer items-center justify-center overflow-hidden rounded-lg border border-border bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={singleItem.url}
            alt={singleName}
            onLoad={(event) =>
              recordDimensions(
                singleName,
                event.currentTarget.naturalWidth,
                event.currentTarget.naturalHeight,
              )
            }
            className="h-full w-full object-contain transition-transform duration-150 group-hover:scale-[1.02]"
          />
          <span className="pointer-events-none absolute right-2 top-2 inline-flex h-7 w-7 items-center justify-center rounded-lg border border-border bg-surface/90 text-muted opacity-0 transition-opacity group-hover:opacity-100">
            <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
        </button>
        <div className="mt-2.5 flex items-center justify-between gap-2">
          <div className="min-w-0 flex flex-col gap-0.5">
            <span className="truncate font-mono text-xs font-medium text-foreground">
              {singleName}
            </span>
            <span className="font-mono text-[11px] tabular-nums text-muted">
              {singleDims ? `${singleDims.width} × ${singleDims.height} · ` : ''}
              {formatBytes(singleItem.size)}
            </span>
          </div>
          <a
            href={singleItem.url}
            download={singleName}
            aria-label={`Download ${singleName}`}
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-muted transition-colors hover:border-accent/60 hover:text-foreground"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
          </a>
        </div>

        <ZoomDialog
          open={activeIndex === 0}
          onClose={() => setActiveIndex(null)}
          title={singleName}
          subtitle={
            singleDims
              ? `${singleDims.width} × ${singleDims.height} · ${formatBytes(singleItem.size)}`
              : formatBytes(singleItem.size)
          }
        >
          <div className="flex h-full w-full items-center justify-center p-4">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={singleItem.url}
              alt={singleName}
              className="max-h-full max-w-full object-contain"
            />
          </div>
        </ZoomDialog>
      </div>
    )
  }

  if (unpacking) {
    return (
      <div
        role="status"
        className="flex w-full max-w-2xl items-center justify-center gap-2 rounded-xl border border-card-border bg-surface px-4 py-6 text-xs text-muted shadow-sm"
      >
        <Loader2 className="h-4 w-4 animate-spin text-accent-text" aria-hidden="true" />
        <span>Unpacking image gallery…</span>
      </div>
    )
  }

  if (unpackError) {
    return (
      <div
        role="status"
        className="w-full max-w-2xl rounded-xl border border-card-border bg-surface px-4 py-3 text-left text-xs text-muted shadow-sm"
      >
        {unpackError}
      </div>
    )
  }

  if (items.length === 0) return null

  const activeItem = activeIndex !== null ? items[activeIndex] ?? null : null
  const activeDims = activeItem ? dimensions[activeItem.name] : undefined
  const heading =
    mode === 'extract'
      ? `Extracted images (${items.length} found)`
      : `Converted pages (${items.length} ${items.length === 1 ? 'page' : 'pages'})`

  return (
    <div
      data-testid="image-result-gallery"
      className="w-full max-w-4xl rounded-xl border border-card-border bg-surface p-3.5 sm:p-4 text-left shadow-sm"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2.5">
        <h3 className="text-[13px] font-semibold text-foreground">{heading}</h3>
        <span className="font-mono text-[11px] text-muted">Click any thumbnail to inspect</span>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3">
        {items.map((item, idx) => {
          const dims = dimensions[item.name]
          return (
            <div
              key={item.name}
              className="group flex flex-col overflow-hidden rounded-xl border border-border bg-background"
            >
              <button
                type="button"
                onClick={() => setActiveIndex(idx)}
                aria-label={`Preview ${item.name}`}
                className="relative flex aspect-video w-full cursor-pointer items-center justify-center overflow-hidden border-b border-border bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent"
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={item.url}
                  alt={item.name}
                  loading="lazy"
                  onLoad={(event) =>
                    recordDimensions(
                      item.name,
                      event.currentTarget.naturalWidth,
                      event.currentTarget.naturalHeight,
                    )
                  }
                  className="h-full w-full object-contain transition-transform duration-150 group-hover:scale-[1.02]"
                />
                <span className="pointer-events-none absolute right-2 top-2 inline-flex h-7 w-7 items-center justify-center rounded-lg border border-border bg-surface/90 text-muted opacity-0 transition-opacity group-hover:opacity-100">
                  <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
                </span>
              </button>

              <div className="flex items-end justify-between gap-2 p-2.5">
                <div className="min-w-0 flex flex-col gap-0.5">
                  <span
                    className="truncate font-mono text-xs font-medium text-foreground"
                    title={item.name}
                  >
                    {item.name}
                  </span>
                  <span className="font-mono text-[11px] tabular-nums text-muted">
                    {dims ? `${dims.width} × ${dims.height} · ` : ''}
                    {formatBytes(item.size)}
                  </span>
                </div>
                <a
                  href={item.url}
                  download={item.name}
                  aria-label={`Download ${item.name}`}
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-muted transition-colors hover:border-accent/60 hover:text-foreground"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                </a>
              </div>
            </div>
          )
        })}
      </div>

      <ZoomDialog
        open={activeItem !== null}
        onClose={() => setActiveIndex(null)}
        title={activeItem?.name ?? ''}
        subtitle={
          activeItem
            ? `${activeDims ? `${activeDims.width} × ${activeDims.height} · ` : ''}${formatBytes(activeItem.size)} · ${(activeIndex ?? 0) + 1} of ${items.length}`
            : undefined
        }
      >
        {activeItem && (
          <div className="relative flex h-full w-full items-center justify-center p-4">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={activeItem.url}
              alt={activeItem.name}
              className="max-h-full max-w-full object-contain"
            />
            {items.length > 1 && (
              <>
                <button
                  type="button"
                  aria-label="Previous image"
                  onClick={() =>
                    setActiveIndex((prev) =>
                      prev === null ? 0 : (prev - 1 + items.length) % items.length,
                    )
                  }
                  className="absolute left-3 top-1/2 -translate-y-1/2 inline-flex h-10 w-10 cursor-pointer items-center justify-center rounded-full border border-border bg-surface/90 text-foreground shadow-sm hover:bg-surface-2"
                >
                  <ChevronLeft className="h-5 w-5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label="Next image"
                  onClick={() =>
                    setActiveIndex((prev) => (prev === null ? 0 : (prev + 1) % items.length))
                  }
                  className="absolute right-3 top-1/2 -translate-y-1/2 inline-flex h-10 w-10 cursor-pointer items-center justify-center rounded-full border border-border bg-surface/90 text-foreground shadow-sm hover:bg-surface-2"
                >
                  <ChevronRight className="h-5 w-5" aria-hidden="true" />
                </button>
              </>
            )}
            <a
              href={activeItem.url}
              download={activeItem.name}
              className="absolute bottom-4 right-4 inline-flex h-9 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-xs font-semibold text-accent-foreground shadow-sm hover:bg-accent-hover transition-colors"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Download</span>
            </a>
          </div>
        )}
      </ZoomDialog>
    </div>
  )
}
