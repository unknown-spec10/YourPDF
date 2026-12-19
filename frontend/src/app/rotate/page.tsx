'use client'

import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import {
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  RotateCcw,
  RotateCw,
  ZoomIn,
} from 'lucide-react'
import PdfPagePreview from '@/components/pdf/PdfPagePreview'
import { usePdfDocument } from '@/components/pdf/usePdfDocument'
import AlertBanner from '@/components/tool/AlertBanner'
import { PREVIEW_TILE_LIMIT, ScrollableRegion } from '@/components/tool/PreviewPane'
import { PreviewTriggerButton } from '@/components/tool/PreviewTriggerButton'
import ToolShell from '@/components/tool/ToolShell'
import ZoomDialog from '@/components/tool/ZoomDialog'
import { useFileJob } from '@/hooks/useFileJob'
import { useObjectUrl } from '@/hooks/useObjectUrl'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { formatPages } from '@/lib/format'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'

type ApplyTarget = 'all' | 'portrait' | 'landscape'
type PageOrientation = 'portrait' | 'landscape'

const ORIENTATION_SCAN_CONCURRENCY = 6

type RotateArgs = {
  file: File
  pageRotations: Record<string, number>
}

const rotateSubmitter = ({ file, pageRotations }: RotateArgs) =>
  submitJob(
    '/api/v1/rotate',
    buildSingleFileFormData(file, { page_rotations: JSON.stringify(pageRotations) }),
  )

type RotationFit = { sideways: boolean; scale: number }

function normalizeAngle(raw: number): number {
  const rounded = Math.round(raw * 100) / 100
  const mod = rounded % 360
  if (Math.abs(mod) < 1e-9) return 0
  const quarterTurns = mod / 90
  if (Math.abs(quarterTurns - Math.round(quarterTurns)) < 1e-9) {
    return ((Math.round(quarterTurns) * 90) % 360 + 360) % 360
  }
  return mod
}

/**
 * Scale factor to keep a 3:4 page inside a fixed 3:4 grid tile at any angle without clipping.
 */
function tileRotationScale(angle: number): number {
  const radians = (angle * Math.PI) / 180
  const cos = Math.abs(Math.cos(radians))
  const sin = Math.abs(Math.sin(radians))
  const boundsWidth = cos + (4 / 3) * sin
  const boundsHeight = sin + (4 / 3) * cos
  return Math.min(1, 1 / boundsWidth, (4 / 3) / boundsHeight)
}

/**
 * Fit math for the ZoomDialog stage, which swaps between 3:4 and 4:3 on exact quarter turns.
 */
function zoomRotationFit(angle: number): RotationFit {
  const normalized = ((angle % 360) + 360) % 360
  const quarterTurns = normalized / 90
  const exactQuarterTurn = Math.abs(quarterTurns - Math.round(quarterTurns)) < 1e-9
  const sideways = exactQuarterTurn && Math.round(quarterTurns) % 2 === 1

  const radians = (normalized * Math.PI) / 180
  const cos = Math.abs(Math.cos(radians))
  const sin = Math.abs(Math.sin(radians))

  const frameHeight = sideways ? 3 / 4 : 4 / 3
  const boundsWidth = cos + (4 / 3) * sin
  const boundsHeight = sin + (4 / 3) * cos

  return {
    sideways,
    scale: Math.min(1, 1 / boundsWidth, frameHeight / boundsHeight),
  }
}

function RotatedZoomStage({
  fileUrl,
  page,
  angle,
  fit,
  frameStyle,
  previewTitle,
  children,
}: {
  fileUrl: string
  page: number
  angle: number
  fit: RotationFit
  frameStyle?: CSSProperties
  previewTitle: string
  children?: ReactNode
}) {
  return (
    <div
      className={`relative overflow-hidden rounded-lg border border-card-border bg-background ${
        fit.sideways ? 'aspect-[4/3]' : 'aspect-[3/4]'
      }`}
      style={frameStyle}
    >
      <div className="absolute inset-0 flex items-center justify-center">
        <div
          className="relative aspect-[3/4] w-full transition-transform duration-300 ease-out"
          style={{ transform: `scale(${fit.scale}) rotate(${angle}deg)` }}
        >
          <PdfPagePreview source={fileUrl} page={page} title={previewTitle} />
        </div>
      </div>
      {children}
    </div>
  )
}

