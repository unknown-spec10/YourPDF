'use client'

import OcrLanguagePicker from '@/components/ocr/OcrLanguagePicker'
import type { UseInlineOcrOptionsReturn } from '@/hooks/useInlineOcrOptions'
import { INLINE_OCR_MODE_OPTIONS } from '@/lib/ocr'

export interface InlineOcrSettingsProps {
  options: Pick<
    UseInlineOcrOptionsReturn,
    | 'availableLanguages'
    | 'maxLanguages'
    | 'loadedFromServer'
    | 'languagesLoading'
    | 'selectedLanguages'
    | 'setSelectedLanguages'
    | 'ocrMode'
    | 'setOcrMode'
    | 'preprocess'
    | 'setPreprocess'
    | 'ocrDisabled'
    | 'preprocessDisabled'
  >
  languageInputId: string
  disabled?: boolean
  disabledReason?: string
}

export default function InlineOcrSettings({
  options,
  languageInputId,
  disabled = false,
  disabledReason,
}: InlineOcrSettingsProps) {
  const {
    availableLanguages,
    maxLanguages,
    loadedFromServer,
    languagesLoading,
    selectedLanguages,
    setSelectedLanguages,
    ocrMode,
    setOcrMode,
    preprocess,
    setPreprocess,
    ocrDisabled,
    preprocessDisabled,
  } = options

  const effectiveOcrDisabled = disabled || ocrDisabled
  const effectivePreprocessDisabled = disabled || preprocessDisabled

  return (
    <>
      {disabled && disabledReason && (
        <p
          role="note"
          className="rounded-lg border border-border bg-surface px-3 py-2 text-xs text-muted leading-relaxed"
        >
          {disabledReason}
        </p>
      )}
      <div className={`flex flex-col gap-1.5 ${disabled ? 'opacity-50' : ''}`}>
        <span className="text-xs font-semibold uppercase tracking-wider text-muted">
          OCR Mode
        </span>
        <div
          role="group"
          aria-label="OCR Mode"
          className="grid grid-cols-3 gap-1 rounded-lg border border-border bg-surface p-1"
        >
          {INLINE_OCR_MODE_OPTIONS.map((option) => {
            const active = ocrMode === option.value
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                disabled={disabled}
                onClick={() => setOcrMode(option.value)}
                className={`rounded-md px-2 py-1.5 text-xs transition-colors focus:outline-none focus:ring-2 focus:ring-ring disabled:cursor-not-allowed ${
                  active
                    ? 'bg-accent font-semibold text-accent-foreground shadow-sm'
                    : 'font-medium text-muted hover:text-foreground'
                }`}
              >
                {option.label}
              </button>
            )
          })}
        </div>
      </div>

      <div className={`flex flex-col gap-1.5 ${disabled ? 'opacity-50' : ''}`}>
        <label
          htmlFor={languageInputId}
          className="text-xs font-semibold uppercase tracking-wider text-muted"
        >
          Document Language
        </label>
        <OcrLanguagePicker
          languages={availableLanguages}
          selected={selectedLanguages}
          onChange={setSelectedLanguages}
          maxLanguages={maxLanguages}
          inputId={languageInputId}
          ariaLabel="Document language"
          showServerCount={loadedFromServer}
          disabled={effectiveOcrDisabled || languagesLoading}
        />
        {!disabled && languagesLoading && (
          <p role="status" className="text-[11px] text-muted">
            Loading server languages...
          </p>
        )}
      </div>

      <div
        className={`rounded-lg border border-border bg-surface p-3.5 space-y-1.5 ${
          effectiveOcrDisabled ? 'opacity-50' : ''
        }`}
      >
        <label
          className={`flex items-center gap-2.5 ${
            effectivePreprocessDisabled ? 'cursor-not-allowed' : 'cursor-pointer'
          }`}
        >
          <input
            type="checkbox"
            aria-label="Clean up scans before OCR"
            checked={effectivePreprocessDisabled ? false : preprocess}
            disabled={effectivePreprocessDisabled}
            onChange={(event) => setPreprocess(event.target.checked)}
            className="h-4 w-4 rounded accent-accent disabled:cursor-not-allowed"
          />
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
            Clean up scans before OCR
            <span
              role="img"
              aria-label="Deskews scans and removes shadows. Digital pages stay untouched."
              title="Deskews scans and removes shadows. Digital pages stay untouched."
              className="inline-flex h-4 w-4 cursor-help items-center justify-center rounded-full border border-border text-[10px] font-bold text-muted"
            >
              ?
            </span>
          </span>
        </label>
        <p className="pl-6 text-xs text-muted leading-relaxed">
          Deskews scans and removes shadows. Digital pages stay untouched.
        </p>
      </div>
    </>
  )
}
