'use client'

import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { RotateCw, ZoomIn } from 'lucide-react'
import PdfPreviewModal from '@/components/PdfPreviewModal'
import ToolShell, { PreviewAction } from '@/components/tool/ToolShell'
import ZoomDialog from '@/components/tool/ZoomDialog'
import { useFileJob } from '@/hooks/useFileJob'
import { buildSingleFileFormData, submitJob } from '@/lib/api'
import { outputFileName } from '@/lib/filenames'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { PREVIEW_PANE_CLASS } from '@/components/tool/PreviewPane'

type RotateArgs = { file: File; rotation: number }

const rotateSubmitter = ({ file, rotation }: RotateArgs) =>
  submitJob('/api/rotate', buildSingleFileFormData(file, { rotation }))

type RotationFit = { sideways: boolean; scale: number }

/**
 * How to draw a 3:4 page rotated by `angle` inside the preview frame.
 *
 * The frame is 3:4 for a normal page and switches to 4:3 at 90°/270° — exactly the shape of
 * the page once turned. The page keeps one 3:4 layout box; `scale` is the uniform shrink that
 * makes its rotated axis-aligned bounding box fit the frame in both axes. At a quarter turn
 * that scale is exactly the 3:4 → 4:3 transposition, so the rotated page fills the frame; at
 * every other angle `w|cos| + h|sin|` by `w|sin| + h|cos|` is larger than the frame and the
 * scale keeps the whole page visible.
 *
 * Lengths are in units of the frame width (frame = 1 x 4/3, or 1 x 3/4 when sideways), so the
 * maths needs no DOM measurement and cannot disagree with the CSS layout. Keeping the page box
 * constant also keeps the CSS transform transition continuous when the frame flips at 90°/270°.
 */
function rotationFit(angle: number): RotationFit {
  const normalized = ((angle % 360) + 360) % 360
  const quarterTurns = normalized / 90
  const exactQuarterTurn = Math.abs(quarterTurns - Math.round(quarterTurns)) < 1e-9
  const sideways = exactQuarterTurn && Math.round(quarterTurns) % 2 === 1

  const radians = (normalized * Math.PI) / 180
  const cos = Math.abs(Math.cos(radians))
  const sin = Math.abs(Math.sin(radians))

  const frameHeight = sideways ? 3 / 4 : 4 / 3
  const pageWidth = 1
  const pageHeight = 4 / 3

  const boundsWidth = pageWidth * cos + pageHeight * sin
  const boundsHeight = pageWidth * sin + pageHeight * cos

  return {
    sideways,
    scale: Math.min(1, 1 / boundsWidth, frameHeight / boundsHeight),
  }
}

/**
 * A preview frame holding one rotated page. The frame owns the aspect-ratio swap; the page is
 * centred by the flex wrapper and scaled with the rotation so its rotated bounding box always
 * stays inside the frame.
 */
function RotatedStage({
  fileUrl,
  angle,
  fit,
  frameClassName = '',
  frameStyle,
  iframeQuery,
  iframeTitle,
  iframeLoading,
  iframeInteractive = false,
  onClick,
  children,
}: {
  fileUrl: string
  angle: number
  fit: RotationFit
  frameClassName?: string
  frameStyle?: CSSProperties
  iframeQuery: string
  iframeTitle: string
  iframeLoading?: 'eager' | 'lazy'
  iframeInteractive?: boolean
  onClick?: () => void
  children?: ReactNode
}) {
  return (
    <div
      onClick={onClick}
      className={`relative overflow-hidden rounded-lg border border-card-border bg-background ${
        fit.sideways ? 'aspect-[4/3]' : 'aspect-[3/4]'
      } ${frameClassName}`}
      style={frameStyle}
    >
      <div className="absolute inset-0 flex items-center justify-center">
        <div
          className="aspect-[3/4] w-full transition-transform duration-500 ease-out"
          style={{ transform: `scale(${fit.scale}) rotate(${angle}deg)` }}
        >
          <iframe
            loading={iframeLoading}
            src={`${fileUrl}${iframeQuery}`}
            title={iframeTitle}
            className={`absolute inset-0 h-full w-full rounded border-0 ${
              iframeInteractive ? '' : 'pointer-events-none'
            }`}
          />
        </div>
      </div>
      {children}
    </div>
  )
}