export default function RotatePage() {
  const [file, setFile] = useState<File | null>(null)
  const [applyTarget, setApplyTarget] = useState<ApplyTarget>('all')
  const [pageBaseRotations, setPageBaseRotations] = useState<Record<number, number>>({})
  const [pageCustomRotations, setPageCustomRotations] = useState<Record<number, number>>({})
  const [customAngle, setCustomAngle] = useState<number | ''>(0)
  const [batchRotation, setBatchRotation] = useState<number>(90)
  const [batchCustomAngle, setBatchCustomAngle] = useState<number>(0)
  const [orientations, setOrientations] = useState<Record<number, PageOrientation>>({})
  const [orientationScanState, setOrientationScanState] = useState<
    'idle' | 'scanning' | 'ready' | 'failed'
  >('idle')
  const [orientationScanRetry, setOrientationScanRetry] = useState(0)
  const scannedDocRef = useRef<PDFDocumentProxy | null>(null)
  const [windowIndex, setWindowIndex] = useState(0)
  const [zoomPage, setZoomPage] = useState<number | null>(null)

  const fileUrl = useObjectUrl(file)
  const {
    doc,
    pageCount,
    error: docError,
    isEncrypted,
    loading: docLoading,
  } = usePdfDocument(fileUrl)
  const job = useFileJob<RotateArgs>(rotateSubmitter)

  const needsOrientations = applyTarget !== 'all'

  // Reset cached orientations whenever the loaded PDF document or page count changes.
  useEffect(() => {
    scannedDocRef.current = null
    setOrientations({})
    setOrientationScanState('idle')
  }, [doc, pageCount])

  // Lazily inspect page viewports with bounded concurrency only when Portrait/Landscape is selected.
  useEffect(() => {
    if (!doc || pageCount <= 0 || !needsOrientations) return
    if (scannedDocRef.current === doc) return

    setOrientationScanState('scanning')
    let cancelled = false
    let failed = false
    const inspect = async () => {
      const detected: Record<number, PageOrientation> = {}
      let nextPage = 1
      const workerCount = Math.min(ORIENTATION_SCAN_CONCURRENCY, pageCount)

      const worker = async () => {
        while (!cancelled && !failed) {
          const pageNum = nextPage
          if (pageNum > pageCount) return
          nextPage += 1

          try {
            const pdfPage = await doc.getPage(pageNum)
            try {
              if (cancelled || failed) return
              const viewport = pdfPage.getViewport({ scale: 1 })
              detected[pageNum] = viewport.width > viewport.height ? 'landscape' : 'portrait'
            } finally {
              // Safe on proxies shared with thumbnails: pdf.js defers cleanup while
              // render tasks are active and retries once they finish.
              pdfPage.cleanup?.()
            }
          } catch (error) {
            failed = true
            throw error
          }
        }
      }

      await Promise.all(Array.from({ length: workerCount }, () => worker()))

      if (!cancelled) {
        scannedDocRef.current = doc
        setOrientations(detected)
        setOrientationScanState('ready')
      }
    }
    void inspect().catch(() => {
      if (!cancelled) {
        scannedDocRef.current = null
        setOrientations({})
        setOrientationScanState('failed')
      }
    })
    return () => {
      cancelled = true
    }
  }, [doc, pageCount, needsOrientations, orientationScanRetry])

  // Targeted (Portrait/Landscape) actions stay unavailable until the deferred
  // orientation scan for the current document has completed — targets computed
  // from an unscanned/failed document would silently rotate the wrong pages.
  const orientationsReady = !needsOrientations || orientationScanState === 'ready'

  const effectiveAngleFor = (pageNum: number): number =>
    normalizeAngle((pageBaseRotations[pageNum] ?? 0) + (pageCustomRotations[pageNum] ?? 0))

  const targetPages = useMemo(() => {
    if (pageCount <= 0) return []
    // Until the scan is ready there are no known targets — never fall back to
    // guessing 'portrait' for unscanned pages.
    if (applyTarget !== 'all' && orientationScanState !== 'ready') return []
    const pages: number[] = []
    for (let p = 1; p <= pageCount; p++) {
      if (applyTarget === 'all') {
        pages.push(p)
      } else {
        const orientation = orientations[p] ?? 'portrait'
        if (orientation === applyTarget) pages.push(p)
      }
    }
    return pages
  }, [pageCount, applyTarget, orientations, orientationScanState])

  const nonZeroPageRotations = useMemo(() => {
    const map: Record<string, number> = {}
    for (let p = 1; p <= pageCount; p++) {
      const angle = normalizeAngle(
        (pageBaseRotations[p] ?? 0) + (pageCustomRotations[p] ?? 0),
      )
      if (angle !== 0) {
        map[String(p)] = angle
      }
    }
    return map
  }, [pageCount, pageBaseRotations, pageCustomRotations])

  const { portraitCount, landscapeCount } = useMemo(() => {
    if (orientationScanState !== 'ready' || pageCount <= 0) {
      return { portraitCount: 0, landscapeCount: 0 }
    }
    let portrait = 0
    let landscape = 0
    for (let p = 1; p <= pageCount; p++) {
      if ((orientations[p] ?? 'portrait') === 'landscape') {
        landscape += 1
      } else {
        portrait += 1
      }
    }
    return { portraitCount: portrait, landscapeCount: landscape }
  }, [orientationScanState, pageCount, orientations])

  const rotatedCount = Object.keys(nonZeroPageRotations).length
  const isSingleFile = Boolean(file)
  const presetDisabled =
    isSingleFile && (pageCount === 0 || !orientationsReady || targetPages.length === 0)
  // Batch mode mirrors single-file: presets add to a base angle, the custom
  // slider is a fine-tune offset on top. Effective 0/360 is a no-op submission.
  const effectiveBatchRotation = normalizeAngle(batchRotation + batchCustomAngle)
  const invalidBatchRotation = effectiveBatchRotation === 0
  const submitDisabled = isSingleFile ? rotatedCount === 0 : invalidBatchRotation
  // An empty custom-angle input is equivalent to 0, not an edit of its own.
  const customAngleDirty = (customAngle === '' ? 0 : customAngle) !== 0
  const canReset = isSingleFile
    ? rotatedCount > 0 || customAngleDirty
    : effectiveBatchRotation !== 90 || batchCustomAngle !== 0
  const hasUnsavedChanges = isSingleFile && !job.isDone && (rotatedCount > 0 || customAngleDirty)

  const totalWindows = Math.max(1, Math.ceil(pageCount / PREVIEW_TILE_LIMIT))
  const safeWindow = Math.min(windowIndex, totalWindows - 1)
  const windowStart = pageCount > 0 ? safeWindow * PREVIEW_TILE_LIMIT + 1 : 0
  const windowEnd = pageCount > 0 ? Math.min(pageCount, windowStart + PREVIEW_TILE_LIMIT - 1) : 0
  const visiblePages = useMemo(() => {
    if (pageCount <= 0) return []
    return Array.from(
      { length: windowEnd - windowStart + 1 },
      (_, idx) => windowStart + idx,
    )
  }, [pageCount, windowStart, windowEnd])

  const rotateSinglePage = (pageNum: number, delta: number) => {
    setPageBaseRotations((prev) => ({
      ...prev,
      [pageNum]: normalizeAngle((prev[pageNum] ?? 0) + delta),
    }))
  }

  const applyPreset = (delta: number) => {
    if (!isSingleFile) {
      setBatchRotation((prev) => normalizeAngle(prev + delta))
      return
    }
    if (!orientationsReady || targetPages.length === 0) return
    setPageBaseRotations((prev) => {
      const next = { ...prev }
      for (const p of targetPages) {
        next[p] = normalizeAngle((next[p] ?? 0) + delta)
      }
      return next
    })
  }

  const applyCustomAngleValue = (nextValue: number | '') => {
    if (isSingleFile && (!orientationsReady || targetPages.length === 0)) return
    setCustomAngle(nextValue)
    const numeric = nextValue === '' ? 0 : nextValue
    if (!isSingleFile) {
      setBatchCustomAngle(numeric)
      return
    }
    setPageCustomRotations((prev) => {
      const next = { ...prev }
      for (const p of targetPages) {
        next[p] = numeric
      }
      return next
    })
  }

  const handleResetRotations = () => {
    setPageBaseRotations({})
    setPageCustomRotations({})
    setCustomAngle(0)
    if (!isSingleFile) {
      // Restore the valid default (90°) — resetting to 0 would strand batch
      // submission in the invalid no-op state.
      setBatchRotation(90)
      setBatchCustomAngle(0)
    }
  }

  const handleFileAccepted = (nextFile: File) => {
    setFile(nextFile)
    setApplyTarget('all')
    setPageBaseRotations({})
    setPageCustomRotations({})
    setCustomAngle(0)
    setOrientations({})
    setWindowIndex(0)
    setZoomPage(null)
    job.reset()
  }

  const handleSubmit = async () => {
    if (!file || rotatedCount === 0) return
    await job.submit({ file, pageRotations: nonZeroPageRotations })
  }

  const handleBatchEscalate = () => {
    const numericCustom = customAngle === '' ? 0 : customAngle
    const firstNonZeroBase =
      Object.values(pageBaseRotations).find((angle) => normalizeAngle(angle) !== 0) ?? 0
    const carriedEffective = normalizeAngle(firstNonZeroBase + numericCustom)
    // Preserve an explicit 360-degree carry (e.g. 180 + 180): only fall back to the
    // 90-degree batch default when the user changed nothing at all.
    if (carriedEffective !== 0 || firstNonZeroBase !== 0 || numericCustom !== 0) {
      setBatchRotation(normalizeAngle(firstNonZeroBase))
      setBatchCustomAngle(numericCustom)
      setCustomAngle(numericCustom)
    } else {
      setBatchRotation(90)
      setBatchCustomAngle(0)
      setCustomAngle(0)
    }
    setFile(null)
    setApplyTarget('all')
    setPageBaseRotations({})
    setPageCustomRotations({})
    setOrientations({})
    setWindowIndex(0)
    setZoomPage(null)
    job.reset()
  }

  const handleReset = () => {
    setFile(null)
    setApplyTarget('all')
    setPageBaseRotations({})
    setPageCustomRotations({})
    setCustomAngle(0)
    setBatchRotation(90)
    setBatchCustomAngle(0)
    setOrientations({})
    setWindowIndex(0)
    setZoomPage(null)
    job.reset()
  }

  const fileMeta =
    pageCount > 0
      ? `${formatPages(pageCount)} · ${formatPages(rotatedCount)} rotated`
      : docLoading
        ? 'reading…'
        : undefined

  const zoomAngle = zoomPage !== null ? effectiveAngleFor(zoomPage) : 0
  const zoomFit = zoomRotationFit(zoomAngle)

  return (
    <>
      <ToolShell
        icon={<RotateCw className="h-5 w-5" />}
        title="Rotate PDF"
        subtitle="Rotate all pages or individual pages to fix orientation."
        file={file}
        onFileAccepted={handleFileAccepted}
        supportsBatch
        batch={{
          endpoint: '/api/v1/rotate',
          buildFormData: (forFile) =>
            buildSingleFileFormData(forFile, { rotation: effectiveBatchRotation }),
          concurrency: LIGHT_BATCH_CONCURRENCY,
          operation: 'rotated',
        }}
        onReset={handleReset}
        onBatchEscalate={handleBatchEscalate}
        onRetry={job.reset}
        hasUnsavedChanges={hasUnsavedChanges}
        fileMeta={fileMeta}
        job={job}
        onSubmit={handleSubmit}
        submitLabel="Rotate PDF"
        submitDisabled={submitDisabled}
        submitHint={
          submitDisabled
            ? isSingleFile
              ? docError
                ? isEncrypted
                  ? 'Unlock this PDF before rotating its pages.'
                  : 'Choose a valid PDF to enable rotation.'
                : 'Rotate at least one page to enable submission.'
              : 'Choose a non-zero rotation angle (0° and 360° are no-ops).'
            : undefined
        }
        dropzoneHint="Rotate individual pages or filtered groups with quick 90° presets. Live thumbnails update before you submit."
        busyMessage="Rotating PDF pages..."
        doneTitle="PDF Rotated!"
        doneBody="Your pages have been rotated. Click below to download."
        downloadLabel="Download Rotated PDF"
        enablePdfPreview
        previewFileName={outputFileName('rotated', file?.name)}
        mobileLayout="canvas-first"
        mobileSettingsLabel="Rotation settings"
        mobileQuickBar={
          <div
            data-testid="rotate-mobile-quick-bar"
            className="flex flex-wrap items-center justify-between gap-2 py-0.5"
          >
            <div
              role="group"
              aria-label="Quick bulk rotation"
              className="flex flex-wrap items-center gap-1.5"
            >
              <button
                type="button"
                disabled={presetDisabled}
                onClick={() => applyPreset(-90)}
                className="inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border bg-surface px-3 py-1 text-xs font-semibold text-muted transition-colors hover:border-accent/50 hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:border-border disabled:hover:text-muted"
              >
                -90°
              </button>
              <button
                type="button"
                disabled={presetDisabled}
                onClick={() => applyPreset(90)}
                className="inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border bg-surface px-3 py-1 text-xs font-semibold text-muted transition-colors hover:border-accent/50 hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:border-border disabled:hover:text-muted"
              >
                +90°
              </button>
              <button
                type="button"
                disabled={presetDisabled}
                onClick={() => applyPreset(180)}
                className="inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border bg-surface px-3 py-1 text-xs font-semibold text-muted transition-colors hover:border-accent/50 hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:border-border disabled:hover:text-muted"
              >
                180°
              </button>
              <button
                type="button"
                disabled={!canReset}
                onClick={handleResetRotations}
                className="inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border bg-transparent px-3 py-1 text-xs font-semibold text-muted transition-colors hover:border-accent/50 hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:border-border disabled:hover:text-muted"
              >
                Reset all
              </button>
            </div>
            <span
              data-testid="rotate-mobile-count"
              className="font-mono text-xs tabular-nums text-muted"
            >
              {pageCount > 0 ? `${formatPages(rotatedCount)} rotated` : '—'}
            </span>
          </div>
        }
        errorTitle="Rotation Failed"
        settings={
          <div className="flex flex-col gap-2.5 min-w-0">
            <div className="flex items-center justify-between gap-2 min-w-0">
              <span className="font-mono text-xs uppercase tracking-wider text-muted">
                01 — Rotation controls
              </span>
              <button
                type="button"
                onClick={handleResetRotations}
                disabled={!canReset}
                className="shrink-0 text-xs font-medium text-muted hover:text-accent disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors"
              >
                Reset all
              </button>
            </div>

            <div className="flex flex-col gap-4 min-w-0 rounded-xl border border-card-border bg-surface p-3.5 sm:p-4">
              {isSingleFile ? (
                <div>
                  <span className="block text-xs font-medium text-foreground mb-2">Apply to</span>
                  <div
                    role="group"
                    aria-label="Apply rotation to"
                    className="grid grid-cols-3 gap-1 p-1 rounded-lg border border-border bg-background"
                  >
                    {(
                      [
                        {
                          id: 'all',
                          label:
                            orientationScanState === 'ready' && pageCount > 0
                              ? `All (${pageCount})`
                              : 'All',
                        },
                        {
                          id: 'portrait',
                          label:
                            orientationScanState === 'ready' && pageCount > 0
                              ? `Portrait (${portraitCount})`
                              : 'Portrait',
                        },
                        {
                          id: 'landscape',
                          label:
                            orientationScanState === 'ready' && pageCount > 0
                              ? `Landscape (${landscapeCount})`
                              : 'Landscape',
                        },
                      ] as const
                    ).map((option) => {
                      const active = applyTarget === option.id
                      return (
                        <button
                          key={option.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setApplyTarget(option.id)}
                          className={`py-1.5 px-1 text-xs font-medium tabular-nums rounded-md transition-colors cursor-pointer ${
                            active
                              ? 'bg-surface-2 text-foreground shadow-sm'
                              : 'text-muted hover:text-foreground'
                          }`}
                        >
                          {option.label}
                        </button>
                      )
                    })}
                  </div>
                  {needsOrientations && orientationScanState === 'scanning' && (
                    <p className="mt-2 text-xs text-muted">Detecting page orientations…</p>
                  )}
                  {needsOrientations &&
                    orientationScanState === 'ready' &&
                    targetPages.length === 0 && (
                      <AlertBanner tone="warning" className="mt-2">
                        No {applyTarget} pages in this document.{' '}
                        <button
                          type="button"
                          onClick={() => setApplyTarget('all')}
                          className="font-semibold underline underline-offset-2 hover:text-accent-hover cursor-pointer"
                        >
                          Switch to All
                        </button>
                      </AlertBanner>
                    )}
                  {needsOrientations && orientationScanState === 'failed' && (
                    <AlertBanner tone="warning" className="mt-2">
                      Couldn’t detect page orientations for this document, so Portrait/Landscape
                      targeting is paused.{' '}
                      <button
                        type="button"
                        onClick={() => {
                          scannedDocRef.current = null
                          setOrientationScanRetry((retry) => retry + 1)
                        }}
                        className="font-semibold underline underline-offset-2 hover:text-accent-hover"
                      >
                        Retry detection
                      </button>
                    </AlertBanner>
                  )}
                </div>
              ) : (
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-foreground">Batch rotation</span>
                  <span className="font-mono tabular-nums text-muted">{effectiveBatchRotation}°</span>
                </div>
              )}

              <div>
                <span className="block text-xs font-medium text-foreground mb-2">
                  Quick presets
                </span>
                <div className="grid grid-cols-3 gap-2">
                  <button
                    type="button"
                    disabled={presetDisabled}
                    onClick={() => applyPreset(-90)}
                    className="flex flex-col items-center justify-center gap-1.5 py-2.5 px-2 rounded-lg border border-border bg-background hover:bg-surface-2 text-xs font-medium text-foreground disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors"
                  >
                    <RotateCcw className="h-4 w-4 text-muted" aria-hidden="true" />
                    <span>Rotate Left</span>
                  </button>
                  <button
                    type="button"
                    disabled={presetDisabled}
                    onClick={() => applyPreset(90)}
                    className="flex flex-col items-center justify-center gap-1.5 py-2.5 px-2 rounded-lg border border-border bg-background hover:bg-surface-2 text-xs font-medium text-foreground disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors"
                  >
                    <RotateCw className="h-4 w-4 text-muted" aria-hidden="true" />
                    <span>Rotate Right</span>
                  </button>
                  <button
                    type="button"
                    disabled={presetDisabled}
                    onClick={() => applyPreset(180)}
                    className="flex flex-col items-center justify-center gap-1.5 py-2.5 px-2 rounded-lg border border-border bg-background hover:bg-surface-2 text-xs font-medium text-foreground disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors"
                  >
                    <RefreshCw className="h-4 w-4 text-muted" aria-hidden="true" />
                    <span>180°</span>
                  </button>
                </div>
              </div>

              <div className="pt-3 border-t border-border">
                <div className="flex items-center justify-between gap-2 mb-2.5">
                  <label
                    htmlFor="custom-angle-input"
                    className="text-xs font-medium text-foreground"
                  >
                    Custom angle
                  </label>
                  <div className="flex items-center gap-1.5">
                    <input
                      id="custom-angle-input"
                      type="number"
                      min={-45}
                      max={45}
                      step={0.5}
                      value={customAngle}
                      disabled={presetDisabled}
                      onChange={(event) => {
                        const raw = event.target.value
                        if (raw === '') {
                          applyCustomAngleValue('')
                          return
                        }
                        const parsed = parseFloat(raw)
                        if (Number.isNaN(parsed)) {
                          applyCustomAngleValue('')
                          return
                        }
                        applyCustomAngleValue(Math.max(-45, Math.min(45, parsed)))
                      }}
                      aria-label="Custom rotation angle in degrees (clockwise)"
                      className="w-16 px-2 py-1 text-right text-xs font-mono tabular-nums rounded-md border border-input-border bg-background text-foreground focus:outline-none focus:border-accent disabled:opacity-40 disabled:cursor-not-allowed"
                    />
                    <span className="text-xs text-muted shrink-0">° clockwise</span>
                  </div>
                </div>
                <input
                  id="custom-angle-slider"
                  type="range"
                  min={-45}
                  max={45}
                  step={0.5}
                  value={customAngle === '' ? 0 : customAngle}
                  disabled={presetDisabled}
                  onChange={(event) => applyCustomAngleValue(Number(event.target.value))}
                  aria-label="Custom rotation angle slider"
                  className="w-full min-w-0 accent-[var(--accent)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                />
                <p className="text-[11px] leading-relaxed text-muted mt-2">
                  Fine-tune angle (-45° to 45°) to straighten crooked scans.
                </p>
              </div>
            </div>
          </div>
        }
        preview={{
          title: '02 — Page preview',
          aside: pageCount > 0 ? formatPages(pageCount) : docLoading ? 'Loading…' : undefined,
          children: (
            <ScrollableRegion variant="pdf" aria-label="Rotation preview">
              {fileUrl && visiblePages.length > 0 ? (
                <div className="flex flex-col gap-4">
                  {totalWindows > 1 && (
                    <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2 text-xs">
                      <span className="font-mono tabular-nums text-muted">
                        Pages {windowStart}–{windowEnd} of {pageCount}
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setWindowIndex((w) => Math.max(0, w - 1))}
                          disabled={safeWindow === 0}
                          aria-label="Previous pages"
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-border bg-surface text-foreground hover:bg-surface-2 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors"
                        >
                          <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Prev</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setWindowIndex((w) => Math.min(totalWindows - 1, w + 1))
                          }
                          disabled={safeWindow >= totalWindows - 1}
                          aria-label="Next pages"
                          className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-border bg-surface text-foreground hover:bg-surface-2 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors"
                        >
                          <span>Next</span>
                          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
                    {visiblePages.map((pageNum) => {
                      const pageAngle = effectiveAngleFor(pageNum)
                      const isRotated = pageAngle !== 0
                      const scale = tileRotationScale(pageAngle)
                      return (
                        <div key={pageNum} className="flex flex-col min-w-0">
                          <PreviewTriggerButton
                            onClick={() => setZoomPage(pageNum)}
                            aria-label={`Zoom Page ${pageNum} preview (${pageAngle}°)`}
                            className={`relative aspect-[3/4] w-full rounded-lg border bg-background p-2.5 flex items-center justify-center overflow-hidden transition-colors ${
                              isRotated
                                ? 'border-[var(--accent-border)]'
                                : 'border-card-border hover:border-border'
                            }`}
                          >
                            {isRotated && (
                              <span className="absolute top-2 right-2 z-10 px-1.5 py-0.5 rounded bg-accent text-[10px] font-mono font-semibold tabular-nums text-accent-foreground">
                                {pageAngle}°
                              </span>
                            )}
                            <div
                              className="relative aspect-[3/4] w-full transition-transform duration-200 ease-out"
                              style={{ transform: `scale(${scale}) rotate(${pageAngle}deg)` }}
                            >
                              <PdfPagePreview
                                source={fileUrl}
                                page={pageNum}
                                title={`Page ${pageNum}`}
                              />
                            </div>
                          </PreviewTriggerButton>

                          <div className="flex items-center justify-between gap-1 mt-2 px-0.5">
                            <span className="text-xs font-medium text-foreground truncate">
                              Page {pageNum}
                            </span>
                            <div className="flex items-center gap-0.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => rotateSinglePage(pageNum, -90)}
                                aria-label={`Rotate Page ${pageNum} Left`}
                                title="Rotate Left"
                                className="p-1 text-muted hover:text-foreground hover:bg-surface-2 rounded transition-colors cursor-pointer"
                              >
                                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                onClick={() => rotateSinglePage(pageNum, 90)}
                                aria-label={`Rotate Page ${pageNum} Right`}
                                title="Rotate Right"
                                className="p-1 text-muted hover:text-foreground hover:bg-surface-2 rounded transition-colors cursor-pointer"
                              >
                                <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setZoomPage(pageNum)}
                                aria-label={`Zoom Page ${pageNum}`}
                                title="Zoom"
                                className="p-1 text-muted hover:text-foreground hover:bg-surface-2 rounded transition-colors cursor-pointer"
                              >
                                <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
                              </button>
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              ) : docError ? (
                <div className="mx-auto flex w-full max-w-md flex-col items-center gap-4 py-8 text-center">
                  <AlertBanner tone="danger" className="w-full">
                    {docError}
                  </AlertBanner>
                  <div className="flex flex-wrap items-center justify-center gap-2.5">
                    <button
                      type="button"
                      onClick={handleReset}
                      className="inline-flex h-10 items-center justify-center gap-2 rounded-xl bg-accent px-5 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent-hover cursor-pointer"
                    >
                      <span>Choose another file</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex aspect-[3/4] w-full max-w-[320px] mx-auto items-center justify-center rounded-lg border border-card-border bg-background text-xs text-muted">
                  {docLoading ? 'Loading page thumbnails…' : 'No document loaded'}
                </div>
              )}
            </ScrollableRegion>
          ),
        }}
      />

      <ZoomDialog
        open={zoomPage !== null && Boolean(fileUrl)}
        onClose={() => setZoomPage(null)}
        title={zoomPage !== null ? `Page ${zoomPage} preview` : 'Rotation Live Zoom'}
        subtitle={
          zoomPage !== null
            ? `Inspect layout and rotated reading orientation (${zoomAngle}°).`
            : 'Inspect page layout and rotated reading orientation.'
        }
      >
        {fileUrl && zoomPage !== null && (
          <div className="flex h-full w-full items-center justify-center [container-type:size]">
            <RotatedZoomStage
              fileUrl={fileUrl}
              page={zoomPage}
              angle={zoomAngle}
              fit={zoomFit}
              frameStyle={
                zoomFit.sideways
                  ? { width: 'min(100cqw, 133.333cqh)', height: 'min(75cqw, 100cqh)' }
                  : { width: 'min(100cqw, 75cqh)', height: 'min(133.333cqw, 100cqh)' }
              }
              previewTitle={`Page ${zoomPage} Zoom Preview`}
            />
          </div>
        )}
      </ZoomDialog>
    </>
  )
}
