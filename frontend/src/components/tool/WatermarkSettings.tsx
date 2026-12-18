'use client'

import type { ReactNode } from 'react'
import { ImagePlus, Loader2, Upload } from 'lucide-react'
import FormField from '@/components/tool/FormField'
import SegmentedControl from '@/components/tool/SegmentedControl'
import type { UseWatermarkSettingsReturn } from '@/hooks/useWatermarkSettings'
import { formatBytes } from '@/lib/format'
import {
  imageFormatLabel,
  POSITION_OPTIONS,
  type WatermarkColorOption,
  type WatermarkMode,
} from '@/lib/watermark'
import { WATERMARK_FONT_FAMILIES, type WatermarkFontFamily } from '@/lib/watermarkTypography'

interface WatermarkControlIds {
  text?: string
  opacity?: string
  rotation?: string
  imageScale?: string
  fontSize?: string
  fontFamily?: string
  hexColor?: string
}

export interface WatermarkSettingsProps {
  settings: UseWatermarkSettingsReturn
  headerLabel: string
  headerClassName?: string
  colorOptions: readonly WatermarkColorOption[]
  colorGroupClassName?: string
  colorSwatchClassName?: string
  textPlaceholder: string
  textMaxLength?: number
  imageMetaClassName?: string
  positionSectionClassName?: string
  gridButtonSizeClassName?: string
  gridButtonActiveClassName?: string
  gridDotActiveClassName?: string
  slidersSectionClassName?: string
  sliderValueClassName?: string
  fontSizeUnit?: string
  controlIds?: WatermarkControlIds
  middleSlot?: ReactNode
}