export default function RotatePage() {
  const [file, setFile] = useState<File | null>(null)
  const [rotation, setRotation] = useState<number | ''>(90)
  const [isPreviewOpen, setIsPreviewOpen] = useState(false)
  const [fileUrl, setFileUrl] = useState<string | null>(null)
  const [isZoomOpen, setIsZoomOpen] = useState(false)

  // Local object URL for the live preview; revoked when the file changes or the page unmounts.
  useEffect(() => {
    if (!file) {
      setFileUrl(null)
      return
    }
    const url = URL.createObjectURL(file)
    setFileUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  const job = useFileJob<RotateArgs>(rotateSubmitter)
  const angle = rotation === '' ? 0 : rotation
  const fit = rotationFit(angle)
  const invalidAngle = rotation === '' || rotation === 0

  const handleSubmit = async () => {
    if (!file || invalidAngle) return
    await job.submit({ file, rotation })
  }

  const handleReset = () => {
    setFile(null)
    setRotation(90)
    setIsZoomOpen(false)
    setIsPreviewOpen(false)
    job.reset()
  }

  return (
    <>
      <ToolShell
        icon={<RotateCw className="h-5 w-5" />}
        title="Rotate PDF"
        subtitle="Rotate every page to fix orientation."
        file={file}
        onFileAccepted={setFile}
        supportsBatch
        batch={{
          endpoint: '/api/rotate',
          buildFormData: (forFile) => buildSingleFileFormData(forFile, { rotation }),
          concurrency: LIGHT_BATCH_CONCURRENCY,
          operation: 'rotated',
        }}
        onReset={handleReset}
        onRetry={job.reset}
        fileMeta={`${angle}° rotation`}
        job={job}
        onSubmit={handleSubmit}
        submitLabel="Rotate PDF"
        submitDisabled={invalidAngle}
        submitHint={invalidAngle ? 'Enter a non-zero angle to enable rotation.' : undefined}
        dropzoneHint="Rotation applies to every page. Preview updates live before you submit."
        busyMessage="Rotating PDF pages..."
        doneTitle="PDF Rotated!"
        doneBody="Your pages have been rotated. Click below to download."
        downloadLabel="Download Rotated PDF"
        doneActions={<PreviewAction onClick={() => setIsPreviewOpen(true)} />}
        errorTitle="Rotation Failed"
        settings={
          <div className="flex flex-col gap-2 min-w-0">
            <div className="flex items-center justify-between gap-2 min-w-0">
              <span className="text-[13px] font-semibold">01 — Rotation Angle</span>
              <span className="shrink-0 font-mono text-xs tabular-nums text-muted">
                {rotation === '' ? '—' : `${rotation}°`}
              </span>
            </div>
            <div className="flex flex-col gap-3 min-w-0 rounded-xl border border-border bg-background px-3 py-3">
              <input
                type="range"
                min={0}
                max={360}
                step={1}
                value={angle}
                onChange={(event) => setRotation(Number(event.target.value))}
                aria-label="Rotation angle slider (clockwise degrees)"
                className="w-full min-w-0 accent-[var(--accent)] cursor-pointer"
              />
              <div className="flex items-center gap-2 min-w-0">
                <input
                  type="number"
                  min={0}
                  max={360}
                  step={0.5}
                  value={rotation}
                  placeholder="90"
                  onChange={(event) => {
                    const value = event.target.value
                    if (value === '') {
                      setRotation('')
                      return
                    }
                    const parsed = parseFloat(value)
                    if (Number.isNaN(parsed)) {
                      setRotation('')
                      return
                    }
                    setRotation(Math.min(360, Math.max(0, parsed)))
                  }}
                  aria-label="Rotation angle in degrees (clockwise)"
                  className="h-10 w-full min-w-0 rounded-lg border border-border bg-surface px-3 text-sm font-mono tabular-nums text-foreground focus:outline-none focus:border-accent"
                />
                <span className="shrink-0 text-sm text-muted">° clockwise</span>
              </div>
              <p className="text-[11px] leading-snug text-muted">
                Any angle 0–360°. Positive values rotate clockwise. Use decimals (e.g. 37.5°) to
                straighten scans.
              </p>
            </div>
          </div>
        }
        preview={{
          title: '02 — Rotation preview',
          aside: `${angle}°`,
          children: (
            <div className={`${PREVIEW_PANE_CLASS} flex flex-col items-center`}>
              {fileUrl ? (
                <RotatedStage
                  fileUrl={fileUrl}
                  angle={angle}
                  fit={fit}
                  frameClassName="group w-full max-w-[560px] cursor-pointer transition-colors hover:border-accent"
                  iframeQuery="#page=1&toolbar=0&navpanes=0&scrollbar=0&view=Fit"
                  iframeTitle="Rotate Preview Viewport"
                  iframeLoading="lazy"
                  onClick={() => setIsZoomOpen(true)}
                >
                  <div className="absolute inset-0 bg-overlay opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity pointer-events-none">
                    <div className="p-2 rounded-full bg-accent text-accent-foreground">
                      <ZoomIn className="h-4 w-4" />
                    </div>
                  </div>
                </RotatedStage>
              ) : (
                <div className="flex aspect-[3/4] w-full max-w-[560px] items-center justify-center rounded-lg border border-card-border bg-background text-xs text-muted">
                  No document loaded
                </div>
              )}
              <p className="mt-2.5 text-center text-xs text-muted max-w-[40ch]">
                Showing visual layout preview. Output PDF pages will be permanently rotated.
              </p>
            </div>
          ),
        }}
      />

      {job.isDone && job.downloadUrl && (
        <PdfPreviewModal
          isOpen={isPreviewOpen}
          onClose={() => setIsPreviewOpen(false)}
          pdfUrl={job.downloadUrl}
          fileName={outputFileName('rotated', file?.name)}
        />
      )}

      <ZoomDialog
        open={isZoomOpen && Boolean(fileUrl)}
        onClose={() => setIsZoomOpen(false)}
        title="Rotation Live Zoom"
        subtitle="Inspect page layout and rotated reading orientation."
      >
        {fileUrl && (
          <div className="flex h-full w-full items-center justify-center [container-type:size]">
            <RotatedStage
              fileUrl={fileUrl}
              angle={angle}
              fit={fit}
              frameStyle={
                fit.sideways
                  ? { width: 'min(100cqw, 133.333cqh)', height: 'min(75cqw, 100cqh)' }
                  : { width: 'min(100cqw, 75cqh)', height: 'min(133.333cqw, 100cqh)' }
              }
              iframeQuery="#page=1&toolbar=0&navpanes=0"
              iframeTitle="Rotate Zoom Preview Frame"
              iframeInteractive
            />
          </div>
        )}
      </ZoomDialog>
    </>
  )
}
