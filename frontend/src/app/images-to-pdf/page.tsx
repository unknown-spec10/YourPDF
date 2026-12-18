'use client'

import { useCallback, useState } from 'react'
import { FileImage, GripVertical, RotateCcw, RotateCw } from 'lucide-react'
import OrderedListToolbar, { compareFileNames } from '@/components/tool/OrderedListToolbar'
import ReorderControls from '@/components/tool/ReorderControls'
import ToolShell from '@/components/tool/ToolShell'
import { useDragReorder } from '@/hooks/useDragReorder'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrlMap } from '@/hooks/useObjectUrlMap'
import { useOrderedList } from '@/hooks/useOrderedList'
import { outputFileName } from '@/lib/filenames'
import { buildMultiFileFormData, submitJob } from '@/lib/api'
import { formatBytes, formatPages } from '@/lib/format'
import { MAX_TOTAL_UPLOAD_MB } from '@/lib/limits'
import { IMAGES_TO_PDF_ACCEPT } from '@/lib/uploads'

type PageSize = 'fit' | 'a4' | 'letter'
type Orientation = 'auto' | 'portrait' | 'landscape'
type Margin = 'none' | 'small' | 'large'
type ImageRotation = 0 | 90 | 180 | 270

interface ImagesToPdfJobArgs {
  files: File[]
  pageSize: PageSize
  orientation: Orientation
  margin: Margin
  rotations: ImageRotation[]
}

const ROTATE_BUTTON_CLASS =
  'h-7 w-7 flex items-center justify-center rounded-lg border border-border text-muted hover:bg-background hover:text-foreground transition-all cursor-pointer'

const ROTATE_BUTTON_ACTIVE_CLASS =
  'h-7 w-7 flex items-center justify-center rounded-lg border border-accent-border bg-accent-subtle text-accent-text hover:bg-accent-subtle/80 transition-all cursor-pointer'

function stepRotation(current: ImageRotation, delta: 90 | -90): ImageRotation {
  return ((((current + delta) % 360) + 360) % 360) as ImageRotation
}

const imagesToPdfSubmitter = ({
  files,
  pageSize,
  orientation,
  margin,
  rotations,
}: ImagesToPdfJobArgs) =>
  submitJob(
    '/api/v1/images-to-pdf',
    buildMultiFileFormData(files, {
      page_size: pageSize,
      orientation,
      margin,
      rotations: JSON.stringify(rotations),
    }),
  )

