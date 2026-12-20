'use client'

import { useState } from 'react'
import { Type } from 'lucide-react'
import ImageResultCompare from '@/components/compare/ImageResultCompare'
import ImageSourcePreview from '@/components/tool/ImageSourcePreview'
import MobileQuickBar, { MobileQuickPill } from '@/components/tool/MobileQuickBar'
import ToolShell from '@/components/tool/ToolShell'
import WatermarkSettings from '@/components/tool/WatermarkSettings'
import { useFileJob } from '@/hooks/useFileJob'
import { useWatermarkSettings } from '@/hooks/useWatermarkSettings'
import { submitJob } from '@/lib/api'
import { LIGHT_BATCH_CONCURRENCY } from '@/lib/limits'
import { IMAGE_ACCEPT } from '@/lib/uploads'
import {
  appendBaseWatermarkFormData,
  getWatermarkSubmitHint,
  POSITION_LABEL,
  previewFontSize,
  selectMobileWatermarkMode,
  type BaseWatermarkArgs,
  type WatermarkColorOption,
  type WatermarkMode,
  type WatermarkPosition,
} from '@/lib/watermark'
import {
  WATERMARK_FONT_CSS,
  resolvePreviewHex,
  type WatermarkFontFamily,
} from '@/lib/watermarkTypography'

type WatermarkImageArgs = BaseWatermarkArgs & {
  file: File
}

const COLOR_OPTIONS: WatermarkColorOption[] = [
  { value: 'red', label: 'Red', hex: '#FF0000' },
  { value: 'green', label: 'Green', hex: '#00FF00' },
  { value: 'blue', label: 'Blue', hex: '#0000FF' },
  { value: 'gray', label: 'Gray', hex: '#808080' },
  { value: 'black', label: 'Black', hex: '#000000' },
  { value: 'white', label: 'White', hex: '#FFFFFF' },
]

const COLOR_HEX: Record<string, string> = Object.fromEntries(
  COLOR_OPTIONS.map((opt) => [opt.value, opt.hex]),
)

const POSITION_FLEX_CLASS: Record<WatermarkPosition, string> = {
  'top-left': 'items-start justify-start',
  'top-center': 'items-start justify-center',
  'top-right': 'items-start justify-end',
  'middle-left': 'items-center justify-start',
  center: 'items-center justify-center',
  'middle-right': 'items-center justify-end',
  'bottom-left': 'items-end justify-start',
  'bottom-center': 'items-end justify-center',
  'bottom-right': 'items-end justify-end',
}

function buildWatermarkImageFormData(file: File, args: BaseWatermarkArgs): FormData {
  return appendBaseWatermarkFormData(new FormData(), file, args)
}

const watermarkImageSubmitter = ({ file, ...rest }: WatermarkImageArgs) =>
  submitJob('/api/v1/image/watermark', buildWatermarkImageFormData(file, rest))

interface WatermarkImageOverlayProps {
  mode: WatermarkMode
  text: string
  color: string
  fontSize: number
  fontFamily: WatermarkFontFamily
  isBold: boolean
  isItalic: boolean
  imageUrl: string | null
  onImageError?: () => void
  imageScale: number
  opacity: number
  rotation: number
  position: WatermarkPosition
  tile: boolean
}

function WatermarkImageOverlay({
  mode,
  text,
  color,
  fontSize,
  fontFamily,
  isBold,
  isItalic,
  imageUrl,
  onImageError,
  imageScale,
  opacity,
  rotation,
  position,
  tile,
}: WatermarkImageOverlayProps) {
  const hasStamp = mode === 'image' ? Boolean(imageUrl) : Boolean(text.trim())
  if (!hasStamp) return null

  const hexColor = resolvePreviewHex(color, COLOR_HEX)
  const typographyStyle = {
    fontFamily: WATERMARK_FONT_CSS[fontFamily],
    fontWeight: isBold ? 700 : 400,
    fontStyle: isItalic ? ('italic' as const) : ('normal' as const),
  }
  const stampTransform = {
    opacity,
    transform: `rotate(${rotation}deg)`,
    transformOrigin: 'center center',
  } as const
  const imageWidth = `${Math.round(imageScale * 100)}cqw`

  if (tile) {
    const maxCellPt = Math.max(10, Math.round(220 / Math.max(8, text.trim().length)))
    const tileFontPt = Math.min(fontSize, 32, maxCellPt)
    const tileStamp =
      mode === 'image' && imageUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={imageUrl}
          alt=""
          onError={onImageError}
          className="max-w-[90%] max-h-[90%] object-contain select-none"
          style={{ width: imageWidth, ...stampTransform }}
        />
      ) : (
        <span
          className="select-none text-center whitespace-nowrap leading-tight"
          style={{
            ...typographyStyle,
            color: hexColor,
            fontSize: previewFontSize(tileFontPt),
            ...stampTransform,
          }}
        >
          {text}
        </span>
      )

    return (
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 grid grid-cols-3 grid-rows-3 place-items-center overflow-hidden p-1"
      >
        {Array.from({ length: 9 }).map((_, idx) => (
          <div key={idx} className="flex items-center justify-center w-full h-full overflow-hidden">
            {tileStamp}
          </div>
        ))}
      </div>
    )
  }

  return (
    <div
      aria-hidden="true"
      className={`pointer-events-none absolute inset-0 flex overflow-hidden p-[5%] ${POSITION_FLEX_CLASS[position]}`}
    >
      {mode === 'image' && imageUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={imageUrl}
          alt=""
          onError={onImageError}
          className="h-auto max-h-full object-contain select-none"
          style={{ width: imageWidth, ...stampTransform }}
        />
      ) : (
        <span
          className="select-none whitespace-nowrap leading-tight"
          style={{
            ...typographyStyle,
            color: hexColor,
            fontSize: previewFontSize(fontSize),
            ...stampTransform,
          }}
        >
          {text}
        </span>
      )}
    </div>
  )
}