export default function WatermarkSettings({
  settings,
  headerLabel,
  headerClassName = 'text-[13px] font-semibold text-foreground',
  colorOptions,
  colorGroupClassName = 'flex items-center gap-1.5',
  colorSwatchClassName = 'w-3.5 h-3.5 rounded-full border border-border',
  textPlaceholder,
  textMaxLength,
  imageMetaClassName = 'text-[11px] font-mono text-muted',
  positionSectionClassName = 'flex flex-col gap-2 min-w-0 pt-2 border-t border-border',
  gridButtonSizeClassName = 'w-7 h-7',
  gridButtonActiveClassName = 'bg-accent border-accent text-accent-foreground',
  gridDotActiveClassName = 'bg-accent-foreground',
  slidersSectionClassName = 'flex flex-col gap-3.5 pt-2 border-t border-border',
  sliderValueClassName = 'font-mono text-muted tabular-nums',
  fontSizeUnit = '',
  controlIds,
  middleSlot,
}: WatermarkSettingsProps) {
  const {
    mode,
    setMode,
    text,
    setText,
    imageFile,
    imageError,
    color,
    setColor,
    fontFamily,
    setFontFamily,
    isBold,
    setIsBold,
    isItalic,
    setIsItalic,
    hexInput,
    setHexInput,
    isHexValid,
    effectiveColor,
    opacity,
    setOpacity,
    rotation,
    setRotation,
    fontSize,
    setFontSize,
    imageScale,
    setImageScale,
    position,
    setPosition,
    tile,
    setTile,
    imageUrl,
    isImagePreviewLoading,
    isImagePreviewUnavailable,
    imagePreviewFormatLabel,
    imageInputRef,
    handleImageChange,
    handleRemoveImage,
    handleImagePreviewError,
    retryImagePreview,
  } = settings

  return (
    <>
      {/* Header Row with Text / Image Segmented Toggle */}
      <div className="flex items-center justify-between gap-3 pb-2.5 border-b border-border">
        <span className={headerClassName}>{headerLabel}</span>
        <SegmentedControl<WatermarkMode>
          ariaLabel="Watermark type"
          value={mode}
          onChange={setMode}
          options={[
            { value: 'text', label: 'Text' },
            { value: 'image', label: 'Image' },
          ]}
          groupClassName="inline-flex p-0.5 rounded-lg bg-background border border-border"
          optionClassName={(selected) =>
            `px-3 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer ${
              selected
                ? 'bg-accent text-accent-foreground shadow-sm'
                : 'text-muted hover:text-foreground'
            }`
          }
        />
      </div>

      {/* Text or Image Input */}
      {mode === 'text' ? (
        <div className="flex flex-col gap-3 min-w-0">
          <FormField
            id={controlIds?.text}
            label="Watermark text"
            labelClassName="text-xs font-medium text-foreground"
          >
            {(fieldProps) => (
              <input
                {...fieldProps}
                type="text"
                value={text}
                maxLength={textMaxLength}
                onChange={(e) => setText(e.target.value)}
                placeholder={textPlaceholder}
                className="w-full h-10 px-3 rounded-lg border border-input-border bg-background text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors text-sm"
              />
            )}
          </FormField>

          <div className="flex flex-col gap-1.5 min-w-0">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-foreground">Text color</span>
              <span className="text-muted capitalize">{effectiveColor}</span>
            </div>
            <div className={colorGroupClassName} role="group" aria-label="Text color">
              {colorOptions.map((opt) => {
                const active = color === opt.value
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setColor(opt.value)}
                    aria-label={opt.label}
                    aria-pressed={active}
                    title={opt.label}
                    className={`h-8 flex-1 rounded-lg border flex items-center justify-center transition-colors cursor-pointer ${
                      active
                        ? 'bg-accent-subtle border-accent ring-1 ring-accent'
                        : 'bg-background border-border hover:border-accent-border'
                    }`}
                  >
                    <span className={colorSwatchClassName} style={{ backgroundColor: opt.hex }} />
                  </button>
                )
              })}
            </div>
          </div>

          <FormField
            id={controlIds?.fontFamily}
            label="Font"
            labelClassName="text-xs font-medium text-foreground"
          >
            {(fieldProps) => (
              <div className="flex items-center gap-1.5">
                <select
                  {...fieldProps}
                  value={fontFamily}
                  onChange={(e) => setFontFamily(e.target.value as WatermarkFontFamily)}
                  className="h-10 flex-1 min-w-0 px-3 rounded-lg border border-input-border bg-background text-foreground focus:outline-none focus:border-accent transition-colors text-sm"
                >
                  {WATERMARK_FONT_FAMILIES.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  aria-label="Bold"
                  aria-pressed={isBold}
                  onClick={() => setIsBold((v) => !v)}
                  className={`h-10 w-10 shrink-0 rounded-lg border text-sm font-bold transition-colors cursor-pointer ${
                    isBold
                      ? 'bg-accent-subtle border-accent ring-1 ring-accent text-foreground'
                      : 'bg-background border-border hover:border-accent-border text-muted'
                  }`}
                >
                  B
                </button>
                <button
                  type="button"
                  aria-label="Italic"
                  aria-pressed={isItalic}
                  onClick={() => setIsItalic((v) => !v)}
                  className={`h-10 w-10 shrink-0 rounded-lg border text-sm italic transition-colors cursor-pointer ${
                    isItalic
                      ? 'bg-accent-subtle border-accent ring-1 ring-accent text-foreground'
                      : 'bg-background border-border hover:border-accent-border text-muted'
                  }`}
                >
                  I
                </button>
              </div>
            )}
          </FormField>

          <FormField
            id={controlIds?.hexColor}
            label="Hex color code"
            labelClassName="text-xs font-medium text-foreground"
          >
            {(fieldProps) => (
              <input
                {...fieldProps}
                type="text"
                value={hexInput}
                onChange={(e) => setHexInput(e.target.value)}
                placeholder="#RRGGBB (optional)"
                aria-invalid={!isHexValid}
                className="w-full h-10 px-3 rounded-lg border border-input-border bg-background text-foreground placeholder:text-muted focus:outline-none focus:border-accent transition-colors text-sm font-mono"
              />
            )}
          </FormField>
          {!isHexValid && (
            <p role="alert" className="text-xs text-danger">
              Enter a valid hex color like #1E3A8A, or clear the field to use a preset color.
            </p>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-1.5 min-w-0">
          <input
            ref={imageInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/heic,image/heif,image/avif,.png,.jpg,.jpeg,.webp,.heic,.heif,.avif"
            onChange={handleImageChange}
            className="hidden"
            aria-label="Upload watermark image"
          />
          {imageFile ? (
            <div className="flex flex-col gap-2 p-3 rounded-lg bg-background border border-border">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-md bg-surface-2 border border-border flex items-center justify-center shrink-0 overflow-hidden p-1">
                    {imageUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={imageUrl}
                        alt={imageFile.name}
                        onError={handleImagePreviewError}
                        className="max-w-full max-h-full object-contain"
                      />
                    ) : isImagePreviewUnavailable ? (
                      <span
                        data-testid="watermark-logo-format-badge"
                        className="font-mono text-[10px] font-semibold uppercase tracking-wide text-muted"
                      >
                        {imagePreviewFormatLabel}
                      </span>
                    ) : (
                      <Loader2
                        data-testid="watermark-logo-loading"
                        className="h-4 w-4 animate-spin text-muted"
                        aria-label={
                          isImagePreviewLoading ? 'Loading logo preview' : 'Preparing logo preview'
                        }
                      />
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-foreground truncate">{imageFile.name}</p>
                    <p className={imageMetaClassName}>
                      {imageFormatLabel(imageFile)} · {formatBytes(imageFile.size)}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleRemoveImage}
                  className="text-xs font-medium text-muted hover:text-accent transition-colors shrink-0 px-2 py-1 cursor-pointer"
                >
                  Remove
                </button>
              </div>
              {isImagePreviewUnavailable && (
                <div className="flex items-center justify-between gap-2 pt-2 border-t border-border/60">
                  <span className="text-[11px] text-muted">Preview unavailable</span>
                  <button
                    type="button"
                    onClick={retryImagePreview}
                    className="text-xs font-medium text-accent-text hover:underline transition-colors cursor-pointer"
                  >
                    Retry
                  </button>
                </div>
              )}
            </div>
          ) : (
            <button
              type="button"
              onClick={() => imageInputRef.current?.click()}
              className="flex items-center justify-between gap-3 p-3 rounded-lg bg-background border border-dashed border-border hover:border-accent transition-colors text-left cursor-pointer"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-10 h-10 rounded-md bg-surface-2 border border-border flex items-center justify-center shrink-0 text-muted">
                  <ImagePlus className="h-4 w-4" aria-hidden="true" />
                </div>
                <div className="min-w-0">
                  <p className="text-xs font-medium text-foreground">Upload watermark image</p>
                  <p className="text-[11px] text-muted">PNG, JPG, WEBP, HEIC, HEIF, or AVIF · max 5 MB</p>
                </div>
              </div>
              <Upload className="h-4 w-4 text-muted shrink-0" aria-hidden="true" />
            </button>
          )}
          {imageError && <p className="text-xs text-danger">{imageError}</p>}
        </div>
      )}

      {/* Position 3x3 Grid & Mosaic (Tile) Switch */}
      <div className={positionSectionClassName}>
        <span className="text-xs font-medium text-foreground">Position</span>
        <div className="flex items-center justify-between gap-4 p-3 rounded-lg bg-background border border-border">
          <div
            role="group"
            aria-label="Watermark alignment grid"
            className="grid grid-cols-3 gap-1.5"
          >
            {POSITION_OPTIONS.map((opt) => {
              const active = !tile && position === opt.value
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-label={opt.label}
                  aria-pressed={active}
                  onClick={() => {
                    setPosition(opt.value)
                    if (tile) setTile(false)
                  }}
                  className={`${gridButtonSizeClassName} rounded border flex items-center justify-center transition-colors cursor-pointer ${
                    active
                      ? gridButtonActiveClassName
                      : 'bg-surface-2 border-border hover:border-accent-border'
                  } ${tile ? 'opacity-55' : ''}`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      active ? gridDotActiveClassName : 'bg-muted'
                    }`}
                  />
                </button>
              )
            })}
          </div>

          <div className="flex items-center gap-2.5">
            <span className="text-xs font-medium text-foreground">Mosaic (Tile)</span>
            <button
              type="button"
              role="switch"
              aria-checked={tile}
              aria-label="Mosaic (Tile)"
              onClick={() => setTile((prev) => !prev)}
              className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out ${
                tile ? 'bg-accent' : 'bg-surface-2 border-border'
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-surface shadow transition duration-200 ease-in-out ${
                  tile ? 'translate-x-4' : 'translate-x-0'
                }`}
              />
            </button>
          </div>
        </div>
      </div>

      {middleSlot}

      {/* Sliders: Opacity, Rotation, Image Size / Font Size */}
      <div className={slidersSectionClassName}>
        <FormField
          id={controlIds?.opacity}
          label={
            <>
              <span className="font-medium text-foreground">Opacity</span>
              <span className={sliderValueClassName}>{Math.round(opacity * 100)}%</span>
            </>
          }
          className="flex flex-col gap-1"
          labelClassName="flex items-center justify-between text-xs"
        >
          {(fieldProps) => (
            <input
              {...fieldProps}
              type="range"
              min="0.05"
              max="1"
              step="0.05"
              value={opacity}
              onChange={(e) => setOpacity(parseFloat(e.target.value))}
              className="w-full cursor-pointer accent-accent"
            />
          )}
        </FormField>

        <FormField
          id={controlIds?.rotation}
          label={
            <>
              <span className="font-medium text-foreground">Rotation</span>
              <span className={sliderValueClassName}>{rotation}°</span>
            </>
          }
          className="flex flex-col gap-1"
          labelClassName="flex items-center justify-between text-xs"
        >
          {(fieldProps) => (
            <input
              {...fieldProps}
              type="range"
              min="-180"
              max="180"
              step="1"
              value={rotation}
              onChange={(e) => setRotation(parseInt(e.target.value, 10))}
              className="w-full cursor-pointer accent-accent"
            />
          )}
        </FormField>

        {mode === 'image' ? (
          <FormField
            id={controlIds?.imageScale}
            label={
              <>
                <span className="font-medium text-foreground">Image Size</span>
                <span className={sliderValueClassName}>{Math.round(imageScale * 100)}%</span>
              </>
            }
            className="flex flex-col gap-1"
            labelClassName="flex items-center justify-between text-xs"
          >
            {(fieldProps) => (
              <input
                {...fieldProps}
                type="range"
                min="0.05"
                max="1"
                step="0.05"
                value={imageScale}
                onChange={(e) => setImageScale(parseFloat(e.target.value))}
                className="w-full cursor-pointer accent-accent"
              />
            )}
          </FormField>
        ) : (
          <FormField
            id={controlIds?.fontSize}
            label={
              <>
                <span className="font-medium text-foreground">Font Size</span>
                <span className={sliderValueClassName}>
                  {fontSize}
                  {fontSizeUnit}
                </span>
              </>
            }
            className="flex flex-col gap-1"
            labelClassName="flex items-center justify-between text-xs"
          >
            {(fieldProps) => (
              <input
                {...fieldProps}
                type="range"
                min="12"
                max="200"
                step="1"
                value={fontSize}
                onChange={(e) => setFontSize(parseInt(e.target.value, 10))}
                className="w-full cursor-pointer accent-accent"
              />
            )}
          </FormField>
        )}
      </div>
    </>
  )
}