export default function ImagesToPdfPage() {
  const {
    entries: fileEntries,
    items: files,
    append: appendFiles,
    move: moveFile,
    moveUp: moveFileUp,
    moveDown: moveFileDown,
    sortBy: sortFilesBy,
    remove: removeFile,
    reset: resetFiles,
  } = useOrderedList<File>()
  const [pageSize, setPageSize] = useState<PageSize>('fit')
  const [orientation, setOrientation] = useState<Orientation>('auto')
  const [margin, setMargin] = useState<Margin>('none')
  const [rotationsByKey, setRotationsByKey] = useState<Record<string, ImageRotation>>({})
  const [failedPreviews, setFailedPreviews] = useState<Record<string, true>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const previewUrls = useObjectUrlMap(files, (_, index) => fileEntries[index]?.key ?? String(index))
  const { dragIndex, dragOverIndex, getItemProps } = useDragReorder(moveFile)

  const handleSortAsc = useCallback(() => {
    sortFilesBy((a, b) => compareFileNames(a.name, b.name))
  }, [sortFilesBy])

  const handleSortDesc = useCallback(() => {
    sortFilesBy((a, b) => compareFileNames(b.name, a.name))
  }, [sortFilesBy])

  const handleRotate = useCallback((key: string, delta: 90 | -90) => {
    setRotationsByKey((prev) => {
      const nextAngle = stepRotation(prev[key] ?? 0, delta)
      if (nextAngle === 0) {
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      }
      return { ...prev, [key]: nextAngle }
    })
  }, [])

  const handleRemoveFile = useCallback(
    (index: number, key: string) => {
      removeFile(index)
      setRotationsByKey((prev) => {
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
      setFailedPreviews((prev) => {
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
    },
    [removeFile],
  )

  const job = useFileJob<ImagesToPdfJobArgs>(imagesToPdfSubmitter)

  const handleSubmit = async () => {
    setFormError(null)
    if (files.length === 0) {
      setFormError('Please select at least 1 image file.')
      return
    }
    const rotations: ImageRotation[] = fileEntries.map(({ key }) => rotationsByKey[key] ?? 0)
    await job.submit({ files, pageSize, orientation, margin, rotations })
  }

  const handleReset = () => {
    resetFiles()
    setRotationsByKey({})
    setFailedPreviews({})
    setFormError(null)
    job.reset()
  }

  return (
    <ToolShell
        icon={<FileImage className="h-5 w-5" />}
        title="Images to PDF"
        subtitle="Convert PNG, JPG, WebP, HEIC, AVIF, BMP, TIFF, and GIF images into a single PDF document."
        accept={IMAGES_TO_PDF_ACCEPT}
        replaceAccept=".png,.jpg,.jpeg,.webp,.heic,.heif,.avif,.bmp,.tif,.tiff,.gif,image/png,image/jpeg,image/webp,image/heic,image/heif,image/avif,image/bmp,image/tiff,image/gif"
        dropzoneText="Drop your PNG, JPG, WebP, HEIC, AVIF, BMP, TIFF, or GIF images here"
        files={files}
        onFilesAccepted={appendFiles}
        onReset={handleReset}
        onRetry={job.reset}
        hasUnsavedChanges={files.length > 0 && !job.isDone}
        fileMeta={`first image is page one · ${MAX_TOTAL_UPLOAD_MB} MB total`}
        job={job}
        validationError={formError}
        onSubmit={handleSubmit}
        submitLabel={`Create PDF from ${files.length} Image${files.length > 1 ? 's' : ''}`}
        dropzoneHint="Add one or more images. The first image becomes page one — drag or reorder freely."
        busyMessage="Creating PDF from images..."
        doneTitle="PDF Created!"
        doneBody="Your PDF file is ready. Click below to download."
        downloadLabel="Download PDF"
        enablePdfPreview
        previewFileName={outputFileName('compiled', files[0]?.name)}
        errorTitle="PDF Creation Failed"
        settings={
          <div className="flex flex-col gap-3">
            <span className="text-[13px] font-semibold">Layout settings</span>

            <label className="flex flex-col gap-1.5 text-xs font-medium text-muted">
              <span>Page size</span>
              <select
                value={pageSize}
                onChange={(event) => setPageSize(event.target.value as PageSize)}
                className="h-10 rounded-lg border border-input-border bg-background px-3 text-sm text-foreground focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none"
              >
                <option value="fit">Fit to image</option>
                <option value="a4">A4 (210 × 297 mm)</option>
                <option value="letter">US Letter (8.5 × 11 in)</option>
              </select>
            </label>

            <div className="flex flex-col gap-1.5 text-xs font-medium text-muted">
              <label className="flex flex-col gap-1.5" htmlFor="images-orientation">
                <span>Orientation</span>
              </label>
              <select
                id="images-orientation"
                value={orientation}
                onChange={(event) => setOrientation(event.target.value as Orientation)}
                disabled={pageSize === 'fit'}
                aria-describedby={pageSize === 'fit' ? 'orientation-fit-hint' : undefined}
                className="h-10 rounded-lg border border-input-border bg-background px-3 text-sm text-foreground focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none disabled:cursor-not-allowed disabled:opacity-50"
              >
                <option value="auto">Auto</option>
                <option value="portrait">Portrait</option>
                <option value="landscape">Landscape</option>
              </select>
              {pageSize === 'fit' ? (
                <span id="orientation-fit-hint" className="text-[11px] text-muted">
                  With Fit to image, each page follows its image’s orientation.
                </span>
              ) : null}
            </div>

            <label className="flex flex-col gap-1.5 text-xs font-medium text-muted">
              <span>Margin</span>
              <select
                value={margin}
                onChange={(event) => setMargin(event.target.value as Margin)}
                className="h-10 rounded-lg border border-input-border bg-background px-3 text-sm text-foreground focus:border-accent focus:ring-2 focus:ring-ring focus:outline-none"
              >
                <option value="none">None (0 mm)</option>
                <option value="small">Small (10 mm)</option>
                <option value="large">Large (20 mm)</option>
              </select>
            </label>

            <p className="text-xs text-muted leading-relaxed">
              Page order follows the list. First thumbnail becomes page one.
            </p>
          </div>
        }
        preview={{
          title: 'Page order',
          aside: formatPages(files.length),
          children: (
            <div className="flex flex-col gap-2.5">
              <OrderedListToolbar
                count={fileEntries.length}
                onSortAsc={handleSortAsc}
                onSortDesc={handleSortDesc}
              />
              <div className="min-h-[280px] sm:min-h-[360px] lg:min-h-[420px] max-h-[52vh] lg:max-h-[68vh] overflow-y-auto overflow-x-hidden">
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 sm:gap-3">
                  {fileEntries.map(({ key, item: file }, index) => {
                    const url = previewUrls[key]
                    const rotation = rotationsByKey[key] ?? 0
                    const isDragging = dragIndex === index
                    const isDragTarget = dragOverIndex === index
                    return (
                      <div
                        key={key}
                        {...getItemProps(index)}
                        data-testid={`image-order-card-${index}`}
                        className={`relative aspect-[3/4] min-w-0 p-2 rounded-lg border flex flex-col transition-colors select-none ${
                          isDragTarget
                            ? 'bg-background border-accent ring-2 ring-accent/25'
                            : rotation !== 0
                              ? 'bg-accent-subtle border-accent-border'
                              : 'bg-background border-border hover:bg-surface-2/40'
                        } ${isDragging ? 'opacity-60 cursor-grabbing' : 'cursor-grab'}`}
                      >
                        <div className="flex items-center justify-between gap-1 text-[10px] font-semibold text-muted uppercase tracking-wide mb-1 min-w-0">
                          <div className="flex items-center gap-1 min-w-0">
                            <span
                              aria-hidden="true"
                              className={`shrink-0 transition-colors ${
                                isDragTarget || isDragging
                                  ? 'text-accent cursor-grabbing'
                                  : 'text-muted/70 cursor-grab'
                              }`}
                            >
                              <GripVertical className="h-3.5 w-3.5" aria-hidden="true" />
                            </span>
                            <span className="truncate">Page {index + 1}</span>
                          </div>
                          {rotation !== 0 ? (
                            <span
                              data-testid={`image-rotation-badge-${index}`}
                              className="shrink-0 rounded border border-accent-border bg-accent-subtle px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-accent-text normal-case tracking-normal leading-none"
                            >
                              {rotation}°
                            </span>
                          ) : null}
                        </div>
                        <div className="relative w-full flex-1 min-h-0 rounded border border-card-border bg-surface overflow-hidden mb-1.5 flex items-center justify-center [container-type:size]">
                          {url && !failedPreviews[key] ? (
                            <img
                              src={url}
                              alt={`Page ${index + 1} — ${file.name}`}
                              loading="lazy"
                              onError={() => setFailedPreviews((prev) => ({ ...prev, [key]: true }))}
                              style={
                                rotation !== 0
                                  ? {
                                      transform: `rotate(${rotation}deg)`,
                                      ...(rotation === 90 || rotation === 270
                                        ? {
                                            width: 'auto',
                                            height: 'auto',
                                            maxWidth: '100cqh',
                                            maxHeight: '100cqw',
                                          }
                                        : {}),
                                    }
                                  : undefined
                              }
                              className={
                                rotation === 90 || rotation === 270
                                  ? 'object-contain transition-transform duration-150'
                                  : 'h-full w-full object-contain transition-transform duration-150'
                              }
                            />
                          ) : failedPreviews[key] ? (
                            <div className="w-full h-full flex flex-col items-center justify-center gap-1 text-muted">
                              <FileImage className="h-6 w-6 opacity-60" aria-hidden="true" />
                              <span className="font-mono text-[10px] uppercase">
                                {file.name.split('.').pop() || 'IMG'}
                              </span>
                            </div>
                          ) : (
                            <div className="w-full h-full flex items-center justify-center text-[10px] text-muted">
                              Loading…
                            </div>
                          )}
                        </div>
                        <div className="min-w-0 px-0.5">
                          <p className="truncate text-[10px] font-semibold text-muted">{file.name}</p>
                          <p className="font-mono text-[10px] tabular-nums text-muted">{formatBytes(file.size)}</p>
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center justify-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleRotate(key, -90)}
                            className={ROTATE_BUTTON_CLASS}
                            aria-label={`Rotate ${file.name} counter-clockwise`}
                            title="Rotate counter-clockwise"
                          >
                            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRotate(key, 90)}
                            className={
                              rotation !== 0 ? ROTATE_BUTTON_ACTIVE_CLASS : ROTATE_BUTTON_CLASS
                            }
                            aria-label={`Rotate ${file.name} clockwise`}
                            title="Rotate clockwise"
                          >
                            <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                          <ReorderControls
                            index={index}
                            count={fileEntries.length}
                            onMoveUp={() => moveFileUp(index)}
                            onMoveDown={() => moveFileDown(index)}
                            onRemove={() => handleRemoveFile(index, key)}
                            moveUpLabel={`Move ${file.name} up`}
                            moveDownLabel={`Move ${file.name} down`}
                            removeLabel={`Remove ${file.name}`}
                            removeTitle="Remove image"
                          />
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          ),
        }}
      />
  )
}