const IMAGE_CONTROL_IDS = {
  text: 'wm-text',
  opacity: 'wm-opacity',
  rotation: 'wm-rotation',
  imageScale: 'wm-image-scale',
  fontSize: 'wm-font-size',
}

export default function WatermarkImagePage() {
  const [file, setFile] = useState<File | null>(null)
  const watermark = useWatermarkSettings({
    defaultText: 'Your Watermark',
    defaultRotation: 0,
    defaultBold: true,
  })
  const job = useFileJob<WatermarkImageArgs>(watermarkImageSubmitter)
  const [mobileSettingsOpen, setMobileSettingsOpen] = useState(false)

  const handleSubmit = async () => {
    if (!file || !watermark.hasWatermarkContent) return
    await job.submit({
      file,
      ...watermark.baseArgs,
    })
  }

  const handleReset = () => {
    setFile(null)
    setMobileSettingsOpen(false)
    job.reset()
    watermark.resetWatermark()
  }

  const handleBatchEscalate = () => {
    setFile(null)
    setMobileSettingsOpen(false)
    job.reset()
  }

  const handleMobileModeSelect = (nextMode: WatermarkMode) => {
    selectMobileWatermarkMode(nextMode, {
      imageFile: watermark.imageFile,
      setMode: watermark.setMode,
      setMobileSettingsOpen,
    })
  }

  const positionLabel = watermark.tile ? 'Mosaic (Tile)' : POSITION_LABEL[watermark.position]
  const hasUnsavedChanges = Boolean(file) && !job.isDone && watermark.isModified

  return (
    <ToolShell
      icon={<Type className="h-5 w-5" />}
      title="Watermark Image"
      subtitle="Stamp custom text or logo watermarks onto your image files."
      accept={IMAGE_ACCEPT}
      dropzoneText="Drop your image file here to watermark"
      dropzoneHint="Add text or a logo image, choose 9-point placement or mosaic tiling, and preview live."
      replaceAccept=".jpg,.jpeg,.png,.webp,.heic,.heif,.avif"
      file={file}
      onFileAccepted={setFile}
      supportsBatch
      batch={{
        endpoint: '/api/v1/image/watermark',
        buildFormData: (forFile) => buildWatermarkImageFormData(forFile, watermark.baseArgs),
        concurrency: LIGHT_BATCH_CONCURRENCY,
        operation: 'watermarked',
      }}
      onReset={handleReset}
      onBatchEscalate={handleBatchEscalate}
      onRetry={job.reset}
      hasUnsavedChanges={hasUnsavedChanges}
      fileMeta={`${positionLabel} · ${Math.round(watermark.opacity * 100)}%`}
      job={job}
      onSubmit={handleSubmit}
      submitLabel="Apply watermark"
      submitDisabled={!watermark.hasWatermarkContent || !watermark.isHexValid}
      submitHint={getWatermarkSubmitHint(watermark.mode, watermark.hasWatermarkContent)}
      busyMessage="Stamping watermark on image..."
      doneTitle="Watermarking complete"
      doneBody="Your watermarked image is ready. Preview it below, then download."
      downloadLabel="Download image"
      mobileLayout="canvas-first"
      mobileSettingsLabel="Watermark settings"
      mobileSettingsOpen={mobileSettingsOpen}
      onMobileSettingsOpenChange={setMobileSettingsOpen}
      mobileQuickBar={
        <MobileQuickBar
          testId="watermark-image-mobile-quick-bar"
          groupLabel="Watermark quick controls"
          summary={`${watermark.tile ? 'Mosaic' : POSITION_LABEL[watermark.position]} · ${Math.round(watermark.opacity * 100)}%`}
          summaryTestId="watermark-image-mobile-summary"
        >
          <MobileQuickPill
            pressed={watermark.mode === 'text'}
            onClick={() => handleMobileModeSelect('text')}
          >
            Text
          </MobileQuickPill>
          <MobileQuickPill
            pressed={watermark.mode === 'image'}
            onClick={() => handleMobileModeSelect('image')}
          >
            Image
          </MobileQuickPill>
          <MobileQuickPill
            pressed={watermark.tile}
            onClick={() => watermark.setTile((prev) => !prev)}
          >
            Mosaic
          </MobileQuickPill>
        </MobileQuickBar>
      }
      doneCompare={
        <ImageResultCompare
          beforeFile={file}
          afterBlob={job.resultBlob}
          alt="Watermarked image"
        />
      }
      errorTitle="Processing failed"
      settings={
        <WatermarkSettings
          settings={watermark}
          headerLabel="Watermark"
          colorOptions={COLOR_OPTIONS}
          textPlaceholder="Enter watermark text"
          textMaxLength={200}
          controlIds={IMAGE_CONTROL_IDS}
        />
      }
      preview={{
        title: 'Live preview',
        aside: positionLabel,
        children: (
          <ImageSourcePreview
            file={file}
            ariaLabel="Watermark image preview"
            alt="Watermark preview"
            imgClassName="rounded-md"
            overlay={
              <WatermarkImageOverlay
                mode={watermark.mode}
                text={watermark.text}
                color={watermark.effectiveColor}
                fontSize={watermark.fontSize}
                fontFamily={watermark.fontFamily}
                isBold={watermark.isBold}
                isItalic={watermark.isItalic}
                imageUrl={watermark.imageUrl}
                onImageError={watermark.handleImagePreviewError}
                imageScale={watermark.imageScale}
                opacity={watermark.opacity}
                rotation={watermark.rotation}
                position={watermark.position}
                tile={watermark.tile}
              />
            }
          />
        ),
      }}
    />
  )
}
